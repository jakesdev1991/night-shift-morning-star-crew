/**
 * Morningstar CIE — hybrid retrieval.
 *
 * Lexical (FTS5 over chunks + symbol lookup), optional vector similarity and
 * optional cross-encoder reranking are combined with Reciprocal Rank Fusion.
 * The engine works lexically with no model access; embeddings and reranking
 * only reorder/expand evidence and every hit carries its provenance.
 */
import type { CodebaseStore, SymbolHit, TextHit } from "./store.ts";

export interface RetrievalHit {
  file: string;
  startLine: number;
  endLine: number;
  contentHash: string | null;
  symbol?: string;
  kind?: string;
  score: number;
  methods: string[];
  snippet?: string;
  parserConfidence?: number;
}

export interface RetrievalResult {
  query: string;
  hits: RetrievalHit[];
  generation: number;
  commit: string;
  methods: string[];
}

export interface RetrieveOptions {
  query: string;
  limit?: number;
  /** Query embedder; enables the vector list when the store has vectors. */
  embedQuery?: (query: string, signal?: AbortSignal) => Promise<number[]>;
  /** Cross-encoder reranker over the fused candidate passages. */
  rerank?: (query: string, documents: Array<{ text: string; file: string }>) => Promise<number[]>;
  signal?: AbortSignal;
  rrfK?: number;
}

export function cosine(a: Float32Array, b: Float32Array | number[]): number {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i += 1) {
    const x = a[i];
    const y = b[i];
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}

function hitKey(hit: { file: string; startLine: number; endLine: number }): string {
  return `${hit.file}:${hit.startLine}-${hit.endLine}`;
}

/** Fuse ranked lists with Reciprocal Rank Fusion and return the top hits. */
export async function hybridRetrieve(store: CodebaseStore, options: RetrieveOptions): Promise<RetrievalResult> {
  const limit = options.limit ?? 10;
  const k = options.rrfK ?? 60;
  const current = store.current();
  if (!current) throw new Error("codebase index is empty: run indexRepository first");
  const methods: string[] = [];

  const symbolHits: SymbolHit[] = store.searchSymbols(options.query, 20);
  const textHits: TextHit[] = store.searchText(options.query, 30);
  if (symbolHits.length) methods.push("symbol");
  if (textHits.length) methods.push("fts");

  type Candidate = RetrievalHit & { fuse: number };
  const merged = new Map<string, Candidate>();
  const add = (listName: string, rank: number, hit: Omit<RetrievalHit, "score" | "methods">) => {
    const key = hitKey(hit);
    const existing = merged.get(key);
    const contribution = 1 / (k + rank + 1);
    if (existing) {
      existing.fuse += contribution;
      if (!existing.methods.includes(listName)) existing.methods.push(listName);
      if (hit.symbol && !existing.symbol) existing.symbol = hit.symbol;
      if (hit.kind && !existing.kind) existing.kind = hit.kind;
      if (hit.contentHash && !existing.contentHash) existing.contentHash = hit.contentHash;
      if (hit.snippet && !existing.snippet) existing.snippet = hit.snippet;
      if (hit.parserConfidence !== undefined && existing.parserConfidence === undefined) existing.parserConfidence = hit.parserConfidence;
    } else {
      merged.set(key, { ...hit, fuse: contribution, score: 0, methods: [listName] });
    }
  };

  symbolHits.forEach((hit, i) => add("symbol", i, {
    file: hit.file, startLine: hit.startLine, endLine: hit.endLine, contentHash: hit.contentHash,
    symbol: hit.name, kind: hit.kind, parserConfidence: hit.parserConfidence,
  }));
  textHits.forEach((hit, i) => add("fts", i, {
    file: hit.file, startLine: hit.startLine, endLine: hit.endLine, contentHash: hit.contentHash, snippet: hit.snippet,
  }));

  let vectorCandidates = 0;
  if (options.embedQuery && store.stats()?.embeddedChunks) {
    options.signal?.throwIfAborted();
    const queryVector = await options.embedQuery(options.query, options.signal);
    if (Array.isArray(queryVector) && queryVector.length && queryVector.every((v) => Number.isFinite(v))) {
      const scored = store.vectorCandidates(2000)
        .map((c) => ({ c, similarity: cosine(c.vector, queryVector) }))
        .sort((a, b) => b.similarity - a.similarity)
        .slice(0, 20);
      vectorCandidates = scored.length;
      if (scored.length) methods.push("vector");
      scored.forEach((entry, i) => add("vector", i, {
        file: entry.c.file, startLine: entry.c.startLine, endLine: entry.c.endLine,
        contentHash: entry.c.contentHash, snippet: entry.c.text.slice(0, 400),
      }));
    }
  }

  let ranked = [...merged.values()].sort((a, b) => b.fuse - a.fuse || hitKey(a).localeCompare(hitKey(b)));

  if (options.rerank && ranked.length > 1) {
    const top = ranked.slice(0, Math.min(20, ranked.length));
    const documents = top.map((hit) => ({
      file: hit.file,
      text: hit.snippet ?? store.chunkText(`${hit.file}`) ?? `${hit.file}:${hit.startLine}-${hit.endLine}`,
    }));
    try {
      const scores = await options.rerank(options.query, documents);
      if (Array.isArray(scores) && scores.length === top.length && scores.every((s) => Number.isFinite(s))) {
        top.forEach((hit, i) => { hit.score = scores[i]; });
        top.sort((a, b) => b.score - a.score);
        ranked = [...top, ...ranked.slice(top.length)];
        for (const hit of top) if (!hit.methods.includes("rerank")) hit.methods.push("rerank");
        methods.push("rerank");
      }
    } catch {
      // Reranker failure keeps the fused lexical/vector ranking.
    }
  }

  const hits: RetrievalHit[] = ranked.slice(0, limit).map(({ fuse, ...hit }) => ({
    ...hit,
    score: hit.methods.includes("rerank") ? hit.score : Number(fuse.toFixed(6)),
  }));
  return { query: options.query, hits, generation: current.generation, commit: current.commit, methods };
}
