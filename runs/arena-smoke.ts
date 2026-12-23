/**
 * Arena smoke: one supervised live evolution cycle on the real candidate
 * arena (implementation -> isolated worktree -> typecheck+tests -> diff
 * review -> candidate-bound Sonar via draft PR -> winner merge decision).
 *
 * Budget caps are explicit and reported: NIGHT_SHIFT_BUDGET_USD (default 3),
 * NIGHT_SHIFT_BUDGET_TOKENS (default 2,500,000). Every provider call goes
 * through SafetyBroker; the broker is drained before the report is written.
 */
import { SafetyBroker } from "../src/safety/broker.ts";
import { RunLog, verifyRunLog } from "../src/evidence/run-log.ts";
import { morningReportFromRunLog } from "../src/reporting/run-report.ts";
import { buildCodeIntelligence } from "../src/intelligence/index-manager.ts";
import { Forge } from "../src/forge/forge.ts";
import { createForgeRetrieval, describeForgeRetrieval } from "../src/forge/retrieval-wiring.ts";
import { runArenaCycle } from "./arena-cycle.ts";
import { writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const sh = promisify(execFile);
const baseCommit = (await sh("/usr/bin/git", ["rev-parse", "HEAD"])).stdout.trim();
if (!/^[a-f0-9]{40}$/.test(baseCommit)) throw new Error(`could not resolve base commit: ${baseCommit}`);

const budgetUsdCap = Number(process.env.NIGHT_SHIFT_BUDGET_USD ?? 3);
const budgetTokensCap = Number(process.env.NIGHT_SHIFT_BUDGET_TOKENS ?? 2_500_000);
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const logPath = `runs/arena-smoke-${stamp}.jsonl`;
const runLog = new RunLog(logPath, `arena-smoke-${stamp}`);
const broker = SafetyBroker.fromEnv(process.env, {
  onSettle: async (r) => {
    await runLog.append(r.overage ? "route.usage_overage" : "route.settled", r as unknown as Record<string, unknown>);
  },
});
const started = new Date().toISOString();
await runLog.append("smoke.start", {
  summary: "supervised live arena smoke: proposals, critiques, synthesis, real implementation, isolated tests, candidate-bound Sonar, winner merge decision",
  model: process.env.OMEGA_MODEL,
  baseCommit,
  caps: { budgetUsdCap, budgetTokensCap },
});
let outcome = "unknown";
let winner: string | null = null;
let merge: unknown = null;
try {
  const intelligence = await buildCodeIntelligence(process.cwd());
  const retrieval = createForgeRetrieval({ broker });
  await runLog.append("forge.retrieval", { summary: describeForgeRetrieval(retrieval.status), embeddings: retrieval.status.embeddings, rerank: retrieval.status.rerank });
  const forge = Forge.open(process.cwd(), { ...retrieval.forgeOptions });
  const embedOnIndex = process.env.NIGHT_SHIFT_FORGE_EMBED === "1";
  const index = await forge.index({ commit: baseCommit, embed: embedOnIndex ? undefined : false });
  await runLog.append("smoke.forge", { summary: `forge index generation ${index.generation}`, commit: index.commit, files: index.files, symbols: index.symbols, chunks: index.chunks });
  const { result: missionResult, merge: mergeDecision } = await runArenaCycle({
    broker,
    runLog,
    cycle: 1,
    goal: process.env.NIGHT_SHIFT_SMOKE_GOAL ?? "Improve run-log evidence quality in src/evidence/run-log.ts and src/reporting/run-report.ts without changing public APIs",
    baseCommit,
    forge,
    intelligence,
    checkpointDir: process.env.NIGHT_SHIFT_CHECKPOINT_DIR,
    maxSonarCandidates: 2,
  });
  outcome = missionResult.tournament.status;
  winner = missionResult.tournament.winnerId;
  merge = mergeDecision;
  await runLog.append("forge.retrieval.usage", { ...retrieval.counters() });
  forge.close();
  await runLog.append("smoke.complete", {
    summary: `tournament ${outcome}, winner ${String(winner)}, merge ${mergeDecision.merged ? "merged " + String(mergeDecision.mergeCommit) : "not merged: " + mergeDecision.reason}`.slice(0, 500),
    proposals: missionResult.evolution?.proposals.length,
    critiques: missionResult.evolution?.critiques.length,
    variants: missionResult.evolution?.synthesis.variants.length,
    winner,
    merge: mergeDecision,
  });
} catch (error) {
  outcome = "failed";
  await runLog.append("smoke.failed", { summary: String(error).slice(0, 500) });
}
const drain = await broker.drain(60_000);
const status = broker.status();
await runLog.append("smoke.broker", { summary: JSON.stringify(status).slice(0, 500), drain });
const verification = await verifyRunLog(logPath);
const report = await morningReportFromRunLog(logPath, { budgetTokensUsed: status.committedTokens ?? 0, budgetUsdUsed: status.committedUsd ?? 0 });
await writeFile(`runs/arena-smoke-${stamp}-report.md`, report);
console.log(JSON.stringify({ started, ended: new Date().toISOString(), outcome, winner, merge, logPath, verification, broker: status, drain, caps: { budgetUsdCap, budgetTokensCap } }, null, 2));
