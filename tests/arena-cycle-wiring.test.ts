import { test } from "node:test";
import assert from "node:assert/strict";

// Regression: PR #88 removed createGatewayProvider but runs/arena-cycle.ts
// still imported it, so the first full cycle through the LiteLLM proxy died
// at startup live 2026-12-24. Importing the runner wiring must succeed.
test("arena cycle wiring imports against the LiteLLM-only crew module", async () => {
  const mod = await import("../runs/arena-cycle.ts");
  assert.equal(typeof mod.runArenaCycle, "function");
});

test("brokered wrapper preserves class-provider id getter", async () => {
  const { brokeredProvider } = await import("../src/crew/brokered-provider.ts");
  const { SafetyBroker } = await import("../src/safety/broker.ts");
  class ClassProvider {
    get id() { return "litellm:A:ns-reason-a"; }
    honorsMaxOutputTokens = true;
    async generate() { return { content: "ok" }; }
  }
  const wrapped = brokeredProvider(new ClassProvider() as never, new SafetyBroker({ maxTokens: 1000, maxUsd: 1, maxRpm: 10 }), "test", { pricing: { inputUsdPerToken: 0, outputUsdPerToken: 0, reasoningUsdPerToken: 0 } });
  assert.equal(wrapped.id, "litellm:A:ns-reason-a");
});
