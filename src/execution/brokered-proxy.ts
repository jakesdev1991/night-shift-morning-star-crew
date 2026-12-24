/**
 * Loopback OpenAI-compatible gateway that puts every request an external
 * agent CLI (Tirion) makes behind the SafetyBroker.
 *
 * Proven wire behavior of tirion 0.5.0.983 against a loopback probe:
 *   - GET  {base_url}/models             (catalog lookup)
 *   - POST {base_url}/responses          (preferred; falls back on 404)
 *   - POST {base_url}/chat/completions   (stream=true, stream_options.include_usage)
 *   - Authorization: Bearer <value of the env var named in the provider profile>
 *
 * The child never receives a provider key. It receives a random per-launch
 * bearer token and a base_url pointing here; this process holds the upstream
 * key, enforces kill switch + rate limit + budget reservation before the
 * upstream request, clamps output tokens, and commits the actual usage the
 * upstream reports (or the reservation when usage is missing).
 */
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { SafetyBroker } from "../safety/broker.ts";
import {
  accountUsage,
  estimateInputTokens,
  type EstimateMessageLike,
  type ModelPricing,
} from "../crew/brokered-provider.ts";

export interface ProxyRequestRecord {
  seq: number;
  at: string;
  method: string;
  path: string;
  status: number;
  model: string | null;
  reservedTokens: number;
  reservedUsd: number;
  actualTokens: number;
  actualUsd: number;
  overage: boolean;
  /** Free-form association (mission, candidate, agent) copied from the proxy scope. */
  scope: Record<string, string>;
}

export interface BrokeredProxyOptions {
  broker: SafetyBroker;
  /** Upstream OpenAI-compatible base URL — in production the LiteLLM proxy (LITELLM_BASE_URL + /v1); loopback only for tests. */
  upstreamBaseUrl: string;
  /** The one model this proxy will forward. Requests naming another model are refused. */
  model: string;
  /** Explicit pricing for `model`. The proxy never guesses a rate. */
  pricing: ModelPricing;
  /** Env var holding the real upstream key; read here, never handed to the child. */
  upstreamApiKeyEnv?: string;
  /** Bearer token the child must present. Generated when omitted. */
  token?: string;
  /** Hard per-request output cap; the child's requested max_tokens is clamped to it. */
  maxOutputTokens?: number;
  /** Broker agent id used for reservations. */
  agentId?: string;
  /** Recorded on every request/settlement event. */
  scope?: Record<string, string>;
  /** Per-request upstream timeout. */
  timeoutMs?: number;
  /** Called for every settled request (wire to the run log). A failure aborts the response. */
  onRequest?: (record: ProxyRequestRecord) => void | Promise<void>;
  /** Test seam. */
  fetchImpl?: typeof fetch;
}

export interface BrokeredProxy {
  /** Base URL to put in the child's provider profile, including /v1. */
  url: string;
  baseUrl: string;
  token: string;
  requests: ProxyRequestRecord[];
  close(): Promise<void>;
}

const MAX_BODY_BYTES = 8 * 1024 * 1024;

interface OpenAiMessage {
  role?: unknown;
  content?: unknown;
  tool_calls?: unknown;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

function openAiError(message: string, type = "invalid_request_error"): unknown {
  return { error: { message, type } };
}

/** Extract OpenAI usage from a non-streaming response or the final SSE chunk. */
function extractUsage(payload: unknown): Record<string, unknown> | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const usage = (payload as { usage?: unknown }).usage;
  if (typeof usage !== "object" || usage === null) return undefined;
  const u = usage as Record<string, unknown>;
  const details = (u.completion_tokens_details ?? {}) as Record<string, unknown>;
  return {
    inputTokens: u.prompt_tokens,
    outputTokens: u.completion_tokens,
    reasoningTokens: details.reasoning_tokens ?? undefined,
    totalTokens: u.total_tokens,
  };
}

function usageFromSse(text: string): Record<string, unknown> | undefined {
  let found: Record<string, unknown> | undefined;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const parsed = JSON.parse(payload) as unknown;
      const usage = extractUsage(parsed);
      if (usage) found = usage;
    } catch {
      // Non-JSON SSE payloads (keep-alives) are ignored, never trusted.
    }
  }
  return found;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", (error) => reject(error));
  });
}

