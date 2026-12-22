/**
 * Morningstar CIE — production retrieval wiring.
 *
 * Connects the existing brokered NVIDIA retrieval clients (Nemotron 3.5
 * Embed 8B / Nemotron 3.5 Rerank 8B) to the Forge lifecycle. Embeddings and
 * reranking are strictly optional enhancements: without keys, or when a
 * provider call fails, retrieval stays lexical and the availability record
 * says so. These are retrieval models, never chat-route models.
 *
 * Cost note: HostedEmbeddings/HostedReranker reserve once per HTTP call and
 * commit at least that reservation when usage is missing, so embedding one
 * repository chunk costs one reservation. Indexing therefore only embeds
 * when the caller explicitly opts in (see Forge.index({ embed })).
 */
import type { SafetyBroker } from "../safety/broker.ts";
import {
  NVIDIA_EMBED_MODEL,
  NVIDIA_RERANK_MODEL,
  createNvidiaEmbeddings,
  createNvidiaReranker,
} from "../memory/nvidia-retrieval.ts";
import type { HostedEmbeddings } from "../memory/embeddings.ts";
import type { HostedReranker } from "../memory/rerank.ts";
import type { ForgeOptions } from "./forge.ts";

export interface RetrievalAvailability {
  available: boolean;
  model: string;
  reason?: string;
}

export interface ForgeRetrievalStatus {
  embeddings: RetrievalAvailability;
  rerank: RetrievalAvailability;
}

export interface ForgeRetrievalCounters {
  embedBatchCalls: number;
  embedTextRequests: number;
  queryRequests: number;
  queryCacheHits: number;
  rerankRequests: number;
}

export interface ForgeRetrieval {
  /** Embedding model identity for stored vectors; null when embeddings unavailable. */
  embedModel: string | null;
  embed?: (texts: string[], signal?: AbortSignal) => Promise<number[][]>;
  embedQuery?: (query: string, signal?: AbortSignal) => Promise<number[]>;
  rerank?: (query: string, documents: Array<{ text: string; file: string }>) => Promise<number[]>;
  status: ForgeRetrievalStatus;
  /** Ready to spread into Forge.open(root, { ...retrieval.forgeOptions }). */
  forgeOptions: Pick<ForgeOptions, "embed" | "embedModel" | "embedQuery" | "rerank">;
  counters(): ForgeRetrievalCounters;
}

