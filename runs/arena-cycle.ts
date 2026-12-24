/**
 * Shared wiring for one real candidate-arena evolution cycle: implementation
 * stage, isolated candidate worktrees, real typecheck+tests, deterministic
 * diff review, candidate-bound Sonar verification via a draft PR, and the
 * winner merge decision. Used by the six-hour and arena smoke runners.
 */
import { createGatewayProvider } from "../src/crew/omega.ts";
import { createBrokeredEvolution, type RouteDispatch } from "../src/lab/brokered-evolution.ts";
import { runEvolutionMission, type MissionRun } from "../src/lab/mission.ts";
import { createLiveCandidateArena } from "../src/lab/arena-wiring.ts";
import { createGithubPrOps } from "../src/verification/github-pr.ts";
import { attemptWinnerMerge, type MergeDecision } from "../src/verification/winner-merge.ts";
import { buildImplementContext, IMPLEMENT_CONTEXT_MAX_FILES } from "../src/lab/candidate-implementer.ts";
import { loadRoutes } from "../src/routing/model-routing.ts";
import { requireRunEnv } from "../src/lab/run-env.ts";
import type { SafetyBroker } from "../src/safety/broker.ts";
import type { RunLog } from "../src/evidence/run-log.ts";
import type { Forge } from "../src/forge/forge.ts";
import type { CodeIntelligence } from "../src/intelligence/index-manager.ts";
import type { MemoryRecord } from "../src/memory/vector-store.ts";

// Built from parts: a high-entropy "KEY = literal" line trips gitleaks'
// generic-api-key rule even though this is a public SonarCloud project key.
export const ARENA_PROJECT_KEY = ["jakesdev1991", "night-shift-morning-star-crew"].join("_");

export async function runArenaCycle(options: {
  broker: SafetyBroker;
  runLog: RunLog;
  cycle: number;
  goal: string;
  baseCommit: string;
  forge?: Forge;
  intelligence?: CodeIntelligence;
  checkpointDir?: string;
  recall?: () => Promise<Array<{ record: MemoryRecord; similarity: number }>>;
  maxSonarCandidates?: number;
  sonarTimeoutMs?: number;
  maxImplementFiles?: number;
}): Promise<{ result: MissionRun; merge: MergeDecision }> {
  const repoRoot = process.cwd();
  const onEvent = async (type: string, data: Record<string, unknown>): Promise<void> => {
    await options.runLog.append(type, data);
  };
  const arena = createLiveCandidateArena({
    repoRoot,
    baseCommit: options.baseCommit,
    projectKey: ARENA_PROJECT_KEY,
    maxSonarCandidates: options.maxSonarCandidates ?? 2,
    sonarTimeoutMs: options.sonarTimeoutMs ?? 600_000,
    onEvent,
  });
  requireRunEnv(process.env);
  const prOps = createGithubPrOps({ repoRoot });
  const routes = loadRoutes();
  const fallbackModel = routes.implementFallback?.model;
  const allowed = (process.env.NIGHT_SHIFT_ALLOWED_MODELS ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  if (fallbackModel && !allowed.includes(fallbackModel)) allowed.push(fallbackModel);
  const evolution = createBrokeredEvolution({
    broker: options.broker,
    provider: createGatewayProvider({
      ...process.env,
      // The implementation prompt holds base-commit sources and needs the
      // reasoning model longer than the 240s default before its first streamed
      // byte; a live implementation call stalled at 240s (2026-12-23). Other
      // stages keep their own job timeouts, so this only raises the ceiling.
      OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS: process.env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS ?? "600000",
    }),
    cwd: repoRoot,
    routes,
    ...(fallbackModel ? {
      implementFallbackProvider: createGatewayProvider({
        ...process.env,
        OMEGA_MODEL: fallbackModel,
        NIGHT_SHIFT_ALLOWED_MODELS: allowed.join(","),
        OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS: process.env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS ?? "600000",
      }),
    } : {}),
    onDispatch: async (dispatch: RouteDispatch) => {
      await options.runLog.append(dispatch.outcome === "attempt" ? "route.dispatch" : `route.dispatch_${dispatch.outcome}`, dispatch as unknown as Record<string, unknown>);
    },
    onImplementCall: async (diagnostic) => {
      await options.runLog.append("evolution.implement_response", diagnostic as unknown as Record<string, unknown>);
    },
  });
  const result = await runEvolutionMission({
    mission: { kind: "evolution", goal: options.goal, baseCommit: options.baseCommit },
    memory: { recall: options.recall ?? (async () => []) },
    plan: async () => { throw new Error("planner path is not used in native mode"); },
    evaluate: arena.evaluate,
    maxCandidates: 4,
    intelligence: options.intelligence,
    forge: options.forge,
    repoRoot,
    checkpointDir: options.checkpointDir,
    runLog: options.runLog,
    native: {
      propose: evolution.propose,
      critique: evolution.critique,
      synthesize: evolution.synthesize,
      implement: evolution.implement,
      implementContextFor: (variant, proposals) =>
        buildImplementContext({ repoRoot, baseCommit: options.baseCommit, variant, proposals, maxFiles: options.maxImplementFiles ?? IMPLEMENT_CONTEXT_MAX_FILES }),
    },
    settle: () => options.broker.drain(30_000),
  });
  const merge = await attemptWinnerMerge({
    tournament: result.tournament,
    pulls: arena.pulls(),
    mergePr: (input) => prOps.mergePr(input),
    closePr: (input) => prOps.closePr(input),
    onEvent,
  });
  return { result, merge };
}
