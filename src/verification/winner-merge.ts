/**
 * Winner merge decision. A candidate merges only when the tournament selected
 * it on real gates AND every required gate's evidence binds the exact
 * candidate commit and diff hash that the PR head points at. Refusals are
 * recorded with the concrete reason; no step is skipped to get a merge.
 */
import type { LabResult } from "../lab/tournament.ts";
import { evidenceBindsCandidate, type CandidateAttestation } from "../lab/candidate-attestation.ts";
import type { ArenaPull } from "../lab/candidate-arena.ts";

export interface MergeDecision {
  merged: boolean;
  reason: string;
  winnerId: string | null;
  prNumber?: number;
  candidateCommit?: string;
  diffSha256?: string;
  mergeCommit?: string;
  closedPrs: number[];
}

const REQUIRED_GATES = ["tests", "sonar", "review"] as const;

export async function attemptWinnerMerge(input: {
  tournament: LabResult;
  pulls: ArenaPull[];
  mergePr: (input: { prNumber: number; expectedCommit: string }) => Promise<{ mergeCommit: string }>;
  closePr?: (input: { prNumber: number; comment: string }) => Promise<void>;
  onEvent?: (type: string, data: Record<string, unknown>) => void | Promise<void>;
}): Promise<MergeDecision> {
  const emit = async (type: string, data: Record<string, unknown>): Promise<void> => {
    await input.onEvent?.(type, data);
  };
  const closedPrs: number[] = [];
  const closePulls = async (comment: string, exceptPr?: number): Promise<void> => {
    if (!input.closePr) return;
    for (const pull of input.pulls) {
      if (pull.prNumber === exceptPr || closedPrs.includes(pull.prNumber)) continue;
      try {
        await input.closePr({ prNumber: pull.prNumber, comment });
        closedPrs.push(pull.prNumber);
      } catch (error) {
        await emit("evolution.pr_close_failed", {
          prNumber: pull.prNumber,
          error: (error instanceof Error ? error.message : String(error)).slice(0, 240),
        });
      }
    }
  };
  const finish = async (decision: Omit<MergeDecision, "closedPrs">): Promise<MergeDecision> => {
    const full: MergeDecision = { ...decision, closedPrs: [...closedPrs] };
    await emit("evolution.merge_decision", { ...full });
    return full;
  };

  const status = input.tournament.status;
  const winnerId = input.tournament.winnerId;
  if (status !== "selected" || !winnerId) {
    const reason = `tournament status ${status}: no eligible candidate to merge`;
    await closePulls(`Not merged: ${reason}.`);
    return finish({ merged: false, reason, winnerId: winnerId ?? null });
  }
  const entry = input.tournament.candidates.find((candidate) => candidate.candidate.id === winnerId);
  if (!entry || entry.decision !== "eligible" || !entry.evaluation) {
    const reason = `tournament winner ${winnerId} is not an eligible evaluated candidate`;
    await closePulls(`Not merged: ${reason}.`);
    return finish({ merged: false, reason, winnerId });
  }
  const pull = input.pulls.find((candidate) => candidate.candidateId === winnerId);
  if (!pull) {
    const reason = `winner ${winnerId} has no candidate pull request; refusing to merge outside the PR path`;
    await closePulls(`Not merged: ${reason}.`);
    return finish({ merged: false, reason, winnerId });
  }
  const attestation: CandidateAttestation = {
    baseCommit: input.tournament.mission.baseCommit,
    candidateCommit: pull.candidateCommit,
    diffSha256: pull.diffSha256,
    changedPaths: entry.candidate.changedPaths,
  };
  const gateProblems: string[] = [];
  for (const name of REQUIRED_GATES) {
    const matches = entry.evaluation.gates.filter((gate) => gate.name === name);
    if (matches.length !== 1) {
      gateProblems.push(`gate ${name} present ${matches.length} times`);
      continue;
    }
    const gate = matches[0];
    if (gate.state !== "pass") gateProblems.push(`gate ${name} is ${gate.state}`);
    else if (!gate.evidence?.trim()) gateProblems.push(`gate ${name} has no evidence`);
    else if (!evidenceBindsCandidate(gate.evidence, attestation)) {
      gateProblems.push(`gate ${name} evidence does not bind candidate commit ${attestation.candidateCommit} and diff ${attestation.diffSha256}`);
    }
  }
  for (const gate of entry.evaluation.gates) {
    if (gate.state !== "pass" && !REQUIRED_GATES.includes(gate.name as (typeof REQUIRED_GATES)[number])) {
      gateProblems.push(`additional gate ${gate.name} is ${gate.state}`);
    }
  }
  if (gateProblems.length > 0) {
    const reason = `refusing merge: ${gateProblems.join("; ")}`;
    await closePulls(`Not merged: ${reason}.`, pull.prNumber);
    return finish({
      merged: false,
      reason,
      winnerId,
      prNumber: pull.prNumber,
      candidateCommit: pull.candidateCommit,
      diffSha256: pull.diffSha256,
    });
  }
  try {
    const merge = await input.mergePr({ prNumber: pull.prNumber, expectedCommit: pull.candidateCommit });
    await closePulls(`Not merged: candidate ${winnerId} won the tournament and was merged.`, pull.prNumber);
    return finish({
      merged: true,
      reason: `all required gates green and bound to commit ${pull.candidateCommit}; PR #${pull.prNumber} merged as ${merge.mergeCommit}`,
      winnerId,
      prNumber: pull.prNumber,
      candidateCommit: pull.candidateCommit,
      diffSha256: pull.diffSha256,
      mergeCommit: merge.mergeCommit,
    });
  } catch (error) {
    const reason = `merge failed: ${(error instanceof Error ? error.message : String(error)).slice(0, 300)}`;
    await closePulls(`Not merged: winner ${winnerId} merge failed (${reason.slice(0, 120)}).`, pull.prNumber);
    return finish({
      merged: false,
      reason,
      winnerId,
      prNumber: pull.prNumber,
      candidateCommit: pull.candidateCommit,
      diffSha256: pull.diffSha256,
    });
  }
}
