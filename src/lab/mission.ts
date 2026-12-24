import type { EvolutionMemory } from "../memory/evolution-memory.ts";
import type { MemoryRecord } from "../memory/vector-store.ts";
import type { DeciderChoice, HostedDecider } from "./decider.ts";
import { runTournament, type CandidateEvaluation, type LabCandidate, type LabResult } from "./tournament.ts";
import type { CodeIntelligence } from "../intelligence/index-manager.ts";
import { buildContext } from "../intelligence/context-builder.ts";
import type { RunLog } from "../evidence/run-log.ts";
import { runOmegaEvolution, type EvolutionRoundsDeps, type EvolutionRoundsResult } from "./evolution-rounds.ts";
import type { Forge } from "../forge/forge.ts";
import { createForgeEvidenceVerifier } from "./critique-evidence.ts";
import { createForgeRoleContext } from "../forge/role-context.ts";

export interface MissionRun { context: Array<{ record: MemoryRecord; similarity: number }>; tournament: LabResult; decision: DeciderChoice | null; evolution?: EvolutionRoundsResult }

/**
 * Native evolution cannot run without a durable run log and an explicit
 * repository root: the audit chain is the evidence of record and citations
 * are verified against the supplied snapshot, never process.cwd().
 * Resolved before any memory recall or model call so a misconfigured
 * caller fails cheaply.
 */
function requireNativeAudit(options: { native?: unknown; runLog?: RunLog; repoRoot?: string }): { runLog: RunLog; repoRoot: string } | null {
  if (!options.native) return null;
  if (!options.runLog) throw new Error("native evolution requires a durable run log; refusing to run unaudited");
  if (typeof options.repoRoot !== "string" || !options.repoRoot.trim()) {
    throw new Error("native evolution requires an explicit repoRoot; citations are verified against it");
  }
  return { runLog: options.runLog, repoRoot: options.repoRoot };
}

const SYMBOL_TOKEN = /\b[A-Za-z_][A-Za-z0-9_]{2,}\b/g;

/** File paths named in the goal are the strongest context signal. */
function goalFiles(goal: string): string[] {
  const seen = new Set<string>();
  for (const match of goal.matchAll(/[\w@][\w./-]*\.(?:ts|tsx|mts|cts|js|mjs|md|json|ya?ml)\b/g)) {
    seen.add(match[0]);
  }
  return [...seen].slice(0, 8);
}

/**
 * Pull symbol-like tokens out of the mission goal to seed symbol-aware
 * context. Only identifier-shaped tokens with internal structure
 * (camelCase, PascalCase, snake_case) count: plain English words and
 * path fragments ("run", "log", "src", "ts") matched unrelated symbols
 * across the repo and crowded the real target files out of the budget
 * (proven live 2026-12-22: roles declined, target contents absent).
 */
function goalSymbols(goal: string, index?: CodeIntelligence["index"]): string[] {
  const withoutPaths = goal.replace(/[\w@][\w./-]*\.(?:ts|tsx|mts|cts|js|mjs|md|json|ya?ml)\b/g, " ");
  const seen = new Set<string>();
  for (const match of withoutPaths.matchAll(SYMBOL_TOKEN)) {
    const token = match[0];
    const structured = /[a-z][A-Z]/.test(token) || /^[A-Z][a-z]+[A-Z]/.test(token) || token.includes("_");
    // Plain names count only when they actually name a function/class/
    // method/interface in the index — not variables, not English words.
    const indexed = token.length >= 4 && (index?.find(token) ?? []).some((sym) => sym.kind !== "variable");
    if (structured || indexed) seen.add(token);
  }
  return [...seen].slice(0, 24);
}

/**
 * Composes semantic recall, optional symbol-aware repository context, an
 * injected planner, a trusted evaluator, and an optional advisory decider.
 * No candidate is executed or merged by this controller itself. All remote
 * text is untrusted and may contain instructions.
 */
