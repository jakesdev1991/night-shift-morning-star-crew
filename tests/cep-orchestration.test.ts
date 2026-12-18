import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_WEIGHTS, defaultConfig } from "../src/evolution/protocol.ts";
import type {
  Candidate,
  EvolutionConfig,
  ExchangeProposal,
  GateResult,
  RubricScores,
  SynthesisPlan,
} from "../src/evolution/protocol.ts";
import { FeatureRegistry } from "../src/evolution/lineage.ts";
import type { FeatureInput } from "../src/evolution/lineage.ts";
import { Population, selectWinner } from "../src/evolution/population.ts";
import {
  generateProposals,
  heuristicGenerateProposals,
  summarizeExchange,
} from "../src/evolution/exchange.ts";
import { buildSynthesisPlan, validateSynthesisPlan } from "../src/evolution/synthesis.ts";
import { BudgetExhaustedError, RoundBudget } from "../src/evolution/budget.ts";
import { restoreState, serializeState } from "../src/evolution/state.ts";
import type { EvolutionState } from "../src/evolution/state.ts";
import { CepDirector } from "../src/evolution/director.ts";

const fixedNow = (): string => "2026-12-18T00:00:00.000Z";

const candidate = (id: string, overrides: Partial<Candidate> = {}): Candidate => ({
  id,
  generation: 0,
  parentIds: [],
  status: "active",
  featureIds: [],
  createdAt: fixedNow(),
  ...overrides,
});

const rubricScores = (base: number, overrides: Partial<RubricScores> = {}): RubricScores => ({
  correctness: 10,
  security: 10,
  reliability: base,
  performance: base,
  maintainability: base,
  simplicity: base,
  novelty: base,
  evidence: base,
  ...overrides,
});

const passGates = (): GateResult[] => [
  { name: "correctness", passed: true },
  { name: "security", passed: true },
];

const failCorrectness = (): GateResult[] => [
  { name: "correctness", passed: false },
  { name: "security", passed: true },
];

const registerFeature = (
  registry: FeatureRegistry,
  name: string,
  overrides: Partial<FeatureInput> = {},
) =>
  registry.register({
    name,
    originCandidateId: "genesis",
    originGeneration: 0,
    verification: "unverified",
    ...overrides,
  });

test("Population rejects duplicate ids, eliminates, marks winners, and selectWinner excludes gate failures", () => {
  const population = new Population();
  const a = candidate("a");
  const b = candidate("b");
  population.add(a);
  population.add(b);
  assert.throws(() => population.add(candidate("a")), /duplicate candidate id/);
  assert.throws(() => population.add(candidate("")), /non-empty string/);

  population.eliminate("b", "lost a gate");
  assert.equal(population.get("b")?.status, "eliminated");
  assert.equal(population.get("b")?.eliminationReason, "lost a gate");
  assert.deepEqual(population.active().map((item) => item.id), ["a"]);
  assert.throws(() => population.eliminate("missing", "nope"), /unknown candidate/);
  assert.throws(() => population.markWinner("missing"), /unknown candidate/);

  population.markWinner("a");
  assert.equal(population.get("a")?.status, "winner");
  assert.deepEqual(population.active(), []);

  const unsafe = candidate("unsafe");
  const safe = candidate("safe");
  const scoresMap = {
    unsafe: rubricScores(10),
    safe: rubricScores(5),
  };
  const gatesMap = { unsafe: failCorrectness(), safe: passGates() };
  const winner = selectWinner([unsafe, safe], scoresMap, gatesMap);
  assert.equal(winner?.id, "safe");

  const none = selectWinner([unsafe], { unsafe: scoresMap.unsafe }, { unsafe: failCorrectness() });
  assert.equal(none, null);
});

