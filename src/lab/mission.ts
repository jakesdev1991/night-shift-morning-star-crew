import type { EvolutionMemory } from "../memory/evolution-memory.ts";
import type { MemoryRecord } from "../memory/vector-store.ts";
import type { DeciderChoice, HostedDecider } from "./decider.ts";
import { runTournament, type CandidateEvaluation, type LabCandidate, type LabResult } from "./tournament.ts";

export interface MissionRun { context: Array<{ record: MemoryRecord; similarity: number }>; tournament: LabResult; decision: DeciderChoice | null }
/**
 * Composes semantic recall, an injected planner, a trusted evaluator, and an
 * optional advisory decider. No candidate is executed or merged by this
 * controller itself. All remote text is untrusted and may contain instructions.
 */
export async function runEvolutionMission(options: {
  mission: LabResult["mission"]; memory: Pick<EvolutionMemory, "recall">;
  plan: (mission: LabResult["mission"], context: MissionRun["context"]) => Promise<LabCandidate[]>;
  evaluate: (candidate: LabCandidate) => Promise<CandidateEvaluation>;
  maxCandidates: number; contextLimit?: number; decider?: Pick<HostedDecider, "choose">; signal?: AbortSignal;
}): Promise<MissionRun> {
  const context = await options.memory.recall(`${options.mission.kind}: ${options.mission.goal}`, options.contextLimit ?? 5, options.signal);
  const candidates = await options.plan(options.mission, context);
  const tournament = await runTournament({ mission: options.mission, candidates, evaluate: options.evaluate, maxCandidates: options.maxCandidates });
  const decision = options.decider ? await options.decider.choose(tournament, options.signal) : null;
  // Even injected deciders cannot select a blocked candidate.
  if (decision && !tournament.candidates.some((entry) => entry.decision === "eligible" && entry.candidate.id === decision.candidateId)) {
    throw new Error("decider selected an ineligible candidate");
  }
  return { context, tournament, decision };
}
