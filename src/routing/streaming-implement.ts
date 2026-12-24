/**
 * Streaming transport for the implement stage only (2026-12-24 milestone).
 *
 * Why this exists: the implement call used to be one non-streaming
 * ChatCompletionsCompatibleProvider turn bounded by a single overall
 * AbortSignal.timeout. A reasoning model that thinks for minutes before
 * emitting visible content is indistinguishable, on that transport, from a
 * dead connection, so healthy long calls were killed and stalled calls were
 * waited out. This provider speaks SSE to the LiteLLM proxy
 * (POST {base}/v1/chat/completions, stream: true, include_usage) so liveness
 * is observable chunk by chunk:
 *
 *   - connect timeout: dispatch -> response headers.
 *   - TTFT timeout: dispatch -> first content/reasoning delta. Heartbeat
 *     comments do NOT satisfy TTFT; a proxy that only heartbeats is not
 *     producing tokens.
 *   - idle timeout: max gap between ANY chunks (data, heartbeat comments,
 *     partial frames). Resets on every chunk, so a long reasoning pause
 *     with heartbeats, or slow-but-steady generation, survives; a genuine
 *     stall fails bounded.
 *
 * There is deliberately no overall duration cap: total output is bounded by
 * max_tokens (honorsMaxOutputTokens) and a local content+reasoning char cap
 * (output_cap), and spend is bounded by the SafetyBroker reservation this
 * provider is always wrapped in (brokeredProvider + dispatch-cap instrument
 * in brokered-evolution.ts). Proposal/critique/synthesis keep the existing
 * non-streaming provider; only implement (and its explicit fallback) use
 * this transport.
 *
 * Every dispatch carries a correlation/idempotency ID (header + body
 * metadata) and is recorded in a lifecycle registry: in-flight until a
 * terminal outcome is recorded. Fallback eligibility exists only after a
 * terminal outcome, and a fallback for one correlation ID can be claimed
 * exactly once, so a duplicate fallback can never start while the upstream
 * call may still be running.
 *
 * Outcome categories are distinct and terminal: complete, truncated
 * (finish_reason length/max_tokens — returned as a response so the broker
 * commits the reported usage, then failed by the implement layer, never a
 * success), idle_timeout, connect_timeout, ttft_timeout, provider_error,
 * partial_disconnect (stream ended/errored after partial content without a
 * terminal frame), output_cap, cancelled. Fallback-eligible:
 * provider_error, the three timeouts, truncated, output_cap — each is
 * terminal with the upstream fetch aborted or finished. partial_disconnect
 * and cancelled are NOT silently restarted: the upstream state is unknown
 * (disconnect) or the caller asked to stop (cancelled).
 *
 * Partial output is preserved on errors as diagnostics (char counts +
 * SHA-256 of the content). The raw partial text rides only on
 * error.excerpt, bounded, because the existing single repair flow shows the
 * model its own previous output; diagnostics never contain the body.
 */
import { createHash, randomUUID } from "node:crypto";
import type { ModelProvider, ModelRequest, ModelResponse, ModelUsage } from "@future-agi/omega-core";
import { assertLiteLLMBaseUrl } from "./litellm.ts";
import type { RoutePolicy } from "./model-routing.ts";
import { implementBudgets } from "../lab/implement-output.ts";

export type StreamingOutcomeCategory =
  | "complete"
  | "truncated"
  | "idle_timeout"
  | "connect_timeout"
  | "ttft_timeout"
  | "provider_error"
  | "partial_disconnect"
  | "output_cap"
  | "empty_implementation"
  | "cancelled";

/** Categories after which one explicit fallback attempt may be claimed. */
const FALLBACK_ELIGIBLE: ReadonlySet<StreamingOutcomeCategory> = new Set([
  "provider_error",
  "idle_timeout",
  "connect_timeout",
  "ttft_timeout",
  "truncated",
  "output_cap",
  "empty_implementation",
]);

export function isStreamingFallbackEligible(category: StreamingOutcomeCategory): boolean {
  return FALLBACK_ELIGIBLE.has(category);
}

export interface StreamingUsage {
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
}

