import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { ModelProvider } from "@future-agi/omega-core";
import { SafetyBroker } from "../src/safety/broker.ts";
import { DEFAULT_ROUTES, assertLoopbackBaseUrl, parseRoutes, type RoutePolicy, type RouteSet } from "../src/routing/model-routing.ts";
import { assertLocalRoute, createLocalOpenAIProvider, type LocalCallMetric } from "../src/routing/local-openai.ts";
import { createBrokeredEvolution, type RouteDispatch } from "../src/lab/brokered-evolution.ts";
import type { OmegaProposal } from "../src/lab/evolution-rounds.ts";

const LOCAL_MODEL = "qwen3.5-0.8b-unloop-heretic-q5_k_m";

interface CapturedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: any;
}

interface LoopbackServer {
  baseUrl: string;
  requests: CapturedRequest[];
  respond: (res: ServerResponse, request: CapturedRequest) => void;
  close: () => Promise<void>;
}

async function startServer(): Promise<LoopbackServer> {
  const requests: CapturedRequest[] = [];
  const state: { respond: (res: ServerResponse, request: CapturedRequest) => void } = {
    respond: (res, request) => {
      const content = JSON.stringify({
        weaknesses: ["uncited assumption"],
        missingConsiderations: [],
        citations: ["src/a.ts"],
        verdict: "challenge",
        suggestedVerification: ["inspect src/a.ts"],
        confidence: 0.6,
        speculative: true,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "chatcmpl-local-1",
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
        model: request.body?.model,
      }));
    },
  };
  const api: LoopbackServer = {
    baseUrl: "",
    requests,
    respond: (res, request) => state.respond(res, request),
    close: async () => {},
  };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      let body: unknown = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
      const captured: CapturedRequest = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body };
      requests.push(captured);
      api.respond(res, captured);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no server address");
  api.baseUrl = `http://127.0.0.1:${address.port}`;
  api.close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return api;
}

function localCritiqueRoute(baseUrl: string, overrides: Partial<RoutePolicy> = {}): RoutePolicy {
  return {
    backend: "local",
    model: LOCAL_MODEL,
    account: "default",
    maxOutputTokens: 512,
    reason: "fast local critique model",
    pricing: { inputUsdPerToken: 0, outputUsdPerToken: 0 },
    local: { baseUrl, timeoutMs: 5000, jsonMode: true },
    ...overrides,
  };
}

function routeTable(critique: RoutePolicy): string {
  return JSON.stringify({ proposal: DEFAULT_ROUTES.proposal, critique, synthesis: DEFAULT_ROUTES.synthesis });
}

function fakeDirectProvider(counter: { calls: number }): ModelProvider {
  return {
    id: "direct-fake",
    supports: ["text"],
    honorsMaxOutputTokens: true,
    billing: "paid",
    generate: async () => {
      counter.calls += 1;
      return {
        content: JSON.stringify({ summary: "s", changes: [{ path: "src/a.ts", description: "d" }], risks: [], evidenceRefs: [] }),
        usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
      };
    },
  } as unknown as ModelProvider;
}

const PROPOSAL: OmegaProposal = {
  id: "p1",
  role: "architect",
  summary: "harden something",
  changes: [{ path: "src/a.ts", description: "change" }],
  risks: [],
  evidenceRefs: ["src/a.ts"],
};

test("routing: local loopback base URL validation and normalization", () => {
  assert.equal(assertLoopbackBaseUrl("http://127.0.0.1:8080"), "http://127.0.0.1:8080/v1");
  assert.equal(assertLoopbackBaseUrl("http://127.0.0.1:8080/v1"), "http://127.0.0.1:8080/v1");
  assert.equal(assertLoopbackBaseUrl("http://127.0.0.1:8080/v1/"), "http://127.0.0.1:8080/v1");
  assert.equal(assertLoopbackBaseUrl("http://localhost:11434"), "http://localhost:11434/v1");
  assert.equal(assertLoopbackBaseUrl("http://[::1]:8080/v1"), "http://[::1]:8080/v1");
  assert.throws(() => assertLoopbackBaseUrl("https://integrate.api.nvidia.com/v1"), /loopback/);
  assert.throws(() => assertLoopbackBaseUrl("http://10.0.0.5:8080/v1"), /loopback/);
  assert.throws(() => assertLoopbackBaseUrl("http://127.0.0.1.evil.example:8080/v1"), /loopback/);
  assert.throws(() => assertLoopbackBaseUrl("file:///tmp/model"), /http\(s\)/);
  assert.throws(() => assertLoopbackBaseUrl("http://user:pass@127.0.0.1:8080/v1"), /credentials/);
  assert.throws(() => assertLoopbackBaseUrl("http://127.0.0.1:8080/v1?x=1"), /query or fragment/);
  assert.throws(() => assertLoopbackBaseUrl("http://127.0.0.1:8080/other"), /path must be empty or \/v1/);
  assert.throws(() => assertLoopbackBaseUrl("not a url"), /valid URL/);
});