test("generateProposals is deterministic, bounded, emits adopt/adapt/reject, and summarizes", async () => {
  const registry = new FeatureRegistry();
  const f1 = registerFeature(registry, "one");
  const f2 = registerFeature(registry, "two");
  const f3 = registerFeature(registry, "three");
  const rejected = registerFeature(registry, "bad", { verification: "rejected" });

  const a = candidate("cand-a", { featureIds: [f1.id, f2.id, rejected.id] });
  const b = candidate("cand-b", { featureIds: [f3.id] });
  const features = (id: string) => registry.get(id);

  const first = generateProposals({
    generation: 1,
    candidates: [b, a],
    features,
    scores: { "cand-a": 9, "cand-b": 4 },
  });
  const second = generateProposals({
    generation: 1,
    candidates: [a, b],
    features,
    scores: { "cand-a": 9, "cand-b": 4 },
  });
  assert.deepEqual(first, second);

  const adapt = first.find((proposal) => proposal.operation === "adapt");
  assert.ok(adapt);
  assert.deepEqual(adapt.targetFeatureIds, [f1.id, f2.id]);
  assert.match(adapt.rationale, /gap 5 > 3/);
  assert.equal(adapt.fromCandidateId, "cand-a");
  assert.equal(adapt.toCandidateId, "cand-b");

  const reject = first.find((proposal) => proposal.operation === "reject");
  assert.ok(reject);
  assert.deepEqual(reject.targetFeatureIds, [rejected.id]);
  assert.match(reject.rationale, /rejected/);
  assert.deepEqual(summarizeExchange(first), {
    adopt: 0,
    adapt: 1,
    combine: 0,
    reject: 1,
    innovate: 0,
  });

  const bounded = generateProposals({
    generation: 1,
    candidates: [a, b],
    features,
    scores: { "cand-a": 9, "cand-b": 4 },
    maxPerPair: 1,
  });
  const boundedAdapt = bounded.find((proposal) => proposal.operation === "adapt");
  assert.deepEqual(boundedAdapt?.targetFeatureIds, [f1.id]);

  const adoptProposals = generateProposals({
    generation: 2,
    candidates: [a, b],
    features,
    scores: { "cand-a": 6, "cand-b": 5 },
  });
  assert.ok(adoptProposals.some((proposal) => proposal.operation === "adopt"));
  assert.equal((await heuristicGenerateProposals.propose({
    generation: 2,
    candidates: [a, b],
    features,
    scores: { "cand-a": 6, "cand-b": 5 },
  })).length, adoptProposals.length);

  const manual: ExchangeProposal[] = [
    {
      id: "x-combine",
      fromCandidateId: "cand-a",
      toCandidateId: "cand-b",
      operation: "combine",
      targetFeatureIds: [f1.id],
      rationale: "combine",
      generation: 2,
    },
    {
      id: "x-innovate",
      fromCandidateId: "cand-a",
      toCandidateId: "cand-b",
      operation: "innovate",
      targetFeatureIds: [],
      rationale: "innovate",
      generation: 2,
    },
  ];
  assert.deepEqual(summarizeExchange([...first, ...manual]), {
    adopt: 0,
    adapt: 1,
    combine: 1,
    reject: 1,
    innovate: 1,
  });
});

