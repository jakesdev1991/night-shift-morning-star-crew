import type { ModelProvider, ModelRequest, ModelResponse } from "@future-agi/omega-core";
import type { SafetyBroker } from "../safety/broker.ts";

/**
 * Wraps any Omega model provider so every `generate()` call goes through
 * the safety broker: kill switch -> rate limit -> budget reservation ->
 * provider call -> commit of actual usage.
 *
 * Omega never sees the raw provider. Without this wrapper, `runAgent`
 * with a `vendor:model` string would build a provider from env keys and
 * call it directly — exactly the bypass the broker exists to prevent.
 *
 * Streaming is intentionally not forwarded: the wrapper omits `stream()`,
 * so the runtime uses the brokered `generate()` path.
 */

export interface ModelPricing {
  inputUsdPerToken: number;
  outputUsdPerToken: number;
  reasoningUsdPerToken: number;
}

/**
 * Provider accounting rates at sourced market prices (USD per token;
 * $0.10/M = 0.10e-6). NVIDIA NIM itself is free for the developer
 * program, so these are the lowest listed hosted rates, used so the
 * broker's accounting matches what the same calls would cost paid —
 * honest numbers, not inflated bounds. Sources checked 2026-12-21:
 * Hugging Face Inference Providers listings for Nemotron models
 * (Super VL 120B $0.10 in / $0.40 out per M; Lightning 30B
 * $0.025/$0.10; Nano 30B $0.06/$0.24; Ultra 550B $0.60/$2.40).
 * Nano Omni uses the Nano 30B rate as a labeled proxy; Qwen4-35B and
 * Laguna XS have no verified listed rate and use the comparable
 * 30B-class $0.06/$0.24 as a labeled estimate. Reasoning tokens are
 * priced at the output rate.
 */
export const NIM_MODEL_PRICING: Record<string, ModelPricing> = {
  "nvidia/nemotron-3.5-super-vl-120b-a12b": {
    inputUsdPerToken: 0.10e-6,
    outputUsdPerToken: 0.40e-6,
    reasoningUsdPerToken: 0.40e-6,
  },
  "nvidia/nemotron-3-ultra-550b-a55b": {
    inputUsdPerToken: 0.60e-6,
    outputUsdPerToken: 2.40e-6,
    reasoningUsdPerToken: 2.40e-6,
  },
  "nvidia/nemotron-3.5-lightning-30b-a3b": {
    inputUsdPerToken: 0.025e-6,
    outputUsdPerToken: 0.10e-6,
    reasoningUsdPerToken: 0.10e-6,
  },
  // Proxy rate: Nemotron 3 Nano 30B listing (see header).
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning": {
    inputUsdPerToken: 0.06e-6,
    outputUsdPerToken: 0.24e-6,
    reasoningUsdPerToken: 0.24e-6,
  },
  // Estimate: comparable 30B-class rate, no verified listing (see header).
  "qwen/qwen4-35b-a3b": {
    inputUsdPerToken: 0.06e-6,
    outputUsdPerToken: 0.24e-6,
    reasoningUsdPerToken: 0.24e-6,
  },
  // Estimate: comparable 30B-class rate, no verified listing (see header).
  "poolside/laguna-xs-2.1": {
    inputUsdPerToken: 0.06e-6,
    outputUsdPerToken: 0.24e-6,
    reasoningUsdPerToken: 0.24e-6,
  },
};

export function pricingForModel(model: string): ModelPricing {
  const pricing = NIM_MODEL_PRICING[model];
  if (!pricing) {
    throw new Error(`no provider pricing for model ${model}; refusing unpriced brokered call`);
  }
  return pricing;
}

export interface BrokeredProviderOptions {
  /** Model id used to select provider pricing. Required for priced calls. */
  model?: string;
  /** Explicit pricing override; wins over the model table. */
  pricing?: ModelPricing;
  /** USD/token ceiling when no pricing is configured. Default $2.40 / 1M tokens (highest table output rate). */
  usdPerToken?: number;
  /** Maximum output tokens enforced on each provider request. Default 1024. */
  maxOutputTokens?: number;
}

const PER_MESSAGE_OVERHEAD_TOKENS = 8;
const REQUEST_OVERHEAD_TOKENS = 8;

/** Loose shape shared by Omega messages and OpenAI chat-completion messages. */
export interface EstimateMessageLike {
  role?: unknown;
  name?: unknown;
  content?: unknown;
  toolCalls?: unknown;
  tool_calls?: unknown;
}

