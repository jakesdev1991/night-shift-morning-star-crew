/**
 * Six-hour unattended run — DO NOT LAUNCH WITHOUT JACOB'S EXPLICIT GO-AHEAD.
 *
 * Honest scope: this exercises the native Omega evolution loop against the
 * live provider. Candidates are NOT implemented (Tirion stays out of scope),
 * so the evaluation gates report `unknown` and no candidate can be promoted.
 * The run proves: unattended operation, brokered spend, hash-chained
 * evidence, settlement of all provider calls, and failure accounting.
 * It does NOT prove autonomous implementation.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SafetyBroker } from "../src/safety/broker.ts";
import { createGatewayProvider } from "../src/crew/omega.ts";
import { createBrokeredEvolution } from "../src/lab/brokered-evolution.ts";
import { runEvolutionMission } from "../src/lab/mission.ts";
import { RunLog, verifyRunLog } from "../src/evidence/run-log.ts";
import { morningReportFromRunLog } from "../src/reporting/run-report.ts";
import { buildCodeIntelligence } from "../src/intelligence/index-manager.ts";
import { Forge } from "../src/forge/forge.ts";
import { createForgeRetrieval, describeForgeRetrieval } from "../src/forge/retrieval-wiring.ts";
import { loadRoutes } from "../src/routing/model-routing.ts";

const sh = promisify(execFile);

const hours = Number(process.env.NIGHT_SHIFT_RUN_HOURS ?? 6);
// At sourced market rates a full evolution cycle costs roughly $0.10,
// so $5 is a generous six-hour ceiling, not a target.
const budgetUsdCap = Number(process.env.NIGHT_SHIFT_BUDGET_USD ?? 5);
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const logPath = `runs/six-hour-${stamp}.jsonl`;

// Baseline must be the actual current commit, verified — never hardcoded.
const baseCommit = (await sh("git", ["rev-parse", "HEAD"])).stdout.trim();
if (!/^[a-f0-9]{40}$/.test(baseCommit)) {
  throw new Error(`could not resolve base commit, got: ${baseCommit}`);
}

const runLog = new RunLog(logPath, `six-hour-${stamp}`);
const broker = SafetyBroker.fromEnv(process.env, {
  // Every settlement (reserved vs actual, including overages) is durable evidence.
  onSettle: async (r) => {
    await runLog.append(r.overage ? "route.usage_overage" : "route.settled", r as unknown as Record<string, unknown>);
  },
});
const deadline = Date.now() + hours * 3600_000;

// Local recall: surface prior failures from earlier run logs so cycles do
// not repeat known-broken approaches. No network, no embeddings — keyword
// matching over the append-only logs is enough at this scale.
const GOAL_TOKENS = ["evidence", "reliability", "broker", "checkpoint", "sonar", "test"];
async function localRecall() {
  try {
    const files = (await readdir("runs")).filter((f) => f.endsWith(".jsonl")).sort().slice(-5);
    const records: Array<{ id: string; text: string; vector: number[]; metadata: Record<string, string> }> = [];
    for (const file of files) {
      const lines = (await readFile(join("runs", file), "utf8")).split("\n").filter(Boolean);
      for (const line of lines) {
        try {
          const event = JSON.parse(line) as { type: string; data?: Record<string, unknown> };
          if (event.type !== "cycle.failed" && event.type !== "mission.tournament") continue;
          const text = JSON.stringify(event.data ?? {});
          if (GOAL_TOKENS.some((t) => text.toLowerCase().includes(t))) {
            records.push({ id: `${file}:${records.length}`, text: text.slice(0, 2000), vector: [1], metadata: { source: file, type: event.type } });
          }
        } catch { /* skip malformed line */ }
      }
    }
    return records.slice(-5).map((record) => ({ record, similarity: 0.5 }));
  } catch {
    return [];
  }
}

// Built once: symbol-aware context for every cycle. Without intelligence
// and repoRoot the roles see no repository context and decline; the goal
// is prepended by runEvolutionMission itself.
const intelligence = await buildCodeIntelligence(process.cwd());

// Built once: Morningstar CIE index + brokered retrieval wiring. Embedding
// the whole repository is opt-in (NIGHT_SHIFT_FORGE_EMBED=1) because each
// chunk costs one broker reservation; default is a lexical index.
const retrieval = createForgeRetrieval({ broker });
const forge = Forge.open(process.cwd(), { ...retrieval.forgeOptions });
const embedOnIndex = process.env.NIGHT_SHIFT_FORGE_EMBED === "1";
const forgeIndex = await forge.index({ commit: baseCommit, embed: embedOnIndex ? undefined : false });
await runLog.append("forge.retrieval", { summary: describeForgeRetrieval(retrieval.status), embeddings: retrieval.status.embeddings, rerank: retrieval.status.rerank });
await runLog.append("forge.index", { generation: forgeIndex.generation, commit: forgeIndex.commit, files: forgeIndex.files, symbols: forgeIndex.symbols, chunks: forgeIndex.chunks, embeddedModel: forgeIndex.embeddedModel, embeddedChunks: forge.store.stats()?.embeddedChunks ?? 0 });

