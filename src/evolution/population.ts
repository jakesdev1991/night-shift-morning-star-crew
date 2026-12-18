import { DEFAULT_CONFIG } from "./protocol.ts";
import type { Candidate, GateResult, RubricScores, RubricWeights } from "./protocol.ts";
import { hardGate, rankCandidates } from "./scoring.ts";

function byId(left: Candidate, right: Candidate): number {
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

/** In-memory candidate pool. Candidates are stored by reference so status changes are visible. */
export class Population {
  private readonly candidates = new Map<string, Candidate>();

  constructor(initial: Candidate[] = []) {
    for (const candidate of initial) this.add(candidate);
  }

  add(candidate: Candidate): void {
    if (!candidate || typeof candidate.id !== "string" || candidate.id.length === 0) {
      throw new Error("candidate id must be a non-empty string");
    }
    if (this.candidates.has(candidate.id)) {
      throw new Error(`duplicate candidate id: ${candidate.id}`);
    }
    this.candidates.set(candidate.id, candidate);
  }

  get(id: string): Candidate | undefined {
    return this.candidates.get(id);
  }

  /** All candidates including eliminated and winning ones, sorted by id. */
  all(): Candidate[] {
    return [...this.candidates.values()].sort(byId);
  }

  /** Active candidates, sorted by id for deterministic iteration. */
  active(): Candidate[] {
    return this.all().filter((candidate) => candidate.status === "active");
  }

  eliminate(id: string, reason: string): void {
    const candidate = this.candidates.get(id);
    if (!candidate) throw new Error(`unknown candidate: ${id}`);
    candidate.status = "eliminated";
    candidate.eliminationReason = reason;
  }

  markWinner(id: string): void {
    const candidate = this.candidates.get(id);
    if (!candidate) throw new Error(`unknown candidate: ${id}`);
    candidate.status = "winner";
  }
}

/**
 * Return the highest-ranked hard-gate-passing active candidate, or null.
 * A gate-failing candidate can never be selected even with the highest score.
 */
export function selectWinner(
  pool: Candidate[],
  rubricScoresMap: Record<string, RubricScores>,
  gatesMap: Record<string, GateResult[]>,
  weights: RubricWeights = DEFAULT_CONFIG.weights,
): Candidate | null {
  const active = pool.filter((candidate) => candidate.status === "active");
  const inputs = new Map<string, { gates: GateResult[]; scores: RubricScores }>();

  for (const candidate of active) {
    const scores = rubricScoresMap[candidate.id];
    const gates = gatesMap[candidate.id];
    if (!scores || !gates) continue;
    inputs.set(candidate.id, { gates, scores });
  }

  const ranked = rankCandidates(inputs, weights);
  for (const entry of ranked) {
    if (!entry.hardGatePass) continue;
    if (!hardGate(gatesMap[entry.id] ?? []).pass) continue;
    const candidate = active.find((item) => item.id === entry.id);
    if (candidate) return candidate;
  }
  return null;
}
