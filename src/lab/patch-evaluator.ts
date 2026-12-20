import { trialPatch, type PatchTrial } from "./worktree.ts";
import type { CandidateEvaluation, LabCandidate, LabGate } from "./tournament.ts";

/**
 * Explicit adapter for supplied patches. Trusted callbacks persist evidence and
 * independently obtain Sonar/review/approval verdicts for the exact diff.
 * Running candidate code is not sandboxed; use only trusted inputs or an
 * externally isolated environment. Does not invoke Tirion.
 */
export function createPatchEvaluator(options: {
  repo: string; baseCommit: string; patches: Readonly<Record<string, string>>;
  testCommand: { file: string; args: string[]; timeoutMs?: number };
  recordTrial: (candidate: LabCandidate, trial: PatchTrial) => Promise<{ testEvidence: string; diffRef: string }>;
  verify: (candidate: LabCandidate, trial: PatchTrial) => Promise<{ gates: LabGate[]; scores: CandidateEvaluation["scores"]; regressionRefs?: string[] }>;
}): (candidate: LabCandidate) => Promise<CandidateEvaluation> {
  return async (candidate) => {
    const patch = options.patches[candidate.id];
    if (typeof patch !== "string" || !patch.trim()) throw new Error("candidate patch is missing");
    const trial = await trialPatch({ repo: options.repo, baseCommit: options.baseCommit, patch, testCommand: options.testCommand });
    const evidence = await options.recordTrial(candidate, trial);
    if (!evidence.testEvidence?.trim() || !evidence.diffRef?.trim()) throw new Error("trial evidence is required");
    const verification = await options.verify(candidate, trial);
    // Tests are observed locally and cannot be overwritten by the verifier.
    if (verification.gates.some((gate) => gate.name === "tests")) throw new Error("duplicate test gate");
    return { changedPaths: trial.changedPaths, scores: verification.scores, diffRef: evidence.diffRef,
      regressionRefs: verification.regressionRefs,
      gates: [{ name: "tests", state: trial.testsPassed ? "pass" : "fail", evidence: evidence.testEvidence }, ...verification.gates] };
  };
}
