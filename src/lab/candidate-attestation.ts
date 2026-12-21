import { createHash } from "node:crypto";

/** Binding between a candidate's artifacts and the exact commit/diff they came from. */
export interface CandidateAttestation {
  baseCommit: string;
  candidateCommit: string;
  diffSha256: string;
  changedPaths: string[];
}

export const sha256 = (data: string | Buffer): string =>
  createHash("sha256").update(data).digest("hex");

export function attestationEvidence(a: CandidateAttestation): string {
  return `commit:${a.candidateCommit} diff:${a.diffSha256} base:${a.baseCommit}`;
}

/** True when the evidence string references this exact candidate commit. */
export function evidenceBindsCandidate(evidence: string | undefined, a: CandidateAttestation): boolean {
  return !!evidence && evidence.includes(a.candidateCommit) && evidence.includes(a.diffSha256);
}
