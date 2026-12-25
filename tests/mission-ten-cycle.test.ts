import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTenCycleFixture } from "../src/mission/index.ts";

test("ten-cycle acceptance: interrupt/resume, switch, strategy, cumulative promotion", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ten-cycle-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const result = runTenCycleFixture(join(dir, "mission.db"));

  assert.equal(result.cyclesRun, 10);
  assert.equal(result.finalState, "completed");

  // Only independently verified winners promote, cumulatively, in order.
  // The self-certified beta patch is absent.
  assert.deepEqual(result.promotions.map((p) => p.patchId), ["patch-alpha", "patch-beta", "patch-delta"]);
  assert.deepEqual(result.promotions.map((p) => p.seq), [1, 2, 3]);
  for (const promotion of result.promotions) {
    assert.notEqual(promotion.proposer, promotion.certifier);
    assert.equal(promotion.missionBranch, "mission/ten-cycle-acceptance");
    assert.ok(promotion.evidence.length > 0);
  }

  const kinds = result.decisions.map((d) => d.kind);
  assert.ok(kinds.includes("continue"), "continue decisions recorded");
  assert.ok(kinds.includes("switch"), "switch decision recorded");
  assert.equal(kinds[kinds.length - 1], "stop");
  for (const decision of result.decisions) {
    assert.ok(decision.explanation.length > 10, "every decision carries an explanation");
  }
  assert.ok(result.decisions.some((d) => /self-certification/.test(d.explanation)));
  assert.ok(result.decisions.some((d) => /switching to delta/.test(d.explanation)));
  assert.ok(result.decisions.some((d) => /budget exhausted \(10\/10\)/.test(d.explanation)));
  assert.match(result.strategy, /plain unified diff/);
});
