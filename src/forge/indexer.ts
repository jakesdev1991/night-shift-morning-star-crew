/**
 * Morningstar CIE — incremental indexer.
 *
 * Git/hash based revision authority: unchanged files are carried to the new
 * generation by SQL copy, changed/new files are reparsed, deleted files are
 * dropped, unchanged chunks reuse their stored vectors, and the new
 * generation is published in one transaction. Nothing is re-embedded just
 * because a mission started.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { basename, dirname, posix } from "node:path";
import { buildAtlas, collectRepositoryFiles, type RepositoryAtlas } from "./atlas.ts";
import { extractFileSymbols, sha256, symbolId, type IndexedSymbol } from "./languages.ts";
import type { CodebaseStore, StoredChunk, StoredEdge, StoredFileRow } from "./store.ts";

const exec = promisify(execFile);

export interface IndexOptions {
  root: string;
  store: CodebaseStore;
  /** Override the revision authority (default: git HEAD, or "worktree" outside git). */
  commit?: string;
  /** Optional embedder for new chunks. Without it the index is lexical-only. */
  embed?: (texts: string[], signal?: AbortSignal) => Promise<number[][]>;
  /**
   * Embedding model identity for `embed`. Required whenever `embed` is
   * supplied: vectors are cached by content hash AND model identity, so an
   * unidentified vector is never stored or reused.
   */
  embedModel?: string;
  maxFiles?: number;
  maxBytesPerFile?: number;
  signal?: AbortSignal;
  /** Force a full reparse even when the commit and hashes are unchanged. */
  force?: boolean;
}

export interface IndexResult {
  generation: number;
  commit: string;
  files: number;
  symbols: number;
  chunks: number;
  changed: string[];
  removed: string[];
  unchanged: number;
  embedded: number;
  reused: number;
  /** Embedding model used to write vectors in this call (null = lexical-only call). */
  embedModel: string | null;
  /** Embedding model recorded for the resulting generation (null = no vectors). */
  embeddedModel: string | null;
  skipped: Record<string, number>;
  atlas: RepositoryAtlas;
}

const MAX_CHUNK_LINES = 120;
const MAX_CHUNK_CHARS = 6000;

export async function gitHead(root: string): Promise<string> {
  try {
    const { stdout } = await exec("git", ["rev-parse", "HEAD"], { cwd: root });
    const sha = stdout.trim();
    if (/^[a-f0-9]{40}$/.test(sha)) return sha;
  } catch {
    // Not a git worktree.
  }
  return "worktree";
}

export function chunkIdFor(file: string, startLine: number, endLine: number, contentHash: string): string {
  return sha256(`${file}\0${startLine}\0${endLine}\0${contentHash}`);
}

function buildChunks(file: string, lines: string[], symbols: IndexedSymbol[]): StoredChunk[] {
  const chunks: StoredChunk[] = [];
  const seen = new Set<string>();
  const covered = new Array<boolean>(lines.length).fill(false);
  const push = (startLine: number, endLine: number) => {
    const end = Math.min(endLine, startLine + MAX_CHUNK_LINES - 1, lines.length);
    if (end < startLine) return;
    let text = lines.slice(startLine - 1, end).join("\n");
    if (text.length > MAX_CHUNK_CHARS) text = text.slice(0, MAX_CHUNK_CHARS);
    if (!text.trim()) return;
    for (let i = startLine - 1; i < end; i += 1) covered[i] = true;
    const contentHash = sha256(text);
    const id = chunkIdFor(file, startLine, end, contentHash);
    if (seen.has(id)) return;
    seen.add(id);
    chunks.push({ id, file, startLine, endLine: end, contentHash, text, vector: null });
  };
  for (const symbol of symbols) push(symbol.startLine, symbol.endLine);
  // Residual windows cover lines outside any symbol so no searchable text is lost.
  let runStart = -1;
  const flush = (endExclusive: number) => {
    if (runStart < 0) return;
    for (let s = runStart; s < endExclusive; s += 80) push(s + 1, Math.min(endExclusive, s + 80));
    runStart = -1;
  };
  for (let i = 0; i < lines.length; i += 1) {
    if (covered[i]) flush(i);
    else if (runStart < 0) runStart = i;
  }
  flush(lines.length);
  return chunks;
}