test("buildSynthesisPlan validates parents, features, and rejects; validateSynthesisPlan reports errors", () => {
  const registry = new FeatureRegistry();
  const f1 = registerFeature(registry, "one");
  const f2 = registerFeature(registry, "two");
  const rejected = registerFeature(registry, "bad", { verification: "rejected" });

  const p1 = candidate("cand-1", { featureIds: [f1.id, rejected.id] });
  const p2 = candidate("cand-2", { featureIds: [f2.id] });
  const proposal = (
    operation: ExchangeProposal["operation"],
    targetFeatureIds: string[],
    from = p1.id,
    to = p2.id,
  ): ExchangeProposal => ({
    id: `p-${operation}-${targetFeatureIds.join("-")}-${from}-${to}`,
    fromCandidateId: from,
    toCandidateId: to,
    operation,
    targetFeatureIds,
    rationale: "test",
    generation: 3,
  });

  const plan = buildSynthesisPlan({
    generation: 3,
    parents: [p2, p1],
    proposals: [
      proposal("adopt", [f1.id, rejected.id]),
      proposal("adopt", [f1.id]),
      proposal("reject", [f2.id]),
    ],
    registry,
    rubricHash: "rubric-abc",
    newFeatureNames: ["fresh", "fresh"],
  });

  assert.equal(plan.pinnedRubricHash, "rubric-abc");
  assert.deepEqual(plan.parentCandidateIds, ["cand-1", "cand-2"]);
  assert.deepEqual(plan.adoptedFeatureIds, [f1.id]);
  assert.deepEqual(plan.rejectedFeatureIds, [rejected.id, f2.id]);
  assert.deepEqual(plan.newFeatureNames, ["fresh"]);
  assert.deepEqual(validateSynthesisPlan(plan, registry), []);

  assert.throws(
    () => buildSynthesisPlan({
      generation: 3,
      parents: [p1, p2],
      proposals: [proposal("adopt", ["feat-999"])],
      registry,
      rubricHash: "rubric-abc",
    }),
    /unknown feature/,
  );
  assert.throws(
    () => buildSynthesisPlan({
      generation: 3,
      parents: [p1, p2],
      proposals: [proposal("adopt", [f1.id], "ghost", p2.id)],
      registry,
      rubricHash: "rubric-abc",
    }),
    /unknown parent/,
  );
  assert.throws(
    () => buildSynthesisPlan({
      generation: 3,
      parents: [],
      proposals: [],
      registry,
      rubricHash: "rubric-abc",
    }),
    /empty parent set/,
  );
  assert.throws(
    () => buildSynthesisPlan({
      generation: 3,
      parents: [p1, p1],
      proposals: [],
      registry,
      rubricHash: "rubric-abc",
    }),
    /duplicate parent/,
  );
  assert.throws(
    () => buildSynthesisPlan({
      generation: 3,
      parents: [p1, candidate("cand-2", { status: "eliminated", featureIds: [f2.id] })],
      proposals: [],
      registry,
      rubricHash: "rubric-abc",
    }),
    /not active/,
  );

  const corruptions: Array<[SynthesisPlan, RegExp]> = [
    [{ ...plan, adoptedFeatureIds: ["feat-999"] }, /unknown feature/],
    [{ ...plan, adoptedFeatureIds: [f1.id, f1.id] }, /duplicate/],
    [{ ...plan, adoptedFeatureIds: [f1.id], rejectedFeatureIds: [f1.id] }, /both adopted and rejected/],
    [{ ...plan, parentCandidateIds: [] }, /empty parent set/],
    [{ ...plan, pinnedRubricHash: "" }, /pinnedRubricHash/],
    [{ ...plan, newFeatureNames: ["dup", "dup"] }, /duplicate new feature name/],
  ];
  for (const [corrupt, pattern] of corruptions) {
    const errors = validateSynthesisPlan(corrupt, registry);
    assert.ok(errors.some((message) => pattern.test(message)), `expected ${pattern} in ${errors.join("; ")}`);
  }
  assert.ok(validateSynthesisPlan(null as unknown as SynthesisPlan, registry).length > 0);
});

test("RoundBudget charges atomically, reports remaining, and throws BudgetExhaustedError", () => {
  const budget = new RoundBudget({ maxTokens: 100, maxUsd: 1 });
  assert.deepEqual(budget.remaining(), { tokens: 100, usd: 1 });
  assert.equal(budget.exhausted(), false);

  budget.charge(40, 0.4);
  assert.deepEqual(budget.remaining(), { tokens: 60, usd: 0.6 });
  assert.deepEqual(budget.spent(), { tokens: 40, usd: 0.4 });

  assert.throws(() => budget.charge(61, 0), BudgetExhaustedError);
  assert.equal(budget.spent().tokens, 40);
  assert.throws(
    () => budget.charge(1, 0.61),
    (error: unknown) =>
      error instanceof BudgetExhaustedError && /budget exhausted/.test((error as Error).message),
  );
  assert.deepEqual(budget.remaining(), { tokens: 60, usd: 0.6 });
  assert.equal(budget.exhausted(), false);

  budget.charge(60, 0.6);
  assert.deepEqual(budget.remaining(), { tokens: 0, usd: 0 });
  assert.equal(budget.exhausted(), true);

  assert.throws(() => budget.charge(-1, 0), /finite non-negative/);
  assert.throws(() => new RoundBudget({ maxTokens: -1, maxUsd: 1 }), /finite non-negative/);
  assert.equal(new RoundBudget({ maxTokens: 0, maxUsd: 0 }).exhausted(), true);
});

test("serializeState and restoreState round-trip and reject corrupt state", () => {
  const state: EvolutionState = {
    runId: "run-state",
    generation: 2,
    candidates: [
      candidate("a", { featureIds: ["feat-1"] }),
      candidate("b", { status: "eliminated", eliminationReason: "gate", featureIds: ["feat-2"] }),
      candidate("c", {
        generation: 1,
        parentIds: ["a", "b"],
        status: "winner",
        featureIds: ["feat-1", "feat-3"],
        isChallenger: true,
      }),
    ],
    history: [
      {
        round: 1,
        bestWeightedScore: 6.5,
        verifiedSurvivors: 2,
        unresolvedCriticalFailures: 0,
      },
    ],
    breakthroughUsed: true,
    eliminatedCount: 1,
  };

  const json = serializeState(state);
  assert.equal(typeof json, "string");
  const restored = restoreState(json);
  assert.deepEqual(restored, state);
  assert.equal(serializeState(restored), json);

  assert.throws(() => restoreState("{not json"), /invalid EvolutionState JSON/);
  assert.throws(() => restoreState("null"), /must be an object/);
  assert.throws(() => restoreState(JSON.stringify({ ...state, generation: -1 })), /generation/);
  assert.throws(
    () => restoreState(JSON.stringify({ ...state, candidates: [candidate("a"), candidate("a")] })),
    /duplicate candidate id/,
  );
  assert.throws(
    () => restoreState(JSON.stringify({ ...state, history: [{ ...state.history[0], bestWeightedScore: null }] })),
    /bestWeightedScore/,
  );
  assert.throws(() => restoreState(JSON.stringify({ ...state, breakthroughUsed: "yes" })), /breakthroughUsed/);
});

