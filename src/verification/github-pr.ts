/**
 * Real GitHub branch / PR / merge operations for the candidate arena.
 *
 * Every operation goes through an explicit absolute binary (git, gh) with a
 * scrubbed environment, never a shell string. Candidate work reaches main
 * only through a pull request that the arena opened for that candidate
 * commit; merges refuse a PR whose head is not the exact verified candidate
 * commit.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolveBinary } from "../execution/binaries.ts";
import { scrubEnv } from "../execution/tirion.ts";

const execFileAsync = promisify(execFile);

export interface CommandResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (
  file: string,
  args: string[],
  options: { cwd: string; timeoutMs?: number; env?: NodeJS.ProcessEnv },
) => Promise<CommandResult>;

export const execCommand: CommandRunner = async (file, args, options) => {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, {
      cwd: options.cwd,
      timeout: options.timeoutMs ?? 120_000,
      maxBuffer: 4_000_000,
      env: options.env ?? process.env,
    });
    return { ok: true, exitCode: 0, stdout, stderr };
  } catch (error) {
    const failure = error as { code?: unknown; stdout?: string; stderr?: string; killed?: boolean; message?: string };
    return {
      ok: false,
      exitCode: typeof failure.code === "number" ? failure.code : null,
      stdout: failure.stdout ?? "",
      stderr: failure.stderr || failure.message || (failure.killed ? "command timed out" : "command failed"),
    };
  }
};

const SAFE_BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,120}$/;

export function assertBranchName(name: string): string {
  if (!SAFE_BRANCH.test(name) || name.includes("..") || name.endsWith(".lock")) {
    throw new Error(`invalid branch name: ${name}`);
  }
  return name;
}

export function parsePrNumber(prUrl: string): number {
  const match = /\/pull\/(\d+)/.exec(prUrl);
  if (!match) throw new Error(`cannot parse PR number from gh output: ${prUrl.slice(0, 120)}`);
  const number = Number(match[1]);
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error(`invalid PR number: ${match[1]}`);
  return number;
}

export interface GithubPrOps {
  /** Push the worktree HEAD commit to origin as a new branch. */
  pushBranch(input: { worktree: string; branch: string }): Promise<void>;
  /** Open a draft PR for the branch and verify its head is the expected commit. */
  openDraftPr(input: { branch: string; commit: string; title: string; body: string; base?: string }): Promise<{ prNumber: number; prUrl: string }>;
  /** Close an unmerged candidate PR and delete its remote branch. */
  closePr(input: { prNumber: number; comment: string }): Promise<void>;
  /** Merge a PR only when its head is the exact expected commit; returns the merge commit. */
  mergePr(input: { prNumber: number; expectedCommit: string }): Promise<{ mergeCommit: string; state: string }>;
}

