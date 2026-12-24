import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  createStreamingImplementProvider,
  isStreamingFallbackEligible,
  mapStreamingUsage,
  StreamingDispatchRegistry,
  StreamingImplementError,
} from "../src/routing/streaming-implement.ts";
import { parseRoutes, type RoutePolicy } from "../src/routing/model-routing.ts";
import { brokeredProvider, accountUsage } from "../src/crew/brokered-provider.ts";
import { SafetyBroker } from "../src/safety/broker.ts";
import { createBrokeredEvolution, type ImplementCallDiagnostic } from "../src/lab/brokered-evolution.ts";

/**
 * Streaming implement transport tests. All fetch is mocked SSE; timeouts are
 * ms-scale real timers except one simulated-minutes case that injects a
 * fake clock/timer scheduler into the provider (and the mock fetch), so a
 * five-minute reasoning pause is exercised deterministically in
 * milliseconds of wall time. That case proves deadline arithmetic against
 * the injected clock, not real five-minute wall-clock survival.
 */

const route: RoutePolicy = {
  backend: "litellm",
  model: "ns-reason-a",
  account: "A",
  maxOutputTokens: 4096,
  reason: "test",
  pricing: { inputUsdPerToken: 0.10e-6, outputUsdPerToken: 0.40e-6, reasoningUsdPerToken: 0.40e-6 },
};

const frame = (obj: unknown): string => `data: ${JSON.stringify(obj)}\n\n`;
const delta = (d: Record<string, unknown>, finish: string | null = null): string =>
  frame({ model: "served-model-x", choices: [{ delta: d, finish_reason: finish }] });
const usageFrame = (usage: Record<string, unknown>): string =>
  frame({ model: "served-model-x", choices: [], usage });
const DONE = "data: [DONE]\n\n";

interface Step {
  delayMs?: number;
  text?: string;
  error?: Error;
}
interface Capture {
  url?: string;
  init?: RequestInit;
  calls: number;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); });

function mockFetch(steps: Step[], capture: Capture, status = 200): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    capture.url = String(url);
    capture.init = init;
    capture.calls += 1;
    if (status !== 200) return new Response("upstream exploded", { status });
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let settled = false;
        const fail = (error: Error): void => {
          if (settled) return;
          settled = true;
          try { controller.error(error); } catch { /* already closed */ }
        };
        init.signal?.addEventListener("abort", () => {
          const error = new Error("The operation was aborted");
          error.name = "AbortError";
          fail(error);
        }, { once: true });
        void (async () => {
          for (const step of steps) {
            if (settled) return;
            if (step.delayMs) await sleep(step.delayMs);
            if (settled) return;
            if (step.error) { fail(step.error); return; }
            if (step.text) {
              try { controller.enqueue(encoder.encode(step.text)); } catch { return; }
            }
          }
          if (!settled) {
            settled = true;
            try { controller.close(); } catch { /* already errored */ }
          }
        })();
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
}

function provider(
  steps: Step[],
  capture: Capture = { calls: 0 },
  extra: Parameters<typeof createStreamingImplementProvider>[0] extends infer T ? Partial<T> : never = {},
) {
  const registry = new StreamingDispatchRegistry();
  const progress: Array<{ phase: string; category?: string }> = [];
  const p = createStreamingImplementProvider({
    baseUrl: "http://127.0.0.1:4000",
    route,
    env: { LITELLM_API_KEY: "test-key-not-a-secret" },
    fetchFn: mockFetch(steps, capture),
    registry,
    onProgress: (entry) => progress.push(entry),
    timeouts: { connectMs: 500, ttftMs: 500, idleMs: 500 },
    ...extra,
  });
  return { p, capture, registry, progress };
}

const request = (extra: Record<string, unknown> = {}): never => ({
  agent: { id: "implement-engineer", name: "implement-engineer", instructions: "sys", model: "x", tools: [], handoffs: [] },
  messages: [
    { role: "system", content: "sys" },
    { role: "user", content: "implement it" },
  ],
  tools: [],
  modalities: ["text"],
  maxOutputTokens: 4096,
  reasoningEffort: "low",
  metadata: { variantKind: "standalone" },
  ...extra,
}) as never;

