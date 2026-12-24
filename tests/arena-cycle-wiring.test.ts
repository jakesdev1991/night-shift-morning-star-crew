import { test } from "node:test";
import assert from "node:assert/strict";

// Regression: PR #88 removed createGatewayProvider but runs/arena-cycle.ts
// still imported it, so the first full cycle through the LiteLLM proxy died
// at startup live 2026-12-24. Importing the runner wiring must succeed.
test("arena cycle wiring imports against the LiteLLM-only crew module", async () => {
  const mod = await import("../runs/arena-cycle.ts");
  assert.equal(typeof mod.runArenaCycle, "function");
});
