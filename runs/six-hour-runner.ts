import { SafetyBroker } from "../src/safety/broker.ts";
import { createGatewayProvider } from "../src/crew/omega.ts";
import { createBrokeredEvolution } from "../src/lab/brokered-evolution.ts";
import { runEvolutionMission } from "../src/lab/mission.ts";
import { RunLog, verifyRunLog } from "../src/evidence/run-log.ts";
import { morningReportFromRunLog } from "../src/reporting/run-report.ts";
import { writeFile } from "node:fs/promises";

const hours = Number(process.env.NIGHT_SHIFT_RUN_HOURS ?? 6);
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const logPath = "runs/six-hour-" + stamp + ".jsonl";
const broker = SafetyBroker.fromEnv();
const runLog = new RunLog(logPath, "six-hour-" + stamp);
const deadline = Date.now() + hours * 3600_000;
await runLog.append("run.start", { summary: "unattended run, Omega evolution only, no Tirion", hours, model: process.env.OMEGA_MODEL, baseCommit: "8c29100" });
let cycle = 0;
while (Date.now() < deadline) {
  cycle += 1;
  await runLog.append("cycle.start", { summary: "cycle " + cycle, cycle });
  try {
    const evolution = createBrokeredEvolution({ broker, provider: createGatewayProvider(), cwd: process.cwd() });
    const result = await runEvolutionMission({
      mission: { kind: "evolution", goal: "Improve evidence quality and reliability in src/evidence, src/reporting, and src/safety without changing public APIs (cycle " + cycle + ")", baseCommit: "8c29100" },
      memory: { recall: async () => [] },
      plan: async () => [],
      evaluate: async () => ({ gates: [{ name: "tests", state: "unknown" as const }, { name: "sonar", state: "unknown" as const }, { name: "review", state: "unknown" as const }], changedPaths: [], scores: { maintainability: 0, simplicity: 0, impact: 0 } }),
      maxCandidates: 4,
      runLog,
      native: evolution,
    });
    await runLog.append("cycle.complete", { summary: "cycle " + cycle + " tournament " + result.tournament.status, cycle, broker: broker.status() });
  } catch (error) {
    await runLog.append("cycle.failed", { summary: "cycle " + cycle + ": " + String(error).slice(0, 400), cycle, broker: broker.status() });
  }
  const remain = deadline - Date.now();
  if (remain > 0) await new Promise((r) => setTimeout(r, Math.min(remain, 15 * 60_000)));
}
const status = broker.status();
await runLog.append("run.complete", { summary: "run finished, cycles " + cycle, cycles: cycle, broker: status });
const verification = await verifyRunLog(logPath);
const report = await morningReportFromRunLog(logPath, { budgetTokensUsed: status.committedTokens, budgetUsdUsed: status.committedUsd });
await writeFile("runs/six-hour-" + stamp + "-report.md", report);
console.log(JSON.stringify({ logPath, verification, broker: status, cycles: cycle }, null, 2));