test("routing: parseRoutes accepts a local critique route and rejects unsafe or unpriced local configs", () => {
  const base = `http://127.0.0.1:8080`;
  const parsed = parseRoutes(routeTable(localCritiqueRoute(base)));
  assert.equal(parsed.critique.backend, "local");
  assert.equal(parsed.critique.model, LOCAL_MODEL);
  assert.equal(parsed.critique.account, "default");
  assert.equal(parsed.critique.local?.baseUrl, "http://127.0.0.1:8080/v1");
  assert.equal(parsed.critique.local?.timeoutMs, 5000);
  assert.deepEqual(parsed.critique.pricing, { inputUsdPerToken: 0, outputUsdPerToken: 0 });
  // Primary stages stay on the existing direct model and defaults are untouched.
  assert.equal(parsed.proposal.backend, "direct");
  assert.equal(parsed.synthesis.backend, "direct");
  assert.equal(DEFAULT_ROUTES.critique.backend, "direct");
  assert.equal(DEFAULT_ROUTES.critique.model, "nvidia/nemotron-3.5-super-vl-120b-a12b");

  const rawCritique = (critique: Record<string, unknown>) => JSON.stringify({
    proposal: DEFAULT_ROUTES.proposal,
    critique,
    synthesis: DEFAULT_ROUTES.synthesis,
  });
  const valid = { backend: "local", model: LOCAL_MODEL, account: "default", maxOutputTokens: 512, reason: "r", pricing: { inputUsdPerToken: 0, outputUsdPerToken: 0 }, local: { baseUrl: base } };
  assert.doesNotThrow(() => parseRoutes(rawCritique(valid)));
  assert.throws(() => parseRoutes(rawCritique({ ...valid, local: { baseUrl: "https://api.example.com/v1" } })), /loopback/);
  assert.throws(() => parseRoutes(rawCritique({ ...valid, local: undefined })), /local backend requires a local/);
  assert.throws(() => parseRoutes(rawCritique({ ...valid, pricing: undefined })), /explicit zero pricing/);
  assert.throws(() => parseRoutes(rawCritique({ ...valid, pricing: { inputUsdPerToken: 0.1e-6, outputUsdPerToken: 0.2e-6 } })), /must be exactly zero/);
  assert.throws(() => parseRoutes(rawCritique({ ...valid, pricing: { inputUsdPerToken: 0, outputUsdPerToken: 0, reasoningUsdPerToken: 1e-6 } })), /must be exactly zero/);
  assert.throws(() => parseRoutes(rawCritique({ ...valid, account: "A" })), /only "default" is allowed for unregistered models/);
  assert.throws(() => parseRoutes(rawCritique({ ...valid, model: "nvidia/nemotron-3.5-super-vl-120b-a12b" })), /cannot name an nvidia\/ model/);
  assert.throws(() => parseRoutes(rawCritique({ ...valid, local: { baseUrl: base, timeoutMs: 10 } })), /timeoutMs/);
  assert.throws(() => parseRoutes(rawCritique({ ...valid, local: { baseUrl: base, jsonMode: "yes" } })), /jsonMode/);
  assert.throws(() => parseRoutes(rawCritique({ ...valid, fallbacks: ["other"] })), /forbidden routing key/);
  assert.throws(() => parseRoutes(JSON.stringify({
    proposal: { ...DEFAULT_ROUTES.proposal, local: { baseUrl: base } }, critique: DEFAULT_ROUTES.critique, synthesis: DEFAULT_ROUTES.synthesis,
  })), /only valid with backend "local"/);
  // registered aliases still cannot claim default
  assert.throws(() => parseRoutes(rawCritique({ ...valid, model: "ns-reason-a" })), /registered to account A/);
});