export function createGithubPrOps(options: {
  repoRoot: string;
  run?: CommandRunner;
  env?: NodeJS.ProcessEnv;
  ghBin?: string;
  gitBin?: string;
  sleep?: (ms: number) => Promise<void>;
  mergeableAttempts?: number;
}): GithubPrOps {
  const run = options.run ?? execCommand;
  const baseEnv = options.env ?? process.env;
  const env = scrubEnv(baseEnv);
  const gitBin = options.gitBin ?? resolveBinary("git", baseEnv);
  const ghBin = options.ghBin ?? resolveBinary("gh", baseEnv);
  const repoRoot = options.repoRoot;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const mergeableAttempts = options.mergeableAttempts ?? 6;

  const fail = (label: string, result: CommandResult): Error =>
    new Error(`${label} failed (exit ${result.exitCode ?? "null"}): ${(result.stderr || result.stdout).trim().slice(0, 300)}`);

  const viewPr = async (prNumber: number, fields: string): Promise<Record<string, unknown>> => {
    const result = await run(ghBin, ["pr", "view", String(prNumber), "--json", fields], { cwd: repoRoot, env, timeoutMs: 60_000 });
    if (!result.ok) throw fail(`gh pr view #${prNumber}`, result);
    try {
      return JSON.parse(result.stdout) as Record<string, unknown>;
    } catch {
      throw new Error(`gh pr view #${prNumber} returned unparseable JSON`);
    }
  };

  return {
    pushBranch: async ({ worktree, branch }) => {
      assertBranchName(branch);
      const result = await run(gitBin, ["push", "origin", `HEAD:refs/heads/${branch}`], { cwd: worktree, env, timeoutMs: 180_000 });
      if (!result.ok) throw fail(`git push ${branch}`, result);
    },

    openDraftPr: async ({ branch, commit, title, body, base = "main" }) => {
      assertBranchName(branch);
      const result = await run(ghBin, ["pr", "create", "--draft", "--base", base, "--head", branch, "--title", title, "--body", body], {
        cwd: repoRoot, env, timeoutMs: 90_000,
      });
      if (!result.ok) throw fail("gh pr create", result);
      const urlMatch = /https:\/\/github\.com\/\S+\/pull\/\d+/.exec(result.stdout);
      if (!urlMatch) throw new Error(`gh pr create did not print a PR URL: ${result.stdout.trim().slice(0, 200)}`);
      const prUrl = urlMatch[0];
      const prNumber = parsePrNumber(prUrl);
      const view = await viewPr(prNumber, "headRefOid,state");
      if (view.headRefOid !== commit) {
        throw new Error(`PR #${prNumber} head ${String(view.headRefOid)} does not match candidate commit ${commit}`);
      }
      return { prNumber, prUrl };
    },

    closePr: async ({ prNumber, comment }) => {
      const result = await run(ghBin, ["pr", "close", String(prNumber), "--comment", comment, "--delete-branch"], {
        cwd: repoRoot, env, timeoutMs: 90_000,
      });
      if (!result.ok) throw fail(`gh pr close #${prNumber}`, result);
    },

    mergePr: async ({ prNumber, expectedCommit }) => {
      let mergeable = "";
      let isDraft = false;
      for (let attempt = 1; attempt <= mergeableAttempts; attempt += 1) {
        const view = await viewPr(prNumber, "state,headRefOid,mergeable,mergeStateStatus,isDraft");
        if (view.state !== "OPEN") throw new Error(`PR #${prNumber} is ${String(view.state)}, not OPEN`);
        if (view.headRefOid !== expectedCommit) {
          throw new Error(`PR #${prNumber} head ${String(view.headRefOid)} does not match candidate commit ${expectedCommit}`);
        }
        isDraft = view.isDraft === true;
        mergeable = String(view.mergeable ?? "UNKNOWN");
        if (mergeable === "MERGEABLE") break;
        if (mergeable === "CONFLICTING") throw new Error(`PR #${prNumber} is CONFLICTING (${String(view.mergeStateStatus)}); refusing to merge`);
        if (attempt < mergeableAttempts) await sleep(3_000);
      }
      if (mergeable !== "MERGEABLE") throw new Error(`PR #${prNumber} mergeability is ${mergeable || "UNKNOWN"}; refusing to merge`);
      if (isDraft) {
        // Candidate PRs stay draft while gates evaluate; GitHub refuses to
        // merge a draft, so mark it ready first (proven live: PR #71).
        const ready = await run(ghBin, ["pr", "ready", String(prNumber)], { cwd: repoRoot, env, timeoutMs: 60_000 });
        if (!ready.ok) throw fail(`gh pr ready #${prNumber}`, ready);
      }
      const merge = await run(ghBin, ["pr", "merge", String(prNumber), "--merge", "--delete-branch"], { cwd: repoRoot, env, timeoutMs: 120_000 });
      if (!merge.ok) {
        // The merge may have landed even if local branch cleanup failed.
        const after = await viewPr(prNumber, "state,mergeCommit");
        if (after.state === "MERGED") {
          const oid = (after.mergeCommit as { oid?: string } | null)?.oid;
          if (oid) return { mergeCommit: oid, state: "MERGED" };
        }
        throw fail(`gh pr merge #${prNumber}`, merge);
      }
      const after = await viewPr(prNumber, "state,mergeCommit");
      const oid = (after.mergeCommit as { oid?: string } | null)?.oid;
      if (after.state !== "MERGED" || !oid || !/^[a-f0-9]{40,64}$/.test(oid)) {
        throw new Error(`PR #${prNumber} merge reported state=${String(after.state)} mergeCommit=${String(oid)}`);
      }
      return { mergeCommit: oid, state: "MERGED" };
    },
  };
}
