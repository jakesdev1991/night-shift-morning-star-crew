/**
 * Morningstar CIE — THE FORGE facade.
 *
 * One shared, evidence-backed interface for every crew role. The repository
 * is the source of truth; the index, dependency graph and context packages
 * are navigation and reasoning aids that always carry provenance.
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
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

export class Forge {
  readonly root: string;
  readonly store: CodebaseStore;
  readonly dbPath: string | null;
  private readonly embed?: ForgeOptions["embed"];
  private readonly embedModel?: string;
  private readonly embedQuery?: ForgeOptions["embedQuery"];
  private readonly rerank?: ForgeOptions["rerank"];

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
      await writeFile(full, content, { encoding: "utf8", flag: "wx" });
      return { file, created: true, beforeSha256: null, afterSha256: sha256(content), bytes: Buffer.byteLength(content), reindexRequired: true };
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
      return { file: input.path, beforeSha256: beforeSha, afterSha256: sha256(next), bytes: Buffer.byteLength(next), reindexRequired: true };
    },
  };

  readonly validate = {
    test: async (): Promise<TestRunResult> => runTestsDetailed(this.root),
  };
}
