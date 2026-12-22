import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOmegaEvolution } from "../src/lab/evolution-rounds.ts";
import { createBrokeredEvolution } from "../src/lab/brokered-evolution.ts";
import { morningReportFromRunLog } from "../src/reporting/run-report.ts";
import { RunLog } from "../src/evidence/run-log.ts";
import { fourVariants, repoFixture } from "./fixtures.ts";

const fixtureRoot = await repoFixture();

const passingEval = async () => ({
  gates: [
    { name: "tests", state: "pass" as const, evidence: "ok" },
    { name: "sonar", state: "pass" as const, evidence: "ok" },
    { name: "review", state: "pass" as const, evidence: "ok" },
  ],
  changedPaths: ["src/b.ts"],
  scores: { maintainability: 0.8, simplicity: 0.8, impact: 0.8 },
});

const baseDeps = (overrides: Record<string, unknown> = {}) => ({
  mission: { kind: "evolution" as const, goal: "improve reliability", baseCommit: "abc123" },
  context: "ctx",
  repoRoot: fixtureRoot,
  onEvent: () => {},
  propose: async (role: string) => ({
    summary: `${role} proposal`,
    changes: [{ path: "src/b.ts", description: "change" }],
    risks: [],
    evidenceRefs: ["src/b.ts"],
  }),
  critique: async () => ({ weaknesses: ["w"], missingConsiderations: [], citations: ["src/b.ts"], verdict: "challenge" as const }),
  synthesize: async (proposals: Array<{ id: string }>) => ({
    variants: fourVariants(proposals),
    originals: proposals as never,
  }),
  evaluate: passingEval,
  ...overrides,
});

test("declined proposals are excluded from synthesis and recorded", async () => {
  const events: string[] = [];
  const deps = baseDeps({
    propose: async (role: string) => {
      if (role === "performance" || role === "adversarial") {
        return { summary: "nothing worth changing", changes: [], risks: [], evidenceRefs: [], declined: true, declineReason: "no measurable win" };
      }
      return {
        summary: `${role} proposal`, changes: [{ path: "src/b.ts", description: "change" }],
        risks: [], evidenceRefs: ["src/b.ts"],
      };
    },
    onEvent: (type: string) => { events.push(type); },
  });
  const result = await runOmegaEvolution(deps as never);
  assert.equal(result.proposals.length, 5);
  assert.equal(result.activeProposals.length, 3);
  assert.ok(result.proposals.filter((p) => p.declined).every((p) => p.declineReason === "no measurable win"));
  assert.ok(events.includes("evolution.proposal_declined"));
});

test("all roles declining aborts with a clear quorum error", async () => {
  const deps = baseDeps({
    propose: async () => ({ summary: "nothing", changes: [], risks: [], evidenceRefs: [], declined: true, declineReason: "no" }),
  });
  await assert.rejects(() => runOmegaEvolution(deps as never), /insufficient proposals/);
});

test("broker hard-stop errors are not retried", async () => {
  let calls = 0;
  const deps = baseDeps({
    propose: async () => { calls += 1; throw new Error("broker hard stop: budget exhausted"); },
    onEvent: () => {},
  });
  await assert.rejects(() => runOmegaEvolution(deps as never), /insufficient proposals|hard stop/);
  assert.equal(calls, 1, "fatal hard stop ends the round; remaining roles never start");
});

test("propose repairs a malformed first response instead of burning a full retry", async () => {
  let calls = 0;
  const evo = createBrokeredEvolution({
    broker: null as never,
    provider: { id: "fake" } as never,
    cwd: ".",
    directModel: "nvidia/nemotron-3.5-super-vl-120b-a12b",
    runAgent: async () => {
      calls += 1;
      if (calls === 1) return "not json";
      return JSON.stringify({ summary: "ok", changes: [{ path: "src/b.ts", description: "d" }], risks: [], evidenceRefs: ["src/b.ts"] });
    },
  });
  const proposal = await evo.propose("architect", "ctx src/b.ts");
  assert.equal(proposal.summary, "ok");
  assert.equal(calls, 2);
});

