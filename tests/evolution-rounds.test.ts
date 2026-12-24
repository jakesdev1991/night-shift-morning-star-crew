import { test } from "node:test";
import assert from "node:assert/strict";
import { runOmegaEvolution, OMEGA_ROLES, type EvolutionRoundsDeps } from "../src/lab/evolution-rounds.ts";
import type { CandidateEvaluation } from "../src/lab/tournament.ts";
import { fileURLToPath } from "node:url";
import { symlink } from "node:fs/promises";
import { join } from "node:path";
import { repoFixture, fourVariants } from "./fixtures.ts";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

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
    repoRoot: REPO_ROOT,
    onEvent: async () => {},
    propose: async (role) => ({
      summary: `${role} proposal`,
      changes: [{ path: "src/a.ts", description: `${role} change` }],
      risks: ["some risk"],
      evidenceRefs: ["src/lab/evolution-rounds.ts"],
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
    critique: async () => { throw new Error("critic unavailable"); },
  });
  await assert.rejects(() => runOmegaEvolution(deps), /peer review rejected all proposals: .*received only 0\/4 successful critiques/);
});

test("quorum drop-and-continue: one proposal losing two critics drops, survivors synthesize", async () => {
  const events: Array<{ type: string; data: Record<string, unknown> }> = [];
  let synthesisParents: string[] = [];
  const base = makeDeps();
  const deps = makeDeps({
    critique: async (critic, proposal) => {
      if (proposal.role === "reliability" && (critic === "architect" || critic === "adversarial")) {
        throw new Error("critic timeout");
      }
      return { weaknesses: ["claim"], missingConsiderations: [], citations: ["src/lab/evolution-rounds.ts"], verdict: "challenge" };
    },
    synthesize: async (proposals, critiques, context, summary) => {
      synthesisParents = proposals.map((p) => p.id);
      return base.synthesize(proposals, critiques, context, summary);
    },
    onEvent: (type, data) => { events.push({ type, data }); },
  });
  const result = await runOmegaEvolution(deps);
  assert.equal(result.activeProposals.length, 4);
  assert.ok(!result.activeProposals.some((p) => p.id === "proposal-reliability"));
  assert.equal(result.critiques.length, 16);
  assert.ok(result.critiques.every((c) => c.proposalId !== "proposal-reliability"));
  assert.deepEqual(synthesisParents, result.activeProposals.map((p) => p.id));
  assert.deepEqual(result.synthesis.originals.map((p) => p.id), synthesisParents);
  const dropped = events.filter((e) => e.type === "evolution.proposal_quorum_failed");
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].data.proposalId, "proposal-reliability");
  assert.match(String(dropped[0].data.reason), /received only 2\/4 successful critiques \(minimum 3\)/);
  assert.equal(result.tournament.status, "selected");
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

test("evolution refuses to run without an explicit repository root", async () => {
  const deps = makeDeps({ repoRoot: "" });
  await assert.rejects(() => runOmegaEvolution(deps), /repoRoot is required/);
});

test("proposal evidence refs must resolve to repository files", async () => {
  let calls = 0;
  const deps = makeDeps({
    propose: async (role) => {
      calls += 1;
      return {
        summary: `${role} proposal`,
        changes: [{ path: "src/a.ts", description: "change" }],
        risks: [],
        evidenceRefs: ["src/invented-file.ts", "makeDeps"],
      };
    },
  });
  await assert.rejects(() => runOmegaEvolution(deps), /insufficient proposals.*without verifiable evidence refs/s);
  assert.equal(calls, 10, "each of five roles is retried once on invalid evidence");
});

test("bare-symbol proposal evidence refs are dropped and logged when a file ref backs them", async () => {
  const events: Array<{ type: string; data: Record<string, unknown> }> = [];
  const deps = makeDeps({
    propose: async (role) => ({
      summary: `${role} proposal`,
      changes: [{ path: "src/a.ts", description: `${role} change` }],
      risks: [],
      evidenceRefs: ["src/lab/evolution-rounds.ts", "makeDeps", "runOmegaEvolution"],
    }),
    onEvent: (type, data) => { events.push({ type, data }); },
  });
  const result = await runOmegaEvolution(deps);
  assert.equal(result.proposals.length, OMEGA_ROLES.length);
  for (const proposal of result.proposals) assert.deepEqual(proposal.evidenceRefs, ["src/lab/evolution-rounds.ts"]);
  assert.equal(events.filter((e) => e.type === "evolution.evidence_dropped").length, OMEGA_ROLES.length);
});