test("complete stream: partial frames split across chunks, reasoning, usage, correlation ID", async () => {
  const content = "SUMMARY: s\n" + ("diff");
  const whole =
    delta({ role: "assistant", reasoning_content: "thinking " }) +
    delta({ reasoning_content: "more" }) +
    delta({ content: content.slice(0, 10) }) +
    delta({ content: content.slice(10) }, "stop") +
    usageFrame({
      prompt_tokens: 100,
      completion_tokens: 50,
      total_tokens: 150,
      completion_tokens_details: { reasoning_tokens: 20 },
    }) +
    DONE;
  // Split at awkward byte boundaries, including inside a data: line and JSON.
  const steps: Step[] = [
    { text: whole.slice(0, 17) },
    { text: whole.slice(17, 61) },
    { text: whole.slice(61, 62) },
    { text: whole.slice(62) },
  ];
  const { p, capture, registry, progress } = provider(steps);
  assert.equal(p.honorsMaxOutputTokens, true);
  const response = await p.generate(request());
  assert.equal(response.content, content);
  // Reasoning inside completion_tokens: visible output = 50 - 20, sum = total.
  assert.deepEqual(response.usage, { inputTokens: 100, outputTokens: 30, reasoningTokens: 20, totalTokens: 150 });
  assert.equal(response.metadata?.outcomeCategory, "complete");
  assert.equal(response.metadata?.finishReason, "stop");
  assert.equal(response.metadata?.servedModel, "served-model-x");
  assert.equal(response.metadata?.reasoningChars, "thinking more".length);
  assert.equal(
    response.metadata?.contentSha256,
    createHash("sha256").update(content).digest("hex"),
  );
  const correlationId = response.metadata?.correlationId as string;
  assert.ok(correlationId.startsWith("ns-impl-"));
  assert.equal(registry.stateOf(correlationId), "terminal");
  assert.equal(registry.categoryOf(correlationId), "complete");
  assert.equal(registry.isFallbackEligible(correlationId), false);

  assert.equal(capture.url, "http://127.0.0.1:4000/v1/chat/completions");
  const headers = capture.init?.headers as Record<string, string>;
  assert.equal(headers["x-correlation-id"], correlationId);
  assert.equal(headers["idempotency-key"], correlationId);
  const body = JSON.parse(String(capture.init?.body)) as Record<string, unknown>;
  assert.equal(body.stream, true);
  assert.deepEqual(body.stream_options, { include_usage: true });
  assert.equal(body.max_tokens, 4096);
  assert.equal(body.model, "ns-reason-a");
  assert.equal((body.metadata as Record<string, unknown>).correlation_id, correlationId);
  assert.equal((body.metadata as Record<string, unknown>).idempotency_key, correlationId);
  assert.ok(progress.some((entry) => entry.phase === "first_token"));
  assert.ok(progress.some((entry) => entry.phase === "terminal" && entry.category === "complete"));
});

test("usage mapping: reasoning separate from completion also adds up to total", () => {
  assert.deepEqual(
    mapStreamingUsage({ prompt_tokens: 10, completion_tokens: 30, total_tokens: 60, completion_tokens_details: { reasoning_tokens: 20 } }),
    { inputTokens: 10, outputTokens: 30, reasoningTokens: 20, totalTokens: 60 },
  );
  assert.equal(mapStreamingUsage(undefined), undefined);
  assert.equal(mapStreamingUsage({}), undefined);
});

test("chunks over time survive an idle deadline shorter than total duration", async () => {
  const steps: Step[] = [
    { delayMs: 20, text: delta({ reasoning_content: "r1" }) },
    { delayMs: 20, text: ": heartbeat\n\n" },
    { delayMs: 20, text: delta({ content: "{\"patch\":" }) },
    { delayMs: 20, text: delta({ content: "\"x\"}" }, "stop") + DONE },
  ];
  const { p, progress } = provider(steps, { calls: 0 }, { timeouts: { connectMs: 500, ttftMs: 500, idleMs: 45 } });
  const response = await p.generate(request());
  assert.equal(response.content, "{\"patch\":\"x\"}");
  assert.ok(progress.some((entry) => entry.phase === "heartbeat"));
});