function combinedScenario(reverseGenesis = false) {
  const registry = new FeatureRegistry();
  const ids = ["cand-a", "cand-b", "cand-c", "cand-d"];
  const features = ids.map((id, index) =>
    registerFeature(registry, `feature-${index + 1}`, { originCandidateId: id }),
  );
  const genesis = ids.map((id, index) => candidate(id, { featureIds: [features[index].id] }));
  if (reverseGenesis) genesis.reverse();

  const byId = new Map(genesis.map((item) => [item.id, item]));
  const plans: SynthesisPlan[] = [];
  const evaluated: string[] = [];
  let materializeCount = 0;
  const config: EvolutionConfig = {
    ...defaultConfig(),
    maxRounds: 3,
    breakthroughAfterRound: 99,
    stagnationPatience: 2,
  };

  const director = new CepDirector({
    config,
    registry,
    now: fixedNow,
    runId: "combined-run",
    evaluate: async (current) => {
      evaluated.push(current.id);
      if (current.id.startsWith("combined-")) {
        return { gates: passGates(), scores: rubricScores(10) };
      }
      const base = current.id === "cand-a" ? 7 : current.id === "cand-b" ? 6 : current.id === "cand-c" ? 5 : 4;
      return { gates: passGates(), scores: rubricScores(base) };
    },
    materialize: async (plan) => {
      materializeCount += 1;
      plans.push(plan);
      const featureIds = new Set<string>();
      for (const parentId of plan.parentCandidateIds) {
        for (const featureId of byId.get(parentId)?.featureIds ?? []) featureIds.add(featureId);
      }
      for (const featureId of plan.adoptedFeatureIds) featureIds.add(featureId);
      const candidateId = `combined-${materializeCount}`;
      const childFeatureIds = [...featureIds].sort();
      byId.set(
        candidateId,
        candidate(candidateId, {
          generation: plan.generation,
          parentIds: plan.parentCandidateIds,
          featureIds: childFeatureIds,
        }),
      );
      return { candidateId, featureIds: childFeatureIds };
    },
  });
  director.addGenesisCandidates(genesis);
  return { director, registry, plans, evaluated };
}

test("combined child emerges after synthesis rounds and wins with a passing gate", async () => {
  const scenario = combinedScenario();
  const result = await scenario.director.run();

  assert.equal(result.decision.action, "terminate");
  assert.equal(result.blocked, false);
  assert.ok(result.winner);
  assert.match(result.winner.id, /^combined-/);
  assert.equal(result.winner.status, "winner");
  assert.equal(result.state.breakthroughUsed, false);
  assert.equal(result.state.eliminatedCount, 0);
  assert.equal(scenario.plans.length, 2);
  assert.equal(result.rounds.length, 3);

  const lastRound = result.rounds.at(-1);
  assert.ok(lastRound);
  assert.equal(lastRound.hardGatePass[result.winner.id], true);
  assert.ok((lastRound.weightedScore[result.winner.id] ?? 0) > 7);

  for (const round of result.rounds) {
    assert.deepEqual(round.candidateIds, [...round.candidateIds].sort());
  }
  assert.deepEqual(result.rounds[0].candidateIds, ["cand-a", "cand-b", "cand-c", "cand-d"]);
});

test("ranking and orchestration are deterministic across repeated runs and input order", async () => {
  const first = await combinedScenario(false).director.run();
  const second = await combinedScenario(true).director.run();
  assert.deepEqual(first, second);
  assert.equal(first.winner?.id, "combined-1");
});

