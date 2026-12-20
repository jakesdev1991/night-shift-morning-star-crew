import type { HostedEmbeddings } from "./embeddings.ts";
import type { HostedReranker } from "./rerank.ts";
import type { LocalVectorStore, MemoryRecord } from "./vector-store.ts";

/** Opt-in semantic memory for reviewed repair and evolution records. */
export class EvolutionMemory {
  private readonly embeddings: HostedEmbeddings;
  private readonly store: LocalVectorStore;
  private readonly reranker?: HostedReranker;
  constructor(embeddings: HostedEmbeddings, store: LocalVectorStore, reranker?: HostedReranker) {
    this.embeddings = embeddings; this.store = store; this.reranker = reranker;
  }
  async remember(input: { id: string; text: string; metadata: Record<string, string> }, signal?: AbortSignal): Promise<void> {
    const vector = await this.embeddings.embed(input.text, signal, "passage");
    await this.store.upsert({ ...input, vector });
  }
  /**
   * Cosine recall, optionally reranked: with a reranker configured, a wider
   * candidate pool is cross-encoder reranked and cut back to `limit`.
   * Rerank scores replace similarity in the returned rows.
   */
  async recall(query: string, limit = 5, signal?: AbortSignal): Promise<Array<{ record: MemoryRecord; similarity: number }>> {
    const vector = await this.embeddings.embed(query, signal, "query");
    if (!this.reranker) return this.store.search(vector, limit);
    const candidates = this.store.search(vector, Math.min(64, Math.max(limit, 16)));
    if (candidates.length <= 1) return candidates.slice(0, limit);
    const ranked = await this.reranker.rerank(query, candidates.map((c) => c.record.text), signal);
    return ranked.slice(0, limit).map(({ index, score }) => ({ record: candidates[index].record, similarity: score }));
  }
}
