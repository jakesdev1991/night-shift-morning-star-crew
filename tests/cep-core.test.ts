import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_CONFIG,
  DEFAULT_WEIGHTS,
  defaultConfig,
  pinRubric,
} from "../src/evolution/protocol.ts";
import type { Candidate, RubricScores } from "../src/evolution/protocol.ts";
import { FeatureRegistry } from "../src/evolution/lineage.ts";
import type { FeatureInput } from "../src/evolution/lineage.ts";
import { computeRubricHash, hardGate, rankCandidates, weightedScore } from "../src/evolution/scoring.ts";
import { evaluateTermination } from "../src/evolution/stagnation.ts";
import type { StagnationRound } from "../src/evolution/stagnation.ts";
import { enforceDiversityFloor } from "../src/evolution/diversity.ts";

const scores = (overrides: Partial<RubricScores> = {}): RubricScores => ({
  correctness: 10,
  security: 10,
  reliability: 8,
  performance: 8,
  maintainability: 8,
  simplicity: 8,
  novelty: 8,
  evidence: 8,
  ...overrides,
});

const featureInput = (name: string, overrides: Partial<FeatureInput> = {}): FeatureInput => ({
  name,
  originCandidateId: "cand-1",
  originGeneration: 0,
  verification: "unverified",
  ...overrides,
});

const round = (
  roundNumber: number,
  bestWeightedScore: number,
  verifiedSurvivors = 1,
  unresolvedCriticalFailures = 0,
): StagnationRound => ({
  round: roundNumber,
  bestWeightedScore,
  verifiedSurvivors,
  unresolvedCriticalFailures,
});

const candidate = (overrides: Partial<Candidate> & Pick<Candidate, "id">): Candidate => ({
  id: overrides.id,
  generation: 0,
  parentIds: [],
  status: "active",
  featureIds: [],
  createdAt: "2026-12-17T00:00:00.000Z",
  ...overrides,
});

test("pinRubric is deterministic, canonical, and rejects bad weight sums", () => {
  const pinned = pinRubric(DEFAULT_WEIGHTS);
  const reordered = {
    evidence: 0.1,
    simplicity: 0.15,
    novelty: 0.1,
    maintainability: 0.2,
    performance: 0.2,
    reliability: 0.25,
  };
  assert.equal(pinRubric(reordered), pinned);
  assert.equal(pinRubric({ ...DEFAULT_WEIGHTS }), pinned);
  assert.equal(computeRubricHash(DEFAULT_WEIGHTS), pinned);
  assert.equal(DEFAULT_CONFIG.rubricHash, pinned);
  assert.equal(defaultConfig().rubricHash, pinned);

  assert.equal(DEFAULT_CONFIG.maxRounds, 6);
  assert.equal(DEFAULT_CONFIG.stagnationPatience, 2);
  assert.equal(DEFAULT_CONFIG.diversityFloor, 1);
  assert.equal(DEFAULT_CONFIG.breakthroughAfterRound, 3);

  const fresh = defaultConfig();
  fresh.weights.reliability = 0;
  assert.equal(DEFAULT_CONFIG.weights.reliability, 0.25);

  assert.throws(() => pinRubric({ ...DEFAULT_WEIGHTS, reliability: 0.2 }), /sum to 1/);
  assert.throws(() => pinRubric({ ...DEFAULT_WEIGHTS, novelty: Number.NaN }), /finite/);
});

test("hard gates cannot be outweighted by rubric scores", () => {
  const securityFailure = hardGate([
    { name: "security", passed: false },
    { name: "style", passed: false },
  ]);
  assert.equal(securityFailure.pass, false);
  assert.deepEqual(securityFailure.failures, ["security"]);

  const correctnessFailure = hardGate([{ name: "correctness", passed: false }]);
  assert.equal(correctnessFailure.pass, false);
  assert.deepEqual(correctnessFailure.failures, ["correctness"]);

  const onlySoftFailure = hardGate([{ name: "style", passed: false }]);
  assert.equal(onlySoftFailure.pass, true);
  assert.deepEqual(onlySoftFailure.failures, []);
});

test("weightedScore uses only the six non-gate dimensions", () => {
  const lowGates = scores({ correctness: 0, security: 0 });
  const highGates = scores({ correctness: 10, security: 10 });
  assert.ok(Math.abs(weightedScore(lowGates) - weightedScore(highGates)) < 1e-12);
  assert.ok(Math.abs(weightedScore(highGates) - 8) < 1e-12);
});

