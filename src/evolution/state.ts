import type { Candidate, CandidateStatus } from "./protocol.ts";

export interface EvolutionHistoryEntry {
  round: number;
  bestWeightedScore: number;
  verifiedSurvivors: number;
  unresolvedCriticalFailures: number;
}

export interface EvolutionState {
  runId: string;
  generation: number;
  candidates: Candidate[];
  history: EvolutionHistoryEntry[];
  breakthroughUsed: boolean;
  eliminatedCount: number;
}

const STATUSES = new Set<CandidateStatus>(["active", "eliminated", "winner"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeCandidate(raw: unknown, index: number): Candidate {
  if (!isRecord(raw)) throw new Error(`EvolutionState candidate ${index} must be an object`);

  if (typeof raw.id !== "string" || raw.id.length === 0) {
    throw new Error(`EvolutionState candidate ${index} has an invalid id`);
  }
  if (!Number.isSafeInteger(raw.generation) || (raw.generation as number) < 0) {
    throw new Error(`EvolutionState candidate ${raw.id} has an invalid generation`);
  }
  if (!Array.isArray(raw.parentIds) || raw.parentIds.some((id) => typeof id !== "string")) {
    throw new Error(`EvolutionState candidate ${raw.id} has invalid parentIds`);
  }
  if (typeof raw.status !== "string" || !STATUSES.has(raw.status as CandidateStatus)) {
    throw new Error(`EvolutionState candidate ${raw.id} has an invalid status`);
  }
  if (!Array.isArray(raw.featureIds) || raw.featureIds.some((id) => typeof id !== "string")) {
    throw new Error(`EvolutionState candidate ${raw.id} has invalid featureIds`);
  }
  if (typeof raw.createdAt !== "string" || raw.createdAt.length === 0) {
    throw new Error(`EvolutionState candidate ${raw.id} has an invalid createdAt`);
  }
  if (raw.eliminationReason !== undefined && typeof raw.eliminationReason !== "string") {
    throw new Error(`EvolutionState candidate ${raw.id} has an invalid eliminationReason`);
  }
  if (raw.isChallenger !== undefined && typeof raw.isChallenger !== "boolean") {
    throw new Error(`EvolutionState candidate ${raw.id} has an invalid isChallenger`);
  }

  const candidate: Candidate = {
    id: raw.id,
    generation: raw.generation as number,
    parentIds: [...(raw.parentIds as string[])],
    status: raw.status as CandidateStatus,
    featureIds: [...(raw.featureIds as string[])],
    createdAt: raw.createdAt,
  };
  if (raw.eliminationReason !== undefined) candidate.eliminationReason = raw.eliminationReason;
  if (raw.isChallenger !== undefined) candidate.isChallenger = raw.isChallenger;
  return candidate;
}

function normalizeHistoryEntry(raw: unknown, index: number): EvolutionHistoryEntry {
  if (!isRecord(raw)) throw new Error(`EvolutionState history ${index} must be an object`);
  if (!Number.isSafeInteger(raw.round) || (raw.round as number) < 0) {
    throw new Error(`EvolutionState history ${index} has an invalid round`);
  }
  if (typeof raw.bestWeightedScore !== "number" || !Number.isFinite(raw.bestWeightedScore)) {
    throw new Error(`EvolutionState history ${index} has an invalid bestWeightedScore`);
  }
  if (!Number.isSafeInteger(raw.verifiedSurvivors) || (raw.verifiedSurvivors as number) < 0) {
    throw new Error(`EvolutionState history ${index} has invalid verifiedSurvivors`);
  }
  if (
    !Number.isSafeInteger(raw.unresolvedCriticalFailures) ||
    (raw.unresolvedCriticalFailures as number) < 0
  ) {
    throw new Error(`EvolutionState history ${index} has invalid unresolvedCriticalFailures`);
  }
  return {
    round: raw.round as number,
    bestWeightedScore: raw.bestWeightedScore,
    verifiedSurvivors: raw.verifiedSurvivors as number,
    unresolvedCriticalFailures: raw.unresolvedCriticalFailures as number,
  };
}

/** Validate and normalize an EvolutionState, throwing on corrupt input. */
export function normalizeState(raw: unknown): EvolutionState {
  if (!isRecord(raw)) throw new Error("EvolutionState must be an object");

  if (typeof raw.runId !== "string" || raw.runId.length === 0) {
    throw new Error("EvolutionState runId must be a non-empty string");
  }
  if (!Number.isSafeInteger(raw.generation) || (raw.generation as number) < 0) {
    throw new Error("EvolutionState generation must be a non-negative integer");
  }
  if (!Array.isArray(raw.candidates)) {
    throw new Error("EvolutionState candidates must be an array");
  }
  const candidates = raw.candidates.map((candidate, index) => normalizeCandidate(candidate, index));
  const seenIds = new Set<string>();
  for (const candidate of candidates) {
    if (seenIds.has(candidate.id)) throw new Error(`EvolutionState duplicate candidate id: ${candidate.id}`);
    seenIds.add(candidate.id);
  }
  if (!Array.isArray(raw.history)) throw new Error("EvolutionState history must be an array");
  const history = raw.history.map((entry, index) => normalizeHistoryEntry(entry, index));
  if (typeof raw.breakthroughUsed !== "boolean") {
    throw new Error("EvolutionState breakthroughUsed must be a boolean");
  }
  if (!Number.isSafeInteger(raw.eliminatedCount) || (raw.eliminatedCount as number) < 0) {
    throw new Error("EvolutionState eliminatedCount must be a non-negative integer");
  }

  return {
    runId: raw.runId,
    generation: raw.generation as number,
    candidates,
    history,
    breakthroughUsed: raw.breakthroughUsed,
    eliminatedCount: raw.eliminatedCount as number,
  };
}

export function serializeState(state: EvolutionState): string {
  return JSON.stringify(normalizeState(state));
}

export function restoreState(json: string): EvolutionState {
  if (typeof json !== "string") throw new Error("serialized EvolutionState must be a string");
  let parsed: unknown;
  try {
    parsed = JSON.parse(json) as unknown;
  } catch (error) {
    throw new Error(`invalid EvolutionState JSON: ${(error as Error).message}`);
  }
  return normalizeState(parsed);
}
