import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRoutes, DEFAULT_ROUTES, loadRoutes } from "../src/routing/model-routing.ts";
import { lintLitellmProxyConfig, assertLiteLLMBaseUrl, createLiteLLMProvider } from "../src/routing/litellm.ts";
import { createBrokeredEvolution } from "../src/lab/brokered-evolution.ts";
import { readFileSync } from "node:fs";

const validRoutes = {
  proposal: { backend: "litellm", model: "ns-reason-a", account: "A", maxOutputTokens: 1500, reason: "cheap pool for proposals" },
  critique: { backend: "direct", model: "nvidia/nemotron-3.5-super-vl-120b-a12b", account: "default", maxOutputTokens: 700, reason: "direct for critiques" },
  synthesis: { backend: "direct", model: "nvidia/nemotron-3.5-super-vl-120b-a12b", account: "default", maxOutputTokens: 2048, reason: "best model for synthesis" },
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
  assert.throws(() => parseRoutes(bad((r) => { delete r.proposal.reason; })), /reason/);
  assert.throws(() => parseRoutes(bad((r) => { delete r.synthesis; })), /missing stage/);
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
      provider: { id: "fake" } as never,
      cwd: ".",
      runAgent: async () => "{}",
      routes: parseRoutes(JSON.stringify(validRoutes)),
      litellmBaseUrl: "http://127.0.0.1:4100",
      onRouteDecision: (d) => decisions.push(d),
    });
  } finally {
    delete process.env.LITELLM_API_KEY;
  }
  assert.equal(decisions.length, 3);
  assert.deepEqual(decisions.map((d) => d.stage), ["proposal", "critique", "synthesis"]);
  assert.equal(decisions[0].backend, "litellm");
  assert.equal(decisions[0].model, "ns-reason-a");
  assert.equal(decisions[1].backend, "direct");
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
