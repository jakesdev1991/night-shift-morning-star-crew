import { test } from "node:test";
import assert from "node:assert/strict";
import { runOmegaEvolution, OMEGA_ROLES, type EvolutionRoundsDeps } from "../src/lab/evolution-rounds.ts";
import type { CandidateEvaluation } from "../src/lab/tournament.ts";

const passingEval: CandidateEvaluation = {
  gates: [
    { name: "tests", state: "pass", evidence: "tests green" },
    { name: "sonar", state: "pass", evidence: "sonar OK" },
    { name: "review", state: "pass", evidence: "review clean" },
  ],
  changedPaths: ["src/a.ts"],
  scores: { maintainability: 0.8, simplicity: 0.9, impact: 0.7 },
};

function makeDeps(overrides: Partial<EvolutionRoundsDeps> = {}): EvolutionRoundsDeps {
  return {
    mission: { kind: "evolution", goal: "improve checkpoint recovery", baseCommit: "abc123" },
    context: "src/persistence/checkpoints.ts: ...",
    onEvent: async () => {},
    propose: async (role) => ({
      summary: `${role} proposal`,
      changes: [{ path: "src/a.ts", description: `${role} change` }],
      risks: ["some risk"],
      evidenceRefs: ["src/a.ts"],
    }),
    critique: async () => ({
      weaknesses: ["thin on rollback"],
      missingConsiderations: ["no metering note"],
      citations: ["src/lab/evolution-rounds.ts"],
      verdict: "challenge",
    }),
    synthesize: async (proposals) => ({
      variants: [
        { kind: "standalone", description: "architect alone", parentProposalIds: ["proposal-architect"], retained: ["a"], discarded: [], combined: [], rationale: "cleanest single design" },
        { kind: "synthesized", description: "combined", parentProposalIds: proposals.map((p) => p.id), retained: ["a", "b"], discarded: ["c"], combined: ["a+b"], rationale: "combines strengths" },
        { kind: "minimal-risk", description: "smallest", parentProposalIds: ["proposal-simplicity"], retained: ["a"], discarded: ["b"], combined: [], rationale: "least blast radius" },
        { kind: "high-impact", description: "highest impact", parentProposalIds: ["proposal-performance"], retained: ["a"], discarded: [], combined: ["a+b"], rationale: "largest measured upside" },
      ],
      originals: proposals,
    }),
    evaluate: async () => passingEval,
    ...overrides,
  };
}

test("full round flow: 5 proposals, 20 critiques, synthesis preserved, tournament selects", async () => {
  const result = await runOmegaEvolution(makeDeps());
  assert.equal(result.proposals.length, OMEGA_ROLES.length);
  assert.equal(result.critiques.length, OMEGA_ROLES.length * (OMEGA_ROLES.length - 1));
  assert.equal(result.synthesis.originals.length, OMEGA_ROLES.length);
  assert.equal(result.synthesis.variants.length, 4);
  assert.equal(result.tournament.status, "selected");
  assert.ok(result.tournament.winnerId, "a gate-passing candidate must win");
});

test("critiques without citations are rejected", async () => {
  const deps = makeDeps({
    critique: async () => ({
      weaknesses: ["unspecified vibes"],
      missingConsiderations: [],
      citations: [],
      verdict: "reject",
    }),
  });
  await assert.rejects(() => runOmegaEvolution(deps), /without citations/);
});

test("bare-symbol citations are dropped, not fatal, when file citations back the claims", async () => {
  const events: Array<{ type: string; data: Record<string, unknown> }> = [];
  const deps = makeDeps({
    critique: async () => ({
      weaknesses: ["thin on rollback"],
      missingConsiderations: [],
      citations: ["src/lab/evolution-rounds.ts", "appendNow", "RunLog.append"],
      verdict: "challenge",
    }),
    onEvent: (type, data) => { events.push({ type, data }); },
  });
  const result = await runOmegaEvolution(deps);
  assert.equal(result.critiques.length, 20);
  for (const c of result.critiques) assert.deepEqual(c.citations, ["src/lab/evolution-rounds.ts"]);
  assert.equal(events.filter((e) => e.type === "evolution.citation_dropped").length, 20);
});

