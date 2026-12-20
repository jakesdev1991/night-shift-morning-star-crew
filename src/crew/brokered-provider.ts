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
 * Provider-specific accounting rates for contest-approved NIM models.
 * These are conservative accounting bounds for reservation sizing, not
 * an invoice claim: NVIDIA NIM free-tier calls are not billed, but the
 * broker still reserves and reconciles as if they were, so an
 * unattended run has a demonstrated hard boundary before dispatch.
 */
export const NIM_MODEL_PRICING: Record<string, ModelPricing> = {
  "nvidia/nemotron-3-ultra-550b-a55b": {
    inputUsdPerToken: 20e-6,
    outputUsdPerToken: 60e-6,
    reasoningUsdPerToken: 60e-6,
  },
  "nvidia/nemotron-3.5-super-vl-120b-a12b": {
    inputUsdPerToken: 10e-6,
    outputUsdPerToken: 30e-6,
    reasoningUsdPerToken: 30e-6,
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
  /** Conservative USD/token estimate when no pricing is configured. Default $20 / 1M tokens. */
  usdPerToken?: number;
  /** Maximum output tokens enforced on each provider request. Default 1024. */
  maxOutputTokens?: number;
}

function messageTextLength(request: ModelRequest): number {
  let chars = 0;
  for (const message of request.messages) {
    if (typeof message.content === "string") {
      chars += message.content.length;
    } else {
      for (const part of message.content) {
        if (part.type === "text") chars += part.text.length;
      }
    }
    if (message.toolCalls) {
      for (const call of message.toolCalls) chars += JSON.stringify(call.arguments).length;
    }
  }
  return chars;
}

/** Rough input-token estimate: ~4 chars per token, plus tool schemas. */
export function estimateRequestTokens(request: ModelRequest): number {
  const toolChars = request.tools.reduce((sum, t) => sum + JSON.stringify(t).length, 0);
  // A 2x safety factor counters the rough char/token heuristic. This is
  // still an estimate, so production spend limits must also be set at the
  // provider account / gateway when available.
  return Math.max(1, Math.ceil(((messageTextLength(request) + toolChars) / 4) * 2));
}

function validTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function responseTokens(response: ModelResponse, fallback: number): number {
  const usage = response.usage;
  if (validTokenCount(usage?.totalTokens)) return usage.totalTokens;
  // Partial usage is not a total: charging only the reported component can
  // silently discard the input or output cost. Retain at least the full
  // reservation when the provider does not supply both components.
  const input = usage?.inputTokens;
  const output = usage?.outputTokens;
  const reasoning = usage?.reasoningTokens;
  if (validTokenCount(input) && validTokenCount(output) &&
      (reasoning === undefined || validTokenCount(reasoning))) {
    const total = input + output + (reasoning ?? 0);
    if (Number.isSafeInteger(total)) return total;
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
    if (complete) {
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
  const usdPerToken = options.usdPerToken ?? 20e-6;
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
