import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOmegaEvolution, type EvolutionRoundsDeps, type OmegaProposal } from "../src/lab/evolution-rounds.ts";
import { createBrokeredEvolution } from "../src/lab/brokered-evolution.ts";
import { createForgeEvidenceVerifier, classifyFinding, applyIndependentVerification, defaultFindingTypeForRole, type CritiqueFinding, type VerificationIndex } from "../src/lab/critique-evidence.ts";
import { buildSynthesisSummary, detectDisagreements, findingId, formatSynthesisEvidence, groupFindings, jaccard, normalizeFindingText } from "../src/lab/findings.ts";
import { SafetyBroker } from "../src/safety/broker.ts";
import { DEFAULT_ROUTES } from "../src/routing/model-routing.ts";
import { runEvolutionMission } from "../src/lab/mission.ts";
import { RunLog } from "../src/evidence/run-log.ts";
import { Forge, CodebaseStore } from "../src/forge/index.ts";
import { fourVariants } from "./fixtures.ts";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function tempRepo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "crit-findings-repo-"));
  await writeFile(join(root, "b.ts"), "export const b = 1;\nexport const c = 2;\n");
  await writeFile(join(root, "stale.ts"), "export const stale = 1;\n");
  return root;
}

const passingEval = {
  gates: [
    { name: "tests", state: "pass" as const, evidence: "ok" },
    { name: "sonar", state: "pass" as const, evidence: "ok" },
    { name: "review", state: "pass" as const, evidence: "ok" },
  ],
  changedPaths: ["b.ts"],
  scores: { maintainability: 0.8, simplicity: 0.8, impact: 0.8 },
};

const stubProvider = { id: "stub", supports: ["text"], honorsMaxOutputTokens: true, billing: "paid", generate: async () => { throw new Error("unused"); } } as never;

function makeBrokered(runAgent: (role: string, input: string) => Promise<string>) {
  const broker = new SafetyBroker({ maxTokens: 1_000_000, maxUsd: 50, maxRpm: 600 });
  return createBrokeredEvolution({
    broker, provider: stubProvider, cwd: process.cwd(), routes: DEFAULT_ROUTES,
    directModel: DEFAULT_ROUTES.proposal.model, runAgent,
  });
}

test("critique schema: strict structured parse, explicit repair hint and model classification ignored", async () => {
  const prompts: string[] = [];
  const responses = [
    // First attempt violates the contract: citations as a string.
    JSON.stringify({ verdict: "challenge", weaknesses: ["w"], missingConsiderations: [], citations: "src/b.ts" }),
    // Repair attempt is valid and tries to self-assign CONFIRMED (must be ignored).
    JSON.stringify({
      verdict: "challenge", weaknesses: ["w"], missingConsiderations: ["m"], citations: ["b.ts"],
      suggestedVerification: ["run tests/run-log.test.ts"], confidence: 0.4, speculative: true,
      findings: [
        { description: "Missing bound check", type: "reliability", citations: ["b.ts"], suggestedVerification: ["add test"], classification: "CONFIRMED", evidence: [{ fake: true }] },
        { description: "No citation concern" },
      ],
    }),
  ];
  const evolution = makeBrokered(async (_role, input) => { prompts.push(input); return responses.shift()!; });
  const proposal: OmegaProposal = { id: "proposal-architect", role: "architect", summary: "s", changes: [{ path: "b.ts", description: "c" }], risks: [], evidenceRefs: ["b.ts"] };
  const result = await evolution.critique("architect", proposal, "CTX b.ts");
  assert.equal(prompts.length, 2, "one bounded repair attempt");
  assert.match(prompts[0], /Your rubric \(architect\)/);
  assert.match(prompts[0], /"citations" MUST be a JSON array of strings/);
  assert.match(prompts[1], /MUST be JSON arrays of strings/);
  assert.equal(result.verdict, "challenge");
  assert.deepEqual(result.suggestedVerification, ["run tests/run-log.test.ts"]);
  assert.equal(result.confidence, 0.4);
  assert.equal(result.speculative, true);
  assert.equal(result.findings?.length, 2);
  // The model's self-assigned CONFIRMED and fake evidence are discarded.
  assert.equal(result.findings![0].classification, "HYPOTHESIS", "placeholder only; model classification never read");
  assert.deepEqual(result.findings![0].evidence, []);
  assert.equal(result.findings![0].type, "reliability");
  assert.equal(result.findings![0].sourceCritic, "architect");
  assert.deepEqual(result.findings![1].citations, []);
  assert.equal(result.findings![1].type, "other");
});

