import type { EvolutionConfig, EvolutionDecision } from "./protocol.ts";

export interface StagnationRound {
  round: number;
  bestWeightedScore: number;
  verifiedSurvivors: number;
  unresolvedCriticalFailures: number;
}

const IMPROVEMENT_EPSILON = 1e-6;

/**
 * Decide whether evolution should continue, stop, or spend its one
 * breakthrough attempt. Stagnation is never reported as success: a run with
 * no verified survivor terminates as BLOCKED.
 */
export function evaluateTermination(
  history: StagnationRound[],
  cfg: EvolutionConfig,
  breakthroughUsed: boolean,
): EvolutionDecision {
  if (history.length === 0) {
    return { action: "continue", reason: "no rounds evaluated yet" };
  }

  const ordered = [...history].sort((left, right) => left.round - right.round);
  const latest = ordered[ordered.length - 1];
  const currentRound = latest.round;
  const bestScore = ordered.reduce((best, round) => Math.max(best, round.bestWeightedScore), -Infinity);

  if (currentRound >= cfg.maxRounds) {
    if (latest.verifiedSurvivors <= 0) {
      return {
        action: "terminate",
        reason: `max rounds reached (${currentRound}) with no verified survivor - BLOCKED, not success`,
      };
    }
    return {
      action: "terminate",
      reason: `max rounds reached (${currentRound}) with ${latest.verifiedSurvivors} verified survivor(s); best weighted score ${bestScore}`,
    };
  }

  const criticalRound = ordered.find((round) => round.unresolvedCriticalFailures > 0);
  if (criticalRound) {
    return {
      action: "continue",
      reason: `unresolved critical failure at round ${criticalRound.round} - cannot terminate`,
    };
  }

  const stagnant = isStagnant(ordered, cfg.stagnationPatience);
  if (stagnant && currentRound === cfg.breakthroughAfterRound && !breakthroughUsed) {
    return {
      action: "breakthrough",
      reason: `stagnation detected at round ${currentRound} - spending the breakthrough attempt`,
    };
  }

  if (stagnant) {
    if (latest.verifiedSurvivors <= 0) {
      return {
        action: "terminate",
        reason: "stagnation with no verified survivor - BLOCKED, not success",
      };
    }
    return { action: "terminate", reason: "stagnation" };
  }

  return {
    action: "continue",
    reason: `best weighted score ${bestScore} is still improving`,
  };
}

function isStagnant(history: StagnationRound[], patience: number): boolean {
  if (patience <= 0) return true;
  let streak = 0;
  for (let index = 1; index < history.length; index += 1) {
    const improvement = history[index].bestWeightedScore - history[index - 1].bestWeightedScore;
    if (improvement < IMPROVEMENT_EPSILON) streak += 1;
    else streak = 0;
  }
  return streak >= patience;
}
