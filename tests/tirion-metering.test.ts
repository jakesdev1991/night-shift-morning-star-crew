import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafetyBroker } from "../src/safety/broker.ts";
import { startBrokeredProxy, type ProxyRequestRecord } from "../src/execution/brokered-proxy.ts";
import {
  buildTirionSettings,
  resolveTirionBinary,
  runTirion,
  TIRION_BROKERED_PROXY,
  TIRION_BROKER_TOKEN_ENV,
  TIRION_DEFAULT_MODEL,
  TIRION_PER_CALL_METERING,
} from "../src/execution/tirion.ts";
import { engageKillSwitch, disengageKillSwitch } from "../src/safety/kill-switch.ts";

const MODEL = TIRION_DEFAULT_MODEL;
// Alias accounting rate for ns-reason-a (Nemotron Super behind the proxy).
const PRICING = { inputUsdPerToken: 0.10e-6, outputUsdPerToken: 0.40e-6, reasoningUsdPerToken: 0.40e-6 };
const UPSTREAM_KEY = "stub-upstream-key-not-a-real-credential";
const KEY_ENV = "STUB_UPSTREAM_KEY";

async function startStubUpstream(options: { omitUsage?: boolean; status?: number } = {}) {
  const requests: Array<{ path: string; auth: string; body: Record<string, unknown> | null }> = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => (raw += chunk.toString("utf8")));
    req.on("end", () => {
      let body: Record<string, unknown> | null = null;
      try { body = raw ? JSON.parse(raw) as Record<string, unknown> : null; } catch { body = null; }
      requests.push({ path: req.url ?? "", auth: String(req.headers.authorization ?? ""), body });
      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: MODEL, object: "model" }] }));
        return;
      }
      if (options.status && options.status !== 200) {
        res.writeHead(options.status, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "stub upstream failure" } }));
        return;
      }
      const usage = { prompt_tokens: 42, completion_tokens: 5, total_tokens: 47 };
      const model = typeof body?.model === "string" ? body.model : MODEL;
      if (body?.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const chunk = (delta: unknown, finish: string | null = null, extra: Record<string, unknown> = {}) =>
          `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
        res.write(chunk({ role: "assistant", content: "" }));
        res.write(chunk({ content: "Hello from stub." }));
        res.write(chunk({}, "stop"));
        const wantsUsage = (body.stream_options as { include_usage?: boolean } | undefined)?.include_usage === true;
        if (wantsUsage && options.omitUsage !== true) {
          res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model, choices: [], usage })}\n\n`);
        }
        res.write("data: [DONE]\n\n");
        res.end();
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id: "c1", object: "chat.completion", created: 1, model,
          choices: [{ index: 0, message: { role: "assistant", content: "Hello from stub." }, finish_reason: "stop" }],
          usage: options.omitUsage === true ? undefined : usage,
        }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function brokerWith(overrides: Partial<ConstructorParameters<typeof SafetyBroker>[0]> = {}): SafetyBroker {
  return new SafetyBroker({ maxTokens: 2_000_000, maxUsd: 20, maxRpm: 100, ...overrides });
}

function chatRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: MODEL,
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: 4096,
    messages: [{ role: "user", content: "hi" }],
    ...overrides,
  };
}

function proxyOpts(broker: SafetyBroker, upstreamUrl: string, extra: Record<string, unknown> = {}) {
  return {
    broker,
    upstreamBaseUrl: upstreamUrl,
    model: MODEL,
    pricing: PRICING,
    upstreamApiKeyEnv: KEY_ENV,
    maxOutputTokens: 256,
    scope: { mission: "mission-1" },
    ...extra,
  } as Parameters<typeof startBrokeredProxy>[0];
}

test("tirion metering constants stay honest: loopback proxy built, live per-call claim not made", () => {
  assert.equal(TIRION_BROKERED_PROXY, true);
  assert.equal(TIRION_PER_CALL_METERING, false);
});

