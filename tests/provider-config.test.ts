import { test } from "node:test";
import assert from "node:assert/strict";
import { createGatewayProvider } from "../src/crew/omega.ts";
import { CONTEST_APPROVED_NIM_MODELS, CONTEST_PROVIDER_PROFILES } from "../src/crew/provider-policy.ts";

const base = {
  OMEGA_MODEL_BASE_URL: "https://integrate.api.nvidia.com/v1",
  OMEGA_MODEL: "nvidia/nemotron-3.5-super-vl-120b-a12b",
  NIGHT_SHIFT_ALLOWED_MODELS: "nvidia/nemotron-3.5-super-vl-120b-a12b",
  NVIDIA_NIM_API_KEY: "test-secret-never-logged",
};

test("contest policy enables only NVIDIA NIM and leaves alternate profiles disabled", () => {
  assert.deepEqual(CONTEST_APPROVED_NIM_MODELS, ["nvidia/nemotron-3.5-super-vl-120b-a12b"]);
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
