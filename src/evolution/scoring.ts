import {
  DEFAULT_CONFIG,
  WEIGHTED_DIMENSIONS,
  pinRubric,
} from "./protocol.ts";
import type { GateResult, RubricScores, RubricWeights } from "./protocol.ts";

const HARD_GATE_NAMES = new Set(["correctness", "security"]);
const SCORE_EPSILON = 1e-9;

export interface HardGateVerdict {
  pass: boolean;
  failures: string[];
}

export interface RankedCandidate {
  id: string;
  hardGatePass: boolean;
  weightedScore: number;
  evidence: number;
}

/** Correctness and security are hard gates: no rubric score can compensate for them. */
export function hardGate(gates: GateResult[]): HardGateVerdict {
  const failures = new Set<string>();
  for (const gate of gates) {
    if (HARD_GATE_NAMES.has(gate.name) && !gate.passed) failures.add(gate.name);
  }
  return { pass: failures.size === 0, failures: [...failures] };
}

/**
 * Weighted average of the six non-gate dimensions, clamped to 0..10.
 * Correctness and security are deliberately ignored here.
 */
export function weightedScore(scores: RubricScores, weights: RubricWeights = DEFAULT_CONFIG.weights): number {
  let weightedTotal = 0;
  let weightTotal = 0;
  for (const dimension of WEIGHTED_DIMENSIONS) {
    const weight = weights[dimension];
    const score = scores[dimension];
    if (!Number.isFinite(weight) || !Number.isFinite(score)) continue;
    weightedTotal += score * weight;
    weightTotal += weight;
  }
  if (weightTotal === 0) return 0;
  return Math.min(10, Math.max(0, weightedTotal / weightTotal));
}

/**
 * Deterministic ranking: hard-gate passers first, then weighted score,
 * then evidence, then candidate id.
 */
export function rankCandidates(
  input: Map<string, { gates: GateResult[]; scores: RubricScores }>,
  weights: RubricWeights = DEFAULT_CONFIG.weights,
): RankedCandidate[] {
  const ranked: RankedCandidate[] = [...input.entries()].map(([id, entry]) => {
    const gate = hardGate(entry.gates);
    return {
      id,
      hardGatePass: gate.pass,
      weightedScore: weightedScore(entry.scores, weights),
      evidence: entry.scores.evidence,
    };
  });

  ranked.sort((left, right) => {
    if (left.hardGatePass !== right.hardGatePass) return left.hardGatePass ? -1 : 1;
    if (Math.abs(left.weightedScore - right.weightedScore) > SCORE_EPSILON) {
      return right.weightedScore - left.weightedScore;
    }
    if (left.evidence !== right.evidence) return right.evidence - left.evidence;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });

  return ranked;
}

export function computeRubricHash(weights: RubricWeights): string {
  return pinRubric(weights);
}
