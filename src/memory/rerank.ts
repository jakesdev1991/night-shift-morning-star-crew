import type { SafetyBroker } from "../safety/broker.ts";

export interface HostedRerankerOptions {
  /** Full HTTPS reranking endpoint (NVIDIA retrieval API shape). */
  endpoint: string;
  model: string;
  apiKey: string;
  /** Operator-specified conservative pre-call reservation; not an invoice guarantee. */
  reservation: { tokens: number; usd: number };
  broker: SafetyBroker;
  fetch?: typeof fetch;
}

export interface RerankedDocument {
  /** Index into the documents array passed to rerank(). */
  index: number;
  /** Provider logit score; higher is more relevant. */
  score: number;
}

/**
 * Explicit opt-in: query and document text are sent to a remote provider.
 * Review them for secrets and private source before calling. Every call
 * goes through the safety broker, like HostedEmbeddings.
 */
export class HostedReranker {
  private readonly send: typeof fetch;
  private readonly options: HostedRerankerOptions;
  constructor(options: HostedRerankerOptions) {
    this.options = options;
    const url = new URL(options.endpoint);
    if (url.protocol !== "https:" || url.username || url.password || url.hash || url.search) throw new Error("rerank endpoint must be an HTTPS URL without credentials, query, or fragment");
    if (!options.model.trim() || !options.apiKey.trim() ||
      !Number.isSafeInteger(options.reservation.tokens) || options.reservation.tokens < 1 ||
      !Number.isFinite(options.reservation.usd) || options.reservation.usd <= 0) throw new Error("invalid reranker configuration");
    this.send = options.fetch ?? fetch;
  }

  /** Returns every document scored, best first. Missing provider rankings score below all returned ones. */
  async rerank(query: string, documents: string[], signal?: AbortSignal): Promise<RerankedDocument[]> {
    if (!query.trim() || query.length > 32_000) throw new Error("rerank query must be 1-32000 characters");
    if (documents.length < 1 || documents.length > 64 || documents.some((d) => !d.trim() || d.length > 32_000)) {
      throw new Error("rerank documents must be 1-64 non-empty strings of at most 32000 characters");
    }
    const { endpoint, apiKey, model, reservation, broker } = this.options;
    return broker.run(reservation, async () => {
      const response = await this.send(endpoint, {
        method: "POST", signal,
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model,
          query: { text: query },
          passages: documents.map((text) => ({ text })),
          truncate: "END",
        }),
      });
      if (!response.ok) throw new Error(`rerank provider returned HTTP ${response.status}`);
      const body = await response.json() as { rankings?: Array<{ index?: unknown; logit?: unknown }> };
      if (!Array.isArray(body.rankings) || body.rankings.length === 0) throw new Error("rerank provider returned no rankings");
      const scores: Array<number | null> = documents.map(() => null);
      for (const entry of body.rankings) {
        if (Number.isSafeInteger(entry.index) && typeof entry.logit === "number" && Number.isFinite(entry.logit)) {
          const pos = entry.index as number;
          if (pos >= 0 && pos < documents.length) scores[pos] = entry.logit;
        }
      }
      if (scores.every((s) => s === null)) throw new Error("rerank provider returned no usable rankings");
      const floor = Math.min(...scores.filter((s): s is number => s !== null)) - 1;
      const ranked = scores
        .map((score, index) => ({ index, score: score ?? floor }))
        .sort((a, b) => b.score - a.score || a.index - b.index);
      // No trustworthy usage/cost is reported: commit the full reservation.
      return { result: ranked, actualTokens: reservation.tokens, actualUsd: reservation.usd };
    }, "rerank", { signal });
  }
}