/** Evidence-safe partial-output diagnostics: counts and hash, never the body. */
export interface StreamingDiagnostics {
  correlationId: string;
  category: StreamingOutcomeCategory;
  contentChars: number;
  reasoningChars: number;
  contentSha256: string;
  finishReason?: string;
  servedModel?: string;
  usage?: StreamingUsage;
  fallbackEligible: boolean;
  /** True once the dispatch reached a recorded terminal outcome. */
  terminal: true;
}

const MAX_EXCERPT_CHARS = 2_000;

export class StreamingImplementError extends Error {
  readonly category: StreamingOutcomeCategory;
  readonly correlationId: string;
  readonly diagnostics: StreamingDiagnostics;
  readonly fallbackEligible: boolean;
  readonly retryable: boolean;
  /** Bounded partial content for the existing repair flow only. */
  readonly excerpt?: string;

  constructor(message: string, diagnostics: StreamingDiagnostics, partialContent: string) {
    super(message);
    this.name = "StreamingImplementError";
    this.category = diagnostics.category;
    this.correlationId = diagnostics.correlationId;
    this.diagnostics = diagnostics;
    this.fallbackEligible = diagnostics.fallbackEligible;
    this.retryable = diagnostics.fallbackEligible;
    if (partialContent.trim()) {
      this.excerpt = partialContent.length > MAX_EXCERPT_CHARS
        ? partialContent.slice(0, MAX_EXCERPT_CHARS)
        : partialContent;
    }
  }
}

interface RegistryEntry {
  state: "in_flight" | "terminal";
  startedAtMs: number;
  category?: StreamingOutcomeCategory;
  fallbackClaimed: boolean;
}

/**
 * Lifecycle registry for streaming implement dispatches, keyed by
 * correlation ID. One instance is shared by the implement provider and its
 * fallback provider so the duplicate-fallback guard sees both lanes.
 *
 * Rules:
 *  - begin() refuses a correlation ID that is already in flight or already
 *    terminal (idempotency: one ID, one upstream dispatch, ever).
 *  - fallback eligibility exists only for a terminal entry whose category
 *    is fallback-eligible; an in-flight entry is never eligible, because
 *    the upstream call may still be running.
 *  - claimFallback() succeeds exactly once per correlation ID.
 */
export class StreamingDispatchRegistry {
  private readonly entries = new Map<string, RegistryEntry>();

  begin(correlationId: string, nowMs: number): void {
    const existing = this.entries.get(correlationId);
    if (existing) {
      throw new Error(
        `streaming dispatch ${correlationId} already ${existing.state === "in_flight" ? "in flight" : `terminal (${existing.category})`}; refusing duplicate dispatch`,
      );
    }
    this.entries.set(correlationId, { state: "in_flight", startedAtMs: nowMs, fallbackClaimed: false });
  }

  complete(correlationId: string, category: StreamingOutcomeCategory): void {
    const entry = this.entries.get(correlationId);
    if (!entry) throw new Error(`streaming dispatch ${correlationId} completed without begin()`);
    if (entry.state === "terminal") return; // first terminal outcome stands
    entry.state = "terminal";
    entry.category = category;
  }

  stateOf(correlationId: string): "in_flight" | "terminal" | "unknown" {
    return this.entries.get(correlationId)?.state ?? "unknown";
  }

  categoryOf(correlationId: string): StreamingOutcomeCategory | undefined {
    return this.entries.get(correlationId)?.category;
  }

  isFallbackEligible(correlationId: string): boolean {
    const entry = this.entries.get(correlationId);
    return entry?.state === "terminal" && entry.category !== undefined &&
      isStreamingFallbackEligible(entry.category) && !entry.fallbackClaimed;
  }

  /** Claim the single fallback attempt for a terminal, eligible dispatch. */
  claimFallback(correlationId: string): void {
    const entry = this.entries.get(correlationId);
    if (!entry) throw new Error(`fallback refused: unknown streaming dispatch ${correlationId}`);
    if (entry.state === "in_flight") {
      throw new Error(
        `fallback refused: streaming dispatch ${correlationId} is still in flight; the upstream call may still be running`,
      );
    }
    if (entry.category === undefined || !isStreamingFallbackEligible(entry.category)) {
      throw new Error(
        `fallback refused: streaming dispatch ${correlationId} ended ${entry.category ?? "unknown"}, which is not fallback-eligible`,
      );
    }
    if (entry.fallbackClaimed) {
      throw new Error(`fallback refused: streaming dispatch ${correlationId} already claimed its one fallback attempt`);
    }
    entry.fallbackClaimed = true;
  }

