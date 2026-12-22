import { SafetyBroker } from "../src/safety/broker.ts";
import { createGatewayProvider } from "../src/crew/omega.ts";
import { createBrokeredEvolution } from "../src/lab/brokered-evolution.ts";
import { runEvolutionMission } from "../src/lab/mission.ts";
import { RunLog, verifyRunLog } from "../src/evidence/run-log.ts";
import { loadRoutes } from "../src/routing/model-routing.ts";
import { morningReportFromRunLog } from "../src/reporting/run-report.ts";
import { buildCodeIntelligence } from "../src/intelligence/index-manager.ts";
import { Forge } from "../src/forge/forge.ts";
import { createForgeRetrieval, describeForgeRetrieval } from "../src/forge/retrieval-wiring.ts";
import { writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const sh = promisify(execFile);
const baseCommit = (await sh("git", ["rev-parse", "HEAD"])).stdout.trim();

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const logPath = "runs/smoke-" + stamp + ".jsonl";
const runLog = new RunLog(logPath, "smoke-" + stamp);
const broker = SafetyBroker.fromEnv(process.env, {
  // Every settlement (reserved vs actual, including overages) is durable evidence.
  onSettle: async (r) => {
    await runLog.append(r.overage ? "route.usage_overage" : "route.settled", r as unknown as Record<string, unknown>);
  },
});
const started = new Date().toISOString();
await runLog.append("smoke.start", { summary: "supervised live smoke, native Omega evolution, no Tirion", model: process.env.OMEGA_MODEL });
let outcome = "unknown";
try {
  const routes = loadRoutes();
  // Goal + symbol context must reach the roles; without intelligence and
  // repoRoot the mission context was empty and every role declined
  // (proven live 2026-12-22). The goal itself is prepended by
  // runEvolutionMission; intelligence adds bounded symbol slices.
  const intelligence = await buildCodeIntelligence(process.cwd());
  // Morningstar CIE: persistent codebase index plus the brokered NVIDIA
  // retrieval wiring (optional; honest lexical-only status when keys are
  // absent). Embedding every chunk costs one broker reservation per chunk,
  // so indexing embeds only on explicit opt-in (NIGHT_SHIFT_FORGE_EMBED=1).
  const retrieval = createForgeRetrieval({ broker });
  await runLog.append("forge.retrieval", { summary: describeForgeRetrieval(retrieval.status), embeddings: retrieval.status.embeddings, rerank: retrieval.status.rerank });
  const forge = Forge.open(process.cwd(), { ...retrieval.forgeOptions });
  const embedOnIndex = process.env.NIGHT_SHIFT_FORGE_EMBED === "1";
  const index = await forge.index({ commit: baseCommit, embed: embedOnIndex ? undefined : false });
  await runLog.append("smoke.forge", { summary: `forge index generation ${index.generation}`, commit: index.commit, files: index.files, symbols: index.symbols, chunks: index.chunks, languages: Object.keys(index.atlas.languages).length, embeddedModel: index.embeddedModel, embeddedChunks: forge.store.stats()?.embeddedChunks ?? 0 });
  const evolution = createBrokeredEvolution({
    broker,
    provider: createGatewayProvider(),
    cwd: process.cwd(),
    routes,
    onDispatch: async (d) => { await runLog.append(d.outcome === "attempt" ? "route.dispatch" : `route.dispatch_${d.outcome}`, d as unknown as Record<string, unknown>); },
  });
  const result = await runEvolutionMission({
    mission: { kind: "evolution", goal: "Improve run-log evidence quality in src/evidence/run-log.ts and src/reporting/run-report.ts without changing public APIs", baseCommit },
    memory: { recall: async () => [] },
    plan: async () => [],
    evaluate: async () => ({ gates: [{ name: "tests", state: "unknown" }, { name: "sonar", state: "unknown" }, { name: "review", state: "unknown" }], changedPaths: [], scores: { maintainability: 0, simplicity: 0, impact: 0 } }),
    maxCandidates: 4,
    intelligence,
    forge,
    repoRoot: process.cwd(),
    checkpointDir: process.env.NIGHT_SHIFT_CHECKPOINT_DIR,
    runLog,
    native: evolution,
    settle: () => broker.drain(30_000),
  });
  outcome = result.tournament.status;
  await runLog.append("forge.retrieval.usage", { ...retrieval.counters() });
  forge.close();
  await runLog.append("smoke.complete", { summary: "tournament " + outcome + ", winner " + String(result.tournament.winnerId), proposals: result.evolution?.proposals.length, critiques: result.evolution?.critiques.length });
} catch (error) {
  outcome = "failed";
  await runLog.append("smoke.failed", { summary: String(error).slice(0, 500) });
}
const status = broker.status();
await runLog.append("smoke.broker", { summary: JSON.stringify(status).slice(0, 500) });
const verification = await verifyRunLog(logPath);
const report = await morningReportFromRunLog(logPath, { budgetTokensUsed: status.committedTokens ?? 0, budgetUsdUsed: status.committedUsd ?? 0 });
await writeFile("runs/smoke-" + stamp + "-report.md", report);
console.log(JSON.stringify({ started, ended: new Date().toISOString(), outcome, logPath, verification, broker: status }, null, 2));
