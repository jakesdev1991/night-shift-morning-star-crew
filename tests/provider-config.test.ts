import { test } from "node:test";
import assert from "node:assert/strict";
import { createGatewayProvider, firstByteTimeoutMs, DEFAULT_FIRST_BYTE_TIMEOUT_MS } from "../src/crew/omega.ts";
import { CONTEST_APPROVED_NIM_MODELS, CONTEST_PROVIDER_PROFILES } from "../src/crew/provider-policy.ts";

const base = {
  OMEGA_MODEL_BASE_URL: "https://integrate.api.nvidia.com/v1",
  OMEGA_MODEL: "nvidia/nemotron-3.5-super-vl-120b-a12b",
  NIGHT_SHIFT_ALLOWED_MODELS: "nvidia/nemotron-3.5-super-vl-120b-a12b",
  NVIDIA_NIM_API_KEY: "test-secret-never-logged",
};

test("contest policy enables only NVIDIA NIM and leaves alternate profiles disabled", () => {
  assert.deepEqual(CONTEST_APPROVED_NIM_MODELS, [
    "nvidia/nemotron-3.5-super-vl-120b-a12b",
    "nvidia/nemotron-3.5-lightning-30b-a3b",
    "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
    "qwen/qwen4-35b-a3b",
    "poolside/laguna-xs-2.1",
  ]);
  assert.equal(CONTEST_PROVIDER_PROFILES["nvidia-nim"].enabled, true);
  assert.equal(Object.entries(CONTEST_PROVIDER_PROFILES).filter(([, profile]) => profile.enabled).length, 1);
  assert.equal(CONTEST_PROVIDER_PROFILES.openai.enabled, false);
  assert.equal(CONTEST_PROVIDER_PROFILES.anthropic.enabled, false);
  assert.equal(CONTEST_PROVIDER_PROFILES["google-gemini"].enabled, false);
  assert.equal(CONTEST_PROVIDER_PROFILES.openrouter.enabled, false);
});

test("production Omega provider accepts only NVIDIA NIM and explicit model allowlist entries", () => {
  assert.doesNotThrow(() => createGatewayProvider(base));
  assert.throws(() => createGatewayProvider({ ...base, OMEGA_MODEL_BASE_URL: "https://openrouter.ai/api/v1" }), /must use/);
  assert.throws(() => createGatewayProvider({ ...base, OMEGA_MODEL: "unlisted", NIGHT_SHIFT_ALLOWED_MODELS: "unlisted" }), /contest-approved/);
  assert.throws(() => createGatewayProvider({ ...base, NVIDIA_NIM_API_KEY: "" }), /NVIDIA_NIM_API_KEY is required/);
});

test("first-byte timeout defaults above the 60s stall that killed live quorum", () => {
  assert.equal(firstByteTimeoutMs({}), DEFAULT_FIRST_BYTE_TIMEOUT_MS);
  assert.ok(Number(DEFAULT_FIRST_BYTE_TIMEOUT_MS) >= 180000);
  assert.equal(firstByteTimeoutMs({ OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS: "90000" }), "90000");
  assert.equal(firstByteTimeoutMs({ OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS: "bogus" }), DEFAULT_FIRST_BYTE_TIMEOUT_MS);
});

test("createGatewayProvider publishes the first-byte limit where the stall guard reads it", () => {
  const before = process.env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS;
  try {
    delete process.env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS;
    createGatewayProvider(base);
    assert.equal(process.env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS, DEFAULT_FIRST_BYTE_TIMEOUT_MS);
  } finally {
    if (before === undefined) delete process.env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS;
    else process.env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS = before;
  }
});
