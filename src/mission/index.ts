export { MissionDirector, classifyFailure } from "./director.ts";
export type {
  MissionState, DecisionKind, FailureClass, EvidenceComponent, CandidateTarget,
  RankedTarget, CycleOutcome, CycleRecord, DecisionRecord, PromotionRecord, MissionRecord,
} from "./director.ts";
export { runTenCycleFixture } from "./fixture.ts";
export type { TenCycleResult } from "./fixture.ts";
export { runDirectedMission, outcomeFromMissionRun } from "./lifecycle.ts";
export { promotePatch, resolveCommit } from "./promotion.ts";
export type { PromotePatchRequest, PromotePatchResult } from "./promotion.ts";
export type {
  DirectedMissionOptions, DirectedMissionResult, DirectedCycleResult, DirectedCycleContext,
  DirectedLabOptions, EvolutionMissionRequest,
} from "./lifecycle.ts";
