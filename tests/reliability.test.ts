import { test } from "node:test";
import assert from "node:assert/strict";
import { runOmegaEvolution } from "../src/lab/evolution-rounds.ts";
import { runEvolutionMission } from "../src/lab/mission.ts";
import { SafetyBroker } from "../src/safety/broker.ts";
import type { CandidateEvaluation } from "../src/lab/tournament.ts";

const passingEval: CandidateEvaluation = {
  gates: [
    { name: "tests", state: "pass", evidence: "ok" },
    { name: "sonar", state: "pass", evidence: "ok" },
    { name: "review", state: "pass", evidence: "ok" },
  ],
  changedPaths: ["src/b.ts"],
  scores: { maintainability: 0.8, simplicity: 0.8, impact: 0.8 },
};

const baseDeps = (overrides: Record<string, unknown> = {}) => ({
  mission: { kind: "evolution" as const, goal: "improve reliability", baseCommit: "abc123" },
  context: "ctx",
  propose: async (role: string) => ({
    summary: `${role} proposal`,
    changes: [{ path: "src/b.ts", description: "change" }],
    risks: [],
    evidenceRefs: ["src/b.ts"],
  }),
  critique: async () => ({
    weaknesses: ["w"], missingConsiderations: [], citations: ["src/b.ts"], verdict: "challenge" as const,
  }),
  synthesize: async (proposals: Array<{ id: string }>) => ({
    variants: [
      { kind: "synthesized" as const, description: "combo", parentProposalIds: [proposals[0].id], retained: [], discarded: [], combined: [], rationale: "r" },
    ],
    originals: proposals as never,
  }),
  evaluate: async () => passingEval,
  ...overrides,
});

test("one failing role does not kill the mission; failure is recorded", async () => {
  const events: Array<{ type: string }> = [];
  const deps = baseDeps({
    propose: async (role: string) => {
      if (role === "performance") throw new Error("empty changes array");
      return {
        summary: `${role} proposal`,
        changes: [{ path: "src/b.ts", description: "change" }],
        risks: [],
        evidenceRefs: ["src/b.ts"],
      };
    },
    onEvent: (type: string) => { events.push({ type }); },
  });
  const result = await runOmegaEvolution(deps as never);
  assert.equal(result.proposals.length, 4);
  assert.ok(events.some((e) => e.type === "evolution.proposal_failed"));
  assert.ok(!result.proposals.some((p) => p.role === "performance"));
});

test("fewer than two surviving roles aborts before critiques", async () => {
  let critiqueCalls = 0;
  const deps = baseDeps({
    propose: async (role: string) => {
      if (role === "architect") {
        return { summary: "s", changes: [{ path: "src/b.ts", description: "d" }], risks: [], evidenceRefs: ["src/b.ts"] };
      }
      throw new Error("provider down");
    },
    critique: async () => { critiqueCalls += 1; throw new Error("unreached"); },
  });
  await assert.rejects(() => runOmegaEvolution(deps as never), /insufficient proposals/);
  assert.equal(critiqueCalls, 0);
});

test("a flaky role is retried once and can recover", async () => {
  let calls = 0;
  const events: string[] = [];
  const deps = baseDeps({
    propose: async (role: string) => {
      if (role === "simplicity") {
        calls += 1;
        if (calls === 1) throw new Error("transient 500");
      }
      return { summary: "s", changes: [{ path: "src/b.ts", description: "d" }], risks: [], evidenceRefs: ["src/b.ts"] };
    },
    onEvent: (type: string) => { events.push(type); },
  });
  const result = await runOmegaEvolution(deps as never);
  assert.equal(result.proposals.length, 5);
  assert.ok(events.includes("evolution.proposal_retry"));
  assert.ok(events.includes("evolution.proposal_retry_succeeded"));
});

test("a failing critic is tolerated and logged", async () => {
  const events: string[] = [];
  const deps = baseDeps({
    critique: async (critic: string) => {
      if (critic === "adversarial") throw new Error("critic exploded");
      return { weaknesses: ["w"], missingConsiderations: [], citations: ["src/b.ts"], verdict: "challenge" as const };
    },
    onEvent: (type: string) => { events.push(type); },
  });
  const result = await runOmegaEvolution(deps as never);
  assert.ok(events.includes("evolution.critique_failed"));
  assert.ok(result.critiques.length > 0);
});

test("broker drain waits for in-flight reservations and reports them", async () => {
  const broker = new SafetyBroker({ maxTokens: 10_000, maxUsd: 1, maxRpm: 100 });
  let release: (() => void) | null = null;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const pending = broker.run({ tokens: 10, usd: 0.001 }, async () => {
    await gate;
    return { result: "ok", actualTokens: 10, actualUsd: 0.001 };
  });
  await new Promise((r) => setTimeout(r, 20)); // let the reservation land before draining
  const early = await broker.drain(50);
  assert.equal(early.drained, false);
  assert.ok(early.openReservations >= 1);
  release!();
  await pending;
  const settled = await broker.drain(1000);
  assert.deepEqual(settled, { drained: true, openReservations: 0 });
});

test("mission calls settle on success and on failure", async () => {
  let settleCalls = 0;
  const settle = async () => { settleCalls += 1; return { drained: true, openReservations: 0 }; };
  await runEvolutionMission({
    mission: { kind: "evolution", goal: "x", baseCommit: "abc" },
    memory: { recall: async () => [] },
    plan: async () => [{ id: "c1", description: "d", changedPaths: ["src/b.ts"] }],
    evaluate: async () => passingEval,
    maxCandidates: 1,
    settle,
  });
  assert.equal(settleCalls, 1);
  await assert.rejects(runEvolutionMission({
    mission: { kind: "evolution", goal: "x", baseCommit: "abc" },
    memory: { recall: async () => [] },
    plan: async () => { throw new Error("planner exploded"); },
    evaluate: async () => passingEval,
    maxCandidates: 1,
    settle,
  }));
  assert.equal(settleCalls, 2);
});