test("simulated minutes: heartbeat-kept reasoning pause survives idle deadline (injected clock)", async () => {
  // Fake clock/timers: five simulated minutes pass in ms of wall time.
  let simNow = 0;
  let seq = 0;
  const queue = new Map<number, { at: number; fn: () => void }>();
  const timers = {
    setTimeout: (fn: () => void, ms: number): number => {
      const id = ++seq;
      queue.set(id, { at: simNow + ms, fn });
      return id;
    },
    clearTimeout: (handle: unknown): void => { queue.delete(handle as number); },
  };
  const simSleep = (ms: number): Promise<void> =>
    new Promise((resolve) => { timers.setTimeout(resolve, ms); });
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
  };
  const advance = async (ms: number): Promise<void> => {
    const target = simNow + ms;
    for (;;) {
      const due = [...queue.entries()].filter(([, e]) => e.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      simNow = due[1].at;
      queue.delete(due[0]);
      due[1].fn();
      await flush();
    }
    simNow = target;
    await flush();
  };

  const capture: Capture = { calls: 0 };
  const fetchFn = (async (_url: string, init: RequestInit) => {
    capture.calls += 1;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        void (async () => {
          controller.enqueue(encoder.encode(delta({ reasoning_content: "long thought" })));
          // Five simulated minutes of reasoning pause, heartbeat every 30s.
          for (let i = 0; i < 10; i += 1) {
            await simSleep(30_000);
            controller.enqueue(encoder.encode(": heartbeat\n\n"));
          }
          await simSleep(20_000);
          controller.enqueue(encoder.encode(delta({ content: "{\"patch\":\"x\",\"summary\":\"s\"}" }, "stop") + DONE));
          controller.close();
        })();
        void init;
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;

  const progress: string[] = [];
  const p = createStreamingImplementProvider({
    baseUrl: "http://127.0.0.1:4000",
    route,
    env: { LITELLM_API_KEY: "test-key-not-a-secret" },
    fetchFn,
    now: () => simNow,
    timers,
    timeouts: { connectMs: 15_000, ttftMs: 180_000, idleMs: 45_000 },
    onProgress: (entry) => progress.push(entry.phase),
  });
  const pending = p.generate(request());
  await flush();
  await advance(400_000); // > 5 simulated minutes, idle deadline is 45s
  const response = await pending;
  assert.equal(response.content, "{\"patch\":\"x\",\"summary\":\"s\"}");
  assert.ok(simNow >= 320_000, `simulated elapsed ${simNow}ms`);
  assert.equal(progress.filter((phase) => phase === "heartbeat").length, 10);
});

test("genuine stall fails bounded on idle_timeout with partial preserved and one fallback claim", async () => {
  const steps: Step[] = [
    { text: delta({ content: "{\"patch\":\"partial" }) },
    { delayMs: 5_000, text: delta({ content: "never" }) },
  ];
  const { p, capture, registry } = provider(steps, { calls: 0 }, { timeouts: { connectMs: 500, ttftMs: 500, idleMs: 40 } });
  const started = Date.now();
  const error = await p.generate(request()).then(
    () => { throw new Error("expected rejection"); },
    (e: unknown) => e as StreamingImplementError,
  );
  assert.ok(Date.now() - started < 2_000, "stall is bounded by the idle deadline");
  assert.ok(error instanceof StreamingImplementError);
  assert.equal(error.category, "idle_timeout");
  assert.equal(error.fallbackEligible, true);
  assert.equal(error.diagnostics.contentChars, "{\"patch\":\"partial".length);
  assert.equal(
    error.diagnostics.contentSha256,
    createHash("sha256").update("{\"patch\":\"partial").digest("hex"),
  );
  assert.equal(error.excerpt, "{\"patch\":\"partial");
  assert.equal((capture.init?.signal as AbortSignal).aborted, true, "upstream fetch aborted");
  assert.equal(registry.stateOf(error.correlationId), "terminal");
  registry.claimFallback(error.correlationId);
  assert.throws(() => registry.claimFallback(error.correlationId), /already claimed/);
});

test("mid-stream disconnect and clean EOF without terminal frame are partial_disconnect, not fallback-eligible", async () => {
  const broken = provider([
    { text: delta({ content: "half an answer" }) },
    { delayMs: 10, error: new Error("socket reset") },
  ]);
  const error1 = await broken.p.generate(request()).then(
    () => { throw new Error("expected rejection"); },
    (e: unknown) => e as StreamingImplementError,
  );
  assert.equal(error1.category, "partial_disconnect");
  assert.equal(error1.fallbackEligible, false);
  assert.equal(error1.diagnostics.contentChars, "half an answer".length);
  assert.throws(() => broken.registry.claimFallback(error1.correlationId), /not fallback-eligible/);

  const eof = provider([{ text: delta({ content: "half an answer" }) }]);
  const error2 = await eof.p.generate(request()).then(
    () => { throw new Error("expected rejection"); },
    (e: unknown) => e as StreamingImplementError,
  );
  assert.equal(error2.category, "partial_disconnect");
  assert.equal(isStreamingFallbackEligible("partial_disconnect"), false);
  assert.equal(isStreamingFallbackEligible("cancelled"), false);
  assert.equal(isStreamingFallbackEligible("provider_error"), true);
  assert.equal(isStreamingFallbackEligible("truncated"), true);
});

test("truncation (finish_reason length) returns usage-bearing response marked truncated, never complete", async () => {
  const { p, registry } = provider([
    { text: delta({ reasoning_content: "burned the cap thinking" }) },
    { text: delta({ content: "{\"patch\":\"--- a" }, "length") },
    { text: usageFrame({ prompt_tokens: 80, completion_tokens: 4096, total_tokens: 4176, completion_tokens_details: { reasoning_tokens: 4000 } }) + DONE },
  ]);
  const response = await p.generate(request());
  assert.equal(response.metadata?.outcomeCategory, "truncated");
  assert.equal(response.metadata?.fallbackEligible, true);
  assert.equal(response.usage?.totalTokens, 4176);
  const correlationId = response.metadata?.correlationId as string;
  assert.equal(registry.categoryOf(correlationId), "truncated");
  registry.claimFallback(correlationId); // exactly one fallback may be claimed
});

test("cancellation aborts the upstream fetch signal and is not fallback-eligible", async () => {
  const capture: Capture = { calls: 0 };
  const { p, registry } = provider(
    [
      { text: delta({ reasoning_content: "thinking" }) },
      { delayMs: 5_000, text: delta({ content: "never" }) },
    ],
    capture,
    { timeouts: { connectMs: 500, ttftMs: 500, idleMs: 5_000 } },
  );
  const caller = new AbortController();
  const pending = p.generate(request({ signal: caller.signal }));
  await sleep(30);
  caller.abort();
  const error = await pending.then(
    () => { throw new Error("expected rejection"); },
    (e: unknown) => e as StreamingImplementError,
  );
  assert.equal(error.category, "cancelled");
  assert.equal(error.fallbackEligible, false);
  assert.equal((capture.init?.signal as AbortSignal).aborted, true, "cancellation propagated to fetch");
  assert.throws(() => registry.claimFallback(error.correlationId), /not fallback-eligible/);
});

test("connect_timeout, ttft_timeout (heartbeats do not satisfy TTFT), provider_error, output_cap are distinct", async () => {
  // Connect: fetch never resolves until aborted.
  const hangingFetch = ((_url: string, init: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => {
        const error = new Error("aborted");
        error.name = "AbortError";
        reject(error);
      }, { once: true });
    })) as typeof fetch;
  const connect = provider([], { calls: 0 }, {
    fetchFn: hangingFetch,
    timeouts: { connectMs: 30, ttftMs: 5_000, idleMs: 5_000 },
  });
  const connectError = await connect.p.generate(request()).then(
    () => { throw new Error("expected rejection"); },
    (e: unknown) => e as StreamingImplementError,
  );
  assert.equal(connectError.category, "connect_timeout");
  assert.equal(connectError.fallbackEligible, true);

  // TTFT: headers + heartbeats only; idle deadline is generous.
  const ttft = provider(
    [
      { text: ": heartbeat\n\n" },
      { delayMs: 20, text: ": heartbeat\n\n" },
      { delayMs: 5_000, text: delta({ content: "too late" }) },
    ],
    { calls: 0 },
    { timeouts: { connectMs: 500, ttftMs: 60, idleMs: 5_000 } },
  );
  const ttftError = await ttft.p.generate(request()).then(
    () => { throw new Error("expected rejection"); },
    (e: unknown) => e as StreamingImplementError,
  );
  assert.equal(ttftError.category, "ttft_timeout");

  // Provider HTTP error.
  const http = provider([], { calls: 0 }, { fetchFn: mockFetch([], { calls: 0 }, 500) });
  const httpError = await http.p.generate(request()).then(
    () => { throw new Error("expected rejection"); },
    (e: unknown) => e as StreamingImplementError,
  );
  assert.equal(httpError.category, "provider_error");
  assert.match(httpError.message, /HTTP 500/);
  assert.equal(httpError.fallbackEligible, true);

  // Provider stream error frame after partial content.
  const streamErr = provider([
    { text: delta({ content: "partial" }) },
    { text: frame({ error: { message: "upstream died" } }) },
  ]);
  const streamError = await streamErr.p.generate(request()).then(
    () => { throw new Error("expected rejection"); },
    (e: unknown) => e as StreamingImplementError,
  );
  assert.equal(streamError.category, "provider_error");
  assert.equal(streamError.diagnostics.contentChars, "partial".length);

  // Local output cap.
  const capped = provider(
    [{ text: delta({ content: "x".repeat(500) }) }],
    { calls: 0 },
    { maxStreamChars: 100 },
  );
  const capError = await capped.p.generate(request()).then(
    () => { throw new Error("expected rejection"); },
    (e: unknown) => e as StreamingImplementError,
  );
  assert.equal(capError.category, "output_cap");
  assert.equal(capError.diagnostics.contentChars, 500);
});

