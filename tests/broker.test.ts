import { test } from "node:test";
import assert from "node:assert/strict";
import { SafetyBroker } from "../src/safety/broker.ts";

test("broker runs a call and commits actuals", async () => {
  const broker = new SafetyBroker({ maxTokens: 1000, maxUsd: 1, maxRpm: 10 });
  const result = await broker.run({ tokens: 100, usd: 0.1 }, async () => ({
    result: "ok",
    actualTokens: 90,
    actualUsd: 0.09,
  }));
  assert.equal(result, "ok");
  assert.equal(broker.budget.snapshot().committedTokens, 90);
});

test("broker releases reservation when the call fails", async () => {
  const broker = new SafetyBroker({ maxTokens: 1000, maxUsd: 1, maxRpm: 10 });
  await assert.rejects(
    broker.run({ tokens: 100, usd: 0.1 }, async () => {
      throw new Error("provider down");
    }),
    /provider down/,
  );
  assert.equal(broker.budget.snapshot().openReservations, 0);
});

test("broker hard-stops before calling when budget is exhausted", async () => {
  const broker = new SafetyBroker({ maxTokens: 50, maxUsd: 1, maxRpm: 10 });
  let called = false;
  await assert.rejects(
    broker.run({ tokens: 100, usd: 0.1 }, async () => {
      called = true;
      return { result: "x", actualTokens: 1, actualUsd: 0.01 };
    }),
    /hard stop/,
  );
  assert.equal(called, false);
});
