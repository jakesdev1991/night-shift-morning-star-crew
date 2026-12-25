import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MissionDirector, classifyFailure } from "../src/mission/index.ts";

function seeded(director: MissionDirector): void {
  director.createMission({ id: "m1", goal: "harden the crew", maxCycles: 10 });
  director.addTarget("m1", {
    id: "alpha", title: "Alpha",
    evidence: [{ component: "impact", value: 0.9, source: "forge impact report" }],
  });
  director.addTarget("m1", {
    id: "beta", title: "Beta",
    evidence: [{ component: "impact", value: 0.4, source: "forge impact report" }],
  });
}

test("evidence-ranked selection is deterministic and explained", () => {
  const director = new MissionDirector(":memory:");
  seeded(director);
  director.start("m1");
  const selected = director.selectTarget("m1");
  assert.equal(selected?.id, "alpha");
  const decisions = director.decisions("m1");
  assert.equal(decisions.length, 1);
  assert.match(decisions[0].explanation, /Selected alpha by evidence/);
  assert.match(decisions[0].explanation, /Runners-up: beta/);
  director.close();
});

test("un-sourced evidence cannot rank a target", () => {
  const director = new MissionDirector(":memory:");
  director.createMission({ id: "m1", goal: "g" });
  assert.throws(
    () => director.addTarget("m1", {
      id: "x", title: "X", evidence: [{ component: "impact", value: 1, source: "" }],
    }),
    /source/,
  );
  director.close();
});

test("no model certifies its own patch; refusal is ledgered", () => {
  const director = new MissionDirector(":memory:");
  seeded(director);
  director.start("m1");
  director.selectTarget("m1");
  const { cycle, decision, promotion } = director.recordCycle("m1", {
    targetId: "alpha", proposer: "model-a", certifier: "model-a",
    status: "verified", patchId: "patch-1", evidence: "tests green",
  });
  assert.equal(promotion, null);
  assert.equal(cycle.status, "failed");
  assert.equal(cycle.failureClass, "gate-rejected");
  assert.match(decision.explanation, /self-certification/);
  assert.equal(director.promotions("m1").length, 0);
  director.close();
});

test("verified winners promote cumulatively with provenance", () => {
  const director = new MissionDirector(":memory:");
  seeded(director);
  director.start("m1");
  director.selectTarget("m1");
  const first = director.recordCycle("m1", {
    targetId: "alpha", proposer: "model-a", certifier: "verifier",
    status: "verified", patchId: "patch-1", evidence: "CI run 1",
  });
  assert.equal(first.promotion?.seq, 1);
  assert.equal(first.promotion?.missionBranch, "mission/m1");
  assert.equal(first.decision.kind, "continue");
  const second = director.recordCycle("m1", {
    targetId: "beta", proposer: "model-b", certifier: "verifier",
    status: "verified", patchId: "patch-2", evidence: "CI run 2",
  });
  assert.equal(second.promotion?.seq, 2);
  assert.equal(second.decision.kind, "stop");
  assert.equal(director.mission("m1")?.state, "completed");
  assert.deepEqual(director.promotions("m1").map((p) => p.patchId), ["patch-1", "patch-2"]);
  director.close();
});

test("failure classification and strategy update on repetition", () => {
  assert.equal(classifyFailure("EMPTY_IMPLEMENTATION from implementer"), "empty-implementation");
  assert.equal(classifyFailure("patch does not apply cleanly"), "patch-invalid");
  assert.equal(classifyFailure("something odd"), "unknown");
  const director = new MissionDirector(":memory:");
  seeded(director);
  director.start("m1");
  director.selectTarget("m1");
  director.recordCycle("m1", {
    targetId: "alpha", proposer: "model-a", status: "failed", failureText: "EMPTY_IMPLEMENTATION",
  });
  const second = director.recordCycle("m1", {
    targetId: "alpha", proposer: "model-a", status: "failed", failureText: "EMPTY_IMPLEMENTATION again",
  });
  assert.match(second.decision.strategy, /shrink-scope/);
  const third = director.recordCycle("m1", {
    targetId: "alpha", proposer: "model-a", status: "failed", failureText: "EMPTY_IMPLEMENTATION third",
  });
  assert.equal(third.decision.kind, "switch");
  assert.equal(third.decision.targetId, "beta");
  assert.match(third.decision.explanation, /switching to beta/);
  director.close();
});

test("interrupt and resume survive reopening the durable store", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mission-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const path = join(dir, "mission.db");
  const first = new MissionDirector(path);
  seeded(first);
  first.start("m1");
  first.selectTarget("m1");
  first.recordCycle("m1", {
    targetId: "alpha", proposer: "model-a", certifier: "verifier",
    status: "verified", patchId: "patch-1", evidence: "CI run 1",
  });
  first.interrupt("m1");
  first.close();

  const reopened = new MissionDirector(path);
  assert.equal(reopened.mission("m1")?.state, "interrupted");
  assert.equal(reopened.mission("m1")?.cyclesRun, 1);
  assert.equal(reopened.promotions("m1").length, 1);
  reopened.resume("m1");
  assert.equal(reopened.mission("m1")?.state, "running");
  assert.throws(() => reopened.interrupt("nope"), /unknown mission/);
  reopened.close();
});