function contentBytes(content: unknown): number {
  if (typeof content === "string") return Buffer.byteLength(content, "utf8");
  if (!Array.isArray(content)) return 0;
  let bytes = 0;
  for (const part of content) {
    const p = part as { type?: unknown; text?: unknown };
    bytes += p.type === "text" && typeof p.text === "string"
      ? Buffer.byteLength(p.text, "utf8")
      : Buffer.byteLength(JSON.stringify(part), "utf8");
  }
  return bytes;
}

function messageBytes(messages: readonly EstimateMessageLike[]): number {
  let bytes = 0;
  for (const message of messages) {
    if (typeof message.role === "string") bytes += Buffer.byteLength(message.role, "utf8");
    if (typeof message.name === "string") bytes += Buffer.byteLength(message.name, "utf8");
    bytes += contentBytes(message.content);
    for (const calls of [message.toolCalls, message.tool_calls]) {
      if (!Array.isArray(calls)) continue;
      for (const call of calls) {
        const c = call as { name?: unknown; arguments?: unknown; function?: { name?: unknown; arguments?: unknown } };
        const name = c.function?.name ?? c.name;
        const args = c.function?.arguments ?? c.arguments;
        if (typeof name === "string") bytes += Buffer.byteLength(name, "utf8");
        bytes += Buffer.byteLength(typeof args === "string" ? args : JSON.stringify(args ?? {}), "utf8");
      }
    }
  }
  return bytes;
}

/**
 * Conservative input-token reservation for one request. Every supported
 * provider tokenizes at the byte level (BPE with byte fallback), where each
 * token covers at least one UTF-8 byte. The UTF-8 byte length of every
 * message, tool schema and tool-call argument, plus per-message framing
 * overhead, is therefore an upper bound rather than a 4-chars-per-token
 * point estimate.
 *
 * It deliberately over-reserves ASCII prose; the broker still commits the
 * provider's actual reported usage, so the reservation only bounds the
 * spend admitted at dispatch time.
 */
export function estimateInputTokens(
  messages: readonly EstimateMessageLike[],
  tools: readonly unknown[] = [],
): number {
  const toolBytes = tools.reduce<number>((sum, t) => sum + Buffer.byteLength(JSON.stringify(t), "utf8"), 0);
  const framing = messages.length * PER_MESSAGE_OVERHEAD_TOKENS + REQUEST_OVERHEAD_TOKENS;
  return Math.max(1, messageBytes(messages) + toolBytes + framing);
}

export function estimateRequestTokens(request: ModelRequest): number {
  return estimateInputTokens(request.messages, request.tools);
}

function validTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function responseTokens(response: ModelResponse, fallback: number): number {
  const usage = response.usage;
  // A zero total for a returned response is not credible usage: charging it
  // would silently undercharge the call. Treat it as missing and fall back
  // to the reservation or any positive reported component.
  if (validTokenCount(usage?.totalTokens) && usage.totalTokens > 0) return usage.totalTokens;
  // Partial usage is not a total: charging only the reported component can
  // silently discard the input or output cost. Retain at least the full
  // reservation when the provider does not supply both components.
  const input = usage?.inputTokens;
  const output = usage?.outputTokens;
  const reasoning = usage?.reasoningTokens;
  if (validTokenCount(input) && validTokenCount(output) &&
      (reasoning === undefined || validTokenCount(reasoning))) {
    const total = input + output + (reasoning ?? 0);
    if (Number.isSafeInteger(total) && total > 0) return total;
  }
  // Preserve any valid reported components even when their sum exceeds the
  // estimate. Ignore an overflowing sum rather than passing unsafe actuals.
  const reported = [input, output, reasoning].reduce<number>(
    (sum, value) => sum + (validTokenCount(value) ? value : 0), 0,
  );
  return Number.isSafeInteger(reported) ? Math.max(fallback, reported) : fallback;
}

function responseUsd(
  response: ModelResponse,
  tokens: number,
  usdPerToken: number,
  pricing?: ModelPricing,
  reserveUsd = 0,
): number {
  const usage = response.usage;
  const validCost = (value: unknown): value is number =>
    typeof value === "number" && Number.isFinite(value) && value >= 0;
  if (validCost(usage?.costUsd)) return usage.costUsd;
  if (validCost(usage?.providerReportedCost) && usage.providerReportedByok !== true) {
    return usage.providerReportedCost;
  }
  if (pricing) {
    const input = usage?.inputTokens;
    const output = usage?.outputTokens;
    const reasoning = usage?.reasoningTokens;
    const complete = validTokenCount(input) && validTokenCount(output) &&
      (reasoning === undefined || validTokenCount(reasoning));
    if (complete && input + output + (reasoning ?? 0) > 0) {
      return input * pricing.inputUsdPerToken + output * pricing.outputUsdPerToken +
        (reasoning ?? 0) * pricing.reasoningUsdPerToken;
    }
    // Incomplete usage cannot establish the split. Retain the reservation
    // and account for any observed usage at the highest configured rate.
    return Math.max(reserveUsd, tokens * Math.max(
      pricing.inputUsdPerToken, pricing.outputUsdPerToken, pricing.reasoningUsdPerToken,
    ));
  }
  return tokens * usdPerToken;
}

