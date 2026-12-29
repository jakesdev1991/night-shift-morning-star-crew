/**
 * Real mission promotion.
 *
 * Applies a verified unified-diff patch to a mission branch in a real Git
 * worktree at the recorded base commit, commits it, and advances the branch
 * only after the patch applied cleanly and the commit exists. Any missing
 * patch artifact, unresolvable base commit, dirty base mismatch, or apply
 * failure returns { ok: false } and leaves the mission branch unchanged.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveBinary } from "../execution/binaries.ts";

const exec = promisify(execFile);
const MAX_PATCH_BYTES = 2_000_000;

export interface PromotePatchRequest {
  repoRoot: string;
  missionBranch: string;
  baseCommit: string;
  patch: string | null | undefined;
  patchId: string;
  targetId: string;
  cycle: number;
}

export type PromotePatchResult =
  | { ok: true; commit: string; branch: string; baseCommit: string; changedPaths: string[] }
  | { ok: false; reason: string };

interface GitFailure {
  stdout?: string;
  stderr?: string;
  message?: string;
}

function failureText(error: unknown): string {
  const failure = error as GitFailure;
  return ((failure.stderr ?? "") + (failure.stdout ?? "")).trim() || failure.message || "git command failed";
}

async function git(gitBin: string, args: string[], cwd: string): Promise<string> {
  const result = await exec(gitBin, args, { cwd, maxBuffer: 4_000_000, timeout: 120_000 });
  return result.stdout;
}

function patchLooksLikeUnifiedDiff(patch: string): boolean {
  return /^diff --git .+/m.test(patch) || /^--- .+\r?\n\+\+\+ .+/m.test(patch);
}

/** Resolve a ref to a full commit object id, or return null. */
export async function resolveCommit(repoRoot: string, ref: string): Promise<string | null> {
  if (!repoRoot.trim() || !ref.trim()) return null;
  const gitBin = resolveBinary("git");
  try {
    const resolved = (await git(gitBin, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], repoRoot)).trim();
    return /^[a-f0-9]{40,64}$/.test(resolved) ? resolved : null;
  } catch {
    return null;
  }
}

export async function promotePatch(request: PromotePatchRequest): Promise<PromotePatchResult> {
  if (!request.repoRoot.trim()) return { ok: false, reason: "mission promotion requires a repository root" };
  const gitBin = resolveBinary("git");
  const branch = request.missionBranch.trim();
  if (!branch) return { ok: false, reason: "mission promotion requires a mission branch" };
  try {
    await git(gitBin, ["check-ref-format", "--branch", branch], request.repoRoot);
  } catch {
    return { ok: false, reason: `invalid mission branch name: ${branch}` };
  }
  const patch = request.patch;
  if (typeof patch !== "string" || !patch.trim()) {
    return { ok: false, reason: "no patch artifact supplied (a patch id is not a patch)" };
  }
  if (Buffer.byteLength(patch, "utf8") > MAX_PATCH_BYTES) {
    return { ok: false, reason: "patch artifact exceeds 2MB" };
  }
  if (!patchLooksLikeUnifiedDiff(patch)) {
    return { ok: false, reason: `patch artifact is not a unified diff (patchId=${request.patchId || "none"})` };
  }
  const base = await resolveCommit(request.repoRoot, request.baseCommit);
  if (!base) {
    return { ok: false, reason: `recorded base commit is missing or not resolvable: ${request.baseCommit || "(empty)"}` };
  }
  const ref = `refs/heads/${branch}`;
  let branchExists = false;
  try {
    const head = (await git(gitBin, ["rev-parse", "--verify", "--end-of-options", ref], request.repoRoot)).trim();
    branchExists = true;
    if (head !== base) {
      return { ok: false, reason: `mission branch ${branch} is at ${head}, not the recorded base ${base}` };
    }
  } catch {
    branchExists = false;
  }

  const dir = await mkdtemp(join(tmpdir(), "ns-mission-promote-"));
  const worktree = join(dir, "worktree");
  const patchFile = join(dir, "candidate.patch");
  let added = false;
  let newCommit = "";
  let changedPaths: string[] = [];
  try {
    await writeFile(patchFile, patch, { mode: 0o400 });
    await git(gitBin, ["worktree", "add", "--detach", worktree, base], request.repoRoot);
    added = true;
    try {
      await git(gitBin, ["apply", "--check", "--", patchFile], worktree);
    } catch (error) {
      return { ok: false, reason: `patch does not apply cleanly to ${base}: ${failureText(error).slice(0, 300)}` };
    }
    await git(gitBin, ["apply", "--", patchFile], worktree);
    await git(gitBin, ["add", "-N", "--", "."], worktree);
    const changed = await git(gitBin, ["diff", "--name-only", "-z", "--", "."], worktree);
    changedPaths = changed.split("\0").filter(Boolean);
    if (changedPaths.length === 0) {
      return { ok: false, reason: "patch applies but changes no files" };
    }
    await git(gitBin, ["add", "--", ...changedPaths], worktree);
    const safeTarget = request.targetId.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 60);
    const safePatch = request.patchId.replace(/[^A-Za-z0-9._:-]+/g, "-").slice(0, 80);
    const message = `mission(${request.cycle}): promote ${safeTarget} [${safePatch}]`;
    await git(
      gitBin,
      [
        "-c", "user.name=Night Shift Mission Director",
        "-c", "user.email=mission-director@localhost",
        "-c", "commit.gpgsign=false",
        "commit", "--no-verify", "-q", "-m", message,
      ],
      worktree,
    );
    newCommit = (await git(gitBin, ["rev-parse", "--verify", "HEAD^{commit}"], worktree)).trim();
    if (!/^[a-f0-9]{40,64}$/.test(newCommit)) {
      return { ok: false, reason: "promotion commit could not be resolved" };
    }
  } catch (error) {
    return { ok: false, reason: `promotion failed before branch update: ${failureText(error).slice(0, 300)}` };
  } finally {
    if (added) {
      try {
        await git(gitBin, ["worktree", "remove", "--force", worktree], request.repoRoot);
      } catch {
        // Best-effort cleanup; the temp dir removal below still runs.
      }
    }
    await rm(dir, { recursive: true, force: true });
  }

  try {
    // Atomic compare-and-swap: update the mission branch only if it is still
    // absent (new branch) or still at the recorded base commit.
    if (branchExists) {
      await git(gitBin, ["update-ref", ref, newCommit, base], request.repoRoot);
    } else {
      await git(gitBin, ["update-ref", ref, newCommit, "0".repeat(base.length)], request.repoRoot);
    }
  } catch (error) {
    return { ok: false, reason: `could not advance mission branch ${branch}: ${failureText(error).slice(0, 200)}` };
  }

  return { ok: true, commit: newCommit, branch, baseCommit: base, changedPaths };
}
