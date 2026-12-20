import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const exec = promisify(execFile);
export interface PatchTrial {
  changedPaths: string[];
  diff: string;
  testsPassed: boolean;
  testExitCode: number | null;
  testOutput: string;
}

/**
 * Applies a supplied patch and runs a trusted command in a detached Git
 * worktree. This isolates tracked working-tree changes, NOT processes,
 * network, credentials, Git metadata, or writes outside the worktree.
 * Never use it to execute untrusted candidates without an OS sandbox.
 */
export async function trialPatch(options: {
  repo: string; baseCommit: string; patch: string;
  testCommand: { file: string; args: string[]; timeoutMs?: number };
}): Promise<PatchTrial> {
  if (!options.baseCommit.trim() || !options.patch.trim() || options.patch.length > 2_000_000 || !options.testCommand.file.trim()) {
    throw new Error("invalid patch trial");
  }
  const timeout = options.testCommand.timeoutMs ?? 120_000;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 1_800_000) throw new Error("invalid test timeout");
  // Resolve first and pass a full object id, not a user-controlled git option.
  const base = (await exec("git", ["rev-parse", "--verify", "--end-of-options", `${options.baseCommit}^{commit}`], { cwd: options.repo })).stdout.trim();
  if (!/^[a-f0-9]{40,64}$/.test(base)) throw new Error("invalid base commit");
  const dir = await mkdtemp(join(tmpdir(), "night-shift-trial-"));
  const worktree = join(dir, "worktree");
  const patchFile = join(dir, "candidate.patch");
  let added = false;
  try {
    await writeFile(patchFile, options.patch, { mode: 0o600 });
    await exec("git", ["worktree", "add", "--detach", worktree, base], { cwd: options.repo });
    added = true;
    await exec("git", ["apply", "--", patchFile], { cwd: worktree });
    // Include newly created files in the diff without staging their contents.
    await exec("git", ["add", "-N", "--", "."], { cwd: worktree });
    const changed = await exec("git", ["diff", "--name-only", "-z", "--"], { cwd: worktree, maxBuffer: 4_000_000 });
    const diff = await exec("git", ["diff", "--binary", "--"], { cwd: worktree, maxBuffer: 4_000_000 });
    let testsPassed = false, testExitCode: number | null = null, testOutput = "";
    try {
      const test = await exec(options.testCommand.file, options.testCommand.args, { cwd: worktree, timeout, maxBuffer: 1_000_000 });
      testsPassed = true; testExitCode = 0; testOutput = test.stdout + test.stderr;
    } catch (error) {
      const failure = error as { code?: unknown; stdout?: string; stderr?: string };
      testExitCode = typeof failure.code === "number" ? failure.code : null;
      testOutput = (failure.stdout ?? "") + (failure.stderr ?? "");
    }
    return { changedPaths: changed.stdout.split("\0").filter(Boolean), diff: diff.stdout, testsPassed, testExitCode, testOutput };
  } finally {
    if (added) await exec("git", ["worktree", "remove", "--force", worktree], { cwd: options.repo });
    await rm(dir, { recursive: true, force: true });
  }
}
