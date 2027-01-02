/**
 * Proof-challenge contract: the numeric and structural rules a submission is
 * measured against. Encoded as data so a new challenge is a new constant, not
 * new code. Values are transcribed from the public challenge description and
 * MUST be re-checked against the challenge's own rulebook (AGENTS.md) before
 * any real submission; `source` records where they came from.
 */

export type TrackId = "final-proof-size" | "max-proof-size";

export interface ChallengeTrack {
  id: TrackId;
  /** Entry directory, relative to the repo root, that the track evaluates. */
  entryDir: string;
  /** final: only the last proof is scored. every: all proofs must verify; max proof size is scored. */
  scoring: "final" | "every";
}

export interface ChallengeContract {
  id: string;
  title: string;
  source: string;
  outputsTotal: number;
  steps: number;
  bytesPerStep: number;
  caps: {
    /** Maximum size of any single output file, including the final proof. */
    outputBytes: number;
    /** Maximum median verifier wall time in milliseconds. */
    verifyMsMedian: number;
    verifyRuns: number;
  };
  toolchain: { lean: string; rust: string };
  /** Files every entry directory must contain. */
  requiredEntryFiles: string[];
  tracks: ChallengeTrack[];
}

const MIB = 1024 * 1024;

export const RECURSION_FAST: ChallengeContract = {
  id: "recursion-fast",
  title: "recursion.fast — Lean-certified recursive Keccak-256 prover",
  source: "https://www.yukon.org/recursion.fast ; https://github.com/recmo/recursion.fast",
  outputsTotal: 4_194_288,
  steps: 16,
  bytesPerStep: 4 * MIB,
  caps: { outputBytes: 1 * MIB, verifyMsMedian: 64, verifyRuns: 3 },
  toolchain: { lean: "4.36.0", rust: "1.99.0" },
  requiredEntryFiles: ["claim.json", "lean/Solution.lean"],
  tracks: [
    { id: "final-proof-size", entryDir: "submissions/final", scoring: "final" },
    { id: "max-proof-size", entryDir: "submissions/every", scoring: "every" },
  ],
};

export function trackById(contract: ChallengeContract, id: TrackId): ChallengeTrack {
  const track = contract.tracks.find((t) => t.id === id);
  if (!track) throw new Error(`unknown track ${id} for challenge ${contract.id}`);
  return track;
}

/** Validates a contract loaded from data. Fails closed on any malformed field. */
export function parseContract(raw: unknown): ChallengeContract {
  const c = raw as ChallengeContract;
  const fail = (msg: string): never => {
    throw new Error(`invalid challenge contract: ${msg}`);
  };
  if (!c || typeof c !== "object") fail("not an object");
  if (typeof c.id !== "string" || !c.id) fail("id required");
  if (!Number.isSafeInteger(c.outputsTotal) || c.outputsTotal <= 0) fail("outputsTotal must be a positive integer");
  if (!Number.isSafeInteger(c.steps) || c.steps <= 0) fail("steps must be a positive integer");
  if (!c.caps || !(c.caps.outputBytes > 0) || !(c.caps.verifyMsMedian > 0) || !(c.caps.verifyRuns >= 1)) {
    fail("caps must be positive");
  }
  if (!Array.isArray(c.requiredEntryFiles) || c.requiredEntryFiles.length === 0) fail("requiredEntryFiles required");
  for (const f of c.requiredEntryFiles) {
    if (typeof f !== "string" || f.startsWith("/") || f.split("/").includes("..")) fail(`unsafe required file ${f}`);
  }
  if (!Array.isArray(c.tracks) || c.tracks.length === 0) fail("at least one track required");
  for (const t of c.tracks) {
    if (!t.entryDir || t.entryDir.startsWith("/") || t.entryDir.split("/").includes("..")) fail(`unsafe entryDir ${t.entryDir}`);
    if (t.scoring !== "final" && t.scoring !== "every") fail(`bad scoring for ${t.id}`);
  }
  return c;
}
