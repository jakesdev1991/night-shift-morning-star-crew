/**
 * Morningstar CIE — THE FORGE facade.
 *
 * One shared, evidence-backed interface for every crew role. The repository
 * is the source of truth; the index, dependency graph and context packages
 * are navigation and reasoning aids that always carry provenance.
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { buildAtlas, collectRepositoryFiles, isTestFile, type RepositoryAtlas } from "./atlas.ts";
import { gitHead, indexRepository, type IndexResult } from "./indexer.ts";
import { hybridRetrieve, type RetrievalResult } from "./retrieve.ts";
import {
  auditClaims,
  readVerifiedSource,
  safeRelativePath,
  verifyHit,
  type ClaimAudit,
  type EvidenceItem,
  type VerifiedSource,
} from "./evidence.ts";
import { composeContext, type ContextPackage } from "./context.ts";
import { CodebaseStore, type SymbolHit, type TextHit } from "./store.ts";
import { sha256 } from "./languages.ts";
import { runTestsDetailed, type TestRunResult } from "../verification/tests.ts";
import { reviewApproved, type ReviewChecklist } from "../verification/review.ts";
import { applyPatchToContent, parseUnifiedPatch, type PlannedFileChange } from "./patch.ts";
import { planTaskDag, readyTasks, type TaskPlan, type TaskSpec } from "./task-dag.ts";
import {
  LspClient, applyTextEdits, checkLspAvailability, resolveLspConfig, uriToRepoRelative,
  type LspAvailability, type LspDiagnostic, type LspServerConfig, type LspServerKind, type LspWorkspaceEditPreview,
} from "./lsp.ts";

export interface ForgeOptions {
  root: string;
  /** SQLite index path; defaults to <root>/.forge/codebase.db. */
  dbPath?: string;
  /** Existing store (tests, shared index). */
  store?: CodebaseStore;
  /** Embedder for new chunks; optional — the engine works lexically without it. */
  embed?: (texts: string[], signal?: AbortSignal) => Promise<number[][]>;
  /** Embedding model identity for `embed` and stored vectors (required with embed). */
  embedModel?: string;
  /** Query embedder enabling the vector retrieval list. */
  embedQuery?: (query: string, signal?: AbortSignal) => Promise<number[]>;
  /** Cross-encoder reranker over fused candidates. */
  rerank?: (query: string, documents: Array<{ text: string; file: string }>) => Promise<number[]>;
}

export interface EditResult {
  file: string;
  created?: boolean;
  beforeSha256: string | null;
  afterSha256: string;
  bytes: number;
  reindexRequired: boolean;
}

export interface DependencyReport {
  target: string;
  files: string[];
  imports: Array<{ fromFile: string; specifier: string; toFile: string | null; resolution: string }>;
  directImporters: Array<{ fromFile: string; resolution: string }>;
  transitiveImporters: Array<{ file: string; depth: number }>;
  unresolved: Array<{ fromFile: string; specifier: string }>;
  symbols: Array<{ file: string; name: string; kind: string; startLine: number; endLine: number; parser: string; parserConfidence: number }>;
  notes: string[];
}

export interface ImpactReport {
  files: Array<{
    file: string;
    directImporters: string[];
    transitiveImporters: string[];
    affectedTests: string[];
    symbols: number;
  }>;
  notes: string[];
}

/** Resolve a repo-relative path to an absolute path inside root; null when unsafe. */
function resolveSafe(root: string, file: string): string | null {
  if (!safeRelativePath(file)) return null;
  const full = join(root, file);
  if (!full.startsWith(root.endsWith("/") ? root : `${root}/`) && full !== root) return null;
  return full;
}

export interface ConstructJournalEntryPublic {
  seq: number;
  file: string;
  action: "create" | "modify" | "delete";
  beforeSha256: string | null;
  afterSha256: string | null;
  at: string;
}

interface ConstructJournalEntry extends ConstructJournalEntryPublic {
  beforeContent: string | null;
}

export interface ApplyPatchFileResult {
  path: string;
  action: "add" | "modify" | "delete";
  beforeSha256: string | null;
  afterSha256: string | null;
  hunks: number;
}

