import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HERETIC_MODEL_ALIAS,
  HERETIC_MODEL_FILE,
  checkLocalEndpoint,
  checkModelFile,
  formatCritiqueRuntimeReport,
  isLoopbackOnly,
  modelMatchesServed,
  parseModelIds,
  parseProcNetTcp,
  parseSsListening,
  runCritiqueRuntimeCheck,
} from "../src/routing/critique-runtime.ts";

test("runtime check helpers: ss/proc listener parsing and loopback-only classification", () => {
  const ss = [
    "LISTEN 0 4096 127.0.0.1:8080 0.0.0.0:*",
    "LISTEN 0 4096 [::1]:8080 [::]:*",
    "LISTEN 0 4096 0.0.0.0:11434 0.0.0.0:*",
    "LISTEN 0 4096 127.0.0.1:9999 0.0.0.0:*",
  ].join("\n");
  assert.deepEqual(parseSsListening(ss, 8080), ["127.0.0.1", "::1"]);
  assert.equal(isLoopbackOnly(parseSsListening(ss, 8080)), true);
  assert.deepEqual(parseSsListening(ss, 11434), ["0.0.0.0"]);
  assert.equal(isLoopbackOnly(["0.0.0.0"]), false);
  assert.equal(isLoopbackOnly(["::"]), false);
  assert.equal(isLoopbackOnly(["127.0.0.1", "192.168.1.5"]), false);
  assert.equal(isLoopbackOnly([]), false, "no listeners is not a verified loopback binding");

  const procV4 = [
    "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
    "   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12345",
    "   1: 00000000:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12346",
  ].join("\n");
  assert.deepEqual(parseProcNetTcp(procV4, 8080, "ipv4"), ["127.0.0.1", "0.0.0.0"]);
  const procV6 = [
    "  sl  local_address                         remote_address                        st",
    "   0: 00000000000000000000000001000000:1F90 00000000000000000000000000000000:0000 0A",
  ].join("\n");
  assert.deepEqual(parseProcNetTcp(procV6, 8080, "ipv6"), ["::1"]);
  assert.equal(isLoopbackOnly(["::1"]), true);
});

test("runtime check helpers: served model identity matching", () => {
  assert.deepEqual(parseModelIds({ data: [{ id: HERETIC_MODEL_ALIAS }, { id: "/models/Qwen3.5-0.8B-Unloop-heretic-Q5_K_M.gguf" }, { nope: 1 }] }), [HERETIC_MODEL_ALIAS, "/models/Qwen3.5-0.8B-Unloop-heretic-Q5_K_M.gguf"]);
  assert.deepEqual(parseModelIds({}), []);
  assert.equal(modelMatchesServed(HERETIC_MODEL_ALIAS, [HERETIC_MODEL_ALIAS]), true);
  assert.equal(modelMatchesServed(HERETIC_MODEL_ALIAS, ["/models/" + HERETIC_MODEL_FILE]), true, "file path served id matches by basename");
  assert.equal(modelMatchesServed(HERETIC_MODEL_ALIAS, ["Qwen3.5-0.8B-Unloop-heretic-F16.gguf"]), false, "a different quantization must not match");
  assert.equal(modelMatchesServed(HERETIC_MODEL_ALIAS, ["some-other-model"]), false);
});

test("runtime check: model file presence, SHA-256 integrity and mismatch detection", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "critique-runtime-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const file = join(dir, "model.gguf");
  const content = "synthetic model bytes for hashing";
  await writeFile(file, content, "utf8");
  const digest = createHash("sha256").update(content).digest("hex");

  const verified = await checkModelFile({ path: file, expectedSha256: digest });
  assert.equal(verified.status, "verified");
  assert.equal(verified.sha256, digest);
  assert.equal(verified.bytes, Buffer.byteLength(content));

  const mismatch = await checkModelFile({ path: file, expectedSha256: "0".repeat(64) });
  assert.equal(mismatch.status, "mismatch");
  assert.ok(mismatch.reason?.includes("does not match"));

  const unverified = await checkModelFile({ path: file, expectedSha256: null });
  assert.equal(unverified.status, "unverified", "computed digest without an expected value is not verification");
  assert.equal(unverified.sha256, digest);

  const missing = await checkModelFile({ path: join(dir, "absent.gguf"), expectedSha256: digest });
  assert.equal(missing.status, "missing");
  const noPath = await checkModelFile({ path: null, expectedSha256: digest });
  assert.equal(noPath.status, "missing");
  const badExpected = await checkModelFile({ path: file, expectedSha256: "not-a-hash" });
  assert.equal(badExpected.status, "unverified");
  assert.ok(badExpected.reason?.includes("64-hex"));
});