function clampOutputTokens(body: Record<string, unknown>, cap: number): number {
  const requested = [body.max_tokens, body.max_completion_tokens, body.max_output_tokens]
    .filter((value): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0);
  const effective = requested.length ? Math.min(...requested, cap) : cap;
  for (const key of ["max_tokens", "max_completion_tokens", "max_output_tokens"]) {
    if (key in body) body[key] = effective;
  }
  if (!("max_tokens" in body)) body.max_tokens = effective;
  return effective;
}

/** Start the loopback gateway. Caller must close() it in a finally block. */
export async function startBrokeredProxy(options: BrokeredProxyOptions): Promise<BrokeredProxy> {
  let upstreamBase = options.upstreamBaseUrl;
  while (upstreamBase.endsWith("/")) upstreamBase = upstreamBase.slice(0, -1);
  const model = options.model;
  const pricing = options.pricing;
  if ([pricing.inputUsdPerToken, pricing.outputUsdPerToken, pricing.reasoningUsdPerToken]
    .some((rate) => !Number.isFinite(rate) || rate < 0)) {
    throw new Error("proxy pricing rates must be finite non-negative numbers");
  }
  const maxOutputTokens = options.maxOutputTokens ?? 2048;
  if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1) {
    throw new Error("proxy maxOutputTokens must be a positive safe integer");
  }
  const token = options.token ?? `nsbroker-${randomBytes(24).toString("hex")}`;
  const agentId = options.agentId ?? "tirion";
  const scope = { ...(options.scope ?? {}) };
  const fetchImpl = options.fetchImpl ?? fetch;
  const keyEnv = options.upstreamApiKeyEnv ?? "NVIDIA_API_KEY";
  const timeoutMs = options.timeoutMs ?? 120_000;
  const records: ProxyRequestRecord[] = [];
  let seq = 0;
  // One upstream call at a time: the broker exposes the last reconciliation
  // record, so overlapping calls could otherwise misattribute usage.
  let queue: Promise<unknown> = Promise.resolve();
  const serialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn);
    queue = run.then(() => undefined, () => undefined);
    return run;
  };

  const upstreamKey = (): string => {
    const key = process.env[keyEnv];
    if (!key) throw new Error(`proxy has no upstream key: ${keyEnv} is unset`);
    return key;
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const path = (req.url ?? "").split("?")[0];
    if (req.headers.authorization !== `Bearer ${token}`) {
      sendJson(res, 401, openAiError("invalid broker proxy token", "authentication_error"));
      return;
    }
    if (req.method === "GET" && path.endsWith("/models")) {
      const response = await fetchImpl(`${upstreamBase}/models`, {
        headers: { authorization: `Bearer ${upstreamKey()}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await response.text();
      res.writeHead(response.status, { "content-type": "application/json" });
      res.end(text);
      return;
    }
    if (req.method === "POST" && path.endsWith("/responses")) {
      // NIM's OpenAI-compatible surface does not serve the Responses API.
      // tirion probes it once and falls back to /chat/completions only when
      // the 404 body has this exact plain shape (proven against 0.5.0.983:
      // a typed error body was classified as a hard rejection, not fallback).
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "not found" } }));
      return;
    }
    if (req.method !== "POST" || !path.endsWith("/chat/completions")) {
      sendJson(res, 404, openAiError(`unsupported proxy path: ${req.method} ${path}`, "not_found"));
      return;
    }

    let body: Record<string, unknown>;
    try {
      const raw = await readBody(req);
      body = JSON.parse(raw) as Record<string, unknown>;
    } catch (error) {
      sendJson(res, 400, openAiError(`invalid JSON body: ${error instanceof Error ? error.message : String(error)}`));
      return;
    }
    if (body.model !== model) {
      sendJson(res, 400, openAiError(`model not allowed through this proxy: ${String(body.model)} (expected ${model})`));
      return;
    }

    const messages = Array.isArray(body.messages) ? (body.messages as OpenAiMessage[]) : [];
    const tools = Array.isArray(body.tools) ? body.tools : [];
    const outputCap = clampOutputTokens(body, maxOutputTokens);
    const inputEstimate = estimateInputTokens(messages as EstimateMessageLike[], tools);
    const reservedTokens = inputEstimate + outputCap;
    const reservedUsd = inputEstimate * pricing.inputUsdPerToken +
      outputCap * Math.max(pricing.outputUsdPerToken, pricing.reasoningUsdPerToken);
    const streamFlag = body.stream === true;
    type Outcome =
      | { ok: true; status: number; text: string; record: ProxyRequestRecord }
      | { ok: false; status: number; message: string; record: ProxyRequestRecord };

    const outcome = await serialized<Outcome>(async () => {
      let upstreamStatus = 200;
      try {
        const text = await options.broker.run(
          { tokens: reservedTokens, usd: reservedUsd },
          async () => {
            const upstream = await fetchImpl(`${upstreamBase}/chat/completions`, {
              method: "POST",
              headers: { "content-type": "application/json", authorization: `Bearer ${upstreamKey()}` },
              body: JSON.stringify(body),
              signal: AbortSignal.timeout(timeoutMs),
            });
            const responseBody = await upstream.text();
            upstreamStatus = upstream.status;
            if (!upstream.ok) throw new Error(`upstream ${upstream.status}: ${responseBody.slice(0, 200)}`);
            const usage = streamFlag
              ? usageFromSse(responseBody)
              : extractUsage(JSON.parse(responseBody) as unknown);
            const actual = accountUsage(usage, reservedTokens, reservedUsd, { pricing });
            return { result: responseBody, actualTokens: actual.actualTokens, actualUsd: actual.actualUsd };
          },
          agentId,
        );
        const reconciliation = options.broker.lastReconciliation;
        return {
          ok: true,
          status: upstreamStatus,
          text,
          record: {
            seq: ++seq,
            at: new Date().toISOString(),
            method: "POST",
            path,
            status: upstreamStatus,
            model,
            reservedTokens,
            reservedUsd,
            actualTokens: reconciliation?.actualTokens ?? reservedTokens,
            actualUsd: reconciliation?.actualUsd ?? reservedUsd,
            overage: reconciliation?.overage ?? false,
            scope,
          },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // An uncertain outcome is charged the reservation by the broker; the
        // settlement is recorded as such, never silently dropped. A kill
        // switch refusal happens before any reservation and reports 503.
        const reconciliation = options.broker.lastReconciliation;
        const status = /kill switch/i.test(message)
          ? 503
          : upstreamStatus === 200 ? 502 : upstreamStatus;
        return {
          ok: false,
          status,
          message,
          record: {
            seq: ++seq,
            at: new Date().toISOString(),
            method: "POST",
            path,
            status,
            model,
            reservedTokens,
            reservedUsd,
            actualTokens: reconciliation?.actualTokens ?? reservedTokens,
            actualUsd: reconciliation?.actualUsd ?? reservedUsd,
            overage: reconciliation?.overage ?? false,
            scope,
          },
        };
      }
    });

    records.push(outcome.record);
    try {
      await options.onRequest?.(outcome.record);
    } catch (error) {
      sendJson(res, 500, openAiError(`audit hook failed: ${error instanceof Error ? error.message : String(error)}`, "audit_error"));
      return;
    }
    if (!outcome.ok) {
      sendJson(res, outcome.status, openAiError(`brokered upstream call failed: ${outcome.message}`, "upstream_error"));
      return;
    }
    res.writeHead(outcome.status, {
      "content-type": streamFlag ? "text/event-stream" : "application/json",
      "content-length": Buffer.byteLength(outcome.text),
    });
    res.end(outcome.text);
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (!res.headersSent) {
        sendJson(res, 500, openAiError(`proxy error: ${error instanceof Error ? error.message : String(error)}`, "proxy_error"));
      } else {
        res.end();
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    baseUrl,
    url: `${baseUrl}/v1`,
    token,
    requests: records,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    }),
  };
}
