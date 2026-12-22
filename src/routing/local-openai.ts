/**
 * Local critique-model provider (OpenAI-compatible loopback server, e.g.
 * llama.cpp `llama-server`).
 *
 * Narrow by design: loopback-only base URL, exact model pinning, zero
 * monetary pricing (enforced by routing), no tool calls, no retries, no
 * fallback. Every call runs behind SafetyBroker (brokeredProvider wraps this
 * provider) so reservations, dispatch caps and accounting stay authoritative;
 * here we only enforce request discipline, timeouts, cancellation and record
 * compute metrics (latency, tokens, model, outcome) separately from USD.
 */
import type { ModelProvider, ModelRequest, ModelResponse } from "@future-agi/omega-core";
import { assertLoopbackBaseUrl, type RoutePolicy } from "./model-routing.ts";

export type LocalCallOutcome = "success" | "error" | "timeout" | "aborted";

export interface LocalCallMetric {
  agentId: string;
  model: string;
  baseUrl: string;
  at: string;
  durationMs: number;
  promptTokens: number | null;
  completionTokens: number | null;
  outcome: LocalCallOutcome;
  error?: string;
}

export interface LocalProviderOptions {
  /** Route must have backend "local" with a validated local block. */
  route: RoutePolicy;
  fetch?: typeof fetch;
  /** Awaited after every call (success or failure). A throw fails the call. */
  onCall?: (metric: LocalCallMetric) => void | Promise<void>;
  /**
   * Optional strict structured-output payload, e.g.
   * { type: "json_schema", json_schema: { name, strict: true, schema } }.
   * Overrides the default { type: "json_object" } when route.local.jsonMode
   * is enabled. The payload is sent verbatim as `response_format`.
   */
  responseFormat?: Record<string, unknown>;
}

/** Validate a local route at construction so direct literals (not only parseRoutes output) are safe. */
export function assertLocalRoute(route: RoutePolicy): { baseUrl: string; timeoutMs: number; jsonMode: boolean } {
  if (route.backend !== "local") {
    throw new Error(`createLocalOpenAIProvider called for a non-local route (backend=${route.backend})`);
  }
  if (route.account !== "default") throw new Error(`local route requires account "default", got ${route.account}`);
  if (/^nvidia\//i.test(route.model)) throw new Error(`local route cannot name an nvidia/ model (${route.model})`);
  if (!route.local || typeof route.local.baseUrl !== "string") throw new Error("local route requires { baseUrl }");
  const baseUrl = assertLoopbackBaseUrl(route.local.baseUrl);
  if (!route.pricing) throw new Error("local route requires explicit zero pricing");
  if (route.pricing.inputUsdPerToken !== 0 || route.pricing.outputUsdPerToken !== 0 || (route.pricing.reasoningUsdPerToken ?? 0) !== 0) {
    throw new Error("local route pricing must be exactly zero");
  }
  const timeoutMs = route.local.timeoutMs ?? 120_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 600_000) {
    throw new Error("local route timeoutMs must be a safe integer in [1000, 600000]");
  }
  if (!Number.isSafeInteger(route.maxOutputTokens) || route.maxOutputTokens < 1 || route.maxOutputTokens > 8192) {
    throw new Error("local route maxOutputTokens must be a safe integer in [1, 8192]");
  }
  return { baseUrl, timeoutMs, jsonMode: route.local.jsonMode ?? true };
}

interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

function toChatMessages(request: ModelRequest): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const message of request.messages) {
    const role = message.role;
    if (role !== "system" && role !== "user" && role !== "assistant") {
      throw new Error(`local route supports only system/user/assistant messages, got role ${role}`);
    }
    let content = "";
    if (typeof message.content === "string") {
      content = message.content;
    } else if (Array.isArray(message.content)) {
      const texts: string[] = [];
      for (const part of message.content) {
        if (part && (part as { type?: string }).type === "text" && typeof (part as { text?: unknown }).text === "string") {
          texts.push((part as { text: string }).text);
        } else {
          throw new Error("local route supports text content parts only");
        }
      }
      content = texts.join("");
    } else {
      throw new Error("local route requires text message content");
    }
    out.push({ role, content });
  }
  if (out.length === 0) throw new Error("local route requires at least one message");
  return out;
}

function tokenCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * Build the narrow local provider. Never makes retries or fallbacks, and
 * never accepts a non-loopback endpoint.
 */
