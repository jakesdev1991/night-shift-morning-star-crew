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

export interface BrokeredProviderOptions {
  /** USD per token when the provider reports no cost. Default 1e-6 ($1 / 1M tokens). */
  usdPerToken?: number;
  /** Fallback estimate (tokens) when the provider reports no usage. */
  fallbackTokens?: number;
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
  const toolChars = request.tools.reduce((sum, t) => sum + t.name.length + 32, 0);
  return Math.max(1, Math.ceil((messageTextLength(request) + toolChars) / 4));
}

function responseTokens(response: ModelResponse, fallback: number): number {
  const usage = response.usage;
  if (usage?.totalTokens !== undefined) return usage.totalTokens;
  const input = usage?.inputTokens ?? 0;
  const output = usage?.outputTokens ?? 0;
  const reasoning = usage?.reasoningTokens ?? 0;
  if (input + output + reasoning > 0) return input + output + reasoning;
  return fallback;
}

function responseUsd(response: ModelResponse, tokens: number, usdPerToken: number): number {
  const usage = response.usage;
  if (usage?.costUsd !== undefined) return usage.costUsd;
  if (usage?.providerReportedCost !== undefined && usage.providerReportedByok !== true) {
    return usage.providerReportedCost;
  }
  return tokens * usdPerToken;
}

export function brokeredProvider(
  inner: ModelProvider,
  broker: SafetyBroker,
  agentId: string,
  options: BrokeredProviderOptions = {},
): ModelProvider {
  const usdPerToken = options.usdPerToken ?? 1e-6;
  const fallbackTokens = options.fallbackTokens ?? 500;

  return {
    ...inner,
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const estimateTokens = inner.countTokens
        ? (await inner.countTokens(request)).inputTokens
        : estimateRequestTokens(request);
      const estimate = { tokens: estimateTokens, usd: estimateTokens * usdPerToken };
      return broker.run(
        estimate,
        async () => {
          const response = await inner.generate(request);
          const actualTokens = responseTokens(response, fallbackTokens);
          return {
            result: response,
            actualTokens,
            actualUsd: responseUsd(response, actualTokens, usdPerToken),
          };
        },
        request.agent.id || agentId,
      );
    },
  };
}