test("local provider: direct validation, loopback request shape, metrics, timeout, abort, tools refusal", async (t) => {
  const server = await startServer();
  t.after(() => server.close());
  const broker = new SafetyBroker({ maxTokens: 100_000, maxUsd: 10, maxRpm: 60 });
  const metrics: LocalCallMetric[] = [];

  // Non-local or unsafe routes are refused at construction.
  assert.throws(() => createLocalOpenAIProvider({ route: DEFAULT_ROUTES.critique }), /non-local route/);
  const unsafe = localCritiqueRoute("http://10.0.0.5:8080");
  assert.throws(() => createLocalOpenAIProvider({ route: unsafe }), /loopback/);
  assert.throws(() => createLocalOpenAIProvider({ route: localCritiqueRoute(server.baseUrl, { pricing: { inputUsdPerToken: 1e-6, outputUsdPerToken: 0 } }) }), /exactly zero/);
  assert.throws(() => assertLocalRoute(localCritiqueRoute(server.baseUrl, { account: "A" as never })), /default/);
  assert.throws(() => assertLocalRoute(localCritiqueRoute(server.baseUrl, { maxOutputTokens: 16384 })), /\[1, 8192\]/);

  const provider = createLocalOpenAIProvider({
    route: localCritiqueRoute(server.baseUrl),
    onCall: (m) => { metrics.push(m); },
  });
  assert.equal(provider.honorsMaxOutputTokens, true);
  assert.equal(provider.id, `local:${LOCAL_MODEL}`);

  const baseRequest = {
    agent: { id: "critique-omega-architect", name: "critique-architect", instructions: "i", model: provider.id, tools: [], handoffs: [] },
    messages: [{ role: "system", content: "sys" }, { role: "user", content: "hello" }],
    tools: [],
    modalities: ["text"],
    maxOutputTokens: 256,
  } as never;

  const response = await provider.generate(baseRequest);
  assert.equal(response.toolCalls?.length, 0);
  assert.match(String(response.content), /"verdict":"challenge"/);
  assert.equal(response.usage?.inputTokens, 11);
  assert.equal(response.usage?.outputTokens, 7);
  assert.equal(server.requests.length, 1);
  const request = server.requests[0];
  assert.equal(request.method, "POST");
  assert.equal(request.url, "/v1/chat/completions");
  assert.equal(request.body.model, LOCAL_MODEL, "model is pinned to the route");
  assert.equal(request.body.max_tokens, 256, "request output cap respected");
  assert.equal(request.body.stream, false);
  assert.deepEqual(request.body.response_format, { type: "json_object" });
  assert.equal(request.body.messages.length, 2);
  assert.equal(request.headers.authorization, undefined, "no bearer credential sent to loopback");

  assert.equal(metrics.length, 1);
  assert.equal(metrics[0].outcome, "success");
  assert.equal(metrics[0].model, LOCAL_MODEL);
  assert.equal(metrics[0].promptTokens, 11);
  assert.equal(metrics[0].completionTokens, 7);
  assert.equal(metrics[0].baseUrl, `${server.baseUrl}/v1`);
  assert.ok(metrics[0].durationMs >= 0);

  // Tools are refused before any HTTP call.
  await assert.rejects(
    () => provider.generate({ ...(baseRequest as object), tools: [{ name: "t", description: "d", parameters: {} }] } as never),
    /does not support tool calls/,
  );
  assert.equal(server.requests.length, 1);
  assert.equal(metrics[metrics.length - 1].outcome, "error");

  // Cancellation propagates to the in-flight request.
  const slow = createServer((_req, res) => { setTimeout(() => { res.end("{}"); }, 3000); });
  await new Promise<void>((resolve) => slow.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => new Promise<void>((resolve) => slow.close(() => resolve())));
  const slowAddress = slow.address();
  if (!slowAddress || typeof slowAddress === "string") throw new Error("no address");
  const abortMetrics: LocalCallMetric[] = [];
  const slowProvider = createLocalOpenAIProvider({
    route: localCritiqueRoute(`http://127.0.0.1:${slowAddress.port}`),
    onCall: (m) => { abortMetrics.push(m); },
  });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 30);
  await assert.rejects(
    () => slowProvider.generate({ ...(baseRequest as object), signal: controller.signal } as never),
    /aborted/,
  );
  assert.equal(abortMetrics[0].outcome, "aborted");

  // Timeout: route timeoutMs is 1000 (minimum); a hung server is cut off by our own timer.
  const hungMetrics: LocalCallMetric[] = [];
  const hungFetch = ((_url: unknown, init: { signal?: AbortSignal }) => new Promise((_resolve, reject) => {
    init.signal?.addEventListener("abort", () => reject(new Error("fetch aborted")));
  })) as unknown as typeof fetch;
  const hungProvider = createLocalOpenAIProvider({
    route: localCritiqueRoute(server.baseUrl, { local: { baseUrl: server.baseUrl, timeoutMs: 1000, jsonMode: true } }),
    fetch: hungFetch,
    onCall: (m) => { hungMetrics.push(m); },
  });
  const startedAt = Date.now();
  await assert.rejects(() => hungProvider.generate(baseRequest), /timed out after 1000ms/);
  assert.ok(Date.now() - startedAt >= 900);
  assert.equal(hungMetrics[0].outcome, "timeout");
  assert.equal(hungMetrics[0].error, "local provider timed out after 1000ms");
  assert.equal(broker.status().committedUsd, 0);
});

