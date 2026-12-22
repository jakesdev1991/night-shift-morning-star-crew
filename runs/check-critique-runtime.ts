/**
 * Runtime check for the local Heretic critique endpoint.
 *
 * Usage:
 *   NIGHT_SHIFT_LOCAL_BASE_URL=http://127.0.0.1:8080/v1 \
 *   NIGHT_SHIFT_LOCAL_MODEL=qwen3.5-0.8b-unloop-heretic-q5_k_m \
 *   LOCAL_MODEL_FILE=~/models/Qwen3.5-0.8B-Unloop-heretic-Q5_K_M.gguf \
 *   LOCAL_MODEL_SHA256=<64-hex> \
 *   node runs/check-critique-runtime.ts
 *
 * Exit code 0 only when endpoint, model identity, completion, token usage,
 * loopback binding and model-file integrity all verify. Never contacts a
 * non-loopback host, never downloads or starts anything.
 */
import { formatCritiqueRuntimeReport, runCritiqueRuntimeCheck } from "../src/routing/critique-runtime.ts";
import { HERETIC_MODEL_ALIAS } from "../src/routing/critique-runtime.ts";

const baseUrl = process.env.NIGHT_SHIFT_LOCAL_BASE_URL ?? "http://127.0.0.1:8080/v1";
const modelPin = process.env.NIGHT_SHIFT_LOCAL_MODEL ?? HERETIC_MODEL_ALIAS;
const modelFile = process.env.LOCAL_MODEL_FILE ?? null;
const expectedSha256 = process.env.LOCAL_MODEL_SHA256 ?? null;

const report = await runCritiqueRuntimeCheck({ baseUrl, modelPin, modelFile, expectedSha256 });
console.log(formatCritiqueRuntimeReport(report));
console.log(JSON.stringify(report, null, 2));
if (!report.ok) process.exitCode = 1;
