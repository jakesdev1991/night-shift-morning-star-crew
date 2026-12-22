/**
 * Morningstar CIE — persistent codebase store (SQLite, WAL, FTS5).
 *
 * One index generation at a time is published atomically inside a single
 * transaction; the repository (checked-out files) remains the source of
 * truth and every row carries the content hash it was derived from.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { IndexedSymbol } from "./languages.ts";

export interface StoredFileRow {
  path: string;
  language: string | null;
  kind: string;
  sha256: string;
  bytes: number;
  lines: number;
  imports: string[];
}

export interface StoredChunk {
  id: string;
  file: string;
  startLine: number;
  endLine: number;
  contentHash: string;
  text: string;
  vector: Float32Array | null;
  /** Identity of the embedding model that produced `vector` (null when unembedded). */
  embedModel?: string | null;
}

export interface StoredEdge {
  fromFile: string;
  toSpec: string;
  toFile: string | null;
  kind: "import" | "reference";
  resolution: "static" | "heuristic" | "unresolved";
}

export interface PublishInput {
  commit: string;
  files: StoredFileRow[];
  symbols: IndexedSymbol[];
  chunks: StoredChunk[];
  edges: StoredEdge[];
  /** Paths that changed or were added in this generation (carried rows exclude them). */
  changedPaths: string[];
  /** Paths deleted since the previous generation (carried rows exclude them). */
  removedPaths: string[];
  /**
   * Embedding model identity for this generation's vectors (null = lexical
   * only). Vectors from any other model are never carried into this
   * generation: a model change forces re-embedding.
   */
  embedModel?: string | null;
}

export interface StoreStats {
  generation: number;
  commit: string;
  files: number;
  symbols: number;
  chunks: number;
  embeddedChunks: number;
  /** Embedding model of the current generation's vectors, or null for lexical-only. */
  embeddedModel: string | null;
}

export interface SymbolHit {
  symbolId: string;
  name: string;
  qualifiedName: string;
  kind: string;
  language: string;
  file: string;
  startLine: number;
  endLine: number;
  signature: string;
  contentHash: string;
  parser: string;
  parserConfidence: number;
  score: number;
}

export interface TextHit {
  chunkId: string;
  file: string;
  startLine: number;
  endLine: number;
  contentHash: string;
  snippet: string;
  score: number;
}

export interface VectorCandidate {
  chunkId: string;
  file: string;
  startLine: number;
  endLine: number;
  contentHash: string;
  text: string;
  vector: Float32Array;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS generations (
  id INTEGER PRIMARY KEY, commit_sha TEXT NOT NULL, created_at TEXT NOT NULL,
  files INTEGER NOT NULL, symbols INTEGER NOT NULL, chunks INTEGER NOT NULL, languages TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS files (
  gen INTEGER NOT NULL, path TEXT NOT NULL, language TEXT, kind TEXT NOT NULL, sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL, lines INTEGER NOT NULL, imports TEXT NOT NULL, PRIMARY KEY (gen, path)
);
CREATE TABLE IF NOT EXISTS symbols (
  gen INTEGER NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, qualified_name TEXT NOT NULL, kind TEXT NOT NULL,
  language TEXT NOT NULL, file TEXT NOT NULL, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL,
  signature TEXT NOT NULL, exported INTEGER NOT NULL, content_hash TEXT NOT NULL, parser TEXT NOT NULL,
  parser_confidence REAL NOT NULL, indexed_commit TEXT NOT NULL, PRIMARY KEY (gen, id)
);
CREATE INDEX IF NOT EXISTS idx_symbols_gen_name ON symbols(gen, name);
CREATE INDEX IF NOT EXISTS idx_symbols_gen_file ON symbols(gen, file);
CREATE TABLE IF NOT EXISTS chunks (
  gen INTEGER NOT NULL, id TEXT NOT NULL, file TEXT NOT NULL, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL,
  content_hash TEXT NOT NULL, text TEXT NOT NULL, vector BLOB, embed_model TEXT, PRIMARY KEY (gen, id)
);
CREATE INDEX IF NOT EXISTS idx_chunks_gen_file ON chunks(gen, file);
CREATE TABLE IF NOT EXISTS edges (
  gen INTEGER NOT NULL, from_file TEXT NOT NULL, to_spec TEXT NOT NULL, to_file TEXT, kind TEXT NOT NULL,
  resolution TEXT NOT NULL, PRIMARY KEY (gen, from_file, to_spec, kind)
);
CREATE INDEX IF NOT EXISTS idx_edges_gen_to ON edges(gen, to_file);
CREATE VIRTUAL TABLE IF NOT EXISTS symbols_fts USING fts5(gen UNINDEXED, symbol_id UNINDEXED, file UNINDEXED, name, signature);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(gen UNINDEXED, chunk_id UNINDEXED, file UNINDEXED, text);
`;

function vectorToBlob(vector: Float32Array | null): Uint8Array | null {
  if (!vector) return null;
  return new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength);
}

function blobToVector(value: unknown): Float32Array | null {
  if (value instanceof Uint8Array) {
    const copy = new Uint8Array(value.byteLength);
    copy.set(value);
    return new Float32Array(copy.buffer);
  }
  return null;
}

const FTS_TERM = /[A-Za-z0-9_]{2,}/g;

export function ftsQuery(query: string): string {
  const terms = (query.match(FTS_TERM) ?? []).slice(0, 24);
  if (!terms.length) return "";
  return terms.map((t) => `"${t.replace(/"/g, "")}"`).join(" OR ");
}

