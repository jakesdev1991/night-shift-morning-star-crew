import { test } from "node:test";
import assert from "node:assert/strict";
import { createLiteLLMCrewProvider, firstByteTimeoutMs, DEFAULT_FIRST_BYTE_TIMEOUT_MS } from "../src/crew/omega.ts";
import { APPROVED_LITELLM_ALIASES, PROVIDER_PROFILES } from "../src/crew/provider-policy.ts";

const base = {
  LITELLM_BASE_URL: "http://127.0.0.1:4000",
  LITELLM_API_KEY: "test-proxy-key",
};

test("route policy enables only the LiteLLM proxy; direct profiles are disabled", () => {
  assert.deepEqual(APPROVED_LITELLM_ALIASES, [
    "ns-reason-a",
    "ns-reason-b",
    "ns-implement-fallback-a",
    "ns-implement-fallback-b",
    "ns-reason-c",
    "ns-implement-fallback-c",
    "ns-local-critique",
  ]);
  assert.equal(PROVIDER_PROFILES.litellm.enabled, true);
  assert.equal(Object.entries(PROVIDER_PROFILES).filter(([, profile]) => profile.enabled).length, 1);
  assert.equal(PROVIDER_PROFILES["direct-nvidia-nim"].enabled, false);
  assert.equal(PROVIDER_PROFILES["direct-local"].enabled, false);
  assert.equal(PROVIDER_PROFILES.openai.enabled, false);
  assert.equal(PROVIDER_PROFILES.anthropic.enabled, false);
  assert.equal(PROVIDER_PROFILES.openrouter.enabled, false);
});

test("crew provider is a LiteLLM alias provider and fails closed without proxy env", () => {
  const provider = createLiteLLMCrewProvider(base) as unknown as { id: string; requestModel?: string };
  assert.match(provider.id, /litellm/);
  assert.equal(provider.requestModel, "ns-reason-a");
  assert.throws(() => createLiteLLMCrewProvider({}), /LiteLLM router preflight failed/);
  assert.throws(() => createLiteLLMCrewProvider({ ...base, LITELLM_API_KEY: "" }), /LITELLM_API_KEY/);
  assert.throws(() => createLiteLLMCrewProvider({ ...base, LITELLM_BASE_URL: "" }), /LITELLM_BASE_URL/);
  assert.throws(
    () => createLiteLLMCrewProvider({ ...base, NIGHT_SHIFT_CREW_MODEL: "nvidia/nemotron-3.5-super-vl-120b-a12b" }),
    /approved LiteLLM alias/,
  );
  const poolB = createLiteLLMCrewProvider({ ...base, NIGHT_SHIFT_CREW_MODEL: "ns-reason-b" }) as unknown as { requestModel?: string };
  assert.equal(poolB.requestModel, "ns-reason-b");
});

test("first-byte timeout defaults above the 60s stall that killed live quorum", () => {
  assert.equal(firstByteTimeoutMs({}), DEFAULT_FIRST_BYTE_TIMEOUT_MS);
  assert.ok(Number(DEFAULT_FIRST_BYTE_TIMEOUT_MS) >= 180000);
  assert.equal(firstByteTimeoutMs({ OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS: "90000" }), "90000");
  assert.equal(firstByteTimeoutMs({ OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS: "bogus" }), DEFAULT_FIRST_BYTE_TIMEOUT_MS);
});

test("createLiteLLMCrewProvider publishes the first-byte limit where the stall guard reads it", () => {
  const before = process.env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS;
  try {
    delete process.env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS;
    createLiteLLMCrewProvider(base);
    assert.equal(process.env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS, DEFAULT_FIRST_BYTE_TIMEOUT_MS);
  } finally {
    if (before === undefined) delete process.env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS;
    else process.env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS = before;
  }
});