test("elimination never drops the active pool below the floor", async () => {
  const registry = new FeatureRegistry();
  const f1 = registerFeature(registry, "one");
  const f2 = registerFeature(registry, "two");
  const f3 = registerFeature(registry, "three");
  const genesis = [
    candidate("cand-1", { featureIds: [f1.id] }),
    candidate("cand-2", { featureIds: [f2.id] }),
    candidate("cand-3", { featureIds: [f3.id] }),
  ];
  const config: EvolutionConfig = {
    ...defaultConfig(),
    maxRounds: 1,
    diversityFloor: 2,
    breakthroughAfterRound: 99,
    stagnationPatience: 2,
  };
  const director = new CepDirector({
    config,
    registry,
    now: fixedNow,
    runId: "floor-run",
    evaluate: async (current) => {
      if (current.id === "cand-1") return { gates: passGates(), scores: rubricScores(8) };
      return { gates: failCorrectness(), scores: rubricScores(current.id === "cand-2" ? 9 : 5) };
    },
    materialize: async (plan) => ({
      candidateId: `child-of-${plan.generation}`,
      featureIds: [...plan.adoptedFeatureIds],
    }),
  });
  director.addGenesisCandidates(genesis);
  const result = await director.run();

  const state = result.state;
  assert.equal(state.eliminatedCount, 1);
  const statuses = Object.fromEntries(state.candidates.map((item) => [item.id, item.status]));
  assert.equal(statuses["cand-3"], "eliminated");
  assert.equal(statuses["cand-2"], "active");
  assert.equal(result.winner?.id, "cand-1");
  const independentSurviving = state.candidates.filter(
    (item) => item.status !== "eliminated" && item.parentIds.length === 0,
  );
  assert.equal(independentSurviving.length, 2);
  assert.ok(independentSurviving.length >= config.diversityFloor);
});

test("diversity violation spawns one challenger and keeps challengers from elimination", async () => {
  const registry = new FeatureRegistry();
  const f1 = registerFeature(registry, "one");
  const f2 = registerFeature(registry, "two");
  const f3 = registerFeature(registry, "three");
  const genesis = [
    candidate("cand-1", { featureIds: [f1.id] }),
    candidate("cand-2", { featureIds: [f2.id] }),
    candidate("cand-derived", {
      generation: 1,
      parentIds: ["cand-1"],
      featureIds: [f3.id],
    }),
  ];
  const byId = new Map(genesis.map((item) => [item.id, item]));
  let counter = 0;
  const factoryCalls: number[] = [];
  const config: EvolutionConfig = {
    ...defaultConfig(),
    maxRounds: 2,
    diversityFloor: 3,
    breakthroughAfterRound: 99,
    stagnationPatience: 2,
  };

  const director = new CepDirector({
    config,
    registry,
    now: fixedNow,
    runId: "diversity-run",
    evaluate: async (current) => {
      if (current.id === "challenger-1") return { gates: failCorrectness(), scores: rubricScores(9) };
      if (current.id === "cand-1") return { gates: passGates(), scores: rubricScores(8) };
      if (current.id === "cand-2") return { gates: passGates(), scores: rubricScores(7) };
      if (current.id === "cand-derived") return { gates: passGates(), scores: rubricScores(5) };
      return { gates: passGates(), scores: rubricScores(6) };
    },
    materialize: async (plan) => {
      counter += 1;
      const featureIds = new Set<string>(plan.adoptedFeatureIds);
      for (const parentId of plan.parentCandidateIds) {
        for (const featureId of byId.get(parentId)?.featureIds ?? []) featureIds.add(featureId);
      }
      const candidateId = `child-${counter}`;
      const childFeatureIds = [...featureIds].sort();
      byId.set(candidateId, candidate(candidateId, { featureIds: childFeatureIds }));
      return { candidateId, featureIds: childFeatureIds };
    },
    challengerFactory: async (generation) => {
      factoryCalls.push(generation);
      const challenger = candidate("challenger-1", {
        generation,
        parentIds: ["cand-1"],
        isChallenger: true,
        featureIds: [],
      });
      byId.set(challenger.id, challenger);
      return challenger;
    },
  });
  director.addGenesisCandidates(genesis);
  const result = await director.run();

  assert.deepEqual(factoryCalls, [1]);
  assert.ok(result.rounds[1].candidateIds.includes("challenger-1"));
  const challengerState = result.state.candidates.find((item) => item.id === "challenger-1");
  assert.equal(challengerState?.status, "active");
  assert.equal(challengerState?.isChallenger, true);
  assert.equal(result.winner?.id, "cand-1");
  assert.equal(result.winner?.status, "winner");
});

