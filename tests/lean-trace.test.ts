import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SafetyBroker } from "../src/safety/broker.ts";
import { renderLeanTrace, verifyTraceChain } from "../src/safety/ledger-trace.ts";

test("budget trace is hash chained, persistent, and rendered as conservative Lean actions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "night-shift-lean-trace-"));
  try {
    const stateFile = join(dir, "budget.json");
    const broker = new SafetyBroker({ maxTokens: 100, maxUsd: 1, maxRpm: 10, stateFile });
    await broker.run({ tokens: 40, usd: 0.4 }, async () => ({
      result: "ok",
      actualTokens: 25,
      actualUsd: 0.2,
    }), "trace-test");

    const trace = broker.budget.traceSnapshot();
    assert.equal(trace.completeHistory, true);
    assert.equal(trace.events.length, 2);
    assert.equal(verifyTraceChain(trace.events).valid, true);
    const lean = renderLeanTrace(trace, 100, 1);
    assert.match(lean, /tokenActions : List CBwK\.LedgerAction := \[\.reserve 40, \.settle 25 15\]/);
    assert.match(lean, /usdActions : List CBwK\.LedgerAction := \[\.reserve 400000, \.settle 200000 200000\]/);
    assert.match(lean, /theorem tokenTraceFits : tokenReplay\.isSome = true := by decide/);

    const restarted = new SafetyBroker({ maxTokens: 100, maxUsd: 1, maxRpm: 10, stateFile });
    assert.equal(restarted.budget.traceSnapshot().headHash, trace.headHash);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("trace verifier rejects malformed actions and oversized histories without throwing", async () => {
  const broker = new SafetyBroker({ maxTokens: 100, maxUsd: 1, maxRpm: 10 });
  broker.budget.reserve(10, 0.1, "trace-test");
  const events = structuredClone(broker.budget.traceSnapshot().events) as Array<Record<string, any>>;
  events[0].tokens = { kind: "reserve", amount: Number.MAX_SAFE_INTEGER + 1 };
  assert.equal(verifyTraceChain(events).valid, false);
  assert.equal(verifyTraceChain(new Array(50_001)).valid, false);
});

test("tampering with persisted budget trace fails closed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "night-shift-lean-tamper-"));
  try {
    const stateFile = join(dir, "budget.json");
    const broker = new SafetyBroker({ maxTokens: 100, maxUsd: 1, maxRpm: 10, stateFile });
    broker.budget.reserve(10, 0.1, "trace-test");
    const state = JSON.parse(await readFile(stateFile, "utf8")) as {
      traceEvents: Array<{ agentId: string }>;
    };
    state.traceEvents[0].agentId = "rewritten-agent";
    await writeFile(stateFile, JSON.stringify(state), "utf8");
    assert.throws(
      () => new SafetyBroker({ maxTokens: 100, maxUsd: 1, maxRpm: 10, stateFile }),
      /trace corrupt/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("legacy budget state becomes an explicit incomplete-history baseline", async () => {
  const dir = await mkdtemp(join(tmpdir(), "night-shift-lean-legacy-"));
  try {
    const stateFile = join(dir, "budget.json");
    await writeFile(stateFile, JSON.stringify({
      committedTokens: 30,
      committedUsd: 0.3,
      counter: 1,
      reservations: [{ id: "r1", agentId: "legacy-agent", tokens: 10, usd: 0.1, createdAt: Date.now() }],
      perAgentCommitted: { "legacy-agent": { tokens: 30, usd: 0.3 } },
    }), "utf8");
    const broker = new SafetyBroker({ maxTokens: 100, maxUsd: 1, maxRpm: 10, stateFile });
    const trace = broker.budget.traceSnapshot();
    assert.equal(trace.completeHistory, false);
    assert.equal(trace.events[0].kind, "legacy_snapshot");
    const lean = renderLeanTrace(trace, 100, 1);
    assert.match(lean, /tokenActions : List CBwK\.LedgerAction := \[\.reserve 40\]/);
    assert.match(lean, /usdActions : List CBwK\.LedgerAction := \[\.reserve 400000\]/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("over-reservation actuals produce a Lean rejection obligation, not a green receipt", async () => {
  const broker = new SafetyBroker({ maxTokens: 100, maxUsd: 1, maxRpm: 10 });
  await broker.run({ tokens: 10, usd: 0.1 }, async () => ({
    result: "overrun",
    actualTokens: 11,
    actualUsd: 0.11,
  }));
  const lean = renderLeanTrace(broker.budget.traceSnapshot(), 100, 1);
  assert.match(lean, /tokenActions : List CBwK\.LedgerAction := \[\.reserve 10, \.settle 11 0\]/);
  assert.match(lean, /usdActions : List CBwK\.LedgerAction := \[\.reserve 100000, \.settle 110000 0\]/);
});
