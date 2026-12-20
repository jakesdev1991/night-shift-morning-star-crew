import type { SafetyBroker } from "../safety/broker.ts";

export interface HostedEmbeddingOptions {
  /** Full HTTPS endpoint implementing the OpenAI-style embeddings API. */
  endpoint: string;
  model: string;
  apiKey: string;
  dimensions: number;
  /** Sent as input_type when set (NVIDIA Nemotron embed requires passage/query). */
  inputType?: "passage" | "query";
  /** Operator-specified conservative pre-call reservation; not an invoice guarantee. */
  reservation: { tokens: number; usd: number };
  broker: SafetyBroker;
  fetch?: typeof fetch;
}

/**
 * Explicit opt-in: text is sent to a remote provider. Review it for secrets
 * and private source before calling. The existing broker releases reservations
 * on provider errors, which may still be billable; use provider-side caps and
 * do not treat this adapter as a guaranteed vendor spending limit.
 */
export class HostedEmbeddings {
  private readonly send: typeof fetch;
  private readonly options: HostedEmbeddingOptions;
  constructor(options: HostedEmbeddingOptions) {
    this.options = options;
    const url = new URL(options.endpoint);
    if (url.protocol !== "https:" || url.username || url.password || url.hash || url.search) throw new Error("embedding endpoint must be an HTTPS URL without credentials, query, or fragment");
    if (!options.model.trim() || !options.apiKey.trim() || !Number.isSafeInteger(options.dimensions) || options.dimensions < 1 || options.dimensions > 16384 ||
      !Number.isSafeInteger(options.reservation.tokens) || options.reservation.tokens < 1 ||
      !Number.isFinite(options.reservation.usd) || options.reservation.usd <= 0) throw new Error("invalid embedding configuration");
    this.send = options.fetch ?? fetch;
  }
  async embed(text: string, signal?: AbortSignal, inputType?: "passage" | "query"): Promise<number[]> {
    if (!text.trim() || text.length > 32_000) throw new Error("embedding text must be 1–32000 characters");
    const { endpoint, apiKey, model, dimensions, reservation, broker } = this.options;
    return broker.run(reservation, async () => {
      const response = await this.send(endpoint, {
        method: "POST", signal,
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model, input: text,
          ...((inputType ?? this.options.inputType)
            ? { input_type: inputType ?? this.options.inputType, encoding_format: "float" }
            : {}),
        }),
      });
      if (!response.ok) throw new Error(`embedding provider returned HTTP ${response.status}`);
      const body = await response.json() as { data?: Array<{ embedding?: unknown }>; usage?: { total_tokens?: unknown } };
      const vector = body.data?.[0]?.embedding;
      if (!Array.isArray(vector) || vector.length !== dimensions || !vector.every((n) => typeof n === "number" && Number.isFinite(n)) || !vector.some((n) => n !== 0)) {
        throw new Error("embedding provider returned an invalid vector");
      }
      const usage = body.usage?.total_tokens;
      const actualTokens = typeof usage === "number" && Number.isSafeInteger(usage) && usage >= 0 ? usage : reservation.tokens;
      // No trustworthy cost is assumed: retain at least the reservation and
      // scale it up for token overages, rather than claiming invoice accuracy.
      const actualUsd = reservation.usd * Math.max(1, actualTokens / reservation.tokens);
      return { result: vector as number[], actualTokens, actualUsd };
    }, "embedding", { signal });
  }
}