test("registry refuses duplicate dispatch and fallback while in flight", () => {
  const registry = new StreamingDispatchRegistry();
  registry.begin("corr-1", 0);
  assert.throws(() => registry.begin("corr-1", 1), /already in flight/);
  assert.equal(registry.isFallbackEligible("corr-1"), false);
  assert.throws(() => registry.claimFallback("corr-1"), /still in flight/);
  registry.complete("corr-1", "idle_timeout");
  assert.throws(() => registry.begin("corr-1", 2), /already terminal/);
  registry.claimFallback("corr-1");
  assert.throws(() => registry.claimFallback("corr-1"), /already claimed/);
  assert.throws(() => registry.claimFallback("corr-unknown"), /unknown/);
  assert.deepEqual(registry.snapshot(), { inFlight: 0, terminal: 1 });
});

test("usage accounting through brokeredProvider matches reported usage", async () => {
  const { p } = provider([
    { text: delta({ content: "{\"patch\":\"x\",\"summary\":\"s\"}" }, "stop") },
    { text: usageFrame({ prompt_tokens: 100, completion_tokens: 50, total_tokens: 150, completion_tokens_details: { reasoning_tokens: 20 } }) + DONE },
  ]);
  const broker = new SafetyBroker({ maxTokens: 1_000_000, maxUsd: 10, maxRpm: 1_000 });
  const pricing = { inputUsdPerToken: 0.10e-6, outputUsdPerToken: 0.40e-6, reasoningUsdPerToken: 0.40e-6 };
  const wrapped = brokeredProvider(p, broker, "evolution-implement", { maxOutputTokens: 4096, pricing });
  const response = await wrapped.generate(request());
  assert.equal(response.usage?.totalTokens, 150);
  const expectedUsd = 100 * 0.10e-6 + 30 * 0.40e-6 + 20 * 0.40e-6;
  const status = broker.status();
  assert.equal(status.committedTokens, 150);
  assert.ok(Math.abs(status.committedUsd - expectedUsd) < 1e-12, `${status.committedUsd} vs ${expectedUsd}`);
  assert.equal(status.openReservations, 0);
  const accounted = accountUsage(response.usage, 999_999, 9, { pricing });
  assert.equal(accounted.actualTokens, 150);
  assert.ok(Math.abs(accounted.actualUsd - expectedUsd) < 1e-12);
});