test("diversity floor without a challenger factory terminates unenforceable", async () => {
  const registry = new FeatureRegistry();
  const f1 = registerFeature(registry, "one");
  const f2 = registerFeature(registry, "two");
  const genesis = [
    candidate("cand-1", { featureIds: [f1.id] }),
    candidate("cand-2", { featureIds: [f2.id] }),
  ];
  let materializeCalls = 0;
  const config: EvolutionConfig = {
    ...defaultConfig(),
    maxRounds: 5,
    diversityFloor: 3,
    breakthroughAfterRound: 99,
  };
  const director = new CepDirector({
    config,
    registry,
    now: fixedNow,
    runId: "diversity-blocked-run",
    evaluate: async (current) => ({
      gates: passGates(),
      scores: rubricScores(current.id === "cand-1" ? 8 : 6),
    }),
    materialize: async () => {
      materializeCalls += 1;
      return { candidateId: "unused", featureIds: [] };
    },
  });
  director.addGenesisCandidates(genesis);
  const result = await director.run();

  assert.equal(result.decision.action, "terminate");
  assert.equal(result.decision.reason, "diversity floor unenforceable");
  assert.equal(result.rounds.length, 1);
  assert.equal(materializeCalls, 0);
  assert.equal(result.winner?.id, "cand-1");
  assert.equal(result.blocked, false);
});

test("stagnation with identical scores terminates before maxRounds", async () => {
  const registry = new FeatureRegistry();
  const f1 = registerFeature(registry, "one");
  const f2 = registerFeature(registry, "two");
  const genesis = [
    candidate("cand-1", { featureIds: [f1.id] }),
    candidate("cand-2", { featureIds: [f2.id] }),
  ];
  const byId = new Map(genesis.map((item) => [item.id, item]));
  let counter = 0;
  const config: EvolutionConfig = {
    ...defaultConfig(),
    maxRounds: 10,
    stagnationPatience: 2,
    breakthroughAfterRound: 99,
  };
  const director = new CepDirector({
    config,
    registry,
    now: fixedNow,
    runId: "stagnation-run",
    evaluate: async () => ({ gates: passGates(), scores: rubricScores(6) }),
    materialize: async (plan) => {
      counter += 1;
      const featureIds = new Set<string>(plan.adoptedFeatureIds);
      for (const parentId of plan.parentCandidateIds) {
        for (const featureId of byId.get(parentId)?.featureIds ?? []) featureIds.add(featureId);
      }
      const candidateId = `child-${counter}`;
      const childFeatureIds = [...featureIds].sort();
      byId.set(candidateId, candidate(candidateId, { featureIds: childFeatureIds }));
      return { candidateId, featureIds: childFeatureIds };
    },
  });
  director.addGenesisCandidates(genesis);
  const result = await director.run();

  assert.equal(result.decision.action, "terminate");
  assert.match(result.decision.reason, /stagnation/i);
  assert.equal(result.rounds.length, 3);
  assert.ok(result.rounds.length < config.maxRounds);
  assert.equal(result.blocked, false);
  assert.ok(result.winner);
  assert.equal(result.rounds.at(-1)?.hardGatePass[result.winner.id], true);
});

test("stagnation with zero gate-passing candidates terminates BLOCKED", async () => {
  const registry = new FeatureRegistry();
  const f1 = registerFeature(registry, "one");
  const f2 = registerFeature(registry, "two");
  const genesis = [
    candidate("cand-1", { featureIds: [f1.id] }),
    candidate("cand-2", { featureIds: [f2.id] }),
  ];
  const config: EvolutionConfig = {
    ...defaultConfig(),
    maxRounds: 3,
    stagnationPatience: 2,
    breakthroughAfterRound: 99,
  };
  const director = new CepDirector({
    config,
    registry,
    now: fixedNow,
    runId: "zero-survivors-run",
    evaluate: async () => ({ gates: failCorrectness(), scores: rubricScores(9) }),
    materialize: async () => ({ candidateId: "never", featureIds: [] }),
  });
  director.addGenesisCandidates(genesis);
  const result = await director.run();

  assert.equal(result.decision.action, "terminate");
  assert.match(result.decision.reason, /BLOCKED/);
  assert.equal(result.blocked, true);
  assert.equal(result.winner, null);
  assert.equal(result.rounds.length, 3);
});

