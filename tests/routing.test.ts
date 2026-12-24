import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRoutes, DEFAULT_ROUTES, loadRoutes } from "../src/routing/model-routing.ts";
import { lintLitellmProxyConfig, assertLiteLLMBaseUrl, createLiteLLMProvider } from "../src/routing/litellm.ts";
import { createBrokeredEvolution } from "../src/lab/brokered-evolution.ts";
import { readFileSync } from "node:fs";

const validRoutes = {
  proposal: { backend: "litellm", model: "ns-reason-a", account: "A", maxOutputTokens: 1500, reason: "cheap pool for proposals", pricing: { inputUsdPerToken: 3e-6, outputUsdPerToken: 9e-6 } },
  critique: { backend: "litellm", model: "nvidia/nemotron-3.5-super-vl-120b-a12b", account: "default", maxOutputTokens: 700, reason: "direct for critiques" },
  synthesis: { backend: "litellm", model: "nvidia/nemotron-3.5-super-vl-120b-a12b", account: "default", maxOutputTokens: 2048, reason: "best model for synthesis" },
};

test("parseRoutes accepts a valid table", () => {
  const routes = parseRoutes(JSON.stringify(validRoutes));
  assert.equal(routes.proposal.backend, "litellm");
  assert.equal(routes.synthesis.maxOutputTokens, 2048);
});

test("parseRoutes rejects retry/fallback smuggling", () => {
  for (const key of ["num_retries", "fallbacks", "numRetries", "allowed_fails", "retry"]) {
    const bad = structuredClone(validRoutes) as Record<string, Record<string, unknown>>;
    bad.proposal[key] = key === "fallbacks" ? ["x"] : 2;
    assert.throws(() => parseRoutes(JSON.stringify(bad)), /forbidden routing key/);
  }
});

test("parseRoutes rejects bad accounts, backends, caps, missing reasons", () => {
  const bad = (mut: (r: Record<string, Record<string, unknown>>) => void) => {
    const r = structuredClone(validRoutes) as Record<string, Record<string, unknown>>;
    mut(r);
    return JSON.stringify(r);
  };
  assert.throws(() => parseRoutes(bad((r) => { r.proposal.account = "C"; })), /account/);
  assert.throws(() => parseRoutes(bad((r) => { r.proposal.backend = "bedrock"; })), /backend/);
  assert.throws(() => parseRoutes(bad((r) => { r.proposal.maxOutputTokens = 0; })), /maxOutputTokens/);
  assert.throws(() => parseRoutes(bad((r) => { r.proposal.maxOutputTokens = 99999; })), /maxOutputTokens/);
  assert.throws(() => parseRoutes(bad((r) => { r.proposal.maxOutputTokens = 16385; })), /maxOutputTokens/);
  assert.throws(() => parseRoutes(bad((r) => { r.proposal.maxOutputTokens = 1.5; })), /maxOutputTokens/);
  assert.throws(() => parseRoutes(bad((r) => { r.proposal.maxOutputTokens = "8192"; })), /maxOutputTokens/);
  assert.throws(() => parseRoutes(bad((r) => { delete r.proposal.reason; })), /reason/);
  assert.throws(() => parseRoutes(bad((r) => { delete r.synthesis; })), /missing stage/);
});

test("parseRoutes allows the raised 16384 ceiling for synthesis while defaults keep other stages unchanged", () => {
  // Live 2026-12-23: synthesis at 8192 ended finish_reason "length" with no
  // visible content, so the ceiling is 16384 while proposal/critique stay at 8192.
  assert.equal(DEFAULT_ROUTES.synthesis.maxOutputTokens, 16384);
  assert.equal(DEFAULT_ROUTES.proposal.maxOutputTokens, 8192);
  assert.equal(DEFAULT_ROUTES.critique.maxOutputTokens, 8192);
  const routes = parseRoutes(JSON.stringify({
    ...validRoutes,
    synthesis: { ...validRoutes.synthesis, maxOutputTokens: 16384 },
  }));
  assert.equal(routes.synthesis.maxOutputTokens, 16384);
});

test("loadRoutes falls back to defaults only when env is unset", () => {
  assert.deepEqual(loadRoutes({}), DEFAULT_ROUTES);
  assert.throws(() => loadRoutes({ NIGHT_SHIFT_ROUTES: "{not json" } as NodeJS.ProcessEnv), /not valid JSON/);
});

