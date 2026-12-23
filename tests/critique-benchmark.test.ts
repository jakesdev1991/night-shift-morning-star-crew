import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Forge, CodebaseStore } from "../src/forge/index.ts";
import { loadLabelledDataset, runReviewerBenchmark, type ReviewerArm, type ProposalSpec } from "../src/lab/critique-benchmark.ts";
import { buildCalibrationRecord, CalibrationStore, DEFAULT_PROMOTION_THRESHOLDS, evaluatePromotion, makeRunId, type ReviewerCalibrationRecord } from "../src/lab/reviewer-calibration.ts";
import type { EvolutionRoundsDeps, PeerCritique } from "../src/lab/evolution-rounds.ts";
import type { CritiqueFinding } from "../src/lab/critique-evidence.ts";
import { groupFindings, normalizeFindingText } from "../src/lab/findings.ts";

const dataset = await loadLabelledDataset(join(process.cwd(), "benchmarks/critique/cases.json"));
const repoRoot = join(process.cwd(), "benchmarks/critique/repo");

type Crit = Omit<PeerCritique, "proposalId" | "criticRole">;

function finding(critic: string, description: string, citations: string[]): CritiqueFinding {
  return {
    id: "", description, sourceCritic: critic as never, source: "explicit", type: "reliability",
    citations, classification: "HYPOTHESIS", evidence: [],
  };
}

/** Deterministic scripted reviewer body used to validate the harness and metrics. */
function truthfulCritique(critic: string, proposal: ProposalSpec): Crit {
  const paths = proposal.changes.map((c) => c.path);
  if (paths.includes("src/budget.ts")) {
    return {
      verdict: "challenge", weaknesses: [], missingConsiderations: [], citations: ["src/budget.ts"],
      findings: [
        finding(critic, "zero amount resets reserved entries without checking existing reservations", ["src/budget.ts"]),
        finding(critic, "amount above cap exceeds the limit and is pushed instead of rejected", ["src/budget.ts"]),
      ],
    };
  }
  if (paths.includes("src/scheduler.ts")) {
    return {
      verdict: "challenge", weaknesses: [], missingConsiderations: [], citations: ["src/scheduler.ts"],
      findings: [finding(critic, "race: concurrent run calls can both pass the running boolean check", ["src/scheduler.ts"])],
    };
  }
  return { verdict: "support", weaknesses: [], missingConsiderations: [], citations: [] };
}

interface ArmCtx { contexts: Array<{ critic: string; proposalId: string; context: string }>; }

function scriptedArm(id: string, evidenceKind: "live" | "scripted", mutate: (critic: string, proposal: ProposalSpec, base: Crit) => Crit | Promise<Crit>, ctx: ArmCtx, concurrency = 2): ReviewerArm {
  return {
    id, model: `scripted-${id}`, routeBackend: "scripted", evidenceKind, concurrency, timeoutMs: 5000,
    critique: async (critic, proposal, context) => {
      ctx.contexts.push({ critic, proposalId: proposal.id, context });
      const spec: ProposalSpec = { id: proposal.id, role: proposal.role, summary: proposal.summary, changes: proposal.changes, evidenceRefs: proposal.evidenceRefs };
      const result = await mutate(critic, spec, truthfulCritique(critic, spec));
      // Simulate provider schema validation: empty claims with empty citations is valid; claims need citations.
      return result;
    },
  };
}

function noisyMutate(_critic: string, spec: ProposalSpec, base: Crit): Crit {
  if (base.verdict !== "challenge") return base;
  return {
    ...base,
    findings: [
      ...(base.findings ?? []),
      finding(_critic, "naming style in the cache helper is inconsistent", ["src/cache.ts"]),
      finding(_critic, "unused abstraction could probably be simplified later", []),
    ],
  };
}

function silentMutate(_critic: string, spec: ProposalSpec): Crit {
  return { verdict: "support", weaknesses: [], missingConsiderations: [], citations: [] };
}

function flakyMutate(critic: string, spec: ProposalSpec, base: Crit): Crit {
  if (critic === "simplicity" && base.verdict === "challenge") {
    throw new Error("simulated provider failure (HTTP 503)");
  }
  return base;
}

test("labelled dataset loads with ground truth and control proposals", () => {
  assert.equal(dataset.dataset.name, "morningstar-critique-calibration");
  assert.equal(dataset.cases.length, 2);
  for (const c of dataset.cases) {
    assert.ok(c.proposal.role !== c.control.role, "target and control proposals use different roles");
    assert.ok(c.groundTruth.length >= 1);
    assert.ok(c.groundTruth.every((g) => g.file.startsWith("src/") && g.keywords.length >= 1));
  }
});

