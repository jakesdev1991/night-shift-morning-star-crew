import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_ROUTES,
  assertAllRoutesLiteLLM,
  parseRoutes,
  type RoutePolicy,
} from "../src/routing/model-routing.ts";
import { litellmEnvIssues, requireLiteLLMEnv, lintLitellmProxyConfig } from "../src/routing/litellm.ts";
import { LaneCircuitBreaker, CircuitOpenError } from "../src/routing/circuit-breaker.ts";
import { createBrokeredEvolution, type RouteDispatch } from "../src/lab/brokered-evolution.ts";
import { assertTirionStage, resolveTirionUpstream, runTirion } from "../src/execution/tirion.ts";
import { createHostedDeciderFromEnv } from "../src/lab/decider.ts";
import type { SynthesisVariant } from "../src/lab/evolution-rounds.ts";

const variant: SynthesisVariant = {
  kind: "standalone",
  description: "d",
  parentProposalIds: ["p1"],
  retained: [],
  discarded: [],
  combined: [],
  rationale: "r",
};

const patchJson = "SUMMARY: bump b\n" + [
    "diff --git a/src/b.ts b/src/b.ts",
    "--- a/src/b.ts",
    "+++ b/src/b.ts",
    "@@ -1 +1 @@",
    "-export const b = 1;",
    "+export const b = 2;",
    "",
  ].join("\n");

function countingBroker(counter: { runs: number }) {
  return {
    run: async (_estimate: unknown, fn: () => Promise<{ result: unknown }>) => {
      counter.runs += 1;
      return (await fn()).result;
    },
  } as never;
}

test("default routes: every stage and the implement fallback are priced litellm lanes", () => {
  const lanes: Array<[string, RoutePolicy | undefined]> = [
    ["proposal", DEFAULT_ROUTES.proposal],
    ["critique", DEFAULT_ROUTES.critique],
    ["synthesis", DEFAULT_ROUTES.synthesis],
    ["implementFallback", DEFAULT_ROUTES.implementFallback],
  ];
  for (const [stage, route] of lanes) {
    assert.ok(route, `${stage} route exists`);
    assert.equal(route.backend, "litellm", `${stage} backend`);
    assert.ok(route.pricing, `${stage} is priced (no unmetered lane)`);
    assert.ok(route.pricing!.inputUsdPerToken > 0 && route.pricing!.outputUsdPerToken > 0);
  }
  assert.equal(DEFAULT_ROUTES.implementFallback!.account, DEFAULT_ROUTES.synthesis.account, "same pool");
  assert.notEqual(DEFAULT_ROUTES.implementFallback!.model, DEFAULT_ROUTES.synthesis.model);
  assert.doesNotThrow(() => assertAllRoutesLiteLLM(DEFAULT_ROUTES));
});

