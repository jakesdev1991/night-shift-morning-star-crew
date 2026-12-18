import { createHash } from "node:crypto";

export type CandidateStatus = "active" | "eliminated" | "winner";

export interface Feature {
  id: string;
  name: string;
  originCandidateId: string;
  originGeneration: number;
  diffRef: string;
  parentFeatureIds: string[];
  verification: "verified" | "unverified" | "rejected";
  rationale?: string;
}

export interface Candidate {
  id: string;
  generation: number;
  parentIds: string[];
  status: CandidateStatus;
  featureIds: string[];
  createdAt: string;
  eliminationReason?: string;
  isChallenger?: boolean;
}

export type ExchangeOperation = "adopt" | "adapt" | "combine" | "reject" | "innovate";

export interface ExchangeProposal {
  id: string;
  fromCandidateId: string;
  toCandidateId: string;
  operation: ExchangeOperation;
  targetFeatureIds: string[];
  rationale: string;
  generation: number;
}

export interface SynthesisPlan {
  id: string;
  generation: number;
  parentCandidateIds: string[];
  adoptedFeatureIds: string[];
  rejectedFeatureIds: string[];
  newFeatureNames: string[];
  notes: string;
  pinnedRubricHash: string;
}

export interface GateResult {
  name: string;
  passed: boolean;
  detail?: string;
}

export interface RubricScores {
  correctness: number;
  security: number;
  reliability: number;
  performance: number;
  maintainability: number;
  simplicity: number;
  novelty: number;
  evidence: number;
}

export interface RoundResult {
  round: number;
  candidateIds: string[];
  gates: Record<string, GateResult[]>;
  scores: Record<string, RubricScores>;
  hardGatePass: Record<string, boolean>;
  weightedScore: Record<string, number>;
  lineageSize: number;
}

export interface EvolutionDecision {
  action: "continue" | "terminate" | "breakthrough";
  reason: string;
}

export interface RubricWeights {
  reliability: number;
  performance: number;
  maintainability: number;
  simplicity: number;
  novelty: number;
  evidence: number;
}

export interface EvolutionConfig {
  maxRounds: number;
  stagnationPatience: number;
  diversityFloor: number;
  breakthroughAfterRound: number;
  weights: RubricWeights;
  rubricHash: string;
}

/** Dimensions that contribute to a weighted score. Correctness and security are hard gates. */
export const WEIGHTED_DIMENSIONS = [
  "reliability",
  "performance",
  "maintainability",
  "simplicity",
  "novelty",
  "evidence",
] as const;

const WEIGHT_SUM_TOLERANCE = 1e-6;

/**
 * Hash a rubric using canonical JSON: keys are emitted in a fixed, sorted
 * order so property insertion order cannot change the pinned rubric.
 */
export function pinRubric(weights: RubricWeights): string {
  for (const dimension of WEIGHTED_DIMENSIONS) {
    const value = weights[dimension];
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new Error(`rubric weight ${dimension} must be a finite number`);
    }
  }
  const sum = WEIGHTED_DIMENSIONS.reduce((total, dimension) => total + weights[dimension], 0);
  if (Math.abs(sum - 1) > WEIGHT_SUM_TOLERANCE) {
    throw new Error(`rubric weights must sum to 1 (got ${sum})`);
  }
  const canonical = JSON.stringify({
    evidence: weights.evidence,
    maintainability: weights.maintainability,
    novelty: weights.novelty,
    performance: weights.performance,
    reliability: weights.reliability,
    simplicity: weights.simplicity,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export const DEFAULT_WEIGHTS: RubricWeights = {
  reliability: 0.25,
  performance: 0.2,
  maintainability: 0.2,
  simplicity: 0.15,
  novelty: 0.1,
  evidence: 0.1,
};

const DEFAULT_LIMITS = {
  maxRounds: 6,
  stagnationPatience: 2,
  diversityFloor: 1,
  breakthroughAfterRound: 3,
} as const;

export const DEFAULT_CONFIG: EvolutionConfig = {
  ...DEFAULT_LIMITS,
  weights: { ...DEFAULT_WEIGHTS },
  rubricHash: pinRubric(DEFAULT_WEIGHTS),
};

/** Return a fresh default config so callers cannot mutate the shared defaults. */
export function defaultConfig(): EvolutionConfig {
  const weights: RubricWeights = { ...DEFAULT_WEIGHTS };
  return {
    ...DEFAULT_LIMITS,
    weights,
    rubricHash: pinRubric(weights),
  };
}