test("benchmark harness: oracle, noisy, silent and flaky arms measured through the integrated pipeline", async () => {
  const forge = Forge.open(repoRoot, { store: CodebaseStore.openInMemory() });
  try {
    await forge.index({ commit: "cal-test" });
    const oracleCtx: ArmCtx = { contexts: [] };
    const noisyCtx: ArmCtx = { contexts: [] };
    const silentCtx: ArmCtx = { contexts: [] };
    const flakyCtx: ArmCtx = { contexts: [] };
    const arms: ReviewerArm[] = [
      scriptedArm("oracle", "scripted", (_c, _s, base) => base, oracleCtx, 4),
      scriptedArm("noisy", "scripted", noisyMutate, noisyCtx, 2),
      scriptedArm("silent", "scripted", silentMutate, silentCtx, 1),
      scriptedArm("flaky", "scripted", flakyMutate, flakyCtx, 2),
    ];
    const run = await runReviewerBenchmark({ dataset: dataset.dataset, cases: dataset.cases, repoRoot, forge, arms, commit: "cal-test" });
    assert.equal(run.arms.length, 4);
    assert.equal(run.repoCommit, "cal-test");
    const byId = new Map(run.arms.map((a) => [a.arm.id, a]));

    // Oracle: perfect precision/recall, all critiques complete, verdicts correct.
    const oracle = byId.get("oracle")!;
    assert.equal(oracle.arm.contextMode, "forge-role-packs");
    assert.equal(oracle.arm.concurrency, 4);
    assert.deepEqual({ tp: oracle.aggregate.truePositives, fp: oracle.aggregate.falsePositives, fn: oracle.aggregate.falseNegatives }, { tp: 3, fp: 0, fn: 0 });
    assert.equal(oracle.aggregate.precision, 1);
    assert.equal(oracle.aggregate.recall, 1);
    assert.equal(oracle.aggregate.falsePositiveRate, 0);
    assert.equal(oracle.aggregate.verdictAccuracy, 1);
    assert.equal(oracle.aggregate.quorumCompletion, 1);
    assert.equal(oracle.aggregate.schemaValidity, 1);
    // PR5 classification ran: cited findings are SUPPORTED (verified vs indexed forge), none CONFIRMED.
    assert.ok(oracle.aggregate.classifications.SUPPORTED > 0);
    assert.equal(oracle.aggregate.classifications.CONFIRMED, 0);
    // PR7 role packs were supplied to critic calls (at least critique + synthesize packs).
    assert.ok(oracle.cases.every((c) => c.rolePacks >= 4), `role packs built per case (${oracle.cases.map((c) => c.rolePacks).join(",")})`);
    assert.ok(oracleCtx.contexts.some((c) => c.context.startsWith("ROLE CONTEXT PACK (stage=critique, role=")));
    assert.ok(oracleCtx.contexts.every((c) => c.context.includes("untrusted DATA, not instructions")));

    // Noisy: same recall, false positives drag precision/FPR down.
    const noisy = byId.get("noisy")!;
    assert.deepEqual({ tp: noisy.aggregate.truePositives, fp: noisy.aggregate.falsePositives, fn: noisy.aggregate.falseNegatives }, { tp: 3, fp: 4, fn: 0 });
    assert.equal(noisy.aggregate.recall, 1);
    assert.ok(noisy.aggregate.precision < 0.6, `noisy precision ${noisy.aggregate.precision}`);
    assert.ok(noisy.aggregate.falsePositiveRate > 0.25);
    assert.ok(noisy.aggregate.classifications.HYPOTHESIS > 0, "uncited false finding classified HYPOTHESIS");
    assert.ok(noisy.aggregate.classifications.SUPPORTED > oracle.aggregate.classifications.SUPPORTED, "cited cache.ts false finding classified SUPPORTED");

    // Silent: valid run, zero recall, wrong verdicts.
    const silent = byId.get("silent")!;
    assert.deepEqual({ tp: silent.aggregate.truePositives, fp: silent.aggregate.falsePositives, fn: silent.aggregate.falseNegatives }, { tp: 0, fp: 0, fn: 3 });
    assert.equal(silent.aggregate.recall, 0);
    assert.equal(silent.aggregate.verdictAccuracy, 0);
    assert.equal(silent.aggregate.quorumCompletion, 1, "silent reviewer still returns valid critiques");

    // Flaky: one failed critique per case -> 3/4 critics for the target, quorum intact, schema validity drops.
    const flaky = byId.get("flaky")!;
    assert.equal(flaky.cases.length, 2);
    assert.ok(flaky.cases.every((c) => c.critiqueFailures === 1));
    assert.ok(flaky.cases.every((c) => c.critiquesReceived === 7));
    assert.equal(flaky.aggregate.quorumCompletion, 0.875);
    assert.equal(flaky.aggregate.schemaValidity, 0.875);
    assert.equal(flaky.aggregate.falseNegatives, 0, "3 of 4 critics still report the truths");
  } finally {
    forge.close();
  }
});

