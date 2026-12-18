import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Heartbeat } from "../src/safety/heartbeat.ts";
import { checkLiveness } from "../src/safety/watchdog.ts";
import { SafetyBroker } from "../src/safety/broker.ts";

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "night-shift-heartbeat-"));
}

test("heartbeat beat writes and read returns fresh heartbeat", async () => {
  const dir = await tempDir();
  const file = join(dir, "heartbeat.json");
  const hb = new Heartbeat(file, { intervalMs: 1000, staleMs: 5000 });
  hb.beat();
  const read = await Heartbeat.read(file);
  assert.ok(read);
  assert.equal(read.pid, process.pid);
  assert.ok(Date.now() - Date.parse(read.ts) < 5000);
  assert.ok(Heartbeat.ageMs(read) < 5000);
});

test("watchdog proceeds with a fresh heartbeat", async () => {
  const dir = await tempDir();
  const file = join(dir, "heartbeat.json");
  new Heartbeat(file).beat();
  const result = await checkLiveness({ heartbeatPath: file });
  assert.equal(result.stale, false);
  assert.equal(result.reason, null);
  assert.equal(result.action, "proceed");
  assert.ok(result.heartbeatAgeMs !== null && result.heartbeatAgeMs >= 0);
});

test("watchdog fails closed on an old heartbeat", async () => {
  const dir = await tempDir();
  const file = join(dir, "heartbeat.json");
  const old = new Date(Date.now() - 200_000).toISOString();
  await writeFile(file, JSON.stringify({ ts: old, pid: process.pid }), "utf8");
  const result = await checkLiveness({ heartbeatPath: file });
  assert.equal(result.stale, true);
  assert.equal(result.reason, "stale_heartbeat");
  assert.equal(result.action, "fail_closed");
  assert.ok(result.heartbeatAgeMs !== null && result.heartbeatAgeMs > 120_000);
});

test("watchdog fails closed when the heartbeat file is missing", async () => {
  const dir = await tempDir();
  const file = join(dir, "missing-heartbeat.json");
  const result = await checkLiveness({ heartbeatPath: file });
  assert.equal(result.stale, true);
  assert.equal(result.reason, "missing_heartbeat");
  assert.equal(result.action, "fail_closed");
  assert.equal(result.heartbeatAgeMs, null);
});

test("watchdog fails closed on a stale checkpoint with a fresh heartbeat", async () => {
  const dir = await tempDir();
  const hbFile = join(dir, "heartbeat.json");
  const checkpointFile = join(dir, "checkpoint.json");
  new Heartbeat(hbFile).beat();
  const old = new Date(Date.now() - 700_000).toISOString();
  await writeFile(
    checkpointFile,
    JSON.stringify({ step: "investigate", state: {}, savedAt: old }),
    "utf8",
  );
  const result = await checkLiveness({
    heartbeatPath: hbFile,
    checkpointPath: checkpointFile,
  });
  assert.equal(result.stale, true);
  assert.equal(result.reason, "stale_checkpoint");
  assert.equal(result.action, "fail_closed");
  assert.ok(result.checkpointAgeMs !== null && result.checkpointAgeMs > 600_000);
});

test("broker refuses calls when preflight fails", async () => {
  const broker = new SafetyBroker({
    maxTokens: 1000,
    maxUsd: 1,
    maxRpm: 10,
    preflight: async () => false,
  });
  let called = false;
  await assert.rejects(
    broker.run({ tokens: 100, usd: 0.1 }, async () => {
      called = true;
      return { result: "x", actualTokens: 1, actualUsd: 0.01 };
    }),
    /preflight/,
  );
  assert.equal(called, false);
  assert.equal(broker.budget.snapshot().openReservations, 0);
});

test("broker without preflight behaves unchanged", async () => {
  const broker = new SafetyBroker({ maxTokens: 1000, maxUsd: 1, maxRpm: 10 });
  const result = await broker.run({ tokens: 100, usd: 0.1 }, async () => ({
    result: "ok",
    actualTokens: 90,
    actualUsd: 0.09,
  }));
  assert.equal(result, "ok");
  assert.equal(broker.budget.snapshot().committedTokens, 90);
});