test("ranking is deterministic and puts hard-gate passers first", () => {
  const unsafe = scores({
    correctness: 10,
    security: 0,
    reliability: 10,
    performance: 10,
    maintainability: 10,
    simplicity: 10,
    novelty: 10,
    evidence: 10,
  });
  const safe = scores({
    reliability: 5,
    performance: 5,
    maintainability: 5,
    simplicity: 5,
    novelty: 5,
    evidence: 5,
  });

  const first = new Map([
    ["unsafe", { gates: [{ name: "security", passed: false }], scores: unsafe }],
    ["safe", { gates: [{ name: "security", passed: true }], scores: safe }],
  ]);
  const second = new Map([
    ["safe", { gates: [{ name: "security", passed: true }], scores: safe }],
    ["unsafe", { gates: [{ name: "security", passed: false }], scores: unsafe }],
  ]);

  const ranked = rankCandidates(first);
  assert.deepEqual(ranked.map((entry) => entry.id), ["safe", "unsafe"]);
  assert.equal(ranked[0].hardGatePass, true);
  assert.equal(ranked[1].hardGatePass, false);
  assert.deepEqual(rankCandidates(second).map((entry) => entry.id), ["safe", "unsafe"]);
});

test("ranking breaks ties by evidence then id", () => {
  const lowEvidence = scores({
    reliability: 8,
    performance: 8,
    maintainability: 8,
    simplicity: 8,
    novelty: 10,
    evidence: 4,
  });
  const highEvidence = scores({
    reliability: 8,
    performance: 8,
    maintainability: 8,
    simplicity: 8,
    novelty: 8,
    evidence: 6,
  });

  const ranked = rankCandidates(
    new Map([
      ["a", { gates: [], scores: lowEvidence }],
      ["c", { gates: [], scores: highEvidence }],
      ["b", { gates: [], scores: highEvidence }],
    ]),
  );

  assert.deepEqual(ranked.map((entry) => entry.id), ["b", "c", "a"]);
  assert.ok(Math.abs(ranked[0].weightedScore - ranked[2].weightedScore) < 1e-9);
});

test("lineage registry assigns ids, walks ancestry, and serializes", () => {
  const registry = new FeatureRegistry();
  const root = registry.register(featureInput("root"));
  const mid = registry.register(featureInput("mid", { parentFeatureIds: [root.id] }));
  const leaf = registry.register(featureInput("leaf", { parentFeatureIds: [mid.id] }));

  assert.deepEqual([root.id, mid.id, leaf.id], ["feat-1", "feat-2", "feat-3"]);
  assert.deepEqual(registry.parentsOf(mid.id).map((feature) => feature.id), [root.id]);
  assert.deepEqual(registry.childrenOf(root.id).map((feature) => feature.id), [mid.id]);
  assert.deepEqual(registry.lineageOf(leaf.id).map((feature) => feature.name), ["root", "mid"]);
  assert.deepEqual(registry.lineageOf(root.id), []);

  const json = registry.serialize();
  const restored = FeatureRegistry.restore(json);
  assert.equal(restored.get(leaf.id)?.name, "leaf");
  assert.equal(restored.register(featureInput("next")).id, "feat-4");

  const inPlace = new FeatureRegistry();
  assert.equal(inPlace.restore(json), inPlace);
  assert.equal(inPlace.get(mid.id)?.name, "mid");
});

test("lineage validates verified diff refs and reuses only verified features", () => {
  const registry = new FeatureRegistry();

  assert.throws(() => registry.register(featureInput("missing-ref", { verification: "verified" })), /diffRef/);
  assert.throws(
    () => registry.register(featureInput("bad-ref", { verification: "verified", diffRef: "not-a-sha" })),
    /diffRef/,
  );

  const verified = registry.register(
    featureInput("verified", { verification: "verified", diffRef: "abcdef1" }),
  );
  const unverified = registry.register(featureInput("unverified"));
  assert.throws(() => registry.recordDiff(verified.id, "zzz"), /diffRef/);
  registry.recordDiff(verified.id, "1234567");
  assert.equal(registry.get(verified.id)?.diffRef, "1234567");

  const candidateWithFeatures: Candidate = candidate({
    id: "cand-1",
    featureIds: [verified.id, unverified.id, "feat-999"],
  });
  assert.deepEqual(
    registry.reuseOnlyVerified(candidateWithFeatures).map((feature) => feature.id),
    [verified.id],
  );
});

test("lineage restore rejects cycles", () => {
  const twoCycle = [
    {
      id: "feat-1",
      name: "a",
      originCandidateId: "cand-1",
      originGeneration: 0,
      diffRef: "",
      parentFeatureIds: ["feat-2"],
      verification: "unverified",
    },
    {
      id: "feat-2",
      name: "b",
      originCandidateId: "cand-1",
      originGeneration: 0,
      diffRef: "",
      parentFeatureIds: ["feat-1"],
      verification: "unverified",
    },
  ];
  assert.throws(() => FeatureRegistry.restore(JSON.stringify(twoCycle)), /cycle/);

  const selfCycle = [{ ...twoCycle[0], parentFeatureIds: ["feat-1"] }];
  assert.throws(() => FeatureRegistry.restore(JSON.stringify(selfCycle)), /cycle/);
});

