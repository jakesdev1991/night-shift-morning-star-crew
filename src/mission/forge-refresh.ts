/**
 * Forge refresh and target discovery for directed missions (Unit 3).
 *
 * After a verified promotion commits on the mission branch, Forge is
 * re-indexed from a detached worktree at the promoted commit (never from the
 * stale working tree) into the mission's CodebaseStore. The resulting index
 * is accepted only when both the index result and the store's current
 * generation name the promoted commit. On any failure this module returns
 * { ok: false } with a reason so the lifecycle can fail closed.
 *
 * Discovery reads new symbols from the fresh Forge index for the paths the
 * promotion changed. A symbol counts as new when its stable identity
 * (file, kind, qualified name) was not present at the promotion base commit.
 * Targets carry evidence components whose source names the Forge index,
 * generation, file, symbol, and promoted commit.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveBinary } from "../execution/binaries.ts";
import { indexRepository } from "../forge/indexer.ts";
import { extractFileSymbols } from "../forge/languages.ts";
import type { CodebaseStore } from "../forge/store.ts";
import type { CandidateTarget } from "./director.ts";

const exec = promisify(execFile);
const MAX_BASE_FILE_BYTES = 4_000_000;

export interface ForgeRefreshSuccess {
  ok: true;
  commit: string;
  generation: number;
  files: number;
  symbols: number;
  chunks: number;
  changed: string[];
  removed: string[];
}

export interface ForgeRefreshFailure {
  ok: false;
  expectedCommit: string;
  actualCommit: string | null;
  reason: string;
}

export type ForgeRefreshResult = ForgeRefreshSuccess | ForgeRefreshFailure;

export interface ForgeRefreshInput {
  repoRoot: string;
  /** Commit that must be indexed and must match the store's current commit. */
  commit: string;
  store: CodebaseStore;
  signal?: AbortSignal;
}

function gitFailure(error: unknown): string {
  const failure = error as { stderr?: string; stdout?: string; message?: string };
  return ((failure.stderr ?? "") + (failure.stdout ?? "")).trim() || failure.message || "git command failed";
}

function currentCommit(store: CodebaseStore): string | null {
  try {
    return store.current()?.commit ?? null;
  } catch {
    return null;
  }
}

async function git(gitBin: string, args: string[], cwd: string): Promise<string> {
  const result = await exec(gitBin, args, { cwd, maxBuffer: MAX_BASE_FILE_BYTES, timeout: 120_000 });
  return result.stdout;
}

/**
 * Re-index Forge from a detached worktree at `commit`, using the supplied
 * store. Fails closed when the index cannot be built or does not prove the
 * expected commit in both its result and the current store generation.
 */
export async function refreshForgeIndexForCommit(input: ForgeRefreshInput): Promise<ForgeRefreshResult> {
  const expected = input.commit.trim();
  if (!/^[a-f0-9]{40,64}$/.test(expected)) {
    return {
      ok: false,
      expectedCommit: expected,
      actualCommit: currentCommit(input.store),
      reason: `promoted commit is not a full commit id: ${expected || "(empty)"}`,
    };
  }
  if (!input.repoRoot.trim()) {
    return {
      ok: false,
      expectedCommit: expected,
      actualCommit: currentCommit(input.store),
      reason: "forge re-index requires a repository root",
    };
  }
  const gitBin = resolveBinary("git");
  const dir = await mkdtemp(join(tmpdir(), "ns-mission-forge-"));
  const worktree = join(dir, "worktree");
  let added = false;
  try {
    await git(gitBin, ["worktree", "add", "--detach", worktree, expected], input.repoRoot);
    added = true;
    const result = await indexRepository({
      root: worktree,
      store: input.store,
      commit: expected,
      signal: input.signal,
    });
    const stored = currentCommit(input.store);
    if (result.commit !== expected) {
      return {
        ok: false,
        expectedCommit: expected,
        actualCommit: stored,
        reason: `forge index reported commit ${result.commit}, expected promoted commit ${expected}`,
      };
    }
    if (stored !== expected) {
      return {
        ok: false,
        expectedCommit: expected,
        actualCommit: stored,
        reason: `forge index current commit is ${stored ?? "(none)"}, expected promoted commit ${expected}`,
      };
    }
    return {
      ok: true,
      commit: expected,
      generation: result.generation,
      files: result.files,
      symbols: result.symbols,
      chunks: result.chunks,
      changed: result.changed,
      removed: result.removed,
    };
  } catch (error) {
    return {
      ok: false,
      expectedCommit: expected,
      actualCommit: currentCommit(input.store),
      reason: `forge re-index failed at ${expected}: ${gitFailure(error).slice(0, 300)}`,
    };
  } finally {
    if (added) {
      try {
        await git(gitBin, ["worktree", "remove", "--force", worktree], input.repoRoot);
      } catch {
        // Best-effort cleanup; prune below removes stale metadata.
      }
    }
    await rm(dir, { recursive: true, force: true });
    if (added) {
      try {
        await git(gitBin, ["worktree", "prune"], input.repoRoot);
      } catch {
        // Best-effort; a failed prune does not hide the refresh result.
      }
    }
  }
}

