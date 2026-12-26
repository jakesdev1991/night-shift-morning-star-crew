/**
 * Mission Director lifecycle driver.
 *
 * Connects the durable MissionDirector ledger to the real Evolution Lab
 * mission runner (`runEvolutionMission`). Each cycle:
 *   1. selects the next evidence-ranked target from the ledger,
 *   2. runs a real Evolution Lab mission for that target,
 *   3. maps the tournament result to a verified or failed cycle outcome,
 *   4. records the outcome, decision, strategy update and promotion
 *      provenance in the director ledger.
 *
 * The director never trusts a candidate on its own: promotion is recorded
 * only when the tournament selected an eligible candidate and the proposer
 * and certifier are different identities. Interrupting the supplied abort
 * signal durably marks the mission interrupted so a later run resumes from
 * the ledger.
 */
import type { RunLog } from "../evidence/run-log.ts";
import { runEvolutionMission, type MissionRun } from "../lab/mission.ts";
import { promotePatch, type PromotePatchResult } from "./promotion.ts";
import type { CandidateEvaluation, LabResult } from "../lab/tournament.ts";
import type {
  CycleOutcome,
  CycleRecord,
  DecisionRecord,
  MissionDirector,
  MissionRecord,
  PromotionRecord,
  RankedTarget,
} from "./director.ts";

export type EvolutionMissionRequest = Parameters<typeof runEvolutionMission>[0];
/** Lab mission options supplied per cycle; the mission itself comes from the target. */
export type DirectedLabOptions = Omit<EvolutionMissionRequest, "mission">;

export interface DirectedCycleContext {
  mission: MissionRecord;
  target: RankedTarget;
  /** 1-based number this cycle will be recorded under. */
  cycle: number;
}

export interface DirectedMissionOptions {
  director: MissionDirector;
  missionId: string;
  /** Lab mission kind; defaults to "evolution". */
  kind?: LabResult["mission"]["kind"];
  /** Initial base commit for the mission; later cycles use the advanced ledger base. */
  baseCommit: string;
  /** Repository the mission branch is promoted in; falls back to lab.repoRoot. */
  repoRoot?: string;
  /** Lab mission options, or a per-cycle builder for target-specific wiring. */
  lab: DirectedLabOptions | ((context: DirectedCycleContext) => DirectedLabOptions | Promise<DirectedLabOptions>);
  /** Builds the lab mission goal for the selected target. */
  goalFor?: (context: DirectedCycleContext) => string;
  /** Identity that produced candidate patches. Must differ from the certifier. */
  proposer: string;
  /** Identity that verified the tournament gates. Must differ from the proposer. */
  certifier: string;
  /** Maximum cycles to execute in this invocation; defaults to mission.maxCycles. */
  maxCyclesThisRun?: number;
  /** Optional durable log for director lifecycle events. */
  runLog?: RunLog;
}

export interface DirectedCycleResult {
  targetId: string;
  cycle: number;
  lab: MissionRun | null;
  outcome: CycleOutcome;
  cycleRecord: CycleRecord;
  decision: DecisionRecord;
  promotion: PromotionRecord | null;
}

export interface DirectedMissionResult {
  missionId: string;
  state: MissionRecord["state"];
  cycles: DirectedCycleResult[];
  /** True when an abort signal interrupted the run mid-cycle. */
  interrupted: boolean;
}

function gateEvidence(evaluation: CandidateEvaluation): string {
  return evaluation.gates
    .map((gate) => `${gate.name}:${gate.state}${gate.evidence?.trim() ? ` (${gate.evidence.trim().slice(0, 300)})` : ""}`)
    .join("; ");
}

/**
 * Translate a real Evolution Lab mission result into a director cycle
 * outcome. Only a selected, eligible winner with evaluation evidence can
 * verify; everything else is a failed cycle with a failure description the
 * director classifies.
 */