export interface AccountableUsage {
  totalTokens?: unknown;
  inputTokens?: unknown;
  outputTokens?: unknown;
  reasoningTokens?: unknown;
  costUsd?: unknown;
  providerReportedCost?: unknown;
  providerReportedByok?: unknown;
}

/**
 * Turn provider-reported usage (Omega or OpenAI naming, mapped by the caller)
 * into the tokens and USD the broker commits. Missing, partial or zero usage
 * can never settle below the reservation.
 */
export function accountUsage(
  usage: AccountableUsage | undefined,
  reservedTokens: number,
  reservedUsd: number,
  options: { pricing?: ModelPricing; usdPerToken?: number } = {},
): { actualTokens: number; actualUsd: number } {
  const response = { usage } as unknown as ModelResponse;
  const actualTokens = responseTokens(response, reservedTokens);
  const actualUsd = responseUsd(response, actualTokens, options.usdPerToken ?? 2.4e-6, options.pricing, reservedUsd);
  return { actualTokens, actualUsd };
}

export function brokeredProvider(
  inner: ModelProvider,
  broker: SafetyBroker,
  agentId: string,
  options: BrokeredProviderOptions = {},
): ModelProvider {
  const pricing = options.pricing ?? (options.model ? pricingForModel(options.model) : undefined);
  if (pricing && [pricing.inputUsdPerToken, pricing.outputUsdPerToken, pricing.reasoningUsdPerToken]
    .some((rate) => !Number.isFinite(rate) || rate < 0)) {
    throw new Error("pricing rates must be finite non-negative numbers");
  }
  const usdPerToken = options.usdPerToken ?? 2.4e-6;
  const maxOutputTokens = options.maxOutputTokens ?? 1024;
  if (!Number.isFinite(usdPerToken) || usdPerToken < 0) {
    throw new Error("usdPerToken must be a finite non-negative number");
  }
  if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1) {
    throw new Error("maxOutputTokens must be a positive safe integer");
  }

  const { stream: _omittedStream, ...rest } = inner;
  void _omittedStream;
  return {
    ...rest,
    // Class-instance providers expose id via a getter; spreading loses it
    // and Omega then splits undefined (live 2026-12-24, 0/5 proposals).
    id: inner.id,
    async generate(request: ModelRequest): Promise<ModelResponse> {
      if (inner.honorsMaxOutputTokens !== true) {
        throw new Error(`provider ${inner.id} does not declare output-token cap enforcement; refusing brokered call`);
      }
      if (request.maxOutputTokens !== undefined &&
          (!Number.isSafeInteger(request.maxOutputTokens) || request.maxOutputTokens < 1)) {
        throw new Error("request maxOutputTokens must be a positive safe integer");
      }
      const outputCap = Math.min(request.maxOutputTokens ?? maxOutputTokens, maxOutputTokens);
      const inputEstimate = estimateRequestTokens(request);
      const reserveTokens = inputEstimate + outputCap;
      // Conservative reservation: input at the input rate, the whole
      // output cap at the dearer of output/reasoning rates, so the
      // reservation bounds the call before dispatch.
      const reserveUsd = pricing
        ? inputEstimate * pricing.inputUsdPerToken +
          outputCap * Math.max(pricing.outputUsdPerToken, pricing.reasoningUsdPerToken)
        : reserveTokens * usdPerToken;
      const estimate = { tokens: reserveTokens, usd: reserveUsd };
      return broker.run(
        estimate,
        async () => {
          const response = await inner.generate({ ...request, maxOutputTokens: outputCap });
          const actualTokens = responseTokens(response, reserveTokens);
          return {
            result: response,
            actualTokens,
            actualUsd: responseUsd(response, actualTokens, usdPerToken, pricing, reserveUsd),
          };
        },
        request.agent.id || agentId,
        { signal: request.signal },
      );
    },
  };
}