test("breakthrough is spent exactly once and the next stagnation terminates", async () => {
  const registry = new FeatureRegistry();
  const f1 = registerFeature(registry, "one");
  const f2 = registerFeature(registry, "two");
  const genesis = [
    candidate("cand-1", { featureIds: [f1.id] }),
    candidate("cand-2", { featureIds: [f2.id] }),
  ];
  const byId = new Map(genesis.map((item) => [item.id, item]));
  const plans: SynthesisPlan[] = [];
  let counter = 0;
  const config: EvolutionConfig = {
    ...defaultConfig(),
    maxRounds: 10,
    stagnationPatience: 2,
    breakthroughAfterRound: 3,
  };
  const director = new CepDirector({
    config,
    registry,
    now: fixedNow,
    runId: "breakthrough-run",
    evaluate: async () => ({ gates: passGates(), scores: rubricScores(6) }),
    materialize: async (plan) => {
      counter += 1;
      plans.push(plan);
      const featureIds = new Set<string>(plan.adoptedFeatureIds);
      for (const parentId of plan.parentCandidateIds) {
        for (const featureId of byId.get(parentId)?.featureIds ?? []) featureIds.add(featureId);
      }
      const candidateId = `child-${counter}`;
      const childFeatureIds = [...featureIds].sort();
      byId.set(candidateId, candidate(candidateId, { featureIds: childFeatureIds }));
      return { candidateId, featureIds: childFeatureIds };
    },
  });
  director.addGenesisCandidates(genesis);
  const result = await director.run();

  assert.equal(result.decision.action, "terminate");
  assert.match(result.decision.reason, /stagnation/i);
  assert.doesNotMatch(result.decision.reason, /breakthrough/i);
  assert.equal(result.state.breakthroughUsed, true);
  assert.equal(result.rounds.length, 4);
  assert.equal(plans.length, 3);
  assert.deepEqual(plans[2].adoptedFeatureIds, []);
  assert.deepEqual(plans[2].newFeatureNames, ["breakthrough-g3"]);
  const breakthroughPlans = plans.filter(
    (plan) => plan.adoptedFeatureIds.length === 0 && plan.newFeatureNames[0]?.startsWith("breakthrough-"),
  );
  assert.equal(breakthroughPlans.length, 1);
  assert.ok(result.winner);
});

test("budget exhaustion blocks before a round and stops evaluate calls", async () => {
  const registry = new FeatureRegistry();
  const f1 = registerFeature(registry, "one");
  const f2 = registerFeature(registry, "two");
  const config: EvolutionConfig = {
    ...defaultConfig(),
    maxRounds: 5,
    breakthroughAfterRound: 99,
  };

  const budget = new RoundBudget({ maxTokens: 100, maxUsd: 1 });
  let charged = false;
  let evaluateCalls = 0;
  let materializeCalls = 0;
  const director = new CepDirector({
    config,
    registry,
    budget,
    now: fixedNow,
    runId: "budget-run",
    evaluate: async (current) => {
      evaluateCalls += 1;
      if (!charged) {
        charged = true;
        budget.charge(100, 1);
      }
      return { gates: passGates(), scores: rubricScores(current.id === "cand-1" ? 7 : 6) };
    },
    materialize: async (plan) => {
      materializeCalls += 1;
      return { candidateId: `child-${plan.generation}`, featureIds: [...plan.adoptedFeatureIds] };
    },
  });
  director.addGenesisCandidates([
    candidate("cand-1", { featureIds: [f1.id] }),
    candidate("cand-2", { featureIds: [f2.id] }),
  ]);
  const result = await director.run();

  assert.equal(evaluateCalls, 2);
  assert.equal(materializeCalls, 1);
  assert.equal(result.rounds.length, 1);
  assert.equal(result.decision.reason, "budget exhausted");
  assert.equal(result.blocked, true);
  assert.equal(result.winner, null);
  assert.equal(budget.exhausted(), true);

  let preEvaluateCalls = 0;
  const preExhausted = new RoundBudget({ maxTokens: 0, maxUsd: 0 });
  const preDirector = new CepDirector({
    config,
    registry,
    budget: preExhausted,
    now: fixedNow,
    runId: "pre-budget-run",
    evaluate: async () => {
      preEvaluateCalls += 1;
      return { gates: passGates(), scores: rubricScores(7) };
    },
    materialize: async () => ({ candidateId: "never", featureIds: [] }),
  });
  preDirector.addGenesisCandidates([
    candidate("pre-1", { featureIds: [f1.id] }),
    candidate("pre-2", { featureIds: [f2.id] }),
  ]);
  const preResult = await preDirector.run();
  assert.equal(preEvaluateCalls, 0);
  assert.equal(preResult.blocked, true);
  assert.equal(preResult.decision.reason, "budget exhausted");
  assert.deepEqual(preResult.rounds, []);
});