  snapshot(): { inFlight: number; terminal: number } {
    let inFlight = 0;
    let terminal = 0;
    for (const entry of this.entries.values()) {
      if (entry.state === "in_flight") inFlight += 1;
      else terminal += 1;
    }
    return { inFlight, terminal };
  }
}

export interface StreamingProgress {
  correlationId: string;
  phase: "connecting" | "connected" | "first_token" | "chunk" | "heartbeat" | "terminal";
  elapsedMs: number;
  contentChars: number;
  reasoningChars: number;
  category?: StreamingOutcomeCategory;
}

export interface StreamingTimeouts {
  /** Dispatch -> response headers. Default 15s. */
  connectMs?: number;
  /** Dispatch -> first content/reasoning delta. Default 180s. */
  ttftMs?: number;
  /** Max gap between any chunks (heartbeats reset it). Default 180s. */
  idleMs?: number;
  /** Hard total dispatch deadline; heartbeats cannot extend it. Default 420s. */
  totalMs?: number;
}

export const DEFAULT_STREAMING_TIMEOUTS: Required<StreamingTimeouts> = {
  connectMs: 60_000, // proxy queueing exceeded 15s live 2026-12-24
  ttftMs: 180_000,
  idleMs: 180_000,
  totalMs: 420_000,
};

/** Local bound on accumulated content+reasoning chars (output_cap). */
export const DEFAULT_MAX_STREAM_CHARS = 1_000_000;

export interface StreamingImplementOptions {
  baseUrl: string;
  route: RoutePolicy;
  apiKeyEnv?: string;
  env?: NodeJS.ProcessEnv;
  timeouts?: StreamingTimeouts;
  maxStreamChars?: number;
  /** Progress heartbeat: called on connect, first token, every chunk/heartbeat, terminal. */
  onProgress?: (progress: StreamingProgress) => void;
  /** Shared lifecycle registry (implement + fallback must share one). */
  registry?: StreamingDispatchRegistry;
  /** Test seam: replaces global fetch. */
  fetchFn?: typeof fetch;
  /** Test seam: correlation ID factory. */
  correlationIdFactory?: () => string;
  /** Test seam: clock for elapsed/progress accounting. */
  now?: () => number;
  /** Test seam: timer scheduler, so tests can simulate minutes in ms. */
  timers?: {
    setTimeout: (fn: () => void, ms: number) => unknown;
    clearTimeout: (handle: unknown) => void;
  };
}

function positiveMs(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value < 1) throw new Error(`streaming timeout ${name} must be a positive number of ms, got ${value}`);
  return Math.floor(value);
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part && typeof part === "object" && (part as { type?: unknown }).type === "text")
    .map((part) => String((part as { text?: unknown }).text ?? ""))
    .join("");
}

const asCount = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

/**
 * Map OpenAI/LiteLLM usage to Omega ModelUsage, where outputTokens is
 * visible output only and input + output + reasoning === total. Providers
 * differ on whether completion_tokens already includes reasoning tokens;
 * the reported total disambiguates, so broker accounting matches the
 * reported usage either way instead of double-counting reasoning.
 */
export function mapStreamingUsage(raw: unknown): StreamingUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const usage = raw as Record<string, unknown>;
  const input = asCount(usage.prompt_tokens) ?? asCount(usage.input_tokens);
  const completion = asCount(usage.completion_tokens) ?? asCount(usage.output_tokens);
  const total = asCount(usage.total_tokens);
  const details = usage.completion_tokens_details as Record<string, unknown> | undefined;
  const reasoning = asCount(details?.reasoning_tokens) ?? asCount(usage.reasoning_tokens);
  if (input === undefined && completion === undefined && total === undefined && reasoning === undefined) {
    return undefined;
  }
  let output = completion;
  if (reasoning !== undefined && reasoning > 0 && completion !== undefined) {
    // Reasoning inside completion when prompt+completion already reaches
    // the total; separate when the total only adds up with reasoning added.
    const insideCompletion =
      total === undefined || input === undefined || input + completion >= total;
    if (insideCompletion) output = Math.max(0, completion - reasoning);
  }
  return {
    ...(input !== undefined ? { inputTokens: input } : {}),
    ...(output !== undefined ? { outputTokens: output } : {}),
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
    ...(total !== undefined ? { totalTokens: total } : {}),
  };
}