test("brokered proxy: auth, key isolation, endpoint fallback, and model pinning", async () => {
  process.env[KEY_ENV] = UPSTREAM_KEY;
  const upstream = await startStubUpstream();
  const broker = brokerWith();
  const proxy = await startBrokeredProxy(proxyOpts(broker, upstream.url));
  try {
    const unauth = await fetch(`${proxy.url}/chat/completions`, { method: "POST", body: "{}" });
    assert.equal(unauth.status, 401);
    const models = await fetch(`${proxy.url}/models`, { headers: { authorization: `Bearer ${proxy.token}` } });
    assert.equal(models.status, 200);
    assert.equal(upstream.requests[0].auth, `Bearer ${UPSTREAM_KEY}`, "proxy holds the real upstream key");
    const responses = await fetch(`${proxy.url}/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${proxy.token}` },
      body: "{}",
    });
    assert.equal(responses.status, 404, "responses endpoint falls back to chat/completions");
    const wrongModel = await fetch(`${proxy.url}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
      body: JSON.stringify(chatRequest({ model: "attacker/other-model" })),
    });
    assert.equal(wrongModel.status, 400);
    assert.equal(broker.status().committedTokens, 0, "refused request never reaches the broker");
    assert.equal(upstream.requests.length, 1, "only the models lookup reached upstream");
  } finally {
    await proxy.close();
    await upstream.close();
    delete process.env[KEY_ENV];
  }
});

test("brokered proxy: streaming chat completion is clamped, metered, and recorded per call", async () => {
  process.env[KEY_ENV] = UPSTREAM_KEY;
  const upstream = await startStubUpstream();
  const broker = brokerWith();
  const settled: ProxyRequestRecord[] = [];
  const proxy = await startBrokeredProxy(proxyOpts(broker, upstream.url, { onRequest: (r: ProxyRequestRecord) => { settled.push(r); } }));
  try {
    const res = await fetch(`${proxy.url}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
      body: JSON.stringify(chatRequest({ max_tokens: 999_999 })),
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /Hello from stub\./);
    assert.match(text, /\[DONE\]/);
    const forwarded = upstream.requests.find((r) => r.path.endsWith("/chat/completions"))!;
    assert.equal(forwarded.auth, `Bearer ${UPSTREAM_KEY}`);
    assert.equal(forwarded.body?.max_tokens, 256, "requested max_tokens is clamped to the proxy cap");
    const expectedUsd = 42 * PRICING.inputUsdPerToken + 5 * PRICING.outputUsdPerToken;
    assert.equal(broker.status().committedTokens, 47, "commits the upstream-reported usage, not the reservation");
    assert.ok(Math.abs(broker.status().committedUsd - expectedUsd) < 1e-12);
    assert.equal(settled.length, 1);
    assert.equal(settled[0].actualTokens, 47);
    assert.equal(settled[0].model, MODEL);
    assert.equal(settled[0].overage, false);
    assert.ok(settled[0].reservedTokens > 47, "reservation is a conservative upper bound");
    assert.deepEqual(settled[0].scope, { mission: "mission-1" });
    assert.equal(broker.status().openReservations, 0);
  } finally {
    await proxy.close();
    await upstream.close();
    delete process.env[KEY_ENV];
  }
});

test("brokered proxy: missing usage charges the reservation instead of undercharging", async () => {
  process.env[KEY_ENV] = UPSTREAM_KEY;
  const upstream = await startStubUpstream({ omitUsage: true });
  const broker = brokerWith();
  const proxy = await startBrokeredProxy(proxyOpts(broker, upstream.url));
  try {
    const res = await fetch(`${proxy.url}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
      body: JSON.stringify(chatRequest({ messages: [{ role: "user", content: "no usage here" }] })),
    });
    assert.equal(res.status, 200);
    await res.text();
    const record = proxy.requests[0];
    assert.equal(broker.status().committedTokens, record.reservedTokens);
    assert.equal(record.actualTokens, record.reservedTokens);
  } finally {
    await proxy.close();
    await upstream.close();
    delete process.env[KEY_ENV];
  }
});

test("brokered proxy: kill switch stops upstream dispatch before any reservation", async () => {
  process.env[KEY_ENV] = UPSTREAM_KEY;
  const killFile = join(await mkdtemp(join(tmpdir(), "proxy-kill-")), "kill");
  const upstream = await startStubUpstream();
  const broker = brokerWith({ killSwitchFile: killFile });
  const proxy = await startBrokeredProxy(proxyOpts(broker, upstream.url));
  try {
    engageKillSwitch("proxy test", process.env, killFile);
    const res = await fetch(`${proxy.url}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
      body: JSON.stringify(chatRequest()),
    });
    assert.equal(res.status, 503);
    await res.text();
    assert.equal(upstream.requests.length, 0);
    assert.equal(broker.status().committedTokens, 0);
    assert.equal(broker.status().openReservations, 0);
  } finally {
    disengageKillSwitch(process.env, killFile);
    await proxy.close();
    await upstream.close();
    delete process.env[KEY_ENV];
  }
});

