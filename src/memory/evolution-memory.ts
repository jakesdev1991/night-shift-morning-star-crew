import type { HostedEmbeddings } from "./embeddings.ts";
import type { LocalVectorStore } from "./vector-store.ts";

/** Opt-in semantic memory for reviewed repair and evolution records. */
export class EvolutionMemory {
  private readonly embeddings: HostedEmbeddings;
  private readonly store: LocalVectorStore;
  constructor(embeddings: HostedEmbeddings, store: LocalVectorStore) { this.embeddings = embeddings; this.store = store; }
  async remember(input: { id: string; text: string; metadata: Record<string, string> }, signal?: AbortSignal): Promise<void> {
    const vector = await this.embeddings.embed(input.text, signal);
    await this.store.upsert({ ...input, vector });
  }
  async recall(query: string, limit = 5, signal?: AbortSignal) {
    const vector = await this.embeddings.embed(query, signal);
    return this.store.search(vector, limit);
  }
}