// --- Wiring through createBrokeredEvolution (production streaming path) ---

const wiringRoutes = parseRoutes(JSON.stringify({
  proposal: { backend: "litellm", model: "ns-reason-a", account: "A", maxOutputTokens: 8192, reason: "t", pricing: { inputUsdPerToken: 0.10e-6, outputUsdPerToken: 0.40e-6 } },
  critique: { backend: "litellm", model: "ns-reason-a", account: "A", maxOutputTokens: 8192, reason: "t", pricing: { inputUsdPerToken: 0.10e-6, outputUsdPerToken: 0.40e-6 } },
  synthesis: { backend: "litellm", model: "ns-reason-a", account: "A", maxOutputTokens: 4096, reason: "t", pricing: { inputUsdPerToken: 0.10e-6, outputUsdPerToken: 0.40e-6 } },
  implementFallback: { backend: "litellm", model: "ns-implement-fallback-a", account: "A", maxOutputTokens: 4096, reason: "t", pricing: { inputUsdPerToken: 0.025e-6, outputUsdPerToken: 0.10e-6 } },
}));

const variant = {
  kind: "standalone" as const,
  description: "d",
  parentProposalIds: ["p"],
  retained: [],
  discarded: [],
  combined: [],
  rationale: "r",
};
const goodPatch = "diff --git a/src/b.ts b/src/b.ts\n--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1 +1 @@\n-export const b = 1;\n+export const b = 2;\n";
const goodJson = "SUMMARY: bump\n" + (goodPatch);