export function createLocalOpenAIProvider(options: LocalProviderOptions): ModelProvider {
  const { baseUrl, timeoutMs, jsonMode } = assertLocalRoute(options.route);
  const send = options.fetch ?? fetch;
  const model = options.route.model;
  const id = `local:${model}`;

  const generate = async (request: ModelRequest): Promise<ModelResponse> => {
    const started = Date.now();
    const at = new Date(started).toISOString();
    const agentId = request.agent?.id || "unknown";
    const record = async (metric: Omit<LocalCallMetric, "agentId" | "model" | "baseUrl" | "at">): Promise<void> => {
      await options.onCall?.({ agentId, model, baseUrl, at, ...metric });
    };
    if (request.tools && request.tools.length > 0) {
      const message = "local critique route does not support tool calls";
      await record({ durationMs: Date.now() - started, promptTokens: null, completionTokens: null, outcome: "error", error: message });
      throw new Error(message);
    }
    if (request.signal?.aborted) {
      const message = "local provider request aborted";
      await record({ durationMs: Date.now() - started, promptTokens: null, completionTokens: null, outcome: "aborted", error: message });
      throw new Error(message);
    }
    const maxTokens = Math.min(request.maxOutputTokens ?? options.route.maxOutputTokens, options.route.maxOutputTokens);
    let messages: ChatMessage[];
    try {
      messages = toChatMessages(request);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await record({ durationMs: Date.now() - started, promptTokens: null, completionTokens: null, outcome: "error", error: message });
      throw error;
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onAbort = () => controller.abort();
    request.signal?.addEventListener("abort", onAbort, { once: true });

    const responseFormat: Record<string, unknown> | undefined = options.responseFormat
      ? options.responseFormat
      : jsonMode
        ? { type: "json_object" }
        : undefined;
    const body: Record<string, unknown> = {
      model,
      messages,
      max_tokens: maxTokens,
      temperature: 0.2,
      stream: false,
      ...(responseFormat ? { response_format: responseFormat } : {}),
    };

    try {
      const response = await send(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        // Body is bounded and never logged with credentials; status is enough for triage.
        throw new Error(`local provider returned HTTP ${response.status}`);
      }
      const payload = await response.json() as {
        choices?: Array<{ message?: { content?: unknown } }>;
        usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; total_tokens?: unknown };
      };
      const content = payload.choices?.[0]?.message?.content;
      if (typeof content !== "string" || !content.trim()) {
        throw new Error("local provider returned no message content");
      }
      const promptTokens = tokenCount(payload.usage?.prompt_tokens);
      const completionTokens = tokenCount(payload.usage?.completion_tokens);
      const totalTokens = tokenCount(payload.usage?.total_tokens) ?? (promptTokens !== null && completionTokens !== null ? promptTokens + completionTokens : undefined);
      const result: ModelResponse = {
        content,
        toolCalls: [],
        usage: {
          ...(promptTokens !== null ? { inputTokens: promptTokens } : {}),
          ...(completionTokens !== null ? { outputTokens: completionTokens } : {}),
          ...(totalTokens !== undefined ? { totalTokens } : {}),
        },
        metadata: { servedModel: model, localEndpoint: baseUrl },
        raw: payload,
      };
      await record({ durationMs: Date.now() - started, promptTokens, completionTokens, outcome: "success" });
      return result;
    } catch (error) {
      const durationMs = Date.now() - started;
      if (timedOut) {
        const message = `local provider timed out after ${timeoutMs}ms`;
        await record({ durationMs, promptTokens: null, completionTokens: null, outcome: "timeout", error: message });
        throw new Error(message);
      }
      if (request.signal?.aborted) {
        const message = "local provider request aborted";
        await record({ durationMs, promptTokens: null, completionTokens: null, outcome: "aborted", error: message });
        throw new Error(message);
      }
      const message = error instanceof Error ? error.message : String(error);
      await record({ durationMs, promptTokens: null, completionTokens: null, outcome: "error", error: message });
      throw new Error(message);
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onAbort);
    }
  };

  const provider = {
    id,
    supports: ["text"] as const,
    honorsMaxOutputTokens: true as const,
    billing: "paid" as const,
    billingSource: "caller" as const,
    requestModel: model,
    generate,
  };
  return provider as unknown as ModelProvider;
}

export { assertLoopbackBaseUrl };
