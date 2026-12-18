import type { Candidate } from "./protocol.ts";

export interface DiversityOptions {
  floor: number;
}

export interface DiversityResult {
  ok: boolean;
  independentCount: number;
  violations: string[];
}

/** A root candidate or an explicitly introduced challenger keeps the pool diverse. */
export function isIndependentCandidate(candidate: Candidate): boolean {
  if (candidate.isChallenger === true) return true;
  return candidate.parentIds.length === 0 && candidate.generation === 0;
}

/**
 * Fail when the active pool has fewer independent candidates than the floor.
 * Eliminated and winning candidates are not part of the active pool.
 */
export function enforceDiversityFloor(candidates: Candidate[], opts: DiversityOptions): DiversityResult {
  const active = candidates.filter((candidate) => candidate.status === "active");
  const independentCount = active.filter(isIndependentCandidate).length;
  const ok = independentCount >= opts.floor;
  const violations: string[] = [];

  if (!ok) {
    violations.push(
      `independent candidates ${independentCount} < diversity floor ${opts.floor}`,
    );
    for (const candidate of active) {
      if (isIndependentCandidate(candidate)) continue;
      violations.push(
        `candidate ${candidate.id} is not independent (generation ${candidate.generation}, ${candidate.parentIds.length} parent(s))`,
      );
    }
  }

  return { ok, independentCount, violations };
}