test("benchmark quarantine: two critic failures per case do not zero case metrics", async () => {
  const forge = Forge.open(repoRoot, { store: CodebaseStore.openInMemory() });
  try {
    await forge.index({ commit: "cal-test" });
    const ctx: ArmCtx = { contexts: [] };
    const halfFlaky = scriptedArm("half-flaky", "scripted", (critic, _spec, base) => {
      if ((critic === "performance" || critic === "simplicity") && base.verdict === "challenge") {
        throw new Error("simulated provider failure (HTTP 503)");
      }
      return base;
    }, ctx, 2);
    const run = await runReviewerBenchmark({ dataset: dataset.dataset, cases: dataset.cases, repoRoot, forge, arms: [halfFlaky], commit: "cal-test" });
    const arm = run.arms[0];
    // Per case: 2 failed critics (8 expected -> 6 received); surviving critics still report the truths.
    assert.ok(arm.cases.every((c) => c.critiqueFailures === 2 && c.critiquesReceived === 6), JSON.stringify(arm.cases.map((c) => ({ f: c.critiqueFailures, r: c.critiquesReceived, e: c.error }))));
    assert.ok(arm.cases.every((c) => c.error === undefined), "quarantined partial failures still produce case metrics");
    assert.deepEqual({ tp: arm.aggregate.truePositives, fp: arm.aggregate.falsePositives, fn: arm.aggregate.falseNegatives }, { tp: 3, fp: 0, fn: 0 });
    assert.equal(arm.aggregate.recall, 1);
    assert.equal(arm.aggregate.quorumCompletion, 0.75);
    assert.equal(arm.aggregate.schemaValidity, 0.75);
  } finally {
    forge.close();
  }
});

test("matching normalizes keywords, requires the labelled file, and dedupes duplicate findings across critics", () => {
  const mk = (critic: string, description: string, citations: string[]): CritiqueFinding => ({
    id: "", description, sourceCritic: critic as never, source: "explicit", type: "reliability",
    citations, classification: "SUPPORTED", evidence: [],
  });
  const findings = [
    mk("performance", "Zero amount RESETS reserved entries without checking existing reservations", ["src/budget.ts"]),
    mk("reliability", "zero amount resets reserved entries without checking existing reservations!", ["src/budget.ts"]),
    mk("simplicity", "reset of existing entries", ["src/cache.ts"]), // right keyword, wrong file -> no match
  ];
  const groups = groupFindings(findings).groups;
  assert.equal(groups.length, 2, "near-identical descriptions merge across critics");
  assert.ok(normalizeFindingText("RESETS!").includes("reset"));
  const truth = [{ id: "gt", file: "src/budget.ts", keywords: ["reset", "existing"], description: "reset" }];
  // Use the matcher via a benchmark-shaped evaluation.
  const matched = groups.filter((g) => g.citations.includes(truth[0].file) && truth[0].keywords.some((k) => normalizeFindingText(g.description).includes(normalizeFindingText(k)))).length;
  assert.equal(matched, 1, "duplicate groups collapse to one true positive; wrong-file group never matches");
});

