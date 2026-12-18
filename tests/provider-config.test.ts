import { test } from "node:test";
import assert from "node:assert/strict";
import { createGatewayProvider } from "../src/crew/omega.ts";

const base = {
  OMEGA_MODEL_BASE_URL: "https://integrate.api.nvidia.com/v1",
  OMEGA_MODEL: "nim-model-a",
  NIGHT_SHIFT_ALLOWED_MODELS: "nim-model-a,nim-model-b",
  NVIDIA_NIM_API_KEY: "test-secret-never-logged",
};

test("production Omega provider accepts only NVIDIA NIM and explicit model allowlist entries", () => {
  assert.doesNotThrow(() => createGatewayProvider(base));
  assert.throws(() => createGatewayProvider({ ...base, OMEGA_MODEL_BASE_URL: "https://openrouter.ai/api/v1" }), /must use/);
  assert.throws(() => createGatewayProvider({ ...base, OMEGA_MODEL: "unlisted" }), /NIGHT_SHIFT_ALLOWED_MODELS/);
  assert.throws(() => createGatewayProvider({ ...base, NVIDIA_NIM_API_KEY: "" }), /NVIDIA_NIM_API_KEY is required/);
});