test("report renders proposals and tournament outcome, and verifies the chain", async () => {
  const dir = await mkdtemp(join(tmpdir(), "report-test-"));
  const logPath = join(dir, "run.jsonl");
  const log = new RunLog(logPath, "report-test");
  await log.append("evolution.proposal", { id: "proposal-reliability", role: "reliability", changes: ["src/a.ts"] });
  await log.append("evolution.critique", { proposalId: "proposal-reliability", critic: "adversarial", verdict: "challenge" });
  await log.append("evolution.variant", { kind: "synthesized", parents: ["proposal-reliability"] });
  await log.append("mission.tournament", { status: "selected", winner: "candidate-synthesized-1", decisions: ["candidate-synthesized-1:eligible"] });
  await log.append("mission.settled", { drained: true, openReservations: 0 });
  const report = await morningReportFromRunLog(logPath, { budgetTokensUsed: 100, budgetUsdUsed: 0.01 });
  assert.match(report, /proposal reliability recorded/);
  assert.match(report, /critique by adversarial/);
  assert.match(report, /tournament: winner selected/);
  assert.match(report, /run log integrity: VALID/);
  assert.match(report, /broker drained at mission end/);
});

test("failed tournament appears as a failure, not a silent pass", async () => {
  const dir = await mkdtemp(join(tmpdir(), "report-test2-"));
  const logPath = join(dir, "run.jsonl");
  const log = new RunLog(logPath, "report-test2");
  await log.append("mission.tournament", { status: "blocked", winner: null, decisions: ["c1:blocked"] });
  const report = await morningReportFromRunLog(logPath, { budgetTokensUsed: 0, budgetUsdUsed: 0 });
  assert.match(report, /no winner/);
});

test("declined proposals parse through the production parser", async () => {
  const evo = createBrokeredEvolution({
    broker: null as never,
    provider: { id: "fake" } as never,
    cwd: ".",
    directModel: "nvidia/nemotron-3.5-super-vl-120b-a12b",
    runAgent: async () => JSON.stringify({ decline: true, reason: "nothing worth changing" }),
  });
  const proposal = await evo.propose("simplicity", "ctx");
  assert.equal(proposal.declined, true);
  assert.equal(proposal.declineReason, "nothing worth changing");
  assert.deepEqual(proposal.changes, []);
});

test("broker hard-stop errors are not retried inside propose", async () => {
  let calls = 0;
  const evo = createBrokeredEvolution({
    broker: null as never,
    provider: { id: "fake" } as never,
    cwd: ".",
    directModel: "nvidia/nemotron-3.5-super-vl-120b-a12b",
    runAgent: async () => { calls += 1; throw new Error("broker hard stop: budget exhausted"); },
  });
  await assert.rejects(() => evo.propose("architect", "ctx src/b.ts"), /hard stop/);
  assert.equal(calls, 1);
});

test("production wiring constructs without network and exposes the three stages", async () => {
  const { echoModel } = await import("@future-agi/omega-core");
  const evo = createBrokeredEvolution({
    broker: { run: async () => { throw new Error("no calls expected"); } } as never,
    provider: echoModel("echo"),
    cwd: process.cwd(),
    directModel: "nvidia/nemotron-3.5-super-vl-120b-a12b",
  });
  assert.equal(typeof evo.propose, "function");
  assert.equal(typeof evo.critique, "function");
  assert.equal(typeof evo.synthesize, "function");
});

test("stall repair re-sends the full mission context instead of a context-free prompt", async () => {
  const prompts: string[] = [];
  const evo = createBrokeredEvolution({
    broker: null as never,
    provider: { id: "fake" } as never,
    cwd: ".",
    directModel: "nvidia/nemotron-3.5-super-vl-120b-a12b",
    runAgent: async (_role: string, input: string) => {
      prompts.push(input);
      if (prompts.length === 1) throw new Error("Model stream stalled: no first byte within 60 s");
      return JSON.stringify({ summary: "ok", changes: [{ path: "src/b.ts", description: "d" }], risks: [], evidenceRefs: ["src/b.ts"] });
    },
  });
  const proposal = await evo.propose("architect", "MISSION MARKER src/b.ts");
  assert.equal(proposal.summary, "ok");
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /MISSION MARKER src\/b\.ts/, "repair prompt must carry the original mission context");
});