test("brokered evolution: local critique route is metered through the broker at zero USD and never falls back to the direct provider", async (t) => {
  const server = await startServer();
  t.after(() => server.close());
  const broker = new SafetyBroker({ maxTokens: 100_000, maxUsd: 10, maxRpm: 60 });
  const routes: RouteSet = parseRoutes(routeTable(localCritiqueRoute(server.baseUrl)));
  const direct = { calls: 0 };
  const dispatches: RouteDispatch[] = [];
  const localMetrics: Array<LocalCallMetric & { stage: string }> = [];
  const evolution = createBrokeredEvolution({
    broker,
    provider: fakeDirectProvider(direct),
    directModel: DEFAULT_ROUTES.proposal.model,
    cwd: process.cwd(),
    routes,
    onDispatch: (d) => { dispatches.push(d); },
    onLocalCall: (m) => { localMetrics.push(m); },
  });

  const critique = await evolution.critique("architect", PROPOSAL, "MISSION CONTEXT: src/a.ts");
  assert.equal(critique.verdict, "challenge");
  assert.deepEqual(critique.citations, ["src/a.ts"]);
  assert.equal(server.requests.length, 1);
  assert.equal(server.requests[0].body.model, LOCAL_MODEL);
  assert.equal(server.requests[0].body.max_tokens, 512, "clamped to the route output cap");
  assert.equal(direct.calls, 0, "critique never touches the direct provider");

  assert.equal(localMetrics.length, 1);
  assert.equal(localMetrics[0].stage, "critique");
  assert.equal(localMetrics[0].outcome, "success");
  assert.equal(localMetrics[0].model, LOCAL_MODEL);
  assert.equal(localMetrics[0].promptTokens, 11);
  assert.equal(localMetrics[0].completionTokens, 7);
  assert.match(localMetrics[0].agentId, /critique/);

  const status = broker.status();
  assert.equal(status.openReservations, 0, "reservation settled");
  assert.equal(status.committedUsd, 0, "zero monetary pricing commits zero USD");
  assert.ok(status.committedTokens > 0, "broker still accounts for tokens consumed");

  const critiqueDispatches = dispatches.filter((d) => d.stage === "critique");
  assert.ok(critiqueDispatches.some((d) => d.outcome === "success" && d.backend === "local" && d.model === LOCAL_MODEL));

  // Proposal and synthesis still use the direct primary provider.
  const proposal = await evolution.propose("architect", "MISSION CONTEXT: src/a.ts");
  assert.equal(proposal.summary, "s");
  assert.equal(direct.calls, 1);
  assert.equal(server.requests.length, 1, "proposal did not call the local server");

  // Provider failure: no retry loop beyond the single repair attempt, no fallback, honest metric.
  server.respond = (res) => { res.writeHead(500, { "content-type": "application/json" }); res.end("{}"); };
  const before = server.requests.length;
  const beforeDirect = direct.calls;
  await assert.rejects(() => evolution.critique("reliability", PROPOSAL, "MISSION CONTEXT: src/a.ts"), /local provider returned HTTP 500/);
  assert.equal(server.requests.length - before, 2, "initial critique + one bounded repair attempt only");
  assert.equal(direct.calls, beforeDirect, "a failing local critique never falls back to the direct model");
  const lastMetrics = localMetrics.slice(-2);
  assert.ok(lastMetrics.every((m) => m.outcome === "error" && m.error?.includes("HTTP 500")));
  assert.equal(broker.status().openReservations, 0);

  // Dispatch cap refusal happens before the local server is contacted.
  const cappedServer = await startServer();
  t.after(() => cappedServer.close());
  const cappedBroker = new SafetyBroker({ maxTokens: 100_000, maxUsd: 10, maxRpm: 60 });
  const cappedDispatches: RouteDispatch[] = [];
  const capped = createBrokeredEvolution({
    broker: cappedBroker,
    provider: fakeDirectProvider({ calls: 0 }),
    directModel: DEFAULT_ROUTES.proposal.model,
    cwd: process.cwd(),
    routes: parseRoutes(routeTable(localCritiqueRoute(cappedServer.baseUrl))),
    onDispatch: (d) => { cappedDispatches.push(d); },
    dispatchCaps: { perRole: { critique: 1 } },
  });
  const ok = await capped.critique("architect", PROPOSAL, "MISSION CONTEXT: src/a.ts");
  assert.equal(ok.verdict, "challenge");
  const hitsAfterFirst = cappedServer.requests.length;
  assert.equal(hitsAfterFirst, 1);
  await assert.rejects(() => capped.critique("architect", { ...PROPOSAL, id: "p2" }, "MISSION CONTEXT: src/a.ts"), /dispatch cap exceeded/);
  assert.equal(cappedServer.requests.length, hitsAfterFirst, "cap-refused critique never reached the local server");
  assert.ok(cappedDispatches.some((d) => d.outcome === "error" && /dispatch cap exceeded/.test(d.error ?? "") && d.backend === "local"));
});