export function outcomeFromMissionRun(
  targetId: string,
  run: MissionRun,
  identities: { proposer: string; certifier: string },
): CycleOutcome {
  const tournament = run.tournament;
  const winner = tournament.winnerId
    ? tournament.candidates.find((entry) => entry.candidate.id === tournament.winnerId)
    : undefined;
  if (
    tournament.status === "selected" &&
    winner &&
    winner.decision === "eligible" &&
    winner.evaluation &&
    winner.evaluation.gates.length > 0 &&
    winner.evaluation.gates.every((gate) => gate.state === "pass" && gate.evidence?.trim())
  ) {
    const patchId = winner.evaluation.diffRef?.trim() || `candidate:${winner.candidate.id}`;
    return {
      targetId,
      proposer: identities.proposer,
      certifier: identities.certifier,
      status: "verified",
      patchId,
      patch: typeof winner.candidate.patch === "string" ? winner.candidate.patch : null,
      evidence: `tournament:selected winner:${winner.candidate.id} diff:${patchId} gates:[${gateEvidence(winner.evaluation)}]`,
    };
  }
  const details = tournament.candidates.map((entry) => {
    const implementationError = entry.candidate.implementationError
      ? ` implementation-error=${entry.candidate.implementationError}`
      : "";
    return `${entry.candidate.id}:${entry.decision}${implementationError}`;
  });
  return {
    targetId,
    proposer: identities.proposer,
    certifier: null,
    status: "failed",
    failureText: `tournament ${tournament.status}: ${details.length ? details.join("; ") : "no candidates"}`,
  };
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

/**
 * Drive a mission through real Evolution Lab cycles until the director
 * reaches a terminal state, the per-invocation cycle cap is reached, or the
 * caller aborts. Throws when the mission is already terminal.
 */
export async function runDirectedMission(options: DirectedMissionOptions): Promise<DirectedMissionResult> {
  const { director, missionId } = options;
  if (!options.proposer.trim() || !options.certifier.trim()) {
    throw new Error("mission: proposer and certifier identities are required");
  }
  const initial = director.mission(missionId);
  if (!initial) throw new Error(`mission: unknown mission ${missionId}`);
  if (!initial.baseCommit && !options.baseCommit.trim()) {
    throw new Error("mission: baseCommit is required for lab missions");
  }
  if (initial.state === "completed" || initial.state === "stopped" || initial.state === "failed") {
    throw new Error(`mission: cannot run directed mission while ${initial.state}`);
  }
  if (initial.state === "planned") director.start(missionId);
  else director.resume(missionId);
  if (!director.mission(missionId)!.baseCommit) {
    director.setBaseCommit(missionId, options.baseCommit.trim());
  }

  const limit = options.maxCyclesThisRun ?? initial.maxCycles;
  if (!Number.isInteger(limit) || limit < 1) throw new Error("mission: maxCyclesThisRun must be a positive integer");

  const cycles: DirectedCycleResult[] = [];
  let interrupted = false;

  for (let index = 0; index < limit; index += 1) {
    const mission = director.mission(missionId)!;
    if (mission.state !== "running") break;

    const target = director.selectTarget(missionId);
    if (!target) break;

    const cycleNumber = mission.cyclesRun + 1;
    const currentBaseCommit = mission.baseCommit ?? options.baseCommit;
    const context: DirectedCycleContext = { mission, target, cycle: cycleNumber };
    const resolvedLab = typeof options.lab === "function" ? await options.lab(context) : options.lab;
    const labMission: LabResult["mission"] = {
      kind: options.kind ?? "evolution",
      goal: options.goalFor ? options.goalFor(context) : `${mission.goal} — target ${target.id}: ${target.title}`,
      baseCommit: currentBaseCommit,
    };
    await options.runLog?.append("mission.director.cycle_start", {
      missionId,
      cycle: cycleNumber,
      targetId: target.id,
      goal: labMission.goal,
      baseCommit: labMission.baseCommit,
    });

    let lab: MissionRun | null = null;
    let outcome: CycleOutcome;
    try {
      lab = await runEvolutionMission({ ...resolvedLab, mission: labMission });
      outcome = outcomeFromMissionRun(target.id, lab, {
        proposer: options.proposer,
        certifier: options.certifier,
      });
    } catch (error) {
      if (resolvedLab.signal?.aborted || isAbortError(error)) {
        director.interrupt(missionId);
        await options.runLog?.append("mission.director.interrupted", {
          missionId,
          cycle: cycleNumber,
          targetId: target.id,
        });
        interrupted = true;
        break;
      }
      const message = error instanceof Error ? error.message : String(error);
      outcome = {
        targetId: target.id,
        proposer: options.proposer,
        certifier: null,
        status: "failed",
        failureText: `cycle error: ${message}`,
      };
    }

    const authorityRejected =
      !outcome.certifier?.trim() ||
      outcome.certifier === outcome.proposer ||
      !outcome.patchId?.trim() ||
      !outcome.evidence?.trim();
    if (outcome.status === "verified" && !authorityRejected) {
      const repoRoot = (options.repoRoot ?? resolvedLab.repoRoot ?? "").trim();
      const baseForPromotion = outcome.baseCommit ?? currentBaseCommit;
      const promotionResult: PromotePatchResult = repoRoot
        ? await promotePatch({
          repoRoot,
          missionBranch: mission.missionBranch,
          baseCommit: baseForPromotion,
          patch: outcome.patch,
          patchId: outcome.patchId ?? "",
          targetId: target.id,
          cycle: cycleNumber,
        })
        : { ok: false, reason: "mission promotion requires a repository root" };
      if (!promotionResult.ok) {
        outcome = {
          ...outcome,
          status: "failed",
          certifier: null,
          commit: null,
          baseCommit: baseForPromotion,
          failureClass: "patch-invalid",
          failureText: `promotion refused: ${promotionResult.reason}`,
        };
      } else {
        outcome = {
          ...outcome,
          commit: promotionResult.commit,
          baseCommit: promotionResult.baseCommit,
          evidence: `${outcome.evidence ?? ""}; promoted:branch=${promotionResult.branch} commit=${promotionResult.commit} base=${promotionResult.baseCommit} paths=${promotionResult.changedPaths.join(",")}`,
        };
      }
    }

    const recorded = director.recordCycle(missionId, outcome);
    await options.runLog?.append("mission.director.cycle", {
      missionId,
      cycle: recorded.cycle.cycle,
      targetId: recorded.cycle.targetId,
      status: recorded.cycle.status,
      failureClass: recorded.cycle.failureClass,
      patchId: recorded.cycle.patchId,
      commit: recorded.cycle.commit ?? null,
      baseCommit: recorded.cycle.baseCommit ?? null,
      certifier: recorded.cycle.certifier,
      decision: recorded.decision.kind,
      promotionSeq: recorded.promotion?.seq ?? null,
      explanation: recorded.decision.explanation,
    });
    cycles.push({
      targetId: target.id,
      cycle: recorded.cycle.cycle,
      lab,
      outcome,
      cycleRecord: recorded.cycle,
      decision: recorded.decision,
      promotion: recorded.promotion,
    });
  }

  return {
    missionId,
    state: director.mission(missionId)!.state,
    cycles,
    interrupted,
  };
}
