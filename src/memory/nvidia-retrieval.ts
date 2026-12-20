import type { SafetyBroker } from "../safety/broker.ts";
import { HostedEmbeddings } from "./embeddings.ts";
import { HostedReranker } from "./rerank.ts";

/**
 * The NVIDIA retrieval pair already running in lucifermcp
 * (src/oracle/config.py): Nemotron 3.5 Embed 8B for vectors and
 * Nemotron 3.5 Rerank 8B for cross-encoder reranking. These are
 * retrieval models, not chat models, so they deliberately do not join
 * CONTEST_APPROVED_NIM_MODELS, which gates the Omega chat route.
 */
export const NVIDIA_EMBED_MODEL = "nvidia/nemotron-3.5-embed-8b";
export const NVIDIA_EMBED_ENDPOINT = "https://integrate.api.nvidia.com/v1/embeddings";
export const NVIDIA_EMBED_DIMENSIONS = 4096;
export const NVIDIA_RERANK_MODEL = "nvidia/nemotron-3.5-rerank-8b";
export const NVIDIA_RERANK_ENDPOINT =
  "https://ai.api.nvidia.com/v1/retrieval/nvidia/nemotron-3.5-rerank-8b/reranking";

export interface NvidiaRetrievalOptions {
  broker: SafetyBroker;
  env?: NodeJS.ProcessEnv;
  reservation?: { tokens: number; usd: number };
  fetch?: typeof fetch;
}

const DEFAULT_RESERVATION = { tokens: 1000, usd: 0.05 };

function requiredKey(env: NodeJS.ProcessEnv, name: string): string {
  const key = env[name]?.trim();
  if (!key) throw new Error(`${name} is required (value is never logged)`);
  return key;
}

/** Brokered Nemotron 3.5 Embed 8B client. Key: NVIDIA_EMBED_API_KEY env/secret only. */
export function createNvidiaEmbeddings(options: NvidiaRetrievalOptions): HostedEmbeddings {
  const env = options.env ?? process.env;
  return new HostedEmbeddings({
    endpoint: NVIDIA_EMBED_ENDPOINT,
    model: NVIDIA_EMBED_MODEL,
    apiKey: requiredKey(env, "NVIDIA_EMBED_API_KEY"),
    dimensions: NVIDIA_EMBED_DIMENSIONS,
    inputType: "passage",
    reservation: options.reservation ?? DEFAULT_RESERVATION,
    broker: options.broker,
    fetch: options.fetch,
  });
}

/** Brokered Nemotron 3.5 Rerank 8B client. Key: NVIDIA_RERANK_API_KEY env/secret only. */
export function createNvidiaReranker(options: NvidiaRetrievalOptions): HostedReranker {
  const env = options.env ?? process.env;
  return new HostedReranker({
    endpoint: NVIDIA_RERANK_ENDPOINT,
    model: NVIDIA_RERANK_MODEL,
    apiKey: requiredKey(env, "NVIDIA_RERANK_API_KEY"),
    reservation: options.reservation ?? DEFAULT_RESERVATION,
    broker: options.broker,
    fetch: options.fetch,
  });
}