test("stagnation patience resets after an improvement", () => {
  const cfg = {
    ...DEFAULT_CONFIG,
    maxRounds: 10,
    breakthroughAfterRound: 99,
    stagnationPatience: 2,
  };
  const history = [round(1, 5), round(2, 6), round(3, 6)];
  assert.equal(evaluateTermination(history, cfg, false).action, "continue");

  history.push(round(4, 6));
  const decision = evaluateTermination(history, cfg, false);
  assert.equal(decision.action, "terminate");
  assert.match(decision.reason, /stagnation/);
});

test("stagnation without a verified survivor is BLOCKED, not success", () => {
  const cfg = {
    ...DEFAULT_CONFIG,
    maxRounds: 10,
    breakthroughAfterRound: 99,
    stagnationPatience: 2,
  };
  const history = [round(1, 5, 0), round(2, 5, 0), round(3, 5, 0)];
  const decision = evaluateTermination(history, cfg, false);
  assert.equal(decision.action, "terminate");
  assert.equal(decision.reason, "stagnation with no verified survivor - BLOCKED, not success");
});

test("breakthrough is emitted once at the configured round", () => {
  const cfg = {
    ...DEFAULT_CONFIG,
    maxRounds: 10,
    breakthroughAfterRound: 3,
    stagnationPatience: 2,
  };
  const history = [round(1, 5), round(2, 5), round(3, 5)];

  const decision = evaluateTermination(history, cfg, false);
  assert.equal(decision.action, "breakthrough");
  assert.match(decision.reason, /breakthrough/);

  const afterBreakthrough = evaluateTermination(history, cfg, true);
  assert.equal(afterBreakthrough.action, "terminate");
  assert.match(afterBreakthrough.reason, /stagnation/);

  const late = evaluateTermination([...history, round(4, 5)], cfg, false);
  assert.equal(late.action, "terminate");
});

test("maxRounds terminates with a verified survivor or BLOCKED", () => {
  const cfg = {
    ...DEFAULT_CONFIG,
    maxRounds: 3,
    breakthroughAfterRound: 99,
    stagnationPatience: 2,
  };

  const withSurvivor = evaluateTermination([round(1, 1), round(2, 2), round(3, 3)], cfg, false);
  assert.equal(withSurvivor.action, "terminate");
  assert.match(withSurvivor.reason, /max rounds/);
  assert.match(withSurvivor.reason, /1 verified survivor/);

  const blocked = evaluateTermination(
    [round(1, 1, 0), round(2, 2, 0), round(3, 3, 0)],
    cfg,
    false,
  );
  assert.equal(blocked.action, "terminate");
  assert.match(blocked.reason, /BLOCKED/);
});

test("unresolved critical failures keep the run alive until max rounds", () => {
  const cfg = {
    ...DEFAULT_CONFIG,
    maxRounds: 10,
    breakthroughAfterRound: 3,
    stagnationPatience: 2,
  };
  const history = [round(1, 5), round(2, 5), round(3, 5, 1, 1)];

  const decision = evaluateTermination(history, cfg, false);
  assert.equal(decision.action, "continue");
  assert.match(decision.reason, /critical/);

  const atMax = evaluateTermination(history, { ...cfg, maxRounds: 3 }, false);
  assert.equal(atMax.action, "terminate");
  assert.equal(evaluateTermination([], cfg, false).action, "continue");
});

test("diversity floor counts roots and challengers in the active pool", () => {
  const pool = [
    candidate({ id: "root" }),
    candidate({ id: "challenger", generation: 2, parentIds: ["root"], isChallenger: true }),
    candidate({ id: "derived", generation: 1 }),
    candidate({ id: "gone", status: "eliminated" }),
  ];

  const passed = enforceDiversityFloor(pool, { floor: 2 });
  assert.equal(passed.ok, true);
  assert.equal(passed.independentCount, 2);
  assert.deepEqual(passed.violations, []);

  const failed = enforceDiversityFloor(pool, { floor: 3 });
  assert.equal(failed.ok, false);
  assert.equal(failed.independentCount, 2);
  assert.ok(failed.violations.length >= 1);
  assert.match(failed.violations[0], /independent candidates 2 < diversity floor 3/);
});

test("diversity floor rejects roots with parents and non-root generations", () => {
  const pool = [
    candidate({ id: "root-with-parent", parentIds: ["x"] }),
    candidate({ id: "old-root", generation: 1 }),
  ];

  const result = enforceDiversityFloor(pool, { floor: 1 });
  assert.equal(result.ok, false);
  assert.equal(result.independentCount, 0);
  assert.ok(result.violations.some((violation) => violation.includes("not independent")));
});