function wiringEvo(fetchFn: typeof fetch) {
  const diagnostics: ImplementCallDiagnostic[] = [];
  const broker = new SafetyBroker({ maxTokens: 1_000_000, maxUsd: 10, maxRpm: 1_000 });
  const evo = createBrokeredEvolution({
    broker,
    cwd: ".",
    routes: wiringRoutes,
    env: { LITELLM_API_KEY: "test-key-not-a-secret", LITELLM_BASE_URL: "http://127.0.0.1:4000" },
    implementStreaming: { fetchFn, timeouts: { connectMs: 500, ttftMs: 500, idleMs: 500 } },
    onImplementCall: (diagnostic) => { diagnostics.push(diagnostic); },
  });
  return { evo, broker, diagnostics };
}

test("wiring: implement streams through broker+instrument and returns the draft", async () => {
  const capture: Capture = { calls: 0 };
  const fetchFn = mockFetch([
    { text: delta({ reasoning_content: "plan" }) },
    { text: delta({ content: goodJson }, "stop") },
    { text: usageFrame({ prompt_tokens: 200, completion_tokens: 90, total_tokens: 290, completion_tokens_details: { reasoning_tokens: 40 } }) + DONE },
  ], capture);
  const { evo, broker, diagnostics } = wiringEvo(fetchFn);
  const draft = await evo.implement("PROMPT", variant);
  assert.equal(draft.patch, goodPatch);
  assert.equal(capture.calls, 1);
  const body = JSON.parse(String(capture.init?.body)) as Record<string, unknown>;
  assert.equal(body.stream, true);
  assert.equal(body.model, "ns-reason-a");
  assert.equal(broker.status().committedTokens, 290);
  assert.equal(broker.status().openReservations, 0);
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].category, "success");
  assert.ok(diagnostics[0].correlationId?.startsWith("ns-impl-"));
  assert.equal(diagnostics[0].usage?.totalTokens, 290);
  assert.equal(diagnostics[0].reasoningChars, 4);
});

test("wiring: provider_error earns one fallback on the fallback alias; duplicate fallback refused pre-dispatch", async () => {
  const captures: Capture[] = [];
  let call = 0;
  const fetchFn = (async (url: string, init: RequestInit) => {
    call += 1;
    const capture: Capture = { calls: 0 };
    captures.push(capture);
    if (call === 1) return mockFetch([], capture, 500)(url, init);
    return mockFetch([
      { text: delta({ content: goodJson }, "stop") },
      { text: usageFrame({ prompt_tokens: 200, completion_tokens: 50, total_tokens: 250 }) + DONE },
    ], capture)(url, init);
  }) as typeof fetch;
  const { evo, diagnostics } = wiringEvo(fetchFn);
  const first = await evo.implement("PROMPT", variant, { attempt: 1, fallback: false }).then(
    () => { throw new Error("expected rejection"); },
    (e: unknown) => e as Error & { category?: string; retryable?: boolean; fallbackEligible?: boolean },
  );
  assert.equal(first.category, "provider_error");
  assert.equal(first.fallbackEligible, true);
  const draft = await evo.implement("PROMPT", variant, { attempt: 2, fallback: true });
  assert.equal(draft.patch, goodPatch);
  const fallbackBody = JSON.parse(String(captures[1].init?.body)) as Record<string, unknown>;
  assert.equal(fallbackBody.model, "ns-implement-fallback-a");
  assert.equal(fallbackBody.stream, true);
  // A second fallback claim is refused before any dispatch.
  const callsBefore = call;
  await assert.rejects(
    () => evo.implement("PROMPT", variant, { attempt: 3, fallback: true }),
    /fallback refused/,
  );
  assert.equal(call, callsBefore, "duplicate fallback never reached the provider");
  assert.equal(diagnostics[0].category, "provider_error");
  assert.equal(diagnostics[0].fallbackEligible, true);
});