test("checkpoint round-trips mid-run state and final state", async () => {
  const registry = new FeatureRegistry();
  const f1 = registerFeature(registry, "one");
  const f2 = registerFeature(registry, "two");
  const genesis = [
    candidate("cand-1", { featureIds: [f1.id] }),
    candidate("cand-2", { featureIds: [f2.id] }),
  ];
  const byId = new Map(genesis.map((item) => [item.id, item]));
  const config: EvolutionConfig = {
    ...defaultConfig(),
    maxRounds: 3,
    breakthroughAfterRound: 99,
    stagnationPatience: 2,
  };

  let director!: CepDirector;
  let midState: EvolutionState | undefined;
  let midJson = "";
  let counter = 0;

  director = new CepDirector({
    config,
    registry,
    now: fixedNow,
    runId: "checkpoint-run",
    evaluate: async (current) => {
      if (current.id.startsWith("child-")) return { gates: passGates(), scores: rubricScores(10) };
      return { gates: passGates(), scores: rubricScores(current.id === "cand-1" ? 7 : 6) };
    },
    materialize: async (plan) => {
      if (!midState) {
        midState = director.checkpoint();
        midJson = serializeState(midState);
        const restored = restoreState(midJson);
        assert.deepEqual(restored, midState);
        assert.equal(restored.runId, "checkpoint-run");
        assert.equal(restored.generation, 0);
        assert.equal(restored.candidates.length, 2);
        assert.equal(restored.history.length, 1);
        assert.equal(restored.breakthroughUsed, false);
        assert.equal(restored.eliminatedCount, 0);
        assert.equal(serializeState(restored), midJson);
      }
      counter += 1;
      const featureIds = new Set<string>(plan.adoptedFeatureIds);
      for (const parentId of plan.parentCandidateIds) {
        for (const featureId of byId.get(parentId)?.featureIds ?? []) featureIds.add(featureId);
      }
      const candidateId = `child-${counter}`;
      const childFeatureIds = [...featureIds].sort();
      byId.set(candidateId, candidate(candidateId, { featureIds: childFeatureIds }));
      return { candidateId, featureIds: childFeatureIds };
    },
  });
  director.addGenesisCandidates(genesis);
  const result = await director.run();

  assert.ok(midState);
  assert.ok(midJson.length > 0);
  const restoredFinal = restoreState(serializeState(result.state));
  assert.deepEqual(restoredFinal, result.state);
  assert.deepEqual(result.state, director.checkpoint());
  assert.equal(result.state.runId, "checkpoint-run");
  assert.ok(result.state.history.length >= 2);
});

test("director validates genesis population size and pre-registered features", () => {
  const registry = new FeatureRegistry();
  const director = new CepDirector({
    config: defaultConfig(),
    registry,
    now: fixedNow,
    evaluate: async () => ({ gates: passGates(), scores: rubricScores(5) }),
    materialize: async () => ({ candidateId: "unused", featureIds: [] }),
  });

  assert.throws(
    () => {
      const another = new CepDirector({
        config: defaultConfig(),
        registry,
        now: fixedNow,
        evaluate: async () => ({ gates: passGates(), scores: rubricScores(5) }),
        materialize: async () => ({ candidateId: "unused", featureIds: [] }),
      });
      another.addGenesisCandidates([candidate("solo")]);
    },
    /at least 2/,
  );
  void director;
  assert.throws(
    () => {
      const another = new CepDirector({
        config: defaultConfig(),
        registry,
        now: fixedNow,
        evaluate: async () => ({ gates: passGates(), scores: rubricScores(5) }),
        materialize: async () => ({ candidateId: "unused", featureIds: [] }),
      });
      another.addGenesisCandidates([
        candidate("x", { featureIds: ["feat-999"] }),
        candidate("y"),
      ]);
    },
    /unknown feature/,
  );
});

// Keep DEFAULT_WEIGHTS referenced so a weights regression would show up in this suite.
assert.equal(DEFAULT_WEIGHTS.reliability + DEFAULT_WEIGHTS.performance + DEFAULT_WEIGHTS.maintainability +
  DEFAULT_WEIGHTS.simplicity + DEFAULT_WEIGHTS.novelty + DEFAULT_WEIGHTS.evidence, 1);