test("brokered proxy: upstream failure charges the reservation and reports the status", async () => {
  process.env[KEY_ENV] = UPSTREAM_KEY;
  const upstream = await startStubUpstream({ status: 500 });
  const broker = brokerWith();
  const proxy = await startBrokeredProxy(proxyOpts(broker, upstream.url));
  try {
    const res = await fetch(`${proxy.url}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" },
      body: JSON.stringify(chatRequest()),
    });
    assert.equal(res.status, 500);
    const payload = await res.json() as { error: { message: string; type: string } };
    assert.equal(payload.error.type, "upstream_error");
    assert.match(payload.error.message, /brokered upstream call failed/);
    assert.equal(broker.status().committedTokens, proxy.requests[0].reservedTokens,
      "uncertain outcome is charged conservatively, never released silently");
    assert.equal(broker.status().openReservations, 0);
    assert.equal(proxy.requests[0].status, 500);
  } finally {
    await proxy.close();
    await upstream.close();
    delete process.env[KEY_ENV];
  }
});

test("brokered proxy: malformed bodies, unknown paths and audit hook failures fail closed", async () => {
  process.env[KEY_ENV] = UPSTREAM_KEY;
  const upstream = await startStubUpstream();
  const broker = brokerWith();
  const auth = { authorization: `Bearer x` };
  void auth;
  let failHook = false;
  const proxy = await startBrokeredProxy(proxyOpts(broker, upstream.url, {
    onRequest: () => { if (failHook) throw new Error("audit sink down"); },
  }));
  try {
    const headers = { authorization: `Bearer ${proxy.token}`, "content-type": "application/json" };
    const badJson = await fetch(`${proxy.url}/chat/completions`, { method: "POST", headers, body: "{not json" });
    assert.equal(badJson.status, 400);
    const notFound = await fetch(`${proxy.url}/embeddings`, { method: "POST", headers, body: "{}" });
    assert.equal(notFound.status, 404);
    const getChat = await fetch(`${proxy.url}/chat/completions`, { headers });
    assert.equal(getChat.status, 404);
    failHook = true;
    const auditFail = await fetch(`${proxy.url}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify(chatRequest()),
    });
    assert.equal(auditFail.status, 500);
    const payload = await auditFail.json() as { error: { type: string; message: string } };
    assert.equal(payload.error.type, "audit_error");
    assert.match(payload.error.message, /audit sink down/);
    assert.equal(broker.status().openReservations, 0);
  } finally {
    await proxy.close();
    await upstream.close();
    delete process.env[KEY_ENV];
  }
});

test("tirion settings pin the loopback proxy, the model, and the broker token env", () => {
  const settings = buildTirionSettings("http://127.0.0.1:4567/v1", MODEL);
  assert.match(settings, /base_url = "http:\/\/127\.0\.0\.1:4567\/v1"/);
  assert.match(settings, new RegExp(`base_model = "${MODEL.replace(/[/.]/g, "\\$&")}"`));
  assert.match(settings, new RegExp(`name = "${TIRION_BROKER_TOKEN_ENV}"`));
  assert.match(settings, /service = "openai_compatible"/);
  assert.equal(buildTirionSettings("http://127.0.0.1:4567/v1", MODEL), buildTirionSettings("http://127.0.0.1:4567/v1", MODEL));
  const localBin = join(process.env.HOME ?? "", ".local", "bin", "tirion");
  if (existsSync(localBin)) assert.equal(resolveTirionBinary("/definitely/not/tirion", { HOME: process.env.HOME }), localBin);
  const globalBins = ["/usr/local/bin/tirion", "/usr/bin/tirion"].some((p) => existsSync(p));
  if (!globalBins) {
    assert.throws(() => resolveTirionBinary("/definitely/not/tirion", { HOME: "/nonexistent-home" }), /tirion binary not found/);
  }
});

