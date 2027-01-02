/**
 * Candidate ledger and Pareto retention. A candidate is retained whenever it is
 * valid and non-dominated on (prover wall time, proof size) within its track.
 * Retention is independent of the headline product score: a slower, smaller
 * proof that is the only one of its kind stays on the frontier.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { TrackId } from "./contract.ts";

export interface Candidate {
  id: string;
  track: TrackId;
  /** Total prover wall time of the timed run, seconds. */
  proveSeconds: number;
  /** Final proof bytes (final track) or largest proof bytes (every track). */
  proofBytes: number;
  verifyMedianMs: number;
  /** True only when every required gate passed. */
  valid: boolean;
  recordedAt: string;
  note?: string;
}

/** Headline product score, lower is better (seconds × bytes). */
export function scoreOf(c: Pick<Candidate, "proveSeconds" | "proofBytes">): number {
  return c.proveSeconds * c.proofBytes;
}

/** a dominates b when a is no worse on both axes and strictly better on one. */
export function dominates(a: Candidate, b: Candidate): boolean {
  const notWorse = a.proveSeconds <= b.proveSeconds && a.proofBytes <= b.proofBytes;
  const strictly = a.proveSeconds < b.proveSeconds || a.proofBytes < b.proofBytes;
  return notWorse && strictly;
}

/** Returns every valid non-dominated candidate in `track`, sorted by time. */
export function paretoFrontier(candidates: Candidate[], track: TrackId): Candidate[] {
  const valid = candidates.filter((c) => c.valid && c.track === track);
  const front = valid.filter((c) => !valid.some((other) => other !== c && dominates(other, c)));
  return front.sort((x, y) => x.proveSeconds - y.proveSeconds || x.proofBytes - y.proofBytes);
}

/** Append-only-by-convention JSON ledger; ids must be unique. */
export class CandidateLedger {
  readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  load(): Candidate[] {
    if (!existsSync(this.path)) return [];
    const raw = JSON.parse(readFileSync(this.path, "utf8"));
    if (!Array.isArray(raw)) throw new Error(`candidate ledger is not an array: ${this.path}`);
    return raw as Candidate[];
  }

  record(candidate: Candidate): Candidate[] {
    const all = this.load();
    if (all.some((c) => c.id === candidate.id)) throw new Error(`candidate ${candidate.id} already recorded`);
    all.push(candidate);
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, `${JSON.stringify(all, null, 2)}\n`);
    return all;
  }
}