export interface ForgeRetrievalOptions {
  broker: SafetyBroker;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  /** Max texts per embed() call (still one brokered request per text). Default 16. */
  maxBatch?: number;
  /** Max cached query vectors (keyed by model + query). Default 64. */
  cacheSize?: number;
  /** Override the conservative per-call reservation (default $0.05 / 1000 tokens). */
  reservation?: { tokens: number; usd: number };
  /** Explicit opt-out even when keys are present (e.g. offline runs). */
  embedEnabled?: boolean;
  rerankEnabled?: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function envNumber(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const raw = env[name]?.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Build the production retrieval adapters. Never throws for missing keys:
 * the caller gets an honest status and lexical-only callbacks.
 */
export function createForgeRetrieval(options: ForgeRetrievalOptions): ForgeRetrieval {
  const env = options.env ?? process.env;
  const maxBatch = Math.max(1, Math.min(64, options.maxBatch ?? 16));
  const cacheSize = Math.max(1, Math.min(1024, options.cacheSize ?? 64));
  const embedWanted = (options.embedEnabled ?? env.NIGHT_SHIFT_FORGE_EMBED !== "0") && Boolean(env.NVIDIA_EMBED_API_KEY?.trim());
  const rerankWanted = (options.rerankEnabled ?? env.NIGHT_SHIFT_FORGE_RERANK !== "0") && Boolean(env.NVIDIA_RERANK_API_KEY?.trim());
  const reservation = options.reservation ?? {
    tokens: envNumber(env, "NIGHT_SHIFT_EMBED_RESERVATION_TOKENS") ?? 1000,
    usd: envNumber(env, "NIGHT_SHIFT_EMBED_RESERVATION_USD") ?? 0.05,
  };
  const counters: ForgeRetrievalCounters = { embedBatchCalls: 0, embedTextRequests: 0, queryRequests: 0, queryCacheHits: 0, rerankRequests: 0 };

  const status: ForgeRetrievalStatus = {
    embeddings: { available: false, model: NVIDIA_EMBED_MODEL },
    rerank: { available: false, model: NVIDIA_RERANK_MODEL },
  };

  let embeddings: HostedEmbeddings | null = null;
  if (!embedWanted) {
    status.embeddings.reason = env.NVIDIA_EMBED_API_KEY?.trim() ? "disabled (embedEnabled=false or NIGHT_SHIFT_FORGE_EMBED=0)" : "NVIDIA_EMBED_API_KEY is not set";
  } else {
    try {
      embeddings = createNvidiaEmbeddings({ broker: options.broker, env, fetch: options.fetch, reservation });
      status.embeddings.available = true;
    } catch (error) {
      // Key values are never logged; only the configuration error message.
      status.embeddings.reason = `configuration error: ${errorMessage(error)}`;
    }
  }

  let reranker: HostedReranker | null = null;
  if (!rerankWanted) {
    status.rerank.reason = env.NVIDIA_RERANK_API_KEY?.trim() ? "disabled (rerankEnabled=false or NIGHT_SHIFT_FORGE_RERANK=0)" : "NVIDIA_RERANK_API_KEY is not set";
  } else {
    try {
      reranker = createNvidiaReranker({ broker: options.broker, env, fetch: options.fetch, reservation });
      status.rerank.available = true;
    } catch (error) {
      status.rerank.reason = `configuration error: ${errorMessage(error)}`;
    }
  }

  const embedModel = status.embeddings.available ? NVIDIA_EMBED_MODEL : null;

  const embed = status.embeddings.available
    ? async (texts: string[], signal?: AbortSignal): Promise<number[][]> => {
        if (!embeddings) throw new Error("embeddings unavailable");
        if (!Array.isArray(texts) || texts.length === 0) return [];
        const out: number[][] = [];
        for (let i = 0; i < texts.length; i += maxBatch) {
          const batch = texts.slice(i, i + maxBatch);
          counters.embedBatchCalls += 1;
          // One brokered request per passage: bounded, ordered, cancellable.
          for (const text of batch) {
            signal?.throwIfAborted();
            counters.embedTextRequests += 1;
            out.push(await embeddings.embed(text, signal, "passage"));
          }
        }
        return out;
      }
    : undefined;

  const queryCache = new Map<string, number[]>();
  const embedQuery = status.embeddings.available
    ? async (query: string, signal?: AbortSignal): Promise<number[]> => {
        if (!embeddings) throw new Error("embeddings unavailable");
        const key = `${NVIDIA_EMBED_MODEL}\0${query}`;
        const cached = queryCache.get(key);
        if (cached) {
          counters.queryCacheHits += 1;
          // Refresh LRU position.
          queryCache.delete(key);
          queryCache.set(key, cached);
          return cached;
        }
        signal?.throwIfAborted();
        counters.queryRequests += 1;
        const vector = await embeddings.embed(query, signal, "query");
        queryCache.set(key, vector);
        while (queryCache.size > cacheSize) {
          const oldest = queryCache.keys().next().value;
          if (oldest === undefined) break;
          queryCache.delete(oldest);
        }
        return vector;
      }
    : undefined;

  const rerank = status.rerank.available
    ? async (query: string, documents: Array<{ text: string; file: string }>): Promise<number[]> => {
        if (!reranker) throw new Error("reranker unavailable");
        if (!documents.length) return [];
        counters.rerankRequests += 1;
        const ranked = await reranker.rerank(query, documents.map((d) => d.text));
        // HostedReranker returns every document scored (best first, missing
        // provider ranks placed below); map back to input order for RRF use.
        const scores: Array<number | null> = documents.map(() => null);
        for (const entry of ranked) {
          if (Number.isSafeInteger(entry.index) && entry.index >= 0 && entry.index < documents.length && Number.isFinite(entry.score)) {
            scores[entry.index] = entry.score;
          }
        }
        if (scores.some((s) => s === null)) throw new Error("reranker returned an incomplete score list");
        return scores as number[];
      }
    : undefined;

  return {
    embedModel,
    embed,
    embedQuery,
    rerank,
    status,
    forgeOptions: {
      ...(embed ? { embed } : {}),
      ...(embedModel ? { embedModel } : {}),
      ...(embedQuery ? { embedQuery } : {}),
      ...(rerank ? { rerank } : {}),
    },
    counters: () => ({ ...counters }),
  };
}

/** Human-readable one-liner for run logs: never claims semantic retrieval when unavailable. */
export function describeForgeRetrieval(status: ForgeRetrievalStatus): string {
  const emb = status.embeddings.available ? `embeddings=${status.embeddings.model}` : `embeddings=unavailable (${status.embeddings.reason ?? "no reason"})`;
  const rer = status.rerank.available ? `rerank=${status.rerank.model}` : `rerank=unavailable (${status.rerank.reason ?? "no reason"})`;
  const semantic = status.embeddings.available ? "semantic-capable" : "lexical-only";
  return `${semantic}; ${emb}; ${rer}`;
}