test("runTirion gives the child only the broker token and meters its request", async () => {
  process.env[KEY_ENV] = UPSTREAM_KEY;
  const upstream = await startStubUpstream();
  const broker = brokerWith();
  const dir = await mkdtemp(join(tmpdir(), "tirion-stub-run-"));
  const stub = join(dir, "stub-tirion.mjs");
  await writeFile(stub, `#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { join } from "node:path";
const settings = readFileSync(join(process.env.TIRION_HOME, "config", "user-settings.toml"), "utf8");
const baseUrl = /base_url = "([^"]+)"/.exec(settings)[1];
const model = /base_model = "([^"]+)"/.exec(settings)[1];
const authEnv = /name = "([^"]+)"/.exec(settings)[1];
const response = await fetch(baseUrl + "/chat/completions", {
  method: "POST",
  headers: { "content-type": "application/json", authorization: "Bearer " + process.env[authEnv] },
  body: JSON.stringify({ model, stream: true, stream_options: { include_usage: true }, max_tokens: 256, messages: [{ role: "user", content: "hi" }] }),
});
const text = await response.text();
console.log(JSON.stringify({
  status: response.status,
  sawUpstreamKey: Boolean(process.env[${JSON.stringify(KEY_ENV)}]),
  offline: process.env.TIRION_OFFLINE,
  hasAuth: Boolean(process.env[authEnv]),
  hasDelta: text.includes("Hello from stub."),
}));
`, { mode: 0o755 });
  await chmod(stub, 0o755);
  try {
    const result = await runTirion("fix the thing", dir, {
      stage: "implement",
      broker,
      agentId: "tirion-test",
      tirionBin: stub,
      model: MODEL,
      upstreamBaseUrl: upstream.url,
      upstreamApiKeyEnv: KEY_ENV,
      maxOutputTokens: 256,
      env: { ...process.env, [KEY_ENV]: UPSTREAM_KEY },
    });
    const reported = JSON.parse(result.stdout.trim()) as Record<string, unknown>;
    assert.equal(reported.status, 200);
    assert.equal(reported.sawUpstreamKey, false, "child env never carries the upstream key");
    assert.equal(reported.hasAuth, true, "child receives the per-launch broker token");
    assert.equal(reported.offline, "1", "child runs loopback-only");
    assert.equal(reported.hasDelta, true);
    assert.equal(result.metering, "brokered-per-call");
    assert.equal(result.requests.length, 1);
    assert.equal(result.committedTokens, 47);
    assert.equal(broker.status().committedTokens, 47);
    assert.equal(broker.status().openReservations, 0);
  } finally {
    await upstream.close();
    delete process.env[KEY_ENV];
  }
});

test("runTirion without a broker stays refused unless supervised manual mode is set", async () => {
  await assert.rejects(runTirion("fix", process.cwd(), { stage: "implement", env: {} }), /SafetyBroker/);
});

const TIRION_BIN = ["/home/jake/.local/bin/tirion", "/usr/local/bin/tirion", "/usr/bin/tirion"].find((p) => existsSync(p));

test("real tirion subprocess is metered per call through the loopback broker proxy", { skip: process.env.NS_CANDIDATE_SANDBOX === "1" ? "nested candidate sandbox" : TIRION_BIN ? false : "tirion binary not installed" }, async () => {
  process.env[KEY_ENV] = UPSTREAM_KEY;
  const upstream = await startStubUpstream();
  const dir = await mkdtemp(join(tmpdir(), "tirion-real-run-"));
  const broker = brokerWith({ stateFile: join(dir, "broker.json") });
  try {
    const result = await runTirion("Say hi in five words.", dir, {
      stage: "implement",
      broker,
      agentId: "tirion-real",
      tirionBin: TIRION_BIN,
      model: MODEL,
      upstreamBaseUrl: upstream.url,
      upstreamApiKeyEnv: KEY_ENV,
      maxOutputTokens: 1024,
      timeoutMs: 120_000,
      scope: { candidate: "candidate-test" },
      env: { ...process.env, [KEY_ENV]: UPSTREAM_KEY },
    });
    assert.equal(result.metering, "brokered-per-call");
    assert.ok(result.requests.length >= 1, "tirion made at least one metered provider request");
    assert.equal(result.committedTokens, 47 * result.requests.length);
    assert.equal(broker.status().committedTokens, result.committedTokens);
    assert.equal(broker.status().openReservations, 0);
    assert.match(result.stdout, /Hello from stub\./);
    const completed = result.stdout.split("\n")
      .filter((line) => line.includes('"type":"completed"'))
      .map((line) => JSON.parse(line) as { data: { cost: { input_tokens: number; output_tokens: number } } });
    assert.ok(completed.length >= 1, "tirion reported its own turn completion");
    assert.equal(completed[0].data.cost.input_tokens, 42, "proxy and tirion agree on input usage");
    const chatCalls = upstream.requests.filter((r) => r.path.endsWith("/chat/completions"));
    assert.equal(chatCalls.length, result.requests.length);
    for (const call of chatCalls) {
      assert.equal(call.auth, `Bearer ${UPSTREAM_KEY}`, "only the proxy holds the upstream key");
      assert.equal(call.body?.max_tokens, 1024, "output cap reached upstream");
    }
    for (const record of result.requests) assert.deepEqual(record.scope, { candidate: "candidate-test" });
  } finally {
    await upstream.close();
    delete process.env[KEY_ENV];
  }
});