export class CodebaseStore {
  private readonly db: DatabaseSync;

  private constructor(db: DatabaseSync) {
    this.db = db;
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = OFF;");
    this.db.exec(SCHEMA);
    this.migrate();
  }

  /**
   * Additive schema migration. Existing rows are preserved as-is: vectors
   * written before model identity was recorded keep embed_model NULL and are
   * never reused under a named model.
   */
  private migrate(): void {
    const columns = this.db.prepare("PRAGMA table_info(chunks)").all() as Array<{ name?: string }>;
    if (!columns.some((c) => c.name === "embed_model")) {
      this.db.exec("ALTER TABLE chunks ADD COLUMN embed_model TEXT");
    }
  }

  static open(dbPath: string): CodebaseStore {
    if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
    return new CodebaseStore(new DatabaseSync(dbPath));
  }

  static openInMemory(): CodebaseStore {
    return new CodebaseStore(new DatabaseSync(":memory:"));
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // Already closed.
    }
  }

  current(): { generation: number; commit: string } | null {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'generation'").get() as { value?: string } | undefined;
    const commit = this.db.prepare("SELECT value FROM meta WHERE key = 'commit'").get() as { value?: string } | undefined;
    if (!row?.value || !commit?.value) return null;
    const generation = Number(row.value);
    if (!Number.isSafeInteger(generation) || generation < 1) return null;
    return { generation, commit: commit.value };
  }

  fileHashes(generation: number): Map<string, string> {
    const rows = this.db.prepare("SELECT path, sha256 FROM files WHERE gen = ?").all(generation) as Array<{ path: string; sha256: string }>;
    return new Map(rows.map((r) => [r.path, r.sha256]));
  }

  /** Previously stored vectors for ONE embedding model, keyed by chunk content hash. */
  vectorsByHash(generation: number, modelKey: string): Map<string, Float32Array> {
    const rows = this.db.prepare("SELECT content_hash, vector FROM chunks WHERE gen = ? AND vector IS NOT NULL AND embed_model = ?").all(generation, modelKey) as Array<{ content_hash: string; vector: unknown }>;
    const map = new Map<string, Float32Array>();
    for (const row of rows) {
      const vector = blobToVector(row.vector);
      if (vector) map.set(row.content_hash, vector);
    }
    return map;
  }

  /** Embedding model of the current generation's vectors; null when none/unknown. */
  embeddedModel(): string | null {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'embed_model'").get() as { value?: string } | undefined;
    return row?.value ? row.value : null;
  }

  publish(input: PublishInput): number {
    const previous = this.current();
    const generation = (previous?.generation ?? 0) + 1;
    const old = previous?.generation ?? 0;
    const changed = [...new Set([...input.changedPaths, ...input.removedPaths])];
    const changedFilter = changed.length
      ? ` AND path NOT IN (${changed.map(() => "?").join(",")})`
      : "";
    const changedFilterFrom = changed.length
      ? ` AND from_file NOT IN (${changed.map(() => "?").join(",")})`
      : "";
    const changedFilterFile = changed.length
      ? ` AND file NOT IN (${changed.map(() => "?").join(",")})`
      : "";

    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (old > 0) {
        // Carry unchanged rows into the new generation.
        this.db.prepare(`INSERT INTO files (gen, path, language, kind, sha256, bytes, lines, imports) SELECT ?, path, language, kind, sha256, bytes, lines, imports FROM files WHERE gen = ?${changedFilter}`).run(generation, old, ...changed);
        this.db.prepare(`INSERT INTO symbols (gen, id, name, qualified_name, kind, language, file, start_line, end_line, signature, exported, content_hash, parser, parser_confidence, indexed_commit) SELECT ?, id, name, qualified_name, kind, language, file, start_line, end_line, signature, exported, content_hash, parser, parser_confidence, indexed_commit FROM symbols WHERE gen = ?${changedFilterFile}`).run(generation, old, ...changed);
        this.db.prepare(`INSERT INTO chunks (gen, id, file, start_line, end_line, content_hash, text, vector, embed_model) SELECT ?, id, file, start_line, end_line, content_hash, text, CASE WHEN embed_model = ? THEN vector ELSE NULL END, CASE WHEN embed_model = ? THEN embed_model ELSE NULL END FROM chunks WHERE gen = ?${changedFilterFile}`).run(generation, input.embedModel ?? null, input.embedModel ?? null, old, ...changed);
        this.db.prepare(`INSERT INTO edges (gen, from_file, to_spec, to_file, kind, resolution) SELECT ?, from_file, to_spec, to_file, kind, resolution FROM edges WHERE gen = ?${changedFilterFrom}`).run(generation, old, ...changed);
        this.db.prepare(`INSERT INTO symbols_fts (gen, symbol_id, file, name, signature) SELECT ?, symbol_id, file, name, signature FROM symbols_fts WHERE gen = ?${changedFilterFile}`).run(generation, old, ...changed);
        this.db.prepare(`INSERT INTO chunks_fts (gen, chunk_id, file, text) SELECT ?, chunk_id, file, text FROM chunks_fts WHERE gen = ?${changedFilterFile}`).run(generation, old, ...changed);
      }

      const insertFile = this.db.prepare("INSERT OR REPLACE INTO files (gen, path, language, kind, sha256, bytes, lines, imports) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
      for (const f of input.files) insertFile.run(generation, f.path, f.language, f.kind, f.sha256, f.bytes, f.lines, JSON.stringify(f.imports));

      const insertSymbol = this.db.prepare("INSERT OR REPLACE INTO symbols (gen, id, name, qualified_name, kind, language, file, start_line, end_line, signature, exported, content_hash, parser, parser_confidence, indexed_commit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
      const insertSymbolFts = this.db.prepare("INSERT INTO symbols_fts (gen, symbol_id, file, name, signature) VALUES (?, ?, ?, ?, ?)");
      for (const s of input.symbols) {
        insertSymbol.run(generation, s.id, s.name, s.qualifiedName, s.kind, s.language, s.file, s.startLine, s.endLine, s.signature, s.exported ? 1 : 0, s.contentHash, s.parser, s.parserConfidence, s.indexedCommit ?? input.commit);
        insertSymbolFts.run(generation, s.id, s.file, s.qualifiedName, s.signature);
      }

      const insertChunk = this.db.prepare("INSERT OR REPLACE INTO chunks (gen, id, file, start_line, end_line, content_hash, text, vector, embed_model) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
      const insertChunkFts = this.db.prepare("INSERT INTO chunks_fts (gen, chunk_id, file, text) VALUES (?, ?, ?, ?)");
      for (const c of input.chunks) {
        const hasVector = c.vector !== null && c.vector !== undefined;
        // A vector without a named model cannot be reused safely later, so it
        // is refused rather than stored anonymously.
        if (hasVector && !(input.embedModel ?? c.embedModel ?? null)) {
          throw new Error(`chunk ${c.id} has a vector but no embedding model identity`);
        }
        const model = hasVector ? (c.embedModel ?? input.embedModel ?? null) : null;
        insertChunk.run(generation, c.id, c.file, c.startLine, c.endLine, c.contentHash, c.text, vectorToBlob(hasVector ? c.vector : null), model);
        insertChunkFts.run(generation, c.id, c.file, c.text);
      }

      const insertEdge = this.db.prepare("INSERT OR REPLACE INTO edges (gen, from_file, to_spec, to_file, kind, resolution) VALUES (?, ?, ?, ?, ?, ?)");
      for (const e of input.edges) insertEdge.run(generation, e.fromFile, e.toSpec, e.toFile, e.kind, e.resolution);

      const counts = this.db.prepare("SELECT (SELECT COUNT(*) FROM files WHERE gen = ?) AS files, (SELECT COUNT(*) FROM symbols WHERE gen = ?) AS symbols, (SELECT COUNT(*) FROM chunks WHERE gen = ?) AS chunks").get(generation, generation, generation) as { files: number; symbols: number; chunks: number };
      this.db.prepare("INSERT OR REPLACE INTO generations (id, commit_sha, created_at, files, symbols, chunks, languages) VALUES (?, ?, ?, ?, ?, ?, ?)").run(generation, input.commit, new Date().toISOString(), counts.files, counts.symbols, counts.chunks, JSON.stringify({}));
      this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('generation', ?)").run(String(generation));
      this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('commit', ?)").run(input.commit);
      this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('embed_model', ?)").run(input.embedModel ?? "");

      // Keep one prior generation for read-only snapshots; prune everything older.
      if (generation > 2) {
        const stale = generation - 2;
        for (const table of ["files", "symbols", "chunks", "edges", "symbols_fts", "chunks_fts", "generations"]) {
          if (table === "generations") this.db.prepare("DELETE FROM generations WHERE id < ?").run(generation - 1);
          else if (table === "symbols_fts") this.db.prepare("DELETE FROM symbols_fts WHERE gen < ?").run(stale);
          else if (table === "chunks_fts") this.db.prepare("DELETE FROM chunks_fts WHERE gen < ?").run(stale);
          else this.db.prepare(`DELETE FROM ${table} WHERE gen < ?`).run(stale);
        }
      }
      this.db.exec("COMMIT");
      return generation;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* already rolled back */ }
      throw error;
    }
  }

  stats(): StoreStats | null {
    const current = this.current();
    if (!current) return null;
    const gen = current.generation;
    const row = this.db.prepare("SELECT (SELECT COUNT(*) FROM files WHERE gen = ?) AS files, (SELECT COUNT(*) FROM symbols WHERE gen = ?) AS symbols, (SELECT COUNT(*) FROM chunks WHERE gen = ?) AS chunks, (SELECT COUNT(*) FROM chunks WHERE gen = ? AND vector IS NOT NULL) AS embedded").get(gen, gen, gen, gen) as { files: number; symbols: number; chunks: number; embedded: number };
    return { generation: gen, commit: current.commit, files: row.files, symbols: row.symbols, chunks: row.chunks, embeddedChunks: row.embedded, embeddedModel: this.embeddedModel() };
  }

  private generation(): number {
    const current = this.current();
    if (!current) throw new Error("codebase index is empty: run indexRepository first");
    return current.generation;
  }

  /** Exact/prefix symbol lookup first, then FTS over name and signature. */
  searchSymbols(query: string, limit = 20): SymbolHit[] {
    const gen = this.generation();
    const trimmed = query.trim();
    if (!trimmed) return [];
    const rows: Array<Record<string, unknown>> = [];
    const seen = new Set<string>();
    const toHit = (row: Record<string, unknown>, score: number): SymbolHit => ({
      symbolId: String(row.id),
      name: String(row.name),
      qualifiedName: String(row.qualified_name),
      kind: String(row.kind),
      language: String(row.language),
      file: String(row.file),
      startLine: Number(row.start_line),
      endLine: Number(row.end_line),
      signature: String(row.signature),
      contentHash: String(row.content_hash),
      parser: String(row.parser),
      parserConfidence: Number(row.parser_confidence),
      score,
    });
    const select = "SELECT id, name, qualified_name, kind, language, file, start_line, end_line, signature, content_hash, parser, parser_confidence FROM symbols WHERE gen = ?";
    const exact = this.db.prepare(`${select} AND (name = ? OR qualified_name = ?) ORDER BY file, start_line LIMIT ?`).all(gen, trimmed, trimmed, limit) as Array<Record<string, unknown>>;
    for (const row of exact) { seen.add(String(row.id)); rows.push(row); }
    const prefix = this.db.prepare(`${select} AND lower(name) LIKE lower(?) || '%' ORDER BY file, start_line LIMIT ?`).all(gen, trimmed, limit) as Array<Record<string, unknown>>;
    for (const row of prefix) { if (!seen.has(String(row.id))) { seen.add(String(row.id)); rows.push(row); } }
    const matchQuery = ftsQuery(trimmed);
    if (matchQuery && rows.length < limit) {
      try {
        const fts = this.db.prepare("SELECT symbol_id FROM symbols_fts WHERE gen = ? AND symbols_fts MATCH ? ORDER BY bm25(symbols_fts) LIMIT ?").all(gen, `name:(${matchQuery}) OR signature:(${matchQuery})`, limit) as Array<{ symbol_id: string }>;
        const byId = this.db.prepare(`${select} AND id = ?`);
        for (const f of fts) {
          if (seen.has(f.symbol_id) || rows.length >= limit) continue;
          const row = byId.get(gen, f.symbol_id) as Record<string, unknown> | undefined;
          if (row) { seen.add(f.symbol_id); rows.push(row); }
        }
      } catch {
        // FTS syntax edge case: exact/prefix results still returned.
      }
    }
    return rows.slice(0, limit).map((row, i) => toHit(row, exact.length && i < exact.length ? 1 : rows.length));
  }

  /** FTS5 full-text search over chunks with bm25 ranking; LIKE fallback if FTS fails. */
  searchText(query: string, limit = 20): TextHit[] {
    const gen = this.generation();
    const match = ftsQuery(query);
    if (!match) return [];
    const hydrate = (rows: Array<{ chunk_id: string; file?: string; start_line?: number; end_line?: number; content_hash?: string; text?: string }>): TextHit[] => rows.map((r) => ({
      chunkId: r.chunk_id,
      file: r.file ?? "",
      startLine: r.start_line ?? 0,
      endLine: r.end_line ?? 0,
      contentHash: r.content_hash ?? "",
      snippet: (r.text ?? "").slice(0, 400),
      score: 1,
    }));
    try {
      const fts = this.db.prepare("SELECT chunk_id, file FROM chunks_fts WHERE gen = ? AND chunks_fts MATCH ? ORDER BY bm25(chunks_fts) LIMIT ?").all(gen, match, limit) as Array<{ chunk_id: string; file: string }>;
      const get = this.db.prepare("SELECT id AS chunk_id, file, start_line, end_line, content_hash, text FROM chunks WHERE gen = ? AND id = ?");
      const hits: TextHit[] = [];
      for (const [index, row] of fts.entries()) {
        const chunk = get.get(gen, row.chunk_id) as { chunk_id: string; file: string; start_line: number; end_line: number; content_hash: string; text: string } | undefined;
        if (chunk) hits.push({ ...hydrate([chunk])[0], score: 1 / (index + 1) });
      }
      return hits;
    } catch {
      const terms = (query.match(FTS_TERM) ?? []).slice(0, 8);
      if (!terms.length) return [];
      const like = `%${terms[0]}%`;
      const rows = this.db.prepare("SELECT id AS chunk_id, file, start_line, end_line, content_hash, text FROM chunks WHERE gen = ? AND text LIKE ? LIMIT ?").all(gen, like, limit) as Array<{ chunk_id: string; file: string; start_line: number; end_line: number; content_hash: string; text: string }>;
      return hydrate(rows);
    }
  }

  vectorCandidates(limit = 2000, modelKey?: string): VectorCandidate[] {
    const current = this.current();
    if (!current) return [];
    const rows = (modelKey === undefined
      ? this.db.prepare("SELECT id, file, start_line, end_line, content_hash, text, vector FROM chunks WHERE gen = ? AND vector IS NOT NULL LIMIT ?").all(current.generation, limit)
      : this.db.prepare("SELECT id, file, start_line, end_line, content_hash, text, vector FROM chunks WHERE gen = ? AND vector IS NOT NULL AND embed_model = ? LIMIT ?").all(current.generation, modelKey, limit)) as Array<Record<string, unknown>>;
    const out: VectorCandidate[] = [];
    for (const row of rows) {
      const vector = blobToVector(row.vector);
      if (!vector) continue;
      out.push({
        chunkId: String(row.id),
        file: String(row.file),
        startLine: Number(row.start_line),
        endLine: Number(row.end_line),
        contentHash: String(row.content_hash),
        text: String(row.text),
        vector,
      });
    }
    return out;
  }

  chunkText(chunkId: string): string | null {
    const current = this.current();
    if (!current) return null;
    const row = this.db.prepare("SELECT text FROM chunks WHERE gen = ? AND id = ?").get(current.generation, chunkId) as { text?: string } | undefined;
    return row?.text ?? null;
  }

  symbolById(symbolId: string): SymbolHit | null {
    const current = this.current();
    if (!current) return null;
    const row = this.db.prepare("SELECT id, name, qualified_name, kind, language, file, start_line, end_line, signature, content_hash, parser, parser_confidence FROM symbols WHERE gen = ? AND id = ?").get(current.generation, symbolId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      symbolId: String(row.id), name: String(row.name), qualifiedName: String(row.qualified_name), kind: String(row.kind),
      language: String(row.language), file: String(row.file), startLine: Number(row.start_line), endLine: Number(row.end_line),
      signature: String(row.signature), contentHash: String(row.content_hash), parser: String(row.parser),
      parserConfidence: Number(row.parser_confidence), score: 1,
    };
  }

  /** All indexed symbols of one file in line order. */
  symbolsInFile(file: string, limit = 100): SymbolHit[] {
    const current = this.current();
    if (!current) return [];
    const rows = this.db.prepare("SELECT id, name, qualified_name, kind, language, file, start_line, end_line, signature, content_hash, parser, parser_confidence FROM symbols WHERE gen = ? AND file = ? ORDER BY start_line LIMIT ?").all(current.generation, file, limit) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      symbolId: String(row.id), name: String(row.name), qualifiedName: String(row.qualified_name), kind: String(row.kind),
      language: String(row.language), file: String(row.file), startLine: Number(row.start_line), endLine: Number(row.end_line),
      signature: String(row.signature), contentHash: String(row.content_hash), parser: String(row.parser),
      parserConfidence: Number(row.parser_confidence), score: 1,
    }));
  }

  /** File row (kind/language/hash) from the current generation. */
  fileInfo(path: string): { path: string; language: string | null; kind: string; sha256: string; lines: number } | null {
    const current = this.current();
    if (!current) return null;
    const row = this.db.prepare("SELECT path, language, kind, sha256, lines FROM files WHERE gen = ? AND path = ?").get(current.generation, path) as { path: string; language: string | null; kind: string; sha256: string; lines: number } | undefined;
    return row ?? null;
  }

  /** Paths of one file kind in the current generation (e.g. "test"). */
  pathsByKind(kind: string): string[] {
    const current = this.current();
    if (!current) return [];
    const rows = this.db.prepare("SELECT path FROM files WHERE gen = ? AND kind = ? ORDER BY path").all(current.generation, kind) as Array<{ path: string }>;
    return rows.map((r) => r.path);
  }

  /** Dependency neighbours of a file from the indexed edge table. */
  neighbors(file: string): { imports: Array<{ specifier: string; toFile: string | null; resolution: string }>; importers: Array<{ fromFile: string; resolution: string }>; unresolved: Array<{ specifier: string; line: number }> } {
    const gen = this.generation();
    const out = this.db.prepare("SELECT to_spec AS specifier, to_file AS toFile, resolution FROM edges WHERE gen = ? AND from_file = ? AND kind = 'import'").all(gen, file) as Array<{ specifier: string; toFile: string | null; resolution: string }>;
    const incoming = this.db.prepare("SELECT from_file AS fromFile, resolution FROM edges WHERE gen = ? AND to_file = ? AND kind = 'import'").all(gen, file) as Array<{ fromFile: string; resolution: string }>;
    const unresolved = out.filter((e) => e.resolution === "unresolved").map((e) => ({ specifier: e.specifier, line: 0 }));
    return { imports: out, importers: incoming, unresolved };
  }
}