interface StreamState {
  content: string;
  reasoning: string;
  finishReason?: string;
  servedModel?: string;
  usage?: StreamingUsage;
  sawDone: boolean;
  sawData: boolean;
  providerError?: string;
  refusal?: string;
}

/**
 * Build the streaming implement provider for one LiteLLM route. The proxy
 * key comes from the environment and is never printed. The returned
 * provider is a plain ModelProvider: generate() consumes the whole SSE
 * stream and resolves with the assembled response (or rejects with
 * StreamingImplementError), so brokeredProvider metering and the dispatch
 * instrument wrap it exactly as they wrapped the non-streaming provider.
 */
export function createStreamingImplementProvider(options: StreamingImplementOptions): ModelProvider {
  if (options.route.backend !== "litellm") {
    throw new Error(`createStreamingImplementProvider called for a non-litellm route (backend=${options.route.backend})`);
  }
  const env = options.env ?? process.env;
  const keyEnv = options.apiKeyEnv ?? "LITELLM_API_KEY";
  const apiKey = env[keyEnv];
  if (!apiKey) throw new Error(`missing ${keyEnv}: LiteLLM API key must come from the environment`);
  const baseUrl = assertLiteLLMBaseUrl(options.baseUrl);
  const route = options.route;
  const timeouts: Required<StreamingTimeouts> = {
    connectMs: positiveMs(options.timeouts?.connectMs, DEFAULT_STREAMING_TIMEOUTS.connectMs, "connectMs"),
    ttftMs: positiveMs(options.timeouts?.ttftMs, DEFAULT_STREAMING_TIMEOUTS.ttftMs, "ttftMs"),
    idleMs: positiveMs(options.timeouts?.idleMs, DEFAULT_STREAMING_TIMEOUTS.idleMs, "idleMs"),
    totalMs: positiveMs(options.timeouts?.totalMs, DEFAULT_STREAMING_TIMEOUTS.totalMs, "totalMs"),
  };
  const maxStreamChars = options.maxStreamChars ?? DEFAULT_MAX_STREAM_CHARS;
  if (!Number.isSafeInteger(maxStreamChars) || maxStreamChars < 1) {
    throw new Error(`maxStreamChars must be a positive safe integer, got ${maxStreamChars}`);
  }
  const registry = options.registry ?? new StreamingDispatchRegistry();
  const fetchFn = options.fetchFn ?? fetch;
  const now = options.now ?? Date.now;
  const timers = options.timers ?? {
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };

  return {
    id: `litellm-stream:${route.account}:${route.model}`,
    supports: ["text"],
    honorsMaxOutputTokens: true,
    billing: "paid",
    billingSource: "caller",
    async generate(request: ModelRequest): Promise<ModelResponse> {
      if (request.maxOutputTokens !== undefined &&
          (!Number.isSafeInteger(request.maxOutputTokens) || request.maxOutputTokens < 1)) {
        throw new Error("request maxOutputTokens must be a positive safe integer");
      }
      if (request.tools.length > 0) {
        throw new Error("streaming implement transport does not offer tools; the implement stage is a single JSON turn");
      }
      const outputCap = Math.min(request.maxOutputTokens ?? route.maxOutputTokens, route.maxOutputTokens);
      const correlationId = options.correlationIdFactory?.() ?? `ns-impl-${randomUUID()}`;
      const startedAt = now();
      registry.begin(correlationId, startedAt);

      const state: StreamState = { content: "", reasoning: "", sawDone: false, sawData: false };
      const diagnostics = (category: StreamingOutcomeCategory): StreamingDiagnostics => ({
        correlationId,
        category,
        contentChars: state.content.length,
        reasoningChars: state.reasoning.length,
        contentSha256: createHash("sha256").update(state.content).digest("hex"),
        ...(state.finishReason ? { finishReason: state.finishReason } : {}),
        ...(state.servedModel ? { servedModel: state.servedModel } : {}),
        ...(state.usage ? { usage: state.usage } : {}),
        fallbackEligible: isStreamingFallbackEligible(category),
        terminal: true,
      });
      const progress = (phase: StreamingProgress["phase"], category?: StreamingOutcomeCategory): void => {
        try {
          options.onProgress?.({
            correlationId,
            phase,
            elapsedMs: Math.max(0, now() - startedAt),
            contentChars: state.content.length,
            reasoningChars: state.reasoning.length,
            ...(category ? { category } : {}),
          });
        } catch {
          // A progress observer must never kill the dispatch it observes.
        }
      };
      const fail = (category: StreamingOutcomeCategory, message: string): StreamingImplementError => {
        registry.complete(correlationId, category);
        progress("terminal", category);
        return new StreamingImplementError(message, diagnostics(category), state.content);
      };

      const controller = new AbortController();
      let pendingCategory: StreamingOutcomeCategory | undefined;
      let callerCancelled = false;
      const onCallerAbort = (): void => {
        callerCancelled = true;
        controller.abort();
      };
      if (request.signal?.aborted) {
        throw fail("cancelled", `streaming implement cancelled before dispatch (correlation=${correlationId})`);
      }
      request.signal?.addEventListener("abort", onCallerAbort, { once: true });

      let connectTimer: unknown;
      let ttftTimer: unknown;
      let idleTimer: unknown;
      let totalTimer: unknown;
      const clearTimers = (): void => {
        if (connectTimer !== undefined) timers.clearTimeout(connectTimer);
        if (ttftTimer !== undefined) timers.clearTimeout(ttftTimer);
        if (idleTimer !== undefined) timers.clearTimeout(idleTimer);
        if (totalTimer !== undefined) timers.clearTimeout(totalTimer);
      };
      const armIdle = (): void => {
        if (idleTimer !== undefined) timers.clearTimeout(idleTimer);
        if (totalTimer !== undefined) timers.clearTimeout(totalTimer);
        idleTimer = timers.setTimeout(() => {
          pendingCategory = "idle_timeout";
          controller.abort();
        }, timeouts.idleMs);
      };

      try {
        progress("connecting");
        connectTimer = timers.setTimeout(() => {
          pendingCategory = "connect_timeout";
          controller.abort();
        }, timeouts.connectMs);
        totalTimer = timers.setTimeout(() => {
          pendingCategory = "idle_timeout";
          controller.abort();
        }, timeouts.totalMs);
        ttftTimer = timers.setTimeout(() => {
          pendingCategory = "ttft_timeout";
          controller.abort();
        }, timeouts.ttftMs);

        const variantKind = typeof request.metadata?.variantKind === "string"
          ? request.metadata.variantKind
          : undefined;
        let response: Response;
        try {
          response = await fetchFn(`${baseUrl}/v1/chat/completions`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "text/event-stream",
              authorization: `Bearer ${apiKey}`,
              "x-correlation-id": correlationId,
              "idempotency-key": correlationId,
              "x-request-id": correlationId,
            },
            body: JSON.stringify({
              model: route.model,
              messages: request.messages.map((message) => ({
                role: message.role,
                content: textOf(message.content),
              })),
              stream: true,
              stream_options: { include_usage: true },
              max_tokens: outputCap,
              ...(request.reasoningEffort ? { reasoning_effort: request.reasoningEffort } : {}),
              metadata: {
                correlation_id: correlationId,
                idempotency_key: correlationId,
                stage: "implement",
                reasoning_budget_tokens: implementBudgets(outputCap).reasoningTokens,
                deliverable_budget_tokens: implementBudgets(outputCap).deliverableTokens,
                ...(variantKind ? { variant_kind: variantKind } : {}),
              },
            }),
            signal: controller.signal,
          });
        } catch (error) {
          if (callerCancelled) {
            throw fail("cancelled", `streaming implement cancelled by caller (correlation=${correlationId})`);
          }
          if (pendingCategory) {
            throw fail(pendingCategory, `streaming implement ${pendingCategory} after ${now() - startedAt} ms (correlation=${correlationId})`);
          }
          throw fail(
            "provider_error",
            `streaming implement connect failed: ${error instanceof Error ? error.message : String(error)} (correlation=${correlationId})`,
          );
        }
        if (connectTimer !== undefined) timers.clearTimeout(connectTimer);
        progress("connected");

        if (!response.ok) {
          // Bounded error body for the message; never the key, never unbounded.
          let detail = "";
          try {
            detail = (await response.text()).slice(0, 300);
          } catch { /* body unreadable; status alone is the evidence */ }
          throw fail(
            "provider_error",
            `streaming implement provider error: HTTP ${response.status}${detail ? ` ${detail}` : ""} (correlation=${correlationId})`,
          );
        }
        if (!response.body) {
          throw fail("provider_error", `streaming implement provider error: response has no body (correlation=${correlationId})`);
        }

        armIdle();
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let dataLines: string[] = [];
        let sawFirstToken = false;

        const handleData = (payload: string): void => {
          if (payload === "[DONE]") {
            state.sawDone = true;
            return;
          }
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(payload) as Record<string, unknown>;
          } catch {
            state.providerError = `unparseable SSE data frame: ${payload.slice(0, 120)}`;
            return;
          }
          state.sawData = true;
          if (typeof parsed.model === "string" && parsed.model) state.servedModel = parsed.model;
          const usage = mapStreamingUsage(parsed.usage);
          if (usage) state.usage = usage;
          const streamError = parsed.error as { message?: unknown } | string | undefined;
          if (streamError !== undefined && streamError !== null) {
            state.providerError = typeof streamError === "string"
              ? streamError
              : String(streamError.message ?? "provider stream error");
            return;
          }
          const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
          const choice = choices[0] as Record<string, unknown> | undefined;
          if (!choice) return;
          if (typeof choice.finish_reason === "string" && choice.finish_reason) {
            state.finishReason = choice.finish_reason;
          }
          const delta = (choice.delta ?? choice.message ?? {}) as Record<string, unknown>;
          const contentDelta = typeof delta.content === "string" ? delta.content : textOf(delta.content);
          const reasoningDelta =
            typeof delta.reasoning_content === "string" ? delta.reasoning_content
            : typeof delta.reasoning === "string" ? delta.reasoning
            : "";
          if (typeof delta.refusal === "string" && delta.refusal) state.refusal = delta.refusal;
          if (contentDelta) state.content += contentDelta;
          if (reasoningDelta) state.reasoning += reasoningDelta;
          if ((contentDelta || reasoningDelta) && !sawFirstToken) {
            sawFirstToken = true;
            if (ttftTimer !== undefined) timers.clearTimeout(ttftTimer);
            progress("first_token");
          }
        };
        const flushEvent = (): void => {
          if (dataLines.length === 0) return;
          const payload = dataLines.join("\n");
          dataLines = [];
          handleData(payload);
        };
        const handleLine = (rawLine: string): void => {
          const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
          if (line === "") {
            flushEvent();
            return;
          }
          if (line.startsWith(":")) {
            progress("heartbeat");
            return;
          }
          if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).replace(/^ /, ""));
          }
          // event:/id:/retry: lines carry no implement payload; ignore.
        };

        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            // Any chunk — data, heartbeat comment, partial frame — is
            // liveness and resets the idle deadline.
            armIdle();
            buffer += decoder.decode(value, { stream: true });
            let newline = buffer.indexOf("\n");
            while (newline !== -1) {
              handleLine(buffer.slice(0, newline));
              buffer = buffer.slice(newline + 1);
              newline = buffer.indexOf("\n");
            }
            progress("chunk");
            const maxReasoningCharsWithoutContent = Math.max(2_000, Math.floor(outputCap * 4 * 0.45));
            if (state.content.length === 0 && state.reasoning.length > maxReasoningCharsWithoutContent) {
              pendingCategory = "output_cap";
              controller.abort();
              throw fail(
                "output_cap",
                `streaming implement output_cap: reasoning exceeded ${maxReasoningCharsWithoutContent} chars with zero diff output (correlation=${correlationId})`,
              );
            }
            if (state.content.length + state.reasoning.length > maxStreamChars) {
              pendingCategory = "output_cap";
              controller.abort();
              throw fail(
                "output_cap",
                `streaming implement output_cap: content+reasoning exceeded ${maxStreamChars} chars (correlation=${correlationId})`,
              );
            }
            if (state.providerError) {
              controller.abort();
              throw fail(
                "provider_error",
                `streaming implement provider error: ${state.providerError} (correlation=${correlationId})`,
              );
            }
          }
        } catch (error) {
          if (error instanceof StreamingImplementError) throw error;
          if (callerCancelled) {
            throw fail("cancelled", `streaming implement cancelled by caller (correlation=${correlationId})`);
          }
          if (pendingCategory) {
            throw fail(
              pendingCategory,
              `streaming implement ${pendingCategory} after ${now() - startedAt} ms (correlation=${correlationId})`,
            );
          }
          // The stream broke mid-flight. With partial content and no
          // terminal frame the upstream state is unknown: distinct
          // category, not silently restarted.
          if (state.content || state.reasoning) {
            throw fail(
              "partial_disconnect",
              `streaming implement partial_disconnect: ${error instanceof Error ? error.message : String(error)} (correlation=${correlationId})`,
            );
          }
          throw fail(
            "provider_error",
            `streaming implement provider error: ${error instanceof Error ? error.message : String(error)} (correlation=${correlationId})`,
          );
        }
        // EOF: flush any final frame that arrived without a trailing
        // blank line, plus a trailing partial line.
        buffer += decoder.decode();
        if (buffer) {
          handleLine(buffer);
          buffer = "";
        }
        flushEvent();
        if (state.providerError) {
          throw fail(
            "provider_error",
            `streaming implement provider error: ${state.providerError} (correlation=${correlationId})`,
          );
        }
        if (!state.sawDone && !state.finishReason) {
          // Clean EOF without [DONE] or a finish_reason is still a
          // disconnect: the provider never declared the turn complete.
          if (state.content || state.reasoning) {
            throw fail(
              "partial_disconnect",
              `streaming implement partial_disconnect: stream ended without [DONE] or finish_reason (correlation=${correlationId})`,
            );
          }
          throw fail(
            "provider_error",
            `streaming implement provider error: stream ended with no data, [DONE], or finish_reason (correlation=${correlationId})`,
          );
        }

        const truncated =
          state.finishReason === "length" ||
          state.finishReason === "max_tokens" ||
          state.finishReason === "max_output_tokens";
        const category: StreamingOutcomeCategory = truncated
          ? "truncated"
          : state.content.trim() === "" && !state.refusal && state.finishReason !== "content_filter"
            ? "empty_implementation"
            : "complete";
        registry.complete(correlationId, category);
        progress("terminal", category);
        const usage: ModelUsage | undefined = state.usage ? { ...state.usage } : undefined;
        return {
          content: state.content,
          ...(usage ? { usage } : {}),
          ...(state.refusal || state.finishReason === "content_filter"
            ? {
              decline: {
                kind: "content_blocked" as const,
                providerReason: state.finishReason ?? "refusal",
                ...(state.refusal ? { explanation: state.refusal } : {}),
              },
            }
            : {}),
          metadata: {
            correlationId,
            outcomeCategory: category,
            fallbackEligible: isStreamingFallbackEligible(category),
            ...(state.finishReason ? { finishReason: state.finishReason } : {}),
            ...(state.servedModel ? { servedModel: state.servedModel } : {}),
            contentChars: state.content.length,
            reasoningChars: state.reasoning.length,
            contentSha256: createHash("sha256").update(state.content).digest("hex"),
          },
          raw: {
            model: state.servedModel ?? route.model,
            choices: [{ finish_reason: state.finishReason ?? null }],
          },
        };
      } finally {
        clearTimers();
        request.signal?.removeEventListener("abort", onCallerAbort);
      }
    },
  };
}
