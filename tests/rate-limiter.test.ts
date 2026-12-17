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

test("window slides: slots free after 60 seconds", () => {
  let now = 0;
  const limiter = new RateLimiter(1, () => now);
  assert.equal(limiter.tryAcquire(), true);
  now = 61_000;
  assert.equal(limiter.tryAcquire(), true);
});
