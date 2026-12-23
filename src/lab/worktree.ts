import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveBinary } from "../execution/binaries.ts";

const exec = promisify(execFile);

export type PatchPreview =
  | { ok: true; changedPaths: string[]; mode: string }
  | { ok: false; reason: string };

/**
 * Patch application modes tried in order: strict `git apply`, then hunk-count
 * recount (a model-written diff often miscounts hunk lines while the context
 * itself is exact), then whitespace-tolerant recount. The mode actually used
 * is returned so candidate evaluation applies the same patch the same way.
 */
export const PATCH_APPLY_MODES: readonly (readonly string[])[] = [
  [],
  ["--recount"],
  ["--recount", "--ignore-whitespace"],
];

/**
 * Dry-run a candidate patch in a detached worktree at the base commit: it
 * must apply with `git apply` and change at least one file. Returns the
 * observed changed paths, or the concrete reason it was rejected.
 */
export async function previewPatch(options: { repo: string; baseCommit: string; patch: string }): Promise<PatchPreview> {
  if (!options.baseCommit.trim() || !options.patch.trim()) return { ok: false, reason: "empty patch or base commit" };
  if (options.patch.length > 2_000_000) return { ok: false, reason: "patch exceeds 2MB" };
  const git = resolveBinary("git");
  let base: string;
  try {
    base = (await exec(git, ["rev-parse", "--verify", "--end-of-options", `${options.baseCommit}^{commit}`], { cwd: options.repo })).stdout.trim();
  } catch (error) {
    return { ok: false, reason: `base commit not resolvable: ${(error as Error).message.slice(0, 120)}` };
  }
  if (!/^[a-f0-9]{40,64}$/.test(base)) return { ok: false, reason: "base commit is not a full object id" };
  const dir = await mkdtemp(join(tmpdir(), "night-shift-preview-"));
  const worktree = join(dir, "worktree");
  const patchFile = join(dir, "candidate.patch");
  let added = false;
  try {
    await writeFile(patchFile, options.patch, { mode: 0o400 });
    await exec(git, ["worktree", "add", "--detach", worktree, base], { cwd: options.repo });
    added = true;
    let mode = "";
    let applyError = "";
    for (const candidateMode of PATCH_APPLY_MODES) {
      try {
        await exec(git, ["apply", ...candidateMode, "--", patchFile], { cwd: worktree, maxBuffer: 4_000_000 });
        mode = candidateMode.join(" ").trim() || "strict";
        break;
      } catch (error) {
        const failure = error as { stderr?: string; stdout?: string };
        applyError = ((failure.stderr ?? "") + (failure.stdout ?? "")).trim().slice(0, 300) || "git apply failed";
      }
    }
    if (!mode) return { ok: false, reason: applyError };
    await exec(git, ["add", "-N", "--", "."], { cwd: worktree });
    const changed = await exec(git, ["diff", "--name-only", "-z", "--", "."], { cwd: worktree, maxBuffer: 4_000_000 });
    const changedPaths = changed.stdout.split("\0").filter(Boolean);
    if (changedPaths.length === 0) return { ok: false, reason: "patch applies but changes no files" };
    return { ok: true, changedPaths, mode };
  } catch (error) {
    return { ok: false, reason: (error as Error).message.slice(0, 200) };
  } finally {
    if (added) {
      try {
        await exec(git, ["worktree", "remove", "--force", worktree], { cwd: options.repo });
      } catch {
        // Best-effort cleanup; the temp dir removal below still runs.
      }
    }
    await rm(dir, { recursive: true, force: true });
  }
}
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
