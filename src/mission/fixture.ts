/**
 * Deterministic ten-cycle acceptance fixture for the Mission Director.
 *
 * Scripted outcomes (no model, no network): repeated failure with a
 * strategy update, a verified promotion, an interrupt/resume across a
 * store reopen, a refused self-certification, a target switch after three
 * same-class failures, and cumulative promotion of verified winners only,
 * ending on cycle-budget exhaustion. This is the acceptance shape a live
 * ten-cycle run must reproduce; it proves the director mechanics, not any
 * model's engineering quality.
 */
import { MissionDirector, type CycleOutcome, type DecisionRecord, type PromotionRecord } from "./director.ts";

export interface TenCycleResult {
  missionId: string;
  cyclesRun: number;
  finalState: string;
  decisions: DecisionRecord[];
  promotions: PromotionRecord[];
  strategy: string;
}

const SCRIPT: CycleOutcome[] = [
  { targetId: "alpha", proposer: "model-a", status: "failed", failureText: "EMPTY_IMPLEMENTATION" },
  { targetId: "alpha", proposer: "model-a", status: "failed", failureText: "EMPTY_IMPLEMENTATION again" },
  {
    targetId: "alpha", proposer: "model-a", certifier: "verifier", status: "verified",
    patchId: "patch-alpha", evidence: "fixture CI alpha",
  },
  // interrupt/resume happens here, across a store reopen
  {
    targetId: "beta", proposer: "model-b", certifier: "model-b", status: "verified",
    patchId: "patch-beta-self", evidence: "self attested",
  },
  { targetId: "beta", proposer: "model-b", status: "failed", failureText: "tests failed: regression in broker" },
  {
    targetId: "beta", proposer: "model-b", certifier: "verifier", status: "verified",
    patchId: "patch-beta", evidence: "fixture CI beta",
  },
  { targetId: "gamma", proposer: "model-a", status: "failed", failureText: "patch does not apply" },
  { targetId: "gamma", proposer: "model-a", status: "failed", failureText: "malformed diff hunk" },
  { targetId: "gamma", proposer: "model-a", status: "failed", failureText: "patch invalid again" },
  {
    targetId: "delta", proposer: "model-c", certifier: "verifier", status: "verified",
    patchId: "patch-delta", evidence: "fixture CI delta",
  },
];

export function runTenCycleFixture(storePath: string, missionId = "ten-cycle-acceptance"): TenCycleResult {
  let director = new MissionDirector(storePath);
  director.createMission({ id: missionId, goal: "ten-cycle acceptance", maxCycles: 10 });
  for (const [id, value] of [["alpha", 0.9], ["beta", 0.7], ["gamma", 0.5], ["delta", 0.3]] as const) {
    director.addTarget(missionId, {
      id, title: id, evidence: [{ component: "impact", value, source: "fixture evidence" }],
    });
  }
  director.start(missionId);
  director.selectTarget(missionId);

  SCRIPT.forEach((outcome, index) => {
    if (index === 3) {
      // Interrupt, close, reopen, resume: the ledger is the resume point.
      director.interrupt(missionId);
      director.close();
      director = new MissionDirector(storePath);
      const interrupted = director.mission(missionId);
      if (interrupted?.state !== "interrupted" || interrupted.cyclesRun !== 3) {
        throw new Error("ten-cycle fixture: interrupt state did not survive reopen");
      }
      director.resume(missionId);
    }
    director.recordCycle(missionId, outcome);
  });

  const mission = director.mission(missionId)!;
  const result: TenCycleResult = {
    missionId,
    cyclesRun: mission.cyclesRun,
    finalState: mission.state,
    decisions: director.decisions(missionId),
    promotions: director.promotions(missionId),
    strategy: mission.strategy,
  };
  director.close();
  return result;
}