export function forgeSymbolTargetId(file: string, kind: string, qualifiedName: string): string {
  return `forge:symbol:${file}#${kind}:${qualifiedName}`;
}

export function forgeFileTargetId(file: string): string {
  return `forge:file:${file}`;
}

export interface DiscoverForgeTargetsInput {
  repoRoot: string;
  store: CodebaseStore;
  /** Promoted commit whose fresh index is now current in the store. */
  commit: string;
  /** Promotion base commit used to decide which symbols are new. */
  baseCommit: string;
  /** Paths committed by the promotion. */
  changedPaths: string[];
  /** Index generation that must be current in the store. */
  generation: number;
}

export interface DiscoveredForgeTarget extends CandidateTarget {
  /** Forge provenance for this discovery row. */
  provenance: string;
}

export interface DiscoverForgeTargetsResult {
  targets: DiscoveredForgeTarget[];
}

function stableKey(kind: string, qualifiedName: string): string {
  return `${kind}:${qualifiedName}`;
}

async function baseFileSymbols(
  gitBin: string,
  repoRoot: string,
  baseCommit: string,
  path: string,
): Promise<{ exists: boolean; keys: Set<string> }> {
  if (!/^[a-f0-9]{40,64}$/.test(baseCommit)) return { exists: false, keys: new Set() };
  try {
    const content = await git(gitBin, ["show", `${baseCommit}:${path}`], repoRoot);
    const keys = new Set(extractFileSymbols(path, content).symbols.map((s) => stableKey(s.kind, s.qualifiedName)));
    return { exists: true, keys };
  } catch {
    return { exists: false, keys: new Set() };
  }
}

/**
 * Discover targets introduced by a promotion from the fresh Forge index.
 * The index must be current at `commit` and generation `generation`.
 */
export async function discoverForgeTargets(input: DiscoverForgeTargetsInput): Promise<DiscoverForgeTargetsResult> {
  const current = input.store.current();
  if (!current || current.commit !== input.commit || current.generation !== input.generation) {
    throw new Error(
      `forge discovery refused: store is at ${current ? `commit ${current.commit} generation ${current.generation}` : "no index"}, expected commit ${input.commit} generation ${input.generation}`,
    );
  }
  const gitBin = resolveBinary("git");
  const paths = [...new Set(input.changedPaths.map((path) => path.trim()).filter(Boolean))];
  const targets: DiscoveredForgeTarget[] = [];
  const seen = new Set<string>();

  for (const path of paths) {
    const info = input.store.fileInfo(path);
    if (!info) continue;
    const base = await baseFileSymbols(gitBin, input.repoRoot, input.baseCommit, path);
    const symbols = input.store.symbolsInFile(path, 100);
    for (const symbol of symbols) {
      if (base.keys.has(stableKey(symbol.kind, symbol.qualifiedName))) continue;
      const id = forgeSymbolTargetId(symbol.file, symbol.kind, symbol.qualifiedName);
      if (seen.has(id)) continue;
      seen.add(id);
      const source = `forge:index commit=${input.commit} generation=${input.generation} file=${symbol.file} symbol=${symbol.qualifiedName}`;
      targets.push({
        id,
        title: `New ${symbol.kind} ${symbol.qualifiedName} in ${symbol.file}`,
        evidence: [{ component: "forge-new-symbol", value: 0.7, source }],
        provenance: source,
      });
    }
    if (!base.exists && symbols.length === 0 && info.kind === "source") {
      const id = forgeFileTargetId(path);
      if (!seen.has(id)) {
        seen.add(id);
        const source = `forge:index commit=${input.commit} generation=${input.generation} file=${path}`;
        targets.push({
          id,
          title: `New source file ${path}`,
          evidence: [{ component: "forge-new-file", value: 0.7, source }],
          provenance: source,
        });
      }
    }
  }

  return { targets };
}