await runLog.append("run.start", {
  summary: "unattended run, Omega evolution only, no Tirion",
  hours, model: process.env.OMEGA_MODEL, baseCommit,
});

let cycle = 0;
let consecutiveFailures = 0;
let stopped = "deadline";
while (Date.now() < deadline) {
  cycle += 1;
  const spend = broker.status().committedUsd;
  if (spend >= budgetUsdCap * 0.9) {
    stopped = `budget floor reached ($${spend.toFixed(2)} of $${budgetUsdCap})`;
    await runLog.append("run.stop", { reason: stopped, cycle });
    break;
  }
  if (consecutiveFailures >= 3) {
    stopped = "circuit breaker: 3 consecutive failed cycles";
    await runLog.append("run.stop", { reason: stopped, cycle });
    break;
  }
  await runLog.append("cycle.start", { summary: `cycle ${cycle}`, cycle, baseCommit });
  try {
    const memory = { recall: async () => localRecall() };
    const evolution = createBrokeredEvolution({
      broker,
      provider: createGatewayProvider(),
      cwd: process.cwd(),
      routes: loadRoutes(),
      onDispatch: async (d) => { await runLog.append(d.outcome === "attempt" ? "route.dispatch" : `route.dispatch_${d.outcome}`, d as unknown as Record<string, unknown>); },
    });
    const result = await runEvolutionMission({
      mission: {
        kind: "evolution",
        // Concrete file paths: mission.goalFiles() extracts them to seed the
        // shared context. The 2-hour run showed a directory-only goal left
        // propose roles without target file contents (1/5 proposals, declines).
        goal: `Improve evidence quality and reliability in src/evidence/run-log.ts, src/evidence/capsule.ts, and src/reporting/run-report.ts without changing public APIs (cycle ${cycle})`,
        baseCommit,
      },
      memory,
      // Honest stub: candidates are not implemented (no Tirion), so gates
      // report unknown and no candidate can be promoted. Deliberate:
      // an unknown gate fails closed, never silently passes.
      evaluate: async () => ({
        gates: [
          { name: "tests", state: "unknown" as const, evidence: "candidate evaluation not wired (no Tirion); gate fails closed" },
          { name: "sonar", state: "unknown" as const, evidence: "candidate evaluation not wired (no Tirion); gate fails closed" },
          { name: "review", state: "unknown" as const, evidence: "candidate evaluation not wired (no Tirion); gate fails closed" },
        ],
        changedPaths: [],
        scores: { maintainability: 0, simplicity: 0, impact: 0 },
      }),
      plan: async () => { throw new Error("planner path is not used in native mode"); },
      maxCandidates: 4,
      intelligence,
      forge,
      repoRoot: process.cwd(),
      checkpointDir: process.env.NIGHT_SHIFT_CHECKPOINT_DIR
        ? join(process.env.NIGHT_SHIFT_CHECKPOINT_DIR, `cycle-${cycle}`)
        : undefined,
      runLog,
      native: evolution,
      settle: () => broker.drain(30_000),
    });
    consecutiveFailures = 0;
    await runLog.append("cycle.complete", { summary: `cycle ${cycle} tournament ${result.tournament.status}`, cycle, broker: broker.status() });
  } catch (error) {
    consecutiveFailures += 1;
    await runLog.append("cycle.failed", { summary: `cycle ${cycle}: ${String(error).slice(0, 400)}`, cycle, broker: broker.status(), consecutiveFailures });
  }
  const backoffMs = Math.min(30 * 60_000, 5 * 60_000 * 2 ** Math.min(consecutiveFailures - 1, 3));
  const remain = deadline - Date.now();
  if (remain > 0) await new Promise((r) => setTimeout(r, Math.min(remain, backoffMs)));
}

await runLog.append("forge.retrieval.usage", { ...retrieval.counters() });
forge.close();

// Finalization barrier: no reservations may remain open before the report is written.
const drain = await broker.drain(60_000);
if (!drain.drained) {
  await runLog.append("run.drain_incomplete", drain);
}
const status = broker.status();
await runLog.append("run.complete", { summary: `run finished (${stopped}), cycles ${cycle}`, cycles: cycle, broker: status, drain });
const verification = await verifyRunLog(logPath);
const report = await morningReportFromRunLog(logPath, { budgetTokensUsed: status.committedTokens, budgetUsdUsed: status.committedUsd });
await writeFile(`runs/six-hour-${stamp}-report.md`, report);
console.log(JSON.stringify({ logPath, verification, broker: status, drain, cycles: cycle, stopped }, null, 2));
