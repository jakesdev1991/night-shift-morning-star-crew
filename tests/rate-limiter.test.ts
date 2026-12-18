import { test } from "node:test";
import assert from "node:assert/strict";
import { RateLimiter } from "../src/safety/rate-limiter.ts";

test("allows up to the limit, then blocks", () => {
  let now = 0;
  const limiter = new RateLimiter(3, () => now);
  assert.equal(limiter.tryAcquire(), true);
  assert.equal(limiter.tryAcquire(), true);
  assert.equal(limiter.tryAcquire(), true);
  assert.equal(limiter.tryAcquire(), false);
  assert.ok(limiter.retryAfterMs() > 0);
});

test("bounded queue rejects overflow and supports cancellation", async () => {
  const limiter = new RateLimiter(1);
  await limiter.acquire({ maxQueueLength: 0 });
  await assert.rejects(limiter.acquire({ maxQueueLength: 0 }), /queue full/);
  const controller = new AbortController();
  const waiting = limiter.acquire({ maxQueueLength: 1, timeoutMs: 5_000, signal: controller.signal });
  controller.abort(new Error("operator canceled"));
  await assert.rejects(waiting, /operator canceled/);
  await assert.rejects(limiter.acquire({ maxQueueLength: 1, timeoutMs: 0 }), /timed out/);
});

test("window slides: slots free after 60 seconds", () => {
  let now = 0;
  const limiter = new RateLimiter(1, () => now);
  assert.equal(limiter.tryAcquire(), true);
  now = 61_000;
  assert.equal(limiter.tryAcquire(), true);
});
