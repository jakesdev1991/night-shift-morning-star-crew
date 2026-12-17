import { test } from "node:test";
import assert from "node:assert/strict";
import { BudgetController } from "../src/safety/budget.ts";

test("reserve and commit within limits", () => {
  const budget = new BudgetController({ maxTokens: 1000, maxUsd: 1 });
  const r = budget.reserve(400, 0.4);
  budget.commit(r.id, 350, 0.35);
  const snap = budget.snapshot();
  assert.equal(snap.committedTokens, 350);
  assert.equal(snap.openReservations, 0);
});

test("hard stop: reservation that would exceed token limit throws", () => {
  const budget = new BudgetController({ maxTokens: 1000, maxUsd: 10 });
  budget.reserve(900, 1);
  assert.throws(() => budget.reserve(200, 1), /hard stop/);
});

test("hard stop: USD limit enforced independently", () => {
  const budget = new BudgetController({ maxTokens: 1_000_000, maxUsd: 1 });
  assert.throws(() => budget.reserve(10, 2), /hard stop/);
});

test("release frees the reservation", () => {
  const budget = new BudgetController({ maxTokens: 100, maxUsd: 1 });
  const r = budget.reserve(100, 1);
  budget.release(r.id);
  const r2 = budget.reserve(100, 1);
  assert.ok(r2.id);
});