function resolveImport(
  fromFile: string,
  spec: string,
  knownFiles: Set<string>,
  language: string | null,
): { toFile: string | null; resolution: StoredEdge["resolution"] } {
  const dir = dirname(fromFile) === "." ? "" : `${dirname(fromFile)}/`;
  const fromRoot = (p: string) => posix.normalize(p).replace(/^\.\//, "");
  const find = (candidates: string[]) => candidates.find((c) => knownFiles.has(fromRoot(c))) ?? null;
  if (language === "typescript" || language === "javascript") {
    if (!spec.startsWith(".")) {
      return { toFile: find([`node_modules/${spec}/index.ts`]), resolution: "unresolved" };
    }
    const base = fromRoot(posix.join(dir, spec));
    const stripped = base.replace(/\.(js|mjs|cjs)$/, "");
    const tsTwin = base.endsWith(".js") ? `${base.slice(0, -3)}.ts` : null;
    const candidates = [
      base, tsTwin, `${stripped}.ts`, `${stripped}.tsx`, `${stripped}.mts`, `${stripped}.js`, `${stripped}.jsx`, `${stripped}.mjs`,
      `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`, `${base}/index.js`, `${stripped}/index.ts`,
    ].filter((c): c is string => typeof c === "string");
    const toFile = find(candidates);
    return { toFile, resolution: toFile ? "static" : "unresolved" };
  }
  if (language === "python") {
    if (spec.startsWith(".")) {
      const dots = /^\.+/.exec(spec)![0].length;
      const rest = spec.slice(dots).replaceAll(".", "/");
      const up = "../".repeat(Math.max(0, dots - 1));
      const base = fromRoot(posix.join(dir, up, rest));
      const toFile = find([`${base}.py`, `${base}/__init__.py`]);
      return { toFile, resolution: toFile ? "static" : "unresolved" };
    }
    const base = spec.replaceAll(".", "/");
    const toFile = find([`${base}.py`, `${base}/__init__.py`]);
    return { toFile, resolution: toFile ? "static" : "unresolved" };
  }
  if (language === "rust") {
    const match = /^(?:crate|self|super)::([\w:]+)$/.exec(spec);
    if (!match) return { toFile: null, resolution: "unresolved" };
    const parts = match[1].split("::");
    const last = parts.pop()!;
    const base = parts.join("/");
    const toFile = find([`src/${base ? `${base}/` : ""}${last}.rs`, `src/${base ? `${base}/` : ""}${last}/mod.rs`]);
    return { toFile, resolution: toFile ? "static" : "unresolved" };
  }
  if (language === "go") {
    const toFile = [...knownFiles].find((f) => f.endsWith(`/${spec}.go`) || f.startsWith(`${spec}/`)) ?? null;
    return { toFile, resolution: toFile ? "heuristic" : "unresolved" };
  }
  if (language === "java" || language === "csharp") {
    const path = spec.replaceAll(".", "/");
    const toFile = find([`${path}.java`, `${path}.cs`]) ?? [...knownFiles].find((f) => f.endsWith(`/${basename(path)}.java`) || f.endsWith(`/${basename(path)}.cs`)) ?? null;
    return { toFile, resolution: toFile ? "heuristic" : "unresolved" };
  }
  if (language === "c" || language === "cpp") {
    const candidate = fromRoot(posix.join(dir, spec));
    const toFile = knownFiles.has(candidate) ? candidate : [...knownFiles].find((f) => f === spec || f.endsWith(`/${spec}`)) ?? null;
    return { toFile, resolution: toFile ? "heuristic" : "unresolved" };
  }
  return { toFile: null, resolution: "unresolved" };
}

const EMBED_BATCH = 32;

/** Index (or incrementally refresh) the repository into the CodebaseStore. */
export async function indexRepository(options: IndexOptions): Promise<IndexResult> {
  const { root, store } = options;
  options.signal?.throwIfAborted();
  if (options.embed && !options.embedModel?.trim()) {
    throw new Error("indexRepository: embedModel is required when embed is supplied (vectors are cached by content hash and model identity)");
  }
  const embeddingModel = options.embed ? options.embedModel!.trim() : null;
  const commit = options.commit ?? await gitHead(root);
  const collected = await collectRepositoryFiles(root, { maxFiles: options.maxFiles, maxBytesPerFile: options.maxBytesPerFile });
  const atlas = buildAtlas(root, commit, collected);
  const current = store.current();
  const previous = current ? store.fileHashes(current.generation) : new Map<string, string>();
  const previousModel = store.embeddedModel();

  const present = new Map(collected.files.map((f) => [f.path, f.sha256]));
  // A different embedding model invalidates every stored vector: re-embed the
  // whole repository rather than mixing vector spaces from two models.
  const modelChanged = embeddingModel !== null && previousModel !== embeddingModel;
  const changed: string[] = [];
  const removed: string[] = [];
  for (const [path, hash] of present) {
    if (options.force || modelChanged || previous.get(path) !== hash) changed.push(path);
  }
  for (const path of previous.keys()) if (!present.has(path)) removed.push(path);
  const unchanged = collected.files.length - changed.length;
  if (current && changed.length === 0 && removed.length === 0 && current.commit === commit && !options.force && !modelChanged) {
    return {
      generation: current.generation,
      commit,
      files: collected.files.length,
      symbols: store.stats()?.symbols ?? 0,
      chunks: store.stats()?.chunks ?? 0,
      changed: [],
      removed: [],
      unchanged,
      embedded: 0,
      reused: 0,
      embedModel: null,
      embeddedModel: store.embeddedModel(),
      skipped: collected.skipped,
      atlas,
    };
  }
  if (modelChanged) changed.sort((a, b) => a.localeCompare(b));

  const knownFiles = new Set(present.keys());
  const changedSet = new Set(changed);
  const fileRows: StoredFileRow[] = [];
  const symbols: IndexedSymbol[] = [];
  const chunks: StoredChunk[] = [];
  const edges: StoredEdge[] = [];
  const pendingEmbedding: StoredChunk[] = [];
  const oldVectors = current && embeddingModel ? store.vectorsByHash(current.generation, embeddingModel) : new Map<string, Float32Array>();
  let reused = 0;
  let embedded = 0;

  for (const file of collected.files) {
    if (!changedSet.has(file.path)) continue;
    options.signal?.throwIfAborted();
    const extraction = extractFileSymbols(file.path, file.content);
    for (const symbol of extraction.symbols) symbol.indexedCommit = commit;
    fileRows.push({
      path: file.path,
      language: file.language,
      kind: file.kind,
      sha256: file.sha256,
      bytes: file.bytes,
      lines: file.lines,
      imports: extraction.imports.map((i) => i.specifier),
    });
    symbols.push(...extraction.symbols);
    for (const chunk of buildChunks(file.path, file.content.split("\n"), extraction.symbols)) {
      const previousVector = oldVectors.get(chunk.contentHash);
      if (previousVector) {
        chunk.vector = previousVector;
        chunk.embedModel = embeddingModel;
        reused += 1;
      } else if (options.embed) {
        pendingEmbedding.push(chunk);
      }
      chunks.push(chunk);
    }
    for (const ref of extraction.imports) {
      const resolved = resolveImport(file.path, ref.specifier, knownFiles, file.language);
      edges.push({ fromFile: file.path, toSpec: ref.specifier, toFile: resolved.toFile, kind: "import", resolution: resolved.resolution });
    }
  }

  if (options.embed && pendingEmbedding.length) {
    for (let i = 0; i < pendingEmbedding.length; i += EMBED_BATCH) {
      options.signal?.throwIfAborted();
      const batch = pendingEmbedding.slice(i, i + EMBED_BATCH);
      const vectors = await options.embed(batch.map((c) => c.text), options.signal);
      if (vectors.length !== batch.length) throw new Error(`embedder returned ${vectors.length} vectors for ${batch.length} chunks`);
      for (const [index, chunk] of batch.entries()) {
        const vector = vectors[index];
        if (!Array.isArray(vector) || !vector.every((v) => typeof v === "number" && Number.isFinite(v))) {
          throw new Error("embedder returned an invalid vector");
        }
        chunk.vector = Float32Array.from(vector);
        chunk.embedModel = embeddingModel;
        embedded += 1;
      }
    }
  }

  // A lexical-only refresh of an already-embedded generation keeps the prior
  // model identity for carried rows (changed files simply have no vector yet).
  const carryModel = embeddingModel ?? previousModel;
  const generation = store.publish({
    commit,
    files: fileRows,
    symbols,
    chunks,
    edges,
    changedPaths: changed,
    removedPaths: removed,
    embedModel: carryModel,
  });
  const stats = store.stats()!;
  return {
    generation,
    commit,
    files: stats.files,
    symbols: stats.symbols,
    chunks: stats.chunks,
    changed: changed.sort((a, b) => a.localeCompare(b)),
    removed: removed.sort((a, b) => a.localeCompare(b)),
    unchanged,
    embedded,
    reused,
    embedModel: embeddingModel,
    embeddedModel: stats.embeddedModel,
    skipped: collected.skipped,
    atlas,
  };
}

export { symbolId };