test("line-range citations are validated against the file length", async () => {
  const deps = makeDeps({
    critique: async () => ({
      weaknesses: ["thin on rollback"],
      missingConsiderations: [],
      citations: ["src/lab/evolution-rounds.ts#L1-L3"],
      verdict: "challenge",
    }),
  });
  const result = await runOmegaEvolution(deps);
  assert.equal(result.critiques.length, 20);
  const inverted = makeDeps({
    critique: async () => ({
      weaknesses: ["thin on rollback"],
      missingConsiderations: [],
      citations: ["src/lab/evolution-rounds.ts#L5-L2"],
      verdict: "challenge",
    }),
  });
  await assert.rejects(() => runOmegaEvolution(inverted), /without citations/);
});

test("symlink citations cannot escape the repository root", async () => {
  const outside = await repoFixture({ "escape.ts": "export const escape = 1;\n" });
  const inside = await repoFixture({ "src/real.ts": "export const real = 1;\n" });
  await symlink(join(outside, "escape.ts"), join(inside, "src", "escape.ts"));
  const deps = makeDeps({
    repoRoot: inside,
    propose: async (role) => ({
      summary: `${role} proposal`,
      changes: [{ path: "src/real.ts", description: "change" }],
      risks: [],
      evidenceRefs: ["src/real.ts"],
    }),
    critique: async () => ({
      weaknesses: ["claim"],
      missingConsiderations: [],
      citations: ["src/escape.ts", "src/real.ts"],
      verdict: "challenge",
    }),
  });
  const result = await runOmegaEvolution(deps);
  for (const critique of result.critiques) assert.deepEqual(critique.citations, ["src/real.ts"]);
});

test("peer review quorum is configurable and bounds-checked", async () => {
  const deps = makeDeps({
    critique: async (critic) => {
      if (critic === "adversarial") throw new Error("critic unavailable");
      return { weaknesses: ["claim"], missingConsiderations: [], citations: ["src/lab/evolution-rounds.ts"], verdict: "challenge" };
    },
    minCritiquesPerProposal: 4,
    synthesize: async (proposals) => ({
      variants: [
        { kind: "standalone", description: "x", parentProposalIds: proposals.map((p) => p.id), retained: [], discarded: [], combined: [], rationale: "r" },
        { kind: "synthesized", description: "x", parentProposalIds: proposals.map((p) => p.id), retained: [], discarded: [], combined: [], rationale: "r" },
        { kind: "minimal-risk", description: "x", parentProposalIds: proposals.map((p) => p.id), retained: [], discarded: [], combined: [], rationale: "r" },
        { kind: "high-impact", description: "x", parentProposalIds: proposals.map((p) => p.id), retained: [], discarded: [], combined: [], rationale: "r" },
      ],
      originals: proposals,
    }),
  });
  const strict = await runOmegaEvolution(deps);
  assert.deepEqual(strict.activeProposals.map((p) => p.id), ["proposal-adversarial"]);
  await assert.rejects(() => runOmegaEvolution(makeDeps({ minCritiquesPerProposal: 0 })), /must be an integer in \[1, 4\]/);
  await assert.rejects(() => runOmegaEvolution(makeDeps({ minCritiquesPerProposal: 5 })), /must be an integer in \[1, 4\]/);
});

test("critiques are never self-reviews and never duplicate a critic", async () => {
  const result = await runOmegaEvolution(makeDeps());
  const seen = new Set<string>();
  for (const critique of result.critiques) {
    const proposal = result.proposals.find((p) => p.id === critique.proposalId)!;
    assert.notEqual(critique.criticRole, proposal.role, "a role must not review its own proposal");
    const key = `${critique.proposalId}:${critique.criticRole}`;
    assert.ok(!seen.has(key), `duplicate critique ${key}`);
    seen.add(key);
  }
  assert.equal(seen.size, OMEGA_ROLES.length * (OMEGA_ROLES.length - 1));
});

test("declined proposals never become synthesis parents or candidates", async () => {
  const deps = makeDeps({
    propose: async (role) => {
      if (role === "performance" || role === "adversarial") {
        return { summary: "nothing", changes: [], risks: [], evidenceRefs: [], declined: true, declineReason: "no win" };
      }
      return { summary: `${role} proposal`, changes: [{ path: "src/a.ts", description: "c" }], risks: [], evidenceRefs: ["src/lab/evolution-rounds.ts"] };
    },
    synthesize: async (proposals) => ({ variants: fourVariants(proposals), originals: proposals }),
  });
  const result = await runOmegaEvolution(deps);
  const activeIds = new Set(result.activeProposals.map((p) => p.id));
  for (const id of ["proposal-performance", "proposal-adversarial"]) assert.ok(!activeIds.has(id));
  for (const critique of result.critiques) assert.ok(activeIds.has(critique.proposalId));
  for (const variant of result.synthesis.variants) {
    for (const parent of variant.parentProposalIds) assert.ok(activeIds.has(parent));
  }
});