export interface ApplyPatchResult {
  dryRun: boolean;
  files: ApplyPatchFileResult[];
}

export interface RollbackResult {
  reverted: Array<{ file: string; action: "create" | "modify" | "delete"; restored: "deleted" | "rewritten" }>;
}

export interface SecurityFinding {
  file: string;
  line: number;
  pattern: string;
  redacted: string;
}

export interface SecurityScanResult {
  scannedFiles: number;
  skippedFiles: number;
  findings: SecurityFinding[];
}

export interface NpmScriptResult {
  script: string;
  ok: boolean;
  exitCode: number | null;
  durationMs: number;
  output: string;
}

const execGit = promisify(execFile);
const execNpm = promisify(execFile);

/** Write planned file changes atomically per file; on any error restore previous contents best-effort. */
async function writeBatchWithRollback(root: string, planned: PlannedFileChange[]): Promise<void> {
  const written: PlannedFileChange[] = [];
  try {
    for (const change of planned) {
      const full = resolveSafe(root, change.path);
      if (!full) throw new Error(`unsafe path: ${change.path}`);
      if (change.afterContent === null) {
        await unlink(full);
      } else {
        await mkdir(dirname(full), { recursive: true });
        const tmp = `${full}.forge-tmp`;
        await writeFile(tmp, change.afterContent, "utf8");
        await rename(tmp, full);
      }
      written.push(change);
    }
  } catch (error) {
    for (const change of written.reverse()) {
      const full = resolveSafe(root, change.path);
      if (!full) continue;
      try {
        if (change.beforeContent === null) await unlink(full);
        else {
          const tmp = `${full}.forge-restore-tmp`;
          await writeFile(tmp, change.beforeContent, "utf8");
          await rename(tmp, full);
        }
      } catch { /* best-effort restore; original error reports the failure */ }
    }
    throw new Error(`batch write failed after ${written.length} file(s); previous contents restored best-effort: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const SECRET_PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: "private-key", re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/ },
  { name: "aws-access-key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "github-token", re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/ },
  { name: "nvidia-api-key", re: /\bnvapi-[A-Za-z0-9_-]{20,}\b/ },
  { name: "assigned-secret", re: /\b(?:api[_-]?key|secret|token|password)\b\s*[:=]\s*["'][^"'\s]{12,}["']/i },
];

function redactSecretMatch(match: string): string {
  // Never echo a secret value: keep only an opaque prefix marker.
  return match.length > 8 ? `${match.slice(0, 3)}…[redacted]` : "[redacted]";
}

export class Forge {
  readonly root: string;
  readonly store: CodebaseStore;
  readonly dbPath: string | null;
  private readonly embed?: ForgeOptions["embed"];
  private readonly embedModel?: string;
  private readonly embedQuery?: ForgeOptions["embedQuery"];
  private readonly rerank?: ForgeOptions["rerank"];
  private readonly journal: ConstructJournalEntry[] = [];
  private journalSeq = 0;
  private static readonly MAX_JOURNAL_ENTRIES = 200;

  private recordJournal(entry: Omit<ConstructJournalEntry, "seq" | "at">): void {
    this.journal.push({ ...entry, seq: this.journalSeq, at: new Date().toISOString() });
    this.journalSeq += 1;
    while (this.journal.length > Forge.MAX_JOURNAL_ENTRIES) this.journal.shift();
  }

  private async git(args: string[]): Promise<{ stdout: string; stderr: string }> {
    return execGit("git", args, { cwd: this.root, maxBuffer: 4_000_000 });
  }

  constructor(options: ForgeOptions) {
    this.root = options.root;
    this.dbPath = options.dbPath ?? null;
    this.store = options.store ?? CodebaseStore.open(options.dbPath ?? join(options.root, ".forge", "codebase.db"));
    this.embed = options.embed;
    this.embedModel = options.embedModel;
    this.embedQuery = options.embedQuery;
    this.rerank = options.rerank;
  }

  static open(root: string, options: Partial<ForgeOptions> = {}): Forge {
    return new Forge({ root, ...options });
  }

  close(): void {
    this.store.close();
  }

  index(options: { commit?: string; force?: boolean; signal?: AbortSignal; embed?: ForgeOptions["embed"] | false } = {}): Promise<IndexResult> {
    // `embed: false` explicitly requests a lexical-only index even when an
    // embedder is configured on this Forge (opt-in embedding policy).
    const embed = options.embed === false ? undefined : options.embed ?? this.embed;
    return indexRepository({
      root: this.root,
      store: this.store,
      commit: options.commit,
      force: options.force,
      signal: options.signal,
      embed,
      embedModel: embed && this.embedModel ? this.embedModel : undefined,
    });
  }

  private requireIndex(): { generation: number; commit: string } {
    const current = this.store.current();
    if (!current) throw new Error("forge index is empty: run forge.index() or indexRepository() first");
    return current;
  }

  readonly discover = {
    scanRepository: async (options: { maxFiles?: number; maxBytesPerFile?: number } = {}): Promise<RepositoryAtlas> => {
      const collected = await collectRepositoryFiles(this.root, options);
      return buildAtlas(this.root, await gitHead(this.root), collected);
    },
    searchSymbols: async (query: string, limit = 20): Promise<SymbolHit[]> => {
      this.requireIndex();
      return this.store.searchSymbols(query, limit);
    },
    searchText: async (query: string, limit = 20): Promise<TextHit[]> => {
      this.requireIndex();
      return this.store.searchText(query, limit);
    },
    retrieve: async (query: string, limit = 10): Promise<RetrievalResult> => {
      this.requireIndex();
      return hybridRetrieve(this.store, { query, limit, embedQuery: this.embedQuery, embedModel: this.embedModel, rerank: this.rerank });
    },
  };

  readonly investigate = {
    readSource: async (file: string, startLine?: number, endLine?: number): Promise<VerifiedSource> =>
      readVerifiedSource(this.root, file, { startLine, endLine }),

    traceDependencies: async (target: string): Promise<DependencyReport> => {
      this.requireIndex();
      const notes: string[] = [];
      const files: string[] = [];
      if (this.store.fileInfo(target)) {
        files.push(target);
      } else {
        const matched = this.store.searchSymbols(target, 5);
        for (const symbol of matched) {
          if (!files.includes(symbol.file)) files.push(symbol.file);
        }
        if (!files.length) notes.push(`target "${target}" is neither an indexed file nor an indexed symbol`);
      }
      const imports: DependencyReport["imports"] = [];
      const directImporters: DependencyReport["directImporters"] = [];
      const unresolved: DependencyReport["unresolved"] = [];
      const symbols: DependencyReport["symbols"] = [];
      for (const file of files) {
        const neighbors = this.store.neighbors(file);
        for (const i of neighbors.imports) {
          imports.push({ fromFile: file, specifier: i.specifier, toFile: i.toFile, resolution: i.resolution });
          if (i.resolution === "unresolved") unresolved.push({ fromFile: file, specifier: i.specifier });
        }
        for (const i of neighbors.importers) directImporters.push({ fromFile: i.fromFile, resolution: i.resolution });
        for (const symbol of this.store.symbolsInFile(file, 100)) {
          symbols.push({ file, name: symbol.name, kind: symbol.kind, startLine: symbol.startLine, endLine: symbol.endLine, parser: symbol.parser, parserConfidence: symbol.parserConfidence });
        }
      }
      // Transitive importers (BFS, bounded, resolution retained).
      const transitive: DependencyReport["transitiveImporters"] = [];
      const seen = new Set<string>(files);
      let frontier = directImporters.map((d) => d.fromFile);
      for (let depth = 1; depth <= 4 && frontier.length; depth += 1) {
        const next: string[] = [];
        for (const file of frontier) {
          if (seen.has(file) || transitive.length >= 100) continue;
          seen.add(file);
          transitive.push({ file, depth });
          for (const imp of this.store.neighbors(file).importers) next.push(imp.fromFile);
        }
        frontier = [...new Set(next)];
      }
      const heuristicDirect = directImporters.filter((d) => d.resolution !== "static").length;
      if (heuristicDirect) notes.push(`${heuristicDirect} direct importer edge(s) are heuristic, not static resolution`);
      if (unresolved.length) notes.push(`${unresolved.length} import(s) unresolved: listed as unknown, not dependency`);
      return { target, files, imports, directImporters, transitiveImporters: transitive, unresolved, symbols, notes };
    },

    analyzeImpact: async (inputFiles: string[]): Promise<ImpactReport> => {
      this.requireIndex();
      const reports: ImpactReport["files"] = [];
      const notes: string[] = [];
      const allTestFiles = this.store.pathsByKind("test");
      for (const file of inputFiles) {
        const traced = await this.investigate.traceDependencies(file);
        if (!traced.files.length) {
          reports.push({ file, directImporters: [], transitiveImporters: [], affectedTests: [], symbols: 0 });
          notes.push(`${file} is not in the index; impact is unknown`);
          continue;
        }
        const affected = new Set<string>([...traced.directImporters.map((d) => d.fromFile), ...traced.transitiveImporters.map((t) => t.file)]);
        const affectedTests = new Set<string>([...affected].filter((f) => allTestFiles.includes(f) || isTestFile(f)));
        // Tests that mention the file basename in indexed text (heuristic coverage signal).
        const base = file.split("/").pop() ?? file;
        for (const hit of this.store.searchText(base, 20)) {
          if (allTestFiles.includes(hit.file)) affectedTests.add(hit.file);
        }
        reports.push({
          file,
          directImporters: traced.directImporters.map((d) => `${d.fromFile}${d.resolution === "static" ? "" : ` [${d.resolution}]`}`),
          transitiveImporters: traced.transitiveImporters.map((t) => `${t.file} (depth ${t.depth})`),
          affectedTests: [...affectedTests].sort((a, b) => a.localeCompare(b)),
          symbols: traced.symbols.length,
        });
      }
      notes.push("impact is derived from indexed imports; dynamic/runtime dispatch is unknown unless a test or execution proves it");
      return { files: reports, notes };
    },

    retrieveContext: async (task: string, maxChars = 16_000, signal?: AbortSignal): Promise<ContextPackage> =>
      composeContext({ root: this.root, task, store: this.store, maxChars, embedQuery: this.embedQuery, embedModel: this.embedModel, rerank: this.rerank, signal }),

    auditClaims: async (claims: Array<{ claim: string; citations: string[] }>): Promise<ClaimAudit[]> =>
      auditClaims(this.root, claims),

    verifyHit: async (hit: { file: string; startLine: number; endLine: number; contentHash: string | null }): Promise<EvidenceItem> =>
      verifyHit(this.root, this.store, hit),
  };

  readonly construct = {
    createFile: async (file: string, content: string): Promise<EditResult> => {
      const full = resolveSafe(this.root, file);
      if (!full) throw new Error(`unsafe path: ${file}`);
      if (existsSync(full)) throw new Error(`file already exists: ${file}`);
      await mkdir(dirname(full), { recursive: true });
      const afterSha = sha256(content);
      await writeFile(full, content, { encoding: "utf8", flag: "wx" });
      this.recordJournal({ file, action: "create", beforeContent: null, beforeSha256: null, afterSha256: afterSha });
      return { file, created: true, beforeSha256: null, afterSha256: afterSha, bytes: Buffer.byteLength(content), reindexRequired: true };
    },

    /** Hash-checked exact-text edit. Refuses stale content and ambiguous matches. */
    editFile: async (input: { path: string; expectedSha256: string; edits: Array<{ oldText: string; newText: string }> }): Promise<EditResult> => {
      const full = resolveSafe(this.root, input.path);
      if (!full) throw new Error(`unsafe path: ${input.path}`);
      let before: string;
      try {
        before = await readFile(full, "utf8");
      } catch {
        throw new Error(`cannot edit missing file: ${input.path}`);
      }
      const beforeSha = sha256(before);
      if (beforeSha !== input.expectedSha256) {
        throw new Error(`stale edit: ${input.path} is sha256:${beforeSha}, expected ${input.expectedSha256}`);
      }
      let next = before;
      for (const edit of input.edits) {
        if (!edit.oldText.length) throw new Error("edit oldText must not be empty");
        const first = next.indexOf(edit.oldText);
        if (first < 0) throw new Error(`edit oldText not found in ${input.path}`);
        if (next.indexOf(edit.oldText, first + 1) >= 0) throw new Error(`edit oldText is ambiguous in ${input.path}: matches multiple locations`);
        next = `${next.slice(0, first)}${edit.newText}${next.slice(first + edit.oldText.length)}`;
      }
      const tmp = `${full}.forge-tmp`;
      await writeFile(tmp, next, "utf8");
      await rename(tmp, full);
      const afterSha = sha256(next);
      this.recordJournal({ file: input.path, action: "modify", beforeContent: before, beforeSha256: beforeSha, afterSha256: afterSha });
      return { file: input.path, beforeSha256: beforeSha, afterSha256: afterSha, bytes: Buffer.byteLength(next), reindexRequired: true };
    },

    /** Journal of construction operations (most recent last; in-memory for this Forge instance). */
    history: (): ConstructJournalEntryPublic[] => this.journal.map(({ beforeContent: _bc, ...rest }) => rest),

    /**
     * Apply a unified diff (add/modify/delete) with strict hunk matching,
     * optional expected base hashes, dry-run planning and all-or-nothing
     * writes. Any conflict refuses the whole patch before touching disk.
     */
    applyPatch: async (input: { patch: string; expectedHashes?: Record<string, string>; dryRun?: boolean }): Promise<ApplyPatchResult> => {
      const parsed = parseUnifiedPatch(input.patch);
      const planned: PlannedFileChange[] = [];
      const seen = new Set<string>();
      for (const file of parsed) {
        if (seen.has(file.path)) throw new Error(`patch conflict: duplicate file section for ${file.path}`);
        seen.add(file.path);
        const full = resolveSafe(this.root, file.path);
        if (!full) throw new Error(`patch conflict: unsafe path ${file.path}`);
        const exists = existsSync(full);
        const beforeContent = exists ? await readFile(full, "utf8") : null;
        const expected = input.expectedHashes?.[file.path];
        if (expected !== undefined) {
          if (beforeContent === null) throw new Error(`patch conflict: expected base hash for ${file.path} but the file does not exist`);
          if (sha256(beforeContent) !== expected) {
            throw new Error(`patch conflict: stale base for ${file.path} (current sha256:${sha256(beforeContent)}, expected ${expected})`);
          }
        }
        const afterContent = applyPatchToContent(beforeContent, file);
        planned.push({ path: file.path, action: file.action, beforeContent, afterContent, hunks: file.hunks.length });
      }
      const files: ApplyPatchFileResult[] = planned.map((p) => ({
        path: p.path, action: p.action,
        beforeSha256: p.beforeContent === null ? null : sha256(p.beforeContent),
        afterSha256: p.afterContent === null ? null : sha256(p.afterContent),
        hunks: p.hunks,
      }));
      if (input.dryRun) return { dryRun: true, files };
      await writeBatchWithRollback(this.root, planned);
      for (const change of planned) {
        this.recordJournal({
          file: change.path,
          action: change.action === "add" ? "create" : change.action === "delete" ? "delete" : "modify",
          beforeContent: change.beforeContent,
          beforeSha256: change.beforeContent === null ? null : sha256(change.beforeContent),
          afterSha256: change.afterContent === null ? null : sha256(change.afterContent),
        });
      }
      return { dryRun: false, files };
    },

    /**
     * Roll back the last N journaled edits (LIFO). Every entry is validated
     * against the current file hash before anything is touched; a changed
     * or missing file is a rollback conflict and leaves the tree untouched.
     */
    rollback: async (options: { steps?: number; dryRun?: boolean } = {}): Promise<RollbackResult> => {
      const steps = options.steps ?? 1;
      if (!Number.isSafeInteger(steps) || steps < 1) throw new Error("rollback steps must be a positive integer");
      if (this.journal.length < steps) throw new Error(`rollback requested ${steps} step(s) but only ${this.journal.length} journaled edit(s) exist`);
      const entries = this.journal.slice(-steps).reverse();
      const plan: Array<{ entry: ConstructJournalEntry; full: string }> = [];
      for (const entry of entries) {
        const full = resolveSafe(this.root, entry.file);
        if (!full) throw new Error(`rollback conflict: unsafe path ${entry.file}`);
        const exists = existsSync(full);
        const current = exists ? await readFile(full, "utf8") : null;
        if (entry.afterSha256 === null) {
          if (current !== null) throw new Error(`rollback conflict: ${entry.file} exists but the journaled delete expected it to be absent`);
        } else {
          if (current === null) throw new Error(`rollback conflict: ${entry.file} is missing (journaled after sha256:${entry.afterSha256})`);
          const currentSha = sha256(current);
          if (currentSha !== entry.afterSha256) {
            throw new Error(`rollback conflict: ${entry.file} changed since the journaled edit (current sha256:${currentSha}, expected ${entry.afterSha256})`);
          }
        }
        plan.push({ entry, full });
      }
      const preview: RollbackResult = {
        reverted: plan.map(({ entry }) => ({ file: entry.file, action: entry.action, restored: entry.beforeContent === null ? "deleted" : "rewritten" })),
      };
      if (options.dryRun) return preview;
      for (const { entry, full } of plan) {
        if (entry.beforeContent === null) {
          if (existsSync(full)) await unlink(full);
        } else {
          await mkdir(dirname(full), { recursive: true });
          const tmp = `${full}.forge-rollback-tmp`;
          await writeFile(tmp, entry.beforeContent, "utf8");
          await rename(tmp, full);
        }
      }
      this.journal.splice(this.journal.length - steps, steps);
      return preview;
    },

    /** Create an isolated git worktree for branch-style editing under <root>/.forge/worktrees/<name>. */
    createWorktree: async (input: { name: string; baseCommit?: string }): Promise<{ path: string; branch: string; baseCommit: string }> => {
      if (typeof input.name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/.test(input.name)) {
        throw new Error("invalid worktree name");
      }
      const baseRef = input.baseCommit ?? "HEAD";
      let base: string;
      try {
        base = (await this.git(["rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`])).stdout.trim();
      } catch {
        throw new Error(`cannot resolve base commit ${baseRef} (is this a git repository with a commit?)`);
      }
      if (!/^[a-f0-9]{40,64}$/.test(base)) throw new Error("invalid base commit");
      const relDir = ".forge/worktrees";
      await mkdir(join(this.root, relDir), { recursive: true });
      const relPath = `${relDir}/${input.name}`;
      const worktreePath = resolveSafe(this.root, relPath);
      if (!worktreePath) throw new Error(`unsafe worktree path: ${relPath}`);
      if (existsSync(worktreePath)) throw new Error(`worktree path already exists: ${relPath}`);
      const branch = `forge/${input.name}`;
      try {
        await this.git(["worktree", "add", "-b", branch, worktreePath, base]);
      } catch (error) {
        throw new Error(`cannot create worktree ${input.name}: ${error instanceof Error ? error.message : String(error)}`);
      }
      return { path: worktreePath, branch, baseCommit: base };
    },

    /** Remove a worktree previously created under .forge/worktrees (refuses paths outside it). */
    removeWorktree: async (input: { path: string; force?: boolean }): Promise<{ removed: boolean }> => {
      const worktreeRoot = resolve(join(this.root, ".forge", "worktrees"));
      const target = resolve(input.path);
      const rel = relative(worktreeRoot, target);
      if (rel === "" || rel.startsWith("..") || isAbsolute(rel) || rel.includes(`..${sep}`)) {
        throw new Error("refusing to remove a worktree outside the Forge worktrees directory");
      }
      try {
        await this.git(["worktree", "remove", ...(input.force ? ["--force"] : []), target]);
      } catch (error) {
        throw new Error(`cannot remove worktree: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (existsSync(target)) await this.git(["worktree", "prune"]);
      const removed = !existsSync(target);
      if (!removed) throw new Error(`worktree still present after removal: ${input.path}`);
      return { removed: true };
    },

    /**
     * Apply an LSP rename PREVIEW (from LspClient.renamePreview) as a
     * hash-checked construction operation: every affected file must have an
     * explicit expected SHA-256 and match current content. All-or-nothing.
     */
    applyRenamePreview: async (input: { preview: LspWorkspaceEditPreview; expectedHashes: Record<string, string> }): Promise<EditResult[]> => {
      const uris = Object.keys(input.preview.changes);
      if (uris.length === 0) throw new Error("rename preview has no changes");
      const planned: PlannedFileChange[] = [];
      const beforeShas = new Map<string, string>();
      const seenPaths = new Set<string>();
      for (const uri of uris) {
        const relativePath = uriToRepoRelative(this.root, uri);
        if (seenPaths.has(relativePath)) throw new Error(`duplicate rename target: ${relativePath}`);
        seenPaths.add(relativePath);
        const full = resolveSafe(this.root, relativePath);
        if (!full) throw new Error(`unsafe rename target: ${relativePath}`);
        const expected = input.expectedHashes[relativePath];
        if (typeof expected !== "string" || !/^[a-f0-9]{64}$/.test(expected)) {
          throw new Error(`rename requires an explicit sha256 expectedHashes entry for ${relativePath}`);
        }
        let before: string;
        try {
          before = await readFile(full, "utf8");
        } catch {
          throw new Error(`rename target missing: ${relativePath}`);
        }
        const beforeSha = sha256(before);
        if (beforeSha !== expected) {
          throw new Error(`stale rename: ${relativePath} is sha256:${beforeSha}, expected ${expected}`);
        }
        const after = applyTextEdits(before, input.preview.changes[uri]);
        if (after === before) throw new Error(`rename preview made no change to ${relativePath}`);
        beforeShas.set(relativePath, beforeSha);
        planned.push({ path: relativePath, action: "modify", beforeContent: before, afterContent: after, hunks: 0 });
      }
      await writeBatchWithRollback(this.root, planned);
      const results: EditResult[] = [];
      for (const change of planned) {
        const beforeSha = beforeShas.get(change.path)!;
        const afterContent = change.afterContent as string;
        const afterSha = sha256(afterContent);
        this.recordJournal({ file: change.path, action: "modify", beforeContent: change.beforeContent, beforeSha256: beforeSha, afterSha256: afterSha });
        results.push({ file: change.path, beforeSha256: beforeSha, afterSha256: afterSha, bytes: Buffer.byteLength(afterContent), reindexRequired: true });
      }
      return results;
    },
  };

  readonly validate = {
    test: async (): Promise<TestRunResult> => runTestsDetailed(this.root),

    /** Run a package.json script defined in the repository (allowlisted by definition). */
    npmScript: async (script: string, options: { timeoutMs?: number } = {}): Promise<NpmScriptResult> => {
      if (typeof script !== "string" || !/^[A-Za-z0-9:_-]+$/.test(script)) throw new Error(`invalid npm script name: ${JSON.stringify(script)}`);
      let pkg: { scripts?: Record<string, string> };
      try {
        pkg = JSON.parse(await readFile(join(this.root, "package.json"), "utf8")) as { scripts?: Record<string, string> };
      } catch {
        throw new Error("cannot read package.json for npm script validation");
      }
      if (!pkg.scripts || typeof pkg.scripts[script] !== "string") throw new Error(`npm script not defined in package.json: ${script}`);
      const timeout = options.timeoutMs ?? 120_000;
      if (!Number.isSafeInteger(timeout) || timeout < 1000 || timeout > 1_800_000) throw new Error("invalid npmScript timeoutMs");
      const started = Date.now();
      let ok = false;
      let exitCode: number | null = null;
      let output = "";
      try {
        const result = await execNpm("npm", ["run", script], { cwd: this.root, timeout, maxBuffer: 1_000_000 });
        ok = true;
        exitCode = 0;
        output = `${result.stdout}${result.stderr}`.slice(-4000);
      } catch (error) {
        const failure = error as { code?: unknown; stdout?: string; stderr?: string; killed?: boolean; message?: string };
        exitCode = typeof failure.code === "number" ? failure.code : null;
        output = `${failure.stdout ?? ""}${failure.stderr ?? ""}`.slice(-4000);
        if (exitCode === null) output += `[npm invocation error: ${failure.message ?? "unknown"}]`;
        if (failure.killed) output += `\n[timed out after ${timeout}ms]`;
      }
      return { script, ok, exitCode, durationMs: Date.now() - started, output };
    },

    /**
     * Heuristic secret scan over given paths or repository files. Findings
     * carry a redacted preview only — secret values are never emitted.
     */
    securityScan: async (options: { paths?: string[] } = {}): Promise<SecurityScanResult> => {
      let targets: string[];
      if (options.paths && options.paths.length > 0) {
        targets = [];
        for (const p of options.paths) {
          if (!safeRelativePath(p)) throw new Error(`unsafe path: ${p}`);
          targets.push(p);
        }
      } else {
        const collected = await collectRepositoryFiles(this.root, { maxFiles: 5000 });
        targets = collected.files.map((f) => f.path);
      }
      const findings: SecurityFinding[] = [];
      let scannedFiles = 0;
      let skippedFiles = 0;
      for (const file of targets) {
        const full = resolveSafe(this.root, file);
        if (!full || !existsSync(full)) {
          skippedFiles += 1;
          continue;
        }
        let content: string;
        try {
          content = await readFile(full, "utf8");
        } catch {
          skippedFiles += 1;
          continue;
        }
        if (content.length > 512_000 || content.includes("\0")) {
          skippedFiles += 1;
          continue;
        }
        scannedFiles += 1;
        const lines = content.split(/\r?\n/);
        for (let i = 0; i < lines.length; i += 1) {
          for (const pattern of SECRET_PATTERNS) {
            const match = pattern.re.exec(lines[i]);
            if (!match) continue;
            findings.push({ file, line: i + 1, pattern: pattern.name, redacted: redactSecretMatch(match[0]) });
          }
        }
      }
      return { scannedFiles, skippedFiles, findings };
    },

    /** Independent review checklist gate (pure delegate to verification/review.ts). */
    review: async (checklist: ReviewChecklist): Promise<{ approved: boolean }> => ({ approved: reviewApproved(checklist) }),

    /**
     * Read-only diagnostics via an LSP server. Reports availability honestly;
     * a missing server yields available:false with a reason, never fake output.
     */
    diagnostics: async (file: string, options: { server?: LspServerKind; waitMs?: number } = {}): Promise<{ available: boolean; file: string; reason?: string; diagnostics: LspDiagnostic[]; via?: "pull" | "publish" }> => {
      if (!safeRelativePath(file)) throw new Error(`unsafe or invalid file path: ${file}`);
      const config = resolveLspConfig(this.root, options.server ?? "typescript");
      const availability = checkLspAvailability(config);
      if (!availability.available) {
        return { available: false, file, reason: availability.reason ?? "language server unavailable", diagnostics: [] };
      }
      const client = await LspClient.start(config);
      try {
        const result = await client.diagnostics(file, options.waitMs);
        return { available: true, file: result.relativePath, diagnostics: result.diagnostics, via: result.via };
      } finally {
        await client.close();
      }
    },
  };

  /** Task DAG planning/readiness for multi-agent coordination (pure; executes no agents). */
  readonly coordinate = {
    plan: async (tasks: TaskSpec[]): Promise<TaskPlan> => planTaskDag(tasks),
    ready: async (tasks: TaskSpec[], completed: string[], running: string[] = []): Promise<string[]> => readyTasks(tasks, completed, running),
  };

  /** Read-only LSP access: availability check, config resolution and client startup. */
  readonly lsp = {
    config: (server: LspServerKind = "typescript"): LspServerConfig => resolveLspConfig(this.root, server),
    availability: async (server: LspServerKind = "typescript"): Promise<LspAvailability> => checkLspAvailability(resolveLspConfig(this.root, server)),
    start: async (server: LspServerKind | LspServerConfig = "typescript"): Promise<LspClient> => {
      const config = typeof server === "string" ? resolveLspConfig(this.root, server) : server;
      return LspClient.start(config);
    },
  };
}