test("critiques with only bare-symbol citations are rejected", async () => {
  const deps = makeDeps({
    critique: async () => ({
      weaknesses: ["thin on rollback"],
      missingConsiderations: [],
      citations: ["appendNow", "verifyRunLog"],
      verdict: "reject",
    }),
  });
  await assert.rejects(() => runOmegaEvolution(deps), /without citations \(no verifiable file\/test citation/);
});

test("tournament gates decide, not the models: all-failing evaluation yields no winner", async () => {
  const deps = makeDeps({
    evaluate: async () => ({
      ...passingEval,
      gates: [
        { name: "tests", state: "fail", evidence: "tests red" },
        { name: "sonar", state: "pass", evidence: "sonar OK" },
        { name: "review", state: "pass", evidence: "review clean" },
      ],
    }),
  });
  const result = await runOmegaEvolution(deps);
  assert.equal(result.tournament.winnerId, null);
  assert.equal(result.tournament.status, "blocked");
});

test("synthesis must preserve all original proposals", async () => {
  const deps = makeDeps({
    synthesize: async () => ({
      variants: [
        { kind: "standalone", description: "x", parentProposalIds: ["proposal-architect"], retained: [], discarded: [], combined: [], rationale: "r" },
      ],
      originals: [],
    }),
  });
  await assert.rejects(() => runOmegaEvolution(deps), /verbatim/);
});

test("synthesis with unknown parent id is rejected", async () => {
  const deps = makeDeps({
    synthesize: async (proposals) => ({
      variants: [
        { kind: "standalone", description: "x", parentProposalIds: ["proposal-nope"], retained: [], discarded: [], combined: [], rationale: "r" },
        { kind: "synthesized", description: "x", parentProposalIds: ["proposal-architect"], retained: [], discarded: [], combined: [], rationale: "r" },
        { kind: "minimal-risk", description: "x", parentProposalIds: ["proposal-simplicity"], retained: [], discarded: [], combined: [], rationale: "r" },
        { kind: "high-impact", description: "x", parentProposalIds: ["proposal-performance"], retained: [], discarded: [], combined: [], rationale: "r" },
      ],
      originals: proposals,
    }),
  });
  await assert.rejects(() => runOmegaEvolution(deps), /unknown proposal/);
});

test("synthesis with non-verbatim originals is rejected", async () => {
  const deps = makeDeps({
    synthesize: async (proposals) => ({
      variants: [
        { kind: "synthesized", description: "x", parentProposalIds: ["proposal-architect"], retained: [], discarded: [], combined: [], rationale: "r" },
      ],
      originals: [...proposals].reverse(),
    }),
  });
  await assert.rejects(() => runOmegaEvolution(deps), /verbatim/);
});


test("fabricated, traversal, and out-of-range file citations are rejected", async () => {
  const deps = makeDeps({
    critique: async () => ({
      weaknesses: ["unverified claim"],
      missingConsiderations: [],
      citations: ["src/does-not-exist.ts", "../package.json", "src/lab/evolution-rounds.ts#L999999"],
      verdict: "challenge",
    }),
  });
  await assert.rejects(() => runOmegaEvolution(deps), /without citations/);
});

test("peer review enforces a per-proposal quorum", async () => {
  const deps = makeDeps({
    critique: async (critic) => {
      if (critic === "adversarial" || critic === "reliability") throw new Error("critic unavailable");
      return { weaknesses: ["claim"], missingConsiderations: [], citations: ["src/lab/evolution-rounds.ts"], verdict: "challenge" };
    },
  });
  await assert.rejects(() => runOmegaEvolution(deps), /received only 2\/4 successful critiques/);
});

test("mandatory audit sink failure aborts the mission", async () => {
  const deps = makeDeps({
    onEvent: async (type) => { if (type === "evolution.proposal") throw new Error("audit disk unavailable"); },
  });
  await assert.rejects(() => runOmegaEvolution(deps), /audit disk unavailable/);
});

test("synthesis must provide all four distinct strategy variants", async () => {
  const deps = makeDeps({
    synthesize: async (proposals) => ({
      variants: [
        { kind: "standalone", description: "x", parentProposalIds: ["proposal-architect"], retained: [], discarded: [], combined: [], rationale: "r" },
      ],
      originals: proposals,
    }),
  });
  await assert.rejects(() => runOmegaEvolution(deps), /exactly one of each required variant/);
});


test("evolution refuses to run without an audit event sink", async () => {
  const deps = makeDeps({ onEvent: undefined });
  await assert.rejects(() => runOmegaEvolution(deps), /mandatory audit event sink is required/);
});