test("critique schema: invalid confidence / finding type are rejected after bounded repair", async () => {
  const responses = [
    JSON.stringify({ verdict: "support", weaknesses: [], missingConsiderations: [], citations: ["b.ts"], confidence: 7 }),
    JSON.stringify({ verdict: "support", weaknesses: [], missingConsiderations: [], citations: ["b.ts"], confidence: 7 }),
  ];
  const evolution = makeBrokered(async () => responses.shift()!);
  const proposal: OmegaProposal = { id: "p", role: "architect", summary: "s", changes: [{ path: "b.ts", description: "c" }], risks: [], evidenceRefs: ["b.ts"] };
  await assert.rejects(() => evolution.critique("simplicity", proposal, "CTX"), /confidence must be a number/);
  assert.equal(responses.length, 0, "exactly one repair was attempted");
});

test("synthesis prompt receives explicit evidence classifications and disagreements", async () => {
  const prompts: string[] = [];
  const evolution = makeBrokered(async (_role, input) => {
    prompts.push(input);
    return JSON.stringify({
      variants: ["standalone", "synthesized", "minimal-risk", "high-impact"].map((kind) => ({
        kind, description: "d", parentProposalIds: ["p1"], retained: ["r"], discarded: [], combined: [], rationale: "why",
      })),
    });
  });
  const proposals: OmegaProposal[] = [{ id: "p1", role: "architect", summary: "s", changes: [{ path: "b.ts", description: "c" }], risks: [], evidenceRefs: ["b.ts"] }];
  const mkFinding = (description: string, classification: CritiqueFinding["classification"], id?: string): CritiqueFinding => ({
    id: id ?? findingId(description), description, sourceCritic: "reliability", source: "weakness", type: "reliability",
    citations: ["b.ts"], classification, evidence: [], proposalId: "p1",
  });
  const findings = [mkFinding("confirmed bug", "CONFIRMED"), mkFinding("supported bug", "SUPPORTED"), mkFinding("speculative idea", "HYPOTHESIS"), mkFinding("bogus", "UNVERIFIABLE"), mkFinding("disproved", "CONTRADICTED")];
  const { groups, duplicates } = groupFindings(findings);
  const critiques = [
    { proposalId: "p1", criticRole: "reliability" as const, weaknesses: ["confirmed bug"], missingConsiderations: [], citations: ["b.ts"], verdict: "challenge" as const, suggestedVerification: ["run test X"], findings },
    { proposalId: "p1", criticRole: "simplicity" as const, weaknesses: ["align"], missingConsiderations: [], citations: ["b.ts"], verdict: "support" as const, findings: [] },
  ];
  const disagreements = detectDisagreements(critiques, groups);
  const summary = buildSynthesisSummary(critiques, groups, disagreements, duplicates);
  assert.equal(summary.confirmed.length, 1);
  assert.equal(summary.supported.length, 1);
  assert.equal(summary.hypotheses.length, 1);
  assert.equal(summary.unverifiable.length, 1);
  assert.equal(summary.contradicted.length, 1);
  assert.equal(summary.disagreements.verdict.length, 1);
  assert.deepEqual(summary.verificationActions, ["run test X"]);
  const block = formatSynthesisEvidence(summary);
  assert.match(block, /CONFIRMED \(independently verified\)/);
  assert.match(block, /SUPPORTED \(verified source citation/);
  assert.match(block, /HYPOTHESES/);
  assert.match(block, /UNVERIFIABLE/);
  assert.match(block, /CONTRADICTED/);
  assert.match(block, /UNRESOLVED VERDICT DISAGREEMENTS/);
  assert.match(block, /RECOMMENDED VERIFICATION ACTIONS/);
  await evolution.synthesize(proposals, critiques, "CTX", summary);
  assert.match(prompts[0], /EVIDENCE SUMMARY/);
  assert.match(prompts[0], /CONFIRMED \(independently verified\)/);
  assert.match(prompts[0], /UNRESOLVED VERDICT DISAGREEMENTS/);
  assert.match(prompts[0], /never restate an UNVERIFIABLE or CONTRADICTED finding as verified/);
});

test("Forge evidence verifier: verified, stale (indexed hash mismatch), unindexed, unsafe and range errors", async () => {
  const root = await tempRepo();
  const plain = createForgeEvidenceVerifier(root);
  const audits = await plain.verify(["b.ts", "b.ts#L2-L2", "stale.ts", "missing.ts", "../outside.ts", "b.ts#L99"]);
  assert.equal(audits[0].status, "VERIFIED");
  assert.ok(audits[0].evidence.contentHash && audits[0].evidence.contentHash.length === 64);
  assert.equal(audits[1].status, "VERIFIED");
  assert.equal(audits[1].evidence.startLine, 2);
  assert.equal(audits[2].status, "VERIFIED");
  assert.equal(audits[3].status, "UNKNOWN");
  assert.equal(audits[4].status, "UNKNOWN");
  assert.equal(audits[5].status, "UNKNOWN");

  const index: VerificationIndex = {
    generation: 7,
    commit: "abc123",
    fileSha256: (p) => (p === "b.ts" ? "0".repeat(64) : p === "stale.ts" ? "f".repeat(64) : null),
  };
  const indexed = createForgeEvidenceVerifier(root, index);
  const indexedAudits = await indexed.verify(["b.ts", "stale.ts", "missing.ts"]);
  assert.equal(indexedAudits[0].status, "STALE", "indexed hash differs from current source");
  assert.match(indexedAudits[0].evidence.reason ?? "", /source changed since index generation 7/);
  assert.equal(indexedAudits[0].evidence.generation, 7);
  assert.equal(indexedAudits[0].evidence.commit, "abc123");
  assert.equal(indexedAudits[1].status, "STALE", "index claims a different hash for stale.ts");
  assert.equal(indexedAudits[2].status, "UNKNOWN");
  assert.deepEqual(indexed.index, { generation: 7, commit: "abc123" });
});

test("classification rules and independent verification gate", async () => {
  const root = await tempRepo();
  const verifier = createForgeEvidenceVerifier(root);
  const audited = await verifier.verify(["b.ts"]);
  assert.equal(classifyFinding({ citations: [], audited: [] }), "HYPOTHESIS", "no citation -> hypothesis");
  assert.equal(classifyFinding({ citations: ["b.ts"], audited }), "SUPPORTED");
  assert.equal(classifyFinding({ citations: ["b.ts"], audited: [{ ...audited[0], status: "STALE" }] }), "UNVERIFIABLE");
  assert.equal(defaultFindingTypeForRole("adversarial"), "security");

  const findings: CritiqueFinding[] = [
    { id: "f-1", description: "a", sourceCritic: "architect", source: "explicit", type: "design", citations: ["b.ts"], classification: "SUPPORTED", evidence: audited.map((a) => a.evidence) },
    { id: "f-2", description: "b", sourceCritic: "architect", source: "explicit", type: "design", citations: ["b.ts"], classification: "SUPPORTED", evidence: [] },
  ];
  const applied = applyIndependentVerification(findings, [
    { findingId: "f-1", outcome: "confirmed", evidence: "test X reproduces the failure" },
    { findingId: "f-2", outcome: "contradicted", evidence: "static analysis shows guard exists" },
  ]);
  assert.deepEqual(applied, { applied: 2, confirmed: 1, contradicted: 1 });
  assert.equal(findings[0].classification, "CONFIRMED");
  assert.equal(findings[0].independentVerification?.evidence, "test X reproduces the failure");
  assert.equal(findings[1].classification, "CONTRADICTED");
});

test("finding dedup, stable identifiers and disagreement detection", () => {
  assert.equal(normalizeFindingText("Missing, Bound-CHECK!"), "missing bound check");
  assert.equal(findingId("Missing bound check"), findingId("missing BOUND check"));
  assert.equal(jaccard(new Set(["a", "b"]), new Set(["a", "b"])), 1);

  const mk = (id: string, description: string, critic: CritiqueFinding["sourceCritic"], classification: CritiqueFinding["classification"], proposalId = "p1"): CritiqueFinding => ({
    id, description, sourceCritic: critic, source: "explicit", type: "reliability", citations: ["b.ts"], classification, evidence: [], proposalId,
  });
  const findings = [
    mk("a", "Reserve caps are not enforced on retry", "reliability", "SUPPORTED"),
    mk("b", "Reserve caps are not enforced on retry", "simplicity", "UNVERIFIABLE"),
    mk("c", "Unrelated cache eviction bug", "performance", "HYPOTHESIS"),
  ];
  const { groups, duplicates } = groupFindings(findings);
  assert.equal(groups.length, 2);
  assert.equal(duplicates, 1);
  const merged = groups.find((g) => g.critics.includes("reliability"))!;
  assert.deepEqual(merged.critics.sort(), ["reliability", "simplicity"]);
  assert.equal(merged.classification, "SUPPORTED", "strongest classification wins in the group");
  assert.equal(merged.conflicting, true, "differing classifications are flagged");
  assert.equal(merged.duplicate, true);

  const critiques = [
    { proposalId: "p1", criticRole: "reliability" as const, weaknesses: [], missingConsiderations: [], citations: ["b.ts"], verdict: "challenge" as const, findings },
    { proposalId: "p1", criticRole: "simplicity" as const, weaknesses: [], missingConsiderations: [], citations: ["b.ts"], verdict: "support" as const, findings: [] },
  ];
  const disagreements = detectDisagreements(critiques, groups);
  assert.equal(disagreements.verdict.length, 1, "opposite verdicts on one proposal are a disagreement");
  assert.equal(disagreements.findings.length, 1, "differing classifications of one finding are a disagreement");
  assert.deepEqual(disagreements.findings[0].proposalIds, ["p1"]);
});

test("evolution pipeline: stale citations excluded + logged, dedup, classification, independent verification gate, synthesis summary", async () => {
  const root = await tempRepo();
  // Index says b.ts matches the current file; stale.ts does not.
  const bSha = (await import("node:crypto")).createHash("sha256").update("export const b = 1;\nexport const c = 2;\n").digest("hex");
  const verifier = createForgeEvidenceVerifier(root, {
    generation: 3, commit: "c0ffee",
    fileSha256: (p) => (p === "b.ts" ? bSha : p === "stale.ts" ? "a".repeat(64) : null),
  });
  const events: Array<{ type: string; data: Record<string, unknown> }> = [];
  let summarySeen: unknown = null;
  const proposalSummary = (role: string) => `${role} proposal: tighten reserve validation in b.ts`;
  const deps: EvolutionRoundsDeps = {
    mission: { kind: "evolution", goal: "harden reserve validation in b.ts", baseCommit: "abc" },
    context: "SHARED CONTEXT: b.ts",
    repoRoot: root,
    evidenceVerifier: verifier,
    independentVerification: async (findings) => findings
      .filter((f) => f.description === "uncited concern needing reproduction")
      .map((f) => ({ findingId: f.id, outcome: "confirmed" as const, evidence: "tests/critique-repro.test.ts passes" })),
    propose: async (role) => ({ summary: proposalSummary(role), changes: [{ path: "b.ts", description: "c" }], risks: [], evidenceRefs: ["b.ts"] }),
    critique: async (critic, proposal) => {
      const base = { verdict: critic === "simplicity" ? "support" as const : "challenge" as const, missingConsiderations: [] as string[], weaknesses: [] as string[] };
      if (critic === "performance" && proposal.role === "architect") {
        return {
          ...base,
          weaknesses: ["reserve check duplicates logic"],
          citations: ["b.ts", "stale.ts"],
          findings: [
            { id: "", description: "Reserve caps are not enforced on retry", sourceCritic: critic, source: "explicit", type: "reliability", citations: ["b.ts"], classification: "CONFIRMED", evidence: [] } as unknown as CritiqueFinding,
            { id: "", description: "uncited concern needing reproduction", sourceCritic: critic, source: "explicit", type: "other", citations: [], classification: "HYPOTHESIS", evidence: [] },
            { id: "", description: "another speculative concern without proof", sourceCritic: critic, source: "explicit", type: "other", citations: [], classification: "HYPOTHESIS", evidence: [] },
            { id: "", description: "Stale-file claim", sourceCritic: critic, source: "explicit", type: "design", citations: ["stale.ts"], classification: "SUPPORTED", evidence: [] },
          ],
          suggestedVerification: ["add retry reservation test"],
        };
      }
      if (critic === "reliability" && proposal.role === "performance") {
        return {
          ...base,
          weaknesses: ["shared concern"],
          citations: ["b.ts"],
          findings: [{ id: "", description: "Reserve caps are not enforced on retry!", sourceCritic: critic, source: "explicit", type: "reliability", citations: ["b.ts"], classification: "SUPPORTED", evidence: [] }],
        };
      }
      return { ...base, weaknesses: ["generic weakness citing b.ts"], citations: ["b.ts"], suggestedVerification: ["add retry reservation test"] };
    },
    synthesize: async (proposals, _critiques, _ctx, summary) => { summarySeen = summary; return { variants: fourVariants(proposals), originals: proposals as never }; },
    evaluate: async () => passingEval,
    maxCandidates: 4,
    onEvent: (type, data) => { events.push({ type, data }); },
  };
  const result = await runOmegaEvolution(deps);
  assert.equal(result.critiques.length, 20);
  assert.ok(summarySeen, "synthesis received the evidence summary");
  const summary = summarySeen as ReturnType<typeof buildSynthesisSummary>;
  assert.equal(summary.confirmed.length, 1, "only independently verified finding is CONFIRMED");
  assert.equal(summary.hypotheses.length, 1, "uncited finding not independently verified remains a HYPOTHESIS");
  // ...and the independently verified one became CONFIRMED:
  assert.equal(summary.confirmed[0].independentEvidence, "tests/critique-repro.test.ts passes");
  assert.ok(summary.supported.length >= 1, "cited findings are SUPPORTED (never CONFIRMED by the model)");
  assert.ok(summary.unverifiable.length >= 1, "stale-only citation finding is UNVERIFIABLE");
  assert.ok(summary.duplicates >= 1, "duplicate findings across critics merged");
  assert.ok(summary.verificationActions.includes("add retry reservation test"));
  assert.equal(summary.verificationActions.filter((a) => a === "add retry reservation test").length, 1, "verification actions deduped");
  assert.ok(summary.disagreements.verdict.length >= 1, "support vs challenge disagreement preserved");

  // Model-supplied CONFIRMED on a SUPPORTED finding is never honored.
  const perf = result.critiques.find((c) => c.criticRole === "performance" && c.proposalId === "proposal-architect")!;
  const capsFinding = perf.findings!.find((f) => f.description === "Reserve caps are not enforced on retry")!;
  assert.equal(capsFinding.classification, "SUPPORTED", "model classification ignored");
  assert.ok(capsFinding.evidence.every((e) => e.status === "VERIFIED"));
  const staleFinding = perf.findings!.find((f) => f.description === "Stale-file claim")!;
  assert.equal(staleFinding.classification, "UNVERIFIABLE");
  assert.equal(staleFinding.evidence[0].status, "STALE");
  // Stale citation dropped from the critique's kept citations (b.ts remains).
  assert.deepEqual(perf.citations, ["b.ts"]);

  const staleEvents = events.filter((e) => e.type === "evolution.citation_stale");
  assert.ok(staleEvents.some((e) => e.data.citation === "stale.ts" && e.data.status === "STALE"));
  const summaryEvent = events.find((e) => e.type === "evolution.findings.summary");
  assert.ok(summaryEvent, "evolution.findings.summary emitted");
  const counts = summaryEvent!.data.classifications as Record<string, number>;
  assert.equal(counts.CONFIRMED, 1);
  assert.ok(counts.SUPPORTED >= 1);
  assert.ok(events.some((e) => e.type === "evolution.finding_duplicate"));
  assert.ok(events.some((e) => e.type === "evolution.finding_disagreement" && e.data.kind === "verdict"));
  assert.deepEqual(summaryEvent!.data.evidenceVerifierIndex, { generation: 3, commit: "c0ffee" });
  // Every finding carries a stable id, source critic, type and classification.
  for (const critique of result.critiques) {
    for (const finding of critique.findings ?? []) {
      assert.equal(finding.id, findingId(finding.description));
      assert.ok(finding.description.length > 0);
      assert.equal(finding.sourceCritic, critique.criticRole);
      assert.ok(["CONFIRMED", "SUPPORTED", "HYPOTHESIS", "CONTRADICTED", "UNVERIFIABLE"].includes(finding.classification));
    }
  }
});

test("mission: Forge-indexed evidence verifier reaches the evolution pipeline and is logged", async () => {
  const root = await tempRepo();
  const forge = Forge.open(root, { store: CodebaseStore.openInMemory() });
  try {
    await forge.index({ commit: "c1" });
    const logPath = join(await mkdtemp(join(tmpdir(), "crit-findings-log-")), "run.jsonl");
    const log = new RunLog(logPath, "findings-run");
    const result = await runEvolutionMission({
      mission: { kind: "evolution", goal: "update b.ts reserve check", baseCommit: "c1" },
      memory: { recall: async () => [] },
      plan: async () => [],
      evaluate: async () => passingEval,
      maxCandidates: 4,
      repoRoot: root,
      runLog: log,
      forge,
      native: {
        propose: async (role: string) => ({ summary: `${role} proposal for b.ts`, changes: [{ path: "b.ts", description: "c" }], risks: [], evidenceRefs: ["b.ts"] }),
        critique: async (critic: string) => ({
          weaknesses: ["reserve check needs a bound test"],
          missingConsiderations: [],
          citations: ["b.ts"],
          verdict: "challenge" as const,
          suggestedVerification: ["add bound test"],
          findings: [{ id: "", description: `${critic} explicit finding`, sourceCritic: critic as never, source: "explicit", type: "reliability", citations: ["b.ts"], classification: "HYPOTHESIS", evidence: [] }],
        }),
        synthesize: async (proposals: Array<{ id: string }>, _c: unknown, _ctx: string, summary?: unknown) => {
          assert.ok(summary, "mission synthesis receives evidence summary");
          return { variants: fourVariants(proposals), originals: proposals as never };
        },
      },
    });
    assert.equal(result.evolution?.critiques.length, 20);
    const lines = (await readFile(logPath, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { type: string; data: Record<string, unknown> });
    const summaryEvent = lines.find((l) => l.type === "evolution.findings.summary");
    assert.ok(summaryEvent, "findings summary logged");
    assert.deepEqual(summaryEvent!.data.evidenceVerifierIndex, { generation: 1, commit: "c1" });
    const counts = summaryEvent!.data.classifications as Record<string, number>;
    assert.ok(counts.SUPPORTED >= 20, "cited findings verified against indexed file hash");
    assert.equal(counts.CONFIRMED, 0, "no independent verifier -> nothing confirmed");
  } finally {
    forge.close();
  }
});