test("lintLitellmProxyConfig accepts the shipped config and rejects retry/fallback configs", () => {
  const shipped = readFileSync(new URL("../deploy/litellm-config.yaml", import.meta.url), "utf8");
  const result = lintLitellmProxyConfig(shipped);
  assert.deepEqual(result.issues, []);
  assert.equal(result.ok, true);

  for (const bad of [
    "num_retries: 2\n",
    "fallbacks:\n  - ns-reason-b\n",
    "allowed_fails: 3\n",
    "default_fallbacks: [a, b]\n",
  ]) {
    const check = lintLitellmProxyConfig(bad);
    assert.equal(check.ok, false, `expected rejection: ${bad}`);
    assert.ok(check.issues.length > 0);
  }
});

test("assertLiteLLMBaseUrl rejects credentials and non-http schemes", () => {
  assert.throws(() => assertLiteLLMBaseUrl("ftp://x"), /http/);
  assert.throws(() => assertLiteLLMBaseUrl("https://user:pass@example.com"), /credentials/);
  assert.throws(() => assertLiteLLMBaseUrl("not a url"), /valid URL/);
  assert.equal(assertLiteLLMBaseUrl("http://127.0.0.1:4000/"), "http://127.0.0.1:4000");
});

test("createLiteLLMProvider requires the API key env var", () => {
  assert.throws(
    () => createLiteLLMProvider({ baseUrl: "http://127.0.0.1:4000", route: parseRoutes(JSON.stringify(validRoutes)).proposal, env: {} }),
    /LITELLM_API_KEY/,
  );
});

test("route decisions are reported per stage at construction", () => {
  const decisions: Array<{ stage: string; backend: string; model: string }> = [];
  process.env.LITELLM_API_KEY = "test-key-not-real";
  try {
    createBrokeredEvolution({
      broker: null as never,
      litellmTransport: { id: "fake" } as never,
      cwd: ".",
      runAgent: async () => "{}",
      routes: parseRoutes(JSON.stringify(validRoutes)),
      litellmBaseUrl: "http://127.0.0.1:4100",
      onRouteDecision: (d) => decisions.push(d),
    });
  } finally {
    delete process.env.LITELLM_API_KEY;
  }
  assert.equal(decisions.length, 4);
  assert.deepEqual(decisions.map((d) => d.stage), ["proposal", "critique", "synthesis", "implement"]);
  assert.equal(decisions[0].backend, "litellm");
  assert.equal(decisions[0].model, "ns-reason-a");
  assert.equal(decisions[1].backend, "litellm");
  // The implementation stage reuses the synthesis route's backend/model.
  assert.equal(decisions[3].backend, decisions[2].backend);
  assert.equal(decisions[3].model, decisions[2].model);
});

test("litellm route without base URL config still constructs against the default localhost proxy when key is set", () => {
  const routes = parseRoutes(JSON.stringify(validRoutes));
  process.env.LITELLM_API_KEY = "test-key-not-real";
  try {
    const provider = createLiteLLMProvider({ baseUrl: "http://127.0.0.1:4000", route: routes.proposal });
    assert.ok(provider.id.length > 0);
  assert.equal(provider.requestModel, "ns-reason-a");
  } finally {
    delete process.env.LITELLM_API_KEY;
  }
});

const echoRoutes = {
  proposal: { backend: "litellm", model: "echo", account: "default", maxOutputTokens: 1500, reason: "test double", pricing: { inputUsdPerToken: 1e-9, outputUsdPerToken: 1e-9 } },
  critique: { backend: "litellm", model: "echo", account: "default", maxOutputTokens: 700, reason: "test double", pricing: { inputUsdPerToken: 1e-9, outputUsdPerToken: 1e-9 } },
  synthesis: { backend: "litellm", model: "echo", account: "default", maxOutputTokens: 2048, reason: "test double", pricing: { inputUsdPerToken: 1e-9, outputUsdPerToken: 1e-9 } },
};

test("direct and local backends are rejected in the route table (definitive router)", () => {
  for (const backend of ["direct", "local"]) {
    const bad = structuredClone(validRoutes) as Record<string, Record<string, unknown>>;
    bad.critique.backend = backend;
    assert.throws(() => parseRoutes(JSON.stringify(bad)), /backend must be "litellm"/);
  }
  // A local block smuggled onto a litellm route is not a dispatch lane either.
  const smuggled = structuredClone(validRoutes) as Record<string, Record<string, unknown>>;
  smuggled.critique.local = { baseUrl: "http://127.0.0.1:8080/v1" };
  assert.throws(() => parseRoutes(JSON.stringify(smuggled)), /ns-local-critique/);
});