async function modelServer(t: test.TestContext, options: { servedId?: string; usage?: boolean } = {}): Promise<{ baseUrl: string; port: number }> {
  const servedId = options.servedId ?? HERETIC_MODEL_ALIAS;
  const server = createServer((req, res: ServerResponse) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: servedId, object: "model" }] }));
        return;
      }
      if (req.url === "/v1/chat/completions" && req.method === "POST") {
        const body = JSON.parse(raw || "{}");
        const ok = body.model === servedId && typeof body.max_tokens === "number" && body.max_tokens <= 32;
        res.writeHead(ok ? 200 : 400, { "content-type": "application/json" });
        res.end(JSON.stringify({
          choices: [{ message: { role: "assistant", content: "{\"ok\":true}" } }],
          usage: options.usage === false ? {} : { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 },
        }));
        return;
      }
      res.writeHead(404);
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { baseUrl: `http://127.0.0.1:${address.port}/v1`, port: address.port };
}

test("runtime check: endpoint probe reports model identity, completion, latency and tokens", async (t) => {
  const { baseUrl } = await modelServer(t);

  const good = await checkLocalEndpoint({ baseUrl, modelPin: HERETIC_MODEL_ALIAS });
  assert.equal(good.ok, true);
  assert.equal(good.reachable, true);
  assert.equal(good.modelListed, true);
  assert.equal(good.completionOk, true);
  assert.ok(good.latencyMs !== null && good.latencyMs >= 0);
  assert.deepEqual(good.usage, { promptTokens: 9, completionTokens: 4 });

  // Wrong served model -> modelListed false, ok false, explicit error.
  const wrong = await checkLocalEndpoint({ baseUrl: (await modelServer(t, { servedId: "Qwen3.5-0.8B-Unloop-heretic-F16.gguf" })).baseUrl, modelPin: HERETIC_MODEL_ALIAS });
  assert.equal(wrong.modelListed, false);
  assert.equal(wrong.ok, false);
  assert.match(wrong.error ?? "", /do not include the pin/);

  // Missing usage -> not ok (tokens are part of the runtime contract).
  const noUsage = await checkLocalEndpoint({ baseUrl: (await modelServer(t, { usage: false })).baseUrl, modelPin: HERETIC_MODEL_ALIAS });
  assert.equal(noUsage.completionOk, true);
  assert.equal(noUsage.ok, false);
  assert.deepEqual(noUsage.usage, { promptTokens: null, completionTokens: null });

  // Remote endpoint is rejected before any network call.
  const remote = await checkLocalEndpoint({ baseUrl: "https://api.example.com/v1", modelPin: HERETIC_MODEL_ALIAS });
  assert.equal(remote.ok, false);
  assert.equal(remote.reachable, false);
  assert.match(remote.error ?? "", /loopback/);

  // Unreachable loopback port fails cleanly.
  const closed = await checkLocalEndpoint({ baseUrl: "http://127.0.0.1:9/v1", modelPin: HERETIC_MODEL_ALIAS, timeoutMs: 800 });
  assert.equal(closed.ok, false);
  assert.equal(closed.reachable, false);
});

test("runtime check: full report verifies or explains every failure", async (t) => {
  const { baseUrl, port } = await modelServer(t);
  const dir = await mkdtemp(join(tmpdir(), "critique-runtime-full-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const file = join(dir, HERETIC_MODEL_FILE);
  await writeFile(file, "model-bytes", "utf8");
  const digest = createHash("sha256").update("model-bytes").digest("hex");

  const ok = await runCritiqueRuntimeCheck({
    baseUrl, modelPin: HERETIC_MODEL_ALIAS, modelFile: file, expectedSha256: digest,
    listening: { port, addresses: ["127.0.0.1"], loopbackOnly: true, source: "ss" },
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.failures, []);
  assert.equal(ok.modelFile.status, "verified");
  const text = formatCritiqueRuntimeReport(ok);
  assert.match(text, /critique runtime check: OK/);
  assert.match(text, /tokens=9\/4/);

  const wildcard = await runCritiqueRuntimeCheck({
    baseUrl, modelPin: HERETIC_MODEL_ALIAS, modelFile: file, expectedSha256: digest,
    listening: { port, addresses: ["0.0.0.0"], loopbackOnly: false, source: "ss" },
  });
  assert.equal(wildcard.ok, false);
  assert.ok(wildcard.failures.some((f) => f.includes("not loopback-only")));

  const badFile = await runCritiqueRuntimeCheck({
    baseUrl, modelPin: HERETIC_MODEL_ALIAS, modelFile: file, expectedSha256: "f".repeat(64),
    listening: { port, addresses: ["127.0.0.1"], loopbackOnly: true, source: "ss" },
  });
  assert.equal(badFile.ok, false);
  assert.ok(badFile.failures.some((f) => f.includes("SHA-256")));

  const noFile = await runCritiqueRuntimeCheck({
    baseUrl, modelPin: HERETIC_MODEL_ALIAS, modelFile: null, expectedSha256: null,
    listening: { port, addresses: ["127.0.0.1"], loopbackOnly: true, source: "ss" },
  });
  assert.equal(noFile.ok, false);
  assert.ok(noFile.failures.some((f) => f.includes("model file")));
  assert.ok(noFile.failures.length >= 1);
});