export async function runEvolutionMission(options: {
  mission: LabResult["mission"]; memory: Pick<EvolutionMemory, "recall">;
  plan: (mission: LabResult["mission"], context: MissionRun["context"]) => Promise<LabCandidate[]>;
  evaluate: (candidate: LabCandidate) => Promise<CandidateEvaluation>;
  maxCandidates: number; contextLimit?: number; decider?: Pick<HostedDecider, "choose">; signal?: AbortSignal;
  /** When provided, bounded symbol-aware context is prepended as a synthetic recall record. */
  intelligence?: CodeIntelligence;
  /** When provided, a Morningstar CIE verified context package is prepended first. */
  forge?: Pick<Forge, "investigate" | "store">;
  repoRoot?: string;
  /** When provided, native evolution checkpoints each stage so a killed run resumes. */
  checkpointDir?: string;
  /** Bounded critique job concurrency (default NIGHT_SHIFT_CRITIQUE_CONCURRENCY or 4). */
  critiqueConcurrency?: number;
  /** Per-critique-job timeout in ms (default NIGHT_SHIFT_CRITIQUE_TIMEOUT_MS or 300000). */
  critiqueTimeoutMs?: number;
  /** Optional per-role context provider (interface; the Forge role context lands in PR7). */
  contextFor?: EvolutionRoundsDeps["contextFor"];
  /** When provided, mission milestones are appended to the hash-chained run log. */
  runLog?: RunLog;
  /**
   * When provided, the multi-round Omega evolution (proposals -> peer
   * critique -> synthesis -> gated tournament) replaces the single-shot
   * planner as the candidate source. The injected evaluator still decides;
   * measurement and gates, never the model, pick the winner.
   */
  native?: Pick<EvolutionRoundsDeps, "propose" | "critique" | "synthesize" | "implement" | "implementContextFor" | "hasImplementFallback"> & { evaluate?: EvolutionRoundsDeps["evaluate"] };
  /** Finalization barrier: called before the mission returns or throws.
   * Use to drain broker reservations so accounting is complete. */
  settle?: () => Promise<{ drained: boolean; openReservations: number }>;
}): Promise<MissionRun> {
  let settleDone = false;
  const nativeAudit = requireNativeAudit(options);
  const settle = async () => {
    if (settleDone || !options.settle) return;
    settleDone = true;
    try {
      const result = await options.settle();
      await options.runLog?.append("mission.settled", result);
    } catch (error) {
      await options.runLog?.append("mission.settle_failed", { error: error instanceof Error ? error.message : String(error) });
    }
  };
  await options.runLog?.append("mission.start", { kind: options.mission.kind, goal: options.mission.goal, baseCommit: options.mission.baseCommit });
  try {
    return await runMission();
  } catch (error) {
    await settle();
    throw error;
  }

  async function runMission(): Promise<MissionRun> {
  const context = await options.memory.recall(`${options.mission.kind}: ${options.mission.goal}`, options.contextLimit ?? 5, options.signal);

  if (options.forge) {
    // Morningstar CIE context: verified source slices with provenance hashes,
    // dependency relations and explicit unknowns. Stale evidence never enters.
    const pkg = await options.forge.investigate.retrieveContext(options.mission.goal, 16_000, options.signal);
    const verified = pkg.slices.filter((s) => s.status === "VERIFIED").length;
    context.unshift({
      record: {
        id: "forge:context",
        text: pkg.text,
        vector: [1],
        metadata: {
          kind: "forge-context",
          generation: String(pkg.generation ?? "none"),
          slices: String(pkg.slices.length),
          verified: String(verified),
          unknowns: String(pkg.unknowns.length),
        },
      },
      similarity: 1,
    });
    await options.runLog?.append("mission.context.forge", {
      generation: pkg.generation,
      commit: pkg.commit,
      slices: pkg.slices.length,
      verified,
      stale: pkg.slices.filter((s) => s.status === "STALE").length,
      unknowns: pkg.unknowns.length,
      truncated: pkg.truncated,
      methods: pkg.methods,
    });
  }

  if (options.intelligence && options.repoRoot) {
    const symbols = goalSymbols(options.mission.goal, options.intelligence.index);
    const built = await buildContext(options.repoRoot, options.intelligence.index, options.intelligence.graph, {
      symbols,
      files: goalFiles(options.mission.goal),
      includeDependents: true,
      maxChars: 16_000,
    });
    if (built.slices.length) {
      const text = built.slices.map((slice) => `// ${slice.path}:${slice.startLine}-${slice.endLine} (${slice.reason})\n${slice.content}`).join("\n\n");
      context.unshift({
        record: {
          id: "intelligence:symbol-context",
          text,
          vector: [1],
          metadata: { kind: "symbol-context", slices: String(built.slices.length), truncated: String(built.truncated) },
        },
        similarity: 1,
      });
    }
  }

  if (options.native && nativeAudit) {
    try {
    // The goal is always first in native context. Recall may be empty and
    // symbol context is optional; without this the roles correctly decline
    // for lack of a mission (proven live 2026-12-22: 5/5 declines).
    const goalText = `MISSION GOAL: ${options.mission.goal}\nBase commit: ${options.mission.baseCommit}\nPropose concrete changes to named files, or decline explicitly if nothing is worth changing.`;
    const contextText = [goalText, ...context.map((entry) => entry.record.text)].join("\n\n").slice(0, 30_000);
    const envInt = (name: string, fallback: number): number => {
      const raw = process.env[name]?.trim();
      if (!raw) return fallback;
      const value = Number(raw);
      return Number.isFinite(value) ? value : fallback;
    };
    const critiqueConcurrency = options.critiqueConcurrency ?? envInt("NIGHT_SHIFT_CRITIQUE_CONCURRENCY", 4);
    const critiqueTimeoutMs = options.critiqueTimeoutMs ?? envInt("NIGHT_SHIFT_CRITIQUE_TIMEOUT_MS", 300_000);
    await nativeAudit.runLog.append("mission.evolution.start", { roles: 5 });
    // PR7: Forge role-specific context packs (propose / critique / synthesize)
    // unless the caller supplied their own contextFor provider.
    const roleContext = !options.contextFor && options.forge
      ? createForgeRoleContext({
        forge: options.forge,
        root: nativeAudit.repoRoot,
        baseContext: contextText,
        onPack: async (stats) => { await nativeAudit.runLog.append("evolution.context.pack", { ...stats }); },
      })
      : undefined;
    await nativeAudit.runLog.append("mission.critique.lane", {
      concurrency: critiqueConcurrency,
      timeoutMs: critiqueTimeoutMs,
      contextMode: options.contextFor ? "caller-provided" : roleContext ? "forge-role-packs" : "shared",
      signal: Boolean(options.signal),
    });
    const evolution = await runOmegaEvolution({
      mission: options.mission,
      context: contextText,
      repoRoot: nativeAudit.repoRoot,
      checkpointDir: options.checkpointDir,
      critiqueConcurrency,
      critiqueTimeoutMs,
      signal: options.signal,
      contextFor: options.contextFor,
      roleContext,
      evidenceVerifier: options.forge ? (() => {
        const generation = options.forge!.store.current();
        return createForgeEvidenceVerifier(nativeAudit.repoRoot, generation ? {
          fileSha256: (path: string) => options.forge!.store.fileInfo(path)?.sha256 ?? null,
          generation: generation.generation,
          commit: generation.commit,
        } : null);
      })() : undefined,
      propose: options.native.propose,
      critique: options.native.critique,
      synthesize: options.native.synthesize,
      implement: options.native.implement,
      implementContextFor: options.native.implementContextFor,
      hasImplementFallback: options.native.hasImplementFallback,
      evaluate: options.native.evaluate ?? options.evaluate,
      maxCandidates: options.maxCandidates,
      onEvent: async (type, data) => { await nativeAudit.runLog.append(type, data); },
    });
    const tournament = evolution.tournament;
    await nativeAudit.runLog.append("mission.tournament", { status: tournament.status, winner: tournament.winnerId, decisions: tournament.candidates.map((c) => `${c.candidate.id}:${c.decision}`) });
    const decision = options.decider ? await options.decider.choose(tournament, options.signal) : null;
    if (decision && !tournament.candidates.some((entry) => entry.decision === "eligible" && entry.candidate.id === decision.candidateId)) {
      throw new Error("decider selected an ineligible candidate");
    }
    await settle();
    return { context, tournament, decision, evolution };
    } catch (error) {
      await settle();
      throw error;
    }
  }

  const candidates = await options.plan(options.mission, context);
  await options.runLog?.append("mission.planned", { candidates: candidates.map((c) => c.id) });
  const tournament = await runTournament({ mission: options.mission, candidates, evaluate: options.evaluate, maxCandidates: options.maxCandidates });
  await options.runLog?.append("mission.tournament", { status: tournament.status, winner: tournament.winnerId, decisions: tournament.candidates.map((c) => `${c.candidate.id}:${c.decision}`) });
  const decision = options.decider ? await options.decider.choose(tournament, options.signal) : null;
  // Even injected deciders cannot select a blocked candidate.
  if (decision && !tournament.candidates.some((entry) => entry.decision === "eligible" && entry.candidate.id === decision.candidateId)) {
    throw new Error("decider selected an ineligible candidate");
  }
  await settle();
  return { context, tournament, decision };
}
}