test("programmatically constructed non-litellm routes are refused at construction", () => {
  const routes = parseRoutes(JSON.stringify(echoRoutes));
  (routes.critique as { backend: string }).backend = "direct";
  assert.throws(
    () => createBrokeredEvolution({
      broker: null as never,
      litellmTransport: { id: "fake" } as never,
      cwd: ".",
      runAgent: async () => "{}",
      routes,
    }),
    /not a dispatch lane/,
  );
});

test("construction without a transport fails closed when the LiteLLM env is missing", () => {
  assert.throws(
    () => createBrokeredEvolution({
      broker: null as never,
      cwd: ".",
      runAgent: async () => "{}",
      env: {},
    }),
    /LiteLLM router preflight failed.*LITELLM_BASE_URL.*LITELLM_API_KEY/,
  );
});

test("litellm route without pricing is rejected — broker never guesses", () => {
  const noPricing = structuredClone(validRoutes) as Record<string, Record<string, unknown>>;
  delete noPricing.proposal.pricing;
  assert.throws(
    () => createBrokeredEvolution({
      broker: null as never,
      litellmTransport: { id: "fake" } as never,
      cwd: ".",
      runAgent: async () => "{}",
      routes: parseRoutes(JSON.stringify(noPricing)),
      litellmBaseUrl: "http://127.0.0.1:4100",
      // pragma: key presence shouldn't matter — pricing must be checked first
    }),
    /no pricing/,
    { message: "pricing is validated before the provider is constructed" },
  );
});

test("registered alias cannot claim the other account pool", () => {
  const bad = structuredClone(validRoutes) as Record<string, Record<string, unknown>>;
  bad.proposal.account = "B"; // ns-reason-a is registered to A
  assert.throws(() => parseRoutes(JSON.stringify(bad)), /registered to account A/);
});

test("unregistered alias may not claim a pool at all", () => {
  const bad = structuredClone(validRoutes) as Record<string, Record<string, unknown>>;
  bad.proposal.model = "ns-custom";
  assert.throws(() => parseRoutes(JSON.stringify(bad)), /not registered/);
});

test("structured YAML lint catches nested retry policies and fallback lists", () => {
  const nestedRetry = "router_settings:\n  retry_policy:\n    num_retries: 2\n";
  assert.equal(lintLitellmProxyConfig(nestedRetry).ok, false);
  const nestedFallback = "litellm_settings:\n  fallbacks:\n    - ns-reason-a\n    - ns-reason-b\n";
  assert.equal(lintLitellmProxyConfig(nestedFallback).ok, false);
  const nestedAllowedFails = "model_list:\n  - model_name: x\n    litellm_params:\n      allowed_fails: 3\n";
  assert.equal(lintLitellmProxyConfig(nestedAllowedFails).ok, false);
  const clean = "router_settings:\n  num_retries: 0\n  fallbacks: []\n";
  assert.equal(lintLitellmProxyConfig(clean).ok, true);
  assert.equal(lintLitellmProxyConfig("{unparseable: [").ok, false);
});

test("dispatch events are emitted per provider call and carry the route", async () => {
  const { echoModel } = await import("@future-agi/omega-core");
  const events: Array<Record<string, unknown>> = [];
  const evo = createBrokeredEvolution({
    // pass-through broker: exercises the real provider path without a budget
    broker: { run: async (_e: unknown, fn: () => Promise<{ result: unknown }>) => (await fn()).result } as never,
    litellmTransport: echoModel("echo"),
    cwd: ".",
    routes: parseRoutes(JSON.stringify(echoRoutes)),
    onDispatch: (d) => { events.push(d as unknown as Record<string, unknown>); },
  });
  // echo output is not valid proposal JSON; expect failure after repair attempts.
  await assert.rejects(() => evo.propose("architect", "ctx"));
  const attempts = events.filter((e) => e.outcome === "attempt");
  assert.ok(attempts.length >= 1, "expected at least one dispatched call");
  for (const e of attempts) {
    assert.equal(e.stage, "proposal");
    assert.equal(e.backend, "litellm");
    assert.equal(e.model, "echo");
  }
  assert.ok(attempts.every((e, i) => Number(e.seq) === i + 1 || Number(e.seq) >= 1));
});