test("shipped proxy config serves every default alias and lints clean; local alias is off by default", () => {
  const shipped = readFileSync(new URL("../deploy/litellm-config.yaml", import.meta.url), "utf8");
  assert.equal(lintLitellmProxyConfig(shipped).ok, true);
  for (const alias of ["ns-reason-a", "ns-reason-b", "ns-implement-fallback-a", "ns-implement-fallback-b", "ns-reason-c", "ns-implement-fallback-c"]) {
    assert.match(shipped, new RegExp(`model_name: ${alias}\\b`), alias);
  }
  // The local critique alias ships commented out: enabling it is an explicit
  // operator act, and a route naming it before then fails at the proxy.
  assert.match(shipped, /# - model_name: ns-local-critique/);
  assert.doesNotMatch(shipped, /^\s+- model_name: ns-local-critique/m);
});

test("local critique lane exists only as a zero-priced proxy alias", () => {
  const table = (critique: Record<string, unknown>) => JSON.stringify({
    proposal: { backend: "litellm", model: "ns-reason-a", account: "A", maxOutputTokens: 100, reason: "r", pricing: { inputUsdPerToken: 1e-6, outputUsdPerToken: 1e-6 } },
    critique,
    synthesis: { backend: "litellm", model: "ns-reason-a", account: "A", maxOutputTokens: 100, reason: "r", pricing: { inputUsdPerToken: 1e-6, outputUsdPerToken: 1e-6 } },
  });
  const zero = { backend: "litellm", model: "ns-local-critique", account: "default", maxOutputTokens: 512, reason: "local critique via proxy", pricing: { inputUsdPerToken: 0, outputUsdPerToken: 0 } };
  assert.equal(parseRoutes(table(zero)).critique.model, "ns-local-critique");
  // Unpriced local lane = unmetered lane: rejected.
  const unpriced = { ...zero } as Record<string, unknown>;
  delete unpriced.pricing;
  assert.throws(() => parseRoutes(table(unpriced)), /explicit zero pricing/);
  // Priced local lane = invented billing: rejected.
  assert.throws(
    () => parseRoutes(table({ ...zero, pricing: { inputUsdPerToken: 1e-6, outputUsdPerToken: 0 } })),
    /explicit zero pricing/,
  );
});

test("env preflight fails closed on missing base URL, key, or config, and on a retrying config", async () => {
  const missing = litellmEnvIssues({});
  assert.ok(missing.some((i) => i.includes("LITELLM_BASE_URL")), missing.join("; "));
  assert.ok(missing.some((i) => i.includes("LITELLM_API_KEY")), missing.join("; "));
  assert.throws(() => requireLiteLLMEnv({}), /refusing to start/);

  const dir = await mkdtemp(join(tmpdir(), "ns-litellm-env-"));
  try {
    const badConfig = join(dir, "bad.yaml");
    await writeFile(badConfig, "router_settings:\n  num_retries: 2\n");
    const issues = litellmEnvIssues({
      LITELLM_BASE_URL: "http://127.0.0.1:4000",
      LITELLM_API_KEY: "test-key",
      LITELLM_CONFIG_PATH: badConfig,
    });
    assert.ok(issues.some((i) => i.includes("num_retries")), issues.join("; "));

    const ok = requireLiteLLMEnv({
      LITELLM_BASE_URL: "http://127.0.0.1:4000/",
      LITELLM_API_KEY: "test-key",
    });
    assert.equal(ok.baseUrl, "http://127.0.0.1:4000");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("all stages dispatch through litellm lanes behind the broker; fallback is brokered on its own lane", async () => {
  const brokerCounter = { runs: 0 };
  const lanes: Array<{ stage: string; backend: string; model: string; account: string }> = [];
  const dispatches: RouteDispatch[] = [];
  let transportCalls = 0;
  const evo = createBrokeredEvolution({
    broker: countingBroker(brokerCounter),
    cwd: ".",
    litellmTransport: (route, stage) => {
      lanes.push({ stage, backend: route.backend, model: route.model, account: route.account });
      return {
        id: `litellm:${route.account}:${route.model}`,
        supports: ["text"],
        honorsMaxOutputTokens: true,
        generate: async () => {
          transportCalls += 1;
          return { content: patchJson, usage: { totalTokens: 10 } };
        },
      } as never;
    },
    onDispatch: (d) => { dispatches.push(d); },
  });
  // Construction resolves proposal/critique/synthesis/implement/fallback lanes.
  assert.deepEqual(lanes.map((l) => l.stage), ["proposal", "critique", "synthesis", "implement", "implement"]);
  assert.ok(lanes.every((l) => l.backend === "litellm"));
  assert.equal(lanes[4].model, DEFAULT_ROUTES.implementFallback!.model, "fallback lane constructed from its route");

  const primary = await evo.implement("prompt", variant);
  assert.match(primary.patch, /b = 2/);
  const fallback = await evo.implement("prompt", variant, { attempt: 2, fallback: true });
  assert.match(fallback.patch, /b = 2/);

  const attempts = dispatches.filter((d) => d.outcome === "attempt");
  assert.equal(attempts.length, 2);
  assert.ok(attempts.every((d) => d.backend === "litellm" && d.stage === "implement"));
  assert.equal(attempts[0].model, DEFAULT_ROUTES.implement!.model, "implement uses dedicated non-thinking lane, not synthesis");
  assert.equal(attempts[1].model, DEFAULT_ROUTES.implementFallback!.model);
  // No unmetered lane: every transport call went through a broker run.
  assert.equal(transportCalls, 2);
  assert.equal(brokerCounter.runs, transportCalls);
});

test("circuit breaker opens after consecutive lane failures and refuses before the broker", async () => {
  const brokerCounter = { runs: 0 };
  let transportCalls = 0;
  let now = 1_000_000;
  const evo = createBrokeredEvolution({
    broker: countingBroker(brokerCounter),
    cwd: ".",
    circuitBreaker: { failureThreshold: 2, cooldownMs: 60_000, now: () => now },
    litellmTransport: {
      id: "litellm:A:ns-reason-a",
      supports: ["text"],
      honorsMaxOutputTokens: true,
      generate: async () => {
        transportCalls += 1;
        throw new Error("proxy upstream unavailable");
      },
    } as never,
  });
  await assert.rejects(() => evo.implement("prompt", variant), /upstream unavailable/);
  await assert.rejects(() => evo.implement("prompt", variant), /upstream unavailable/);
  assert.equal(transportCalls, 2);
  const brokerRunsBefore = brokerCounter.runs;
  await assert.rejects(() => evo.implement("prompt", variant), /circuit breaker open/);
  assert.equal(transportCalls, 2, "open lane never reaches the proxy");
  assert.equal(brokerCounter.runs, brokerRunsBefore, "open lane makes no broker reservation");

  // Half-open after cooldown: one trial dispatch is allowed through.
  now += 60_001;
  await assert.rejects(() => evo.implement("prompt", variant), /upstream unavailable/);
  assert.equal(transportCalls, 3);
  // That failure re-opened the lane immediately.
  await assert.rejects(() => evo.implement("prompt", variant), /circuit breaker open/);
  assert.equal(transportCalls, 3);
});

test("LaneCircuitBreaker unit behavior: success resets, lanes are independent", () => {
  let now = 0;
  const breaker = new LaneCircuitBreaker({ failureThreshold: 2, cooldownMs: 1000, now: () => now });
  breaker.recordFailure("A:ns-reason-a");
  breaker.recordSuccess("A:ns-reason-a");
  breaker.recordFailure("A:ns-reason-a");
  assert.doesNotThrow(() => breaker.assertClosed("A:ns-reason-a"));
  breaker.recordFailure("A:ns-reason-a");
  assert.throws(() => breaker.assertClosed("A:ns-reason-a"), CircuitOpenError);
  assert.doesNotThrow(() => breaker.assertClosed("A:ns-implement-fallback-a"), "fallback lane unaffected");
  now += 1001;
  assert.doesNotThrow(() => breaker.assertClosed("A:ns-reason-a"), "half-open trial after cooldown");
  assert.throws(() => new LaneCircuitBreaker({ failureThreshold: 0 }), /failureThreshold/);
});

test("tirion stage guard: implement only, never proposal/critique/synthesis", async () => {
  assert.doesNotThrow(() => assertTirionStage("implement"));
  for (const stage of ["proposal", "critique", "synthesis", undefined, ""]) {
    assert.throws(() => assertTirionStage(stage), /implement-stage only/);
  }
  await assert.rejects(
    runTirion("fix", process.cwd(), { stage: "critique" as never, env: {} }),
    /implement-stage only/,
  );
});

test("tirion upstream is the LiteLLM proxy; direct provider URLs and missing proxy fail closed", () => {
  const env = { LITELLM_BASE_URL: "http://127.0.0.1:4000" };
  assert.equal(resolveTirionUpstream(undefined, env), "http://127.0.0.1:4000/v1");
  assert.equal(resolveTirionUpstream("http://127.0.0.1:4000/v1", env), "http://127.0.0.1:4000/v1");
  assert.equal(resolveTirionUpstream("http://127.0.0.1:9999/v1", env), "http://127.0.0.1:9999/v1", "loopback test upstream");
  assert.throws(
    () => resolveTirionUpstream("https://integrate.api.nvidia.com/v1", env),
    /direct provider dispatch was removed/,
  );
  assert.throws(() => resolveTirionUpstream(undefined, {}), /LITELLM_BASE_URL is not set/);
});

test("decider routes through the proxy and refuses legacy direct-provider env", () => {
  const broker = { run: async () => { throw new Error("not called"); } } as never;
  const base = { broker, reservation: { tokens: 1000, usd: 0.01 }, maxOutputTokens: 100 };
  assert.throws(
    () => createHostedDeciderFromEnv({ ...base, env: { DECIDER_ENDPOINT: "https://example.invalid/v1/chat/completions", DECIDER_API_KEY: "k" } }),
    /retired/,
  );
  assert.throws(() => createHostedDeciderFromEnv({ ...base, env: {} }), /preflight failed/);
  assert.doesNotThrow(() => createHostedDeciderFromEnv({
    ...base,
    env: { LITELLM_BASE_URL: "http://127.0.0.1:4000", LITELLM_API_KEY: "test-key", DECIDER_MODEL: "ns-reason-b" },
  }));
});