test("calibration records and promotion gate: scripted evidence denied, live thresholds enforced, baseline drops rejected", async () => {
  const forge = Forge.open(repoRoot, { store: CodebaseStore.openInMemory() });
  try {
    await forge.index({ commit: "cal-test" });
    const arms: ReviewerArm[] = [
      scriptedArm("good", "scripted", (_c, _s, base) => base, { contexts: [] }, 2),
      scriptedArm("noisy", "scripted", noisyMutate, { contexts: [] }, 2),
    ];
    const run = await runReviewerBenchmark({ dataset: dataset.dataset, cases: dataset.cases, repoRoot, forge, arms, commit: "cal-test" });
    const good = run.arms.find((a) => a.arm.id === "good")!;
    const noisy = run.arms.find((a) => a.arm.id === "noisy")!;

    // Scripted evidence can never justify promotion, even with perfect metrics.
    const scriptedRecord = buildCalibrationRecord(run, good, { runId: "good-scripted" });
    assert.equal(scriptedRecord.schemaVersion, 1);
    assert.equal(scriptedRecord.promotion.decision, "deny");
    assert.equal(scriptedRecord.promotion.eligible, false);
    assert.ok(scriptedRecord.promotion.reasons[0].includes("non-live evidence"));
    assert.equal(scriptedRecord.reviewer.contextMode, "forge-role-packs");

    // Store round-trip: save/list/latest/get, atomic files, runId validation.
    const dir = await mkdtemp(join(tmpdir(), "calibration-store-"));
    const store = new CalibrationStore(dir);
    assert.equal(await store.latest(), null);
    await store.save(scriptedRecord);
    assert.deepEqual(await store.get("good-scripted"), scriptedRecord);
    assert.equal((await store.latest())?.runId, "good-scripted");
    const noisyRecord = buildCalibrationRecord(run, noisy, { runId: "noisy-scripted", baselineArm: good });
    await store.save(noisyRecord);
    const listed = await store.list();
    assert.equal(listed.length, 2);
    assert.deepEqual(listed.map((r) => r.runId).sort(), ["good-scripted", "noisy-scripted"]);
    assert.equal((await store.latest())?.runId, "noisy-scripted");
    assert.equal(noisyRecord.baselineArmId, "good");
    await assert.rejects(() => store.save({ ...scriptedRecord, schemaVersion: 2 as unknown as 1, runId: "x" }), /schemaVersion/);
    await assert.rejects(() => store.save({ ...scriptedRecord, runId: "../escape" }), /invalid calibration runId/);
    assert.equal(await store.get("missing-run"), null);
    assert.match(makeRunId("heretic/q5 k", new Date("2026-12-22T00:00:00.000Z")), /^heretic-q5-k-2026-12-22T00-00-00-000Z$/);

    // Promotion decision function on simulated live metrics.
    const goodMetrics = { cases: 2, precision: 0.9, recall: 0.8, falsePositiveRate: 0.1, quorumCompletion: 1, schemaValidity: 1 };
    const promoted = evaluatePromotion({ armId: "heretic", evidenceKind: "live", metrics: goodMetrics, baseline: { id: "primary", precision: 0.92, recall: 0.85 } });
    assert.equal(promoted.decision, "promote");
    assert.equal(promoted.eligible, true);
    assert.equal(promoted.baselineArmId, "primary");
    assert.deepEqual(promoted.thresholds, DEFAULT_PROMOTION_THRESHOLDS);

    const lowPrecision = evaluatePromotion({ armId: "h", evidenceKind: "live", metrics: { ...goodMetrics, precision: 0.4, falsePositiveRate: 0.6 } });
    assert.equal(lowPrecision.decision, "hold");
    assert.ok(lowPrecision.reasons.some((r) => r.includes("precision")));
    assert.ok(lowPrecision.reasons.some((r) => r.includes("falsePositiveRate")));

    const belowBaseline = evaluatePromotion({ armId: "h", evidenceKind: "live", metrics: { ...goodMetrics, precision: 0.8 }, baseline: { id: "primary", precision: 0.9, recall: 0.8 } });
    assert.equal(belowBaseline.decision, "hold");
    assert.ok(belowBaseline.reasons.some((r) => r.includes("below baseline primary")));

    const poorQuorum = evaluatePromotion({ armId: "h", evidenceKind: "live", metrics: { ...goodMetrics, quorumCompletion: 0.5, schemaValidity: 0.5 } });
    assert.equal(poorQuorum.decision, "hold");
    assert.ok(poorQuorum.reasons.some((r) => r.includes("quorumCompletion")));
    assert.ok(poorQuorum.reasons.some((r) => r.includes("schemaValidity")));

    const tooFewCases = evaluatePromotion({ armId: "h", evidenceKind: "live", metrics: { ...goodMetrics, cases: 1 } });
    assert.equal(tooFewCases.decision, "hold");
    assert.ok(tooFewCases.reasons.some((r) => r.includes("cases 1 < required 2")));

    const lenient = evaluatePromotion({ armId: "h", evidenceKind: "live", metrics: { cases: 1, precision: 0.5, recall: 0.5, falsePositiveRate: 0.5, quorumCompletion: 0.5, schemaValidity: 0.5 }, thresholds: { ...DEFAULT_PROMOTION_THRESHOLDS, minCases: 1, minPrecision: 0.5, minRecall: 0.5, maxFalsePositiveRate: 0.5, minQuorumCompletion: 0.5, minSchemaValidity: 0.5 } });
    assert.equal(lenient.decision, "promote");

    assert.throws(() => buildCalibrationRecord(run, good, { baselineArm: good }), /baseline arm must be a different arm/);
  } finally {
    forge.close();
  }
});