test("wiring: truncated length is a truncated failure (not success) and broker commits reported usage", async () => {
  const capture: Capture = { calls: 0 };
  const fetchFn = mockFetch([
    { text: delta({ content: goodJson }, "length") },
    { text: usageFrame({ prompt_tokens: 200, completion_tokens: 4096, total_tokens: 4296, completion_tokens_details: { reasoning_tokens: 4000 } }) + DONE },
  ], capture);
  const { evo, broker, diagnostics } = wiringEvo(fetchFn);
  const error = await evo.implement("PROMPT", variant).then(
    () => { throw new Error("expected rejection"); },
    (e: unknown) => e as Error & { category?: string; excerpt?: string },
  );
  assert.equal(error.category, "truncated");
  assert.equal(error.excerpt, goodJson);
  assert.equal(broker.status().committedTokens, 4296, "reported usage committed, not the full reservation");
  assert.equal(diagnostics[0].category, "truncated");
  assert.equal(diagnostics[0].fallbackEligible, true);
  assert.equal(diagnostics[0].usage?.totalTokens, 4296);
});

test("wiring: partial_disconnect is distinct and not retryable", async () => {
  const capture: Capture = { calls: 0 };
  const fetchFn = mockFetch([
    { text: delta({ content: "{\"patch\":\"half" }) },
    { delayMs: 10, error: new Error("connection reset") },
  ], capture);
  const { evo, diagnostics } = wiringEvo(fetchFn);
  const error = await evo.implement("PROMPT", variant).then(
    () => { throw new Error("expected rejection"); },
    (e: unknown) => e as Error & { category?: string; retryable?: boolean; excerpt?: string },
  );
  assert.equal(error.category, "partial_disconnect");
  assert.equal(error.retryable, false);
  assert.equal(error.excerpt, "{\"patch\":\"half");
  assert.equal(diagnostics[0].category, "partial_disconnect");
  assert.equal(diagnostics[0].contentChars, "{\"patch\":\"half".length);
  assert.ok(diagnostics[0].contentSha256);
});

test("reasoning-without-content early abort is output_cap and fallback claim succeeds; empty complete is empty_implementation", async () => {
  // outputCap 4096 -> cutoff max(2000, floor(4096*4*0.45)) = 7372 chars.
  const big = provider([{ text: delta({ reasoning_content: "x".repeat(8000) }) }, { text: delta({ content: "SUMMARY: late\n" }, "stop") + DONE }]);
  await assert.rejects(() => big.p.generate(request()), (e: unknown) => {
    assert.ok(e instanceof StreamingImplementError);
    assert.equal(e.category, "output_cap");
    assert.equal(e.fallbackEligible, true);
    assert.match(e.message, /reasoning exceeded 7372 chars with zero diff output/);
    big.registry.claimFallback(e.correlationId);
    assert.throws(() => big.registry.claimFallback(e.correlationId), /already claimed/);
    return true;
  });
  // finish_reason=stop with zero content must not end "complete" (claimFallback would refuse).
  const empty = provider([{ text: delta({ reasoning_content: "thought" }) + delta({}, "stop") + DONE }]);
  const res = await empty.p.generate(request()) as unknown as { content: string; metadata: { outcomeCategory: string; fallbackEligible: boolean; correlationId: string } };
  assert.equal(res.content, "");
  assert.equal(res.metadata.outcomeCategory, "empty_implementation");
  assert.equal(res.metadata.fallbackEligible, true);
  assert.equal(isStreamingFallbackEligible("empty_implementation"), true);
  empty.registry.claimFallback(res.metadata.correlationId);
});

test("total deadline aborts heartbeat-kept stream (armIdle must not clear it)", async () => {
  const steps: Step[] = Array.from({ length: 40 }, () => ({ delayMs: 20, text: ": heartbeat\n\n" }));
  const { p } = provider(steps, { calls: 0 }, { timeouts: { connectMs: 500, ttftMs: 5_000, idleMs: 5_000, totalMs: 120 } });
  await assert.rejects(() => p.generate(request()), (e: unknown) => e instanceof StreamingImplementError && e.category === "idle_timeout");
});
