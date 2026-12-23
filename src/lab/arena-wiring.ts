/**
 * Production wiring for the candidate arena: real GitHub push/PR operations
 * plus candidate-bound SonarCloud verification. Runners use this factory so
 * the live path and the tests exercise the same logic.
 */
import { createCandidateArena, type CandidateArena } from "./candidate-arena.ts";
import { createGithubPrOps } from "../verification/github-pr.ts";
import { verifyCandidatePrSonar } from "../verification/candidate-sonar.ts";

export function createLiveCandidateArena(options: {
  repoRoot: string;
  baseCommit: string;
  projectKey: string;
  maxSonarCandidates?: number;
  sonarPollMs?: number;
  sonarTimeoutMs?: number;
  onEvent?: (type: string, data: Record<string, unknown>) => void | Promise<void>;
}): CandidateArena {
  const prOps = createGithubPrOps({ repoRoot: options.repoRoot });
  return createCandidateArena({
    repoRoot: options.repoRoot,
    baseCommit: options.baseCommit,
    maxSonarCandidates: options.maxSonarCandidates ?? 2,
    onEvent: options.onEvent,
    pushAndOpenPr: async ({ worktree, branch, commit, title, body }) => {
      await prOps.pushBranch({ worktree, branch });
      return prOps.openDraftPr({ branch, commit, title, body });
    },
    verifySonar: async ({ baseCommit, candidateCommit, diffSha256, changedPaths, prNumber }) =>
      verifyCandidatePrSonar({
        projectKey: options.projectKey,
        pullRequest: prNumber,
        attestation: { baseCommit, candidateCommit, diffSha256, changedPaths },
        pollMs: options.sonarPollMs ?? 10_000,
        timeoutMs: options.sonarTimeoutMs ?? 600_000,
      }),
  });
}
