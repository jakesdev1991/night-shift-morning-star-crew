import { readRunLog, type RunEvent } from "../evidence/run-log.ts";
import { morningReport, type MorningReportInput, type GateVerdict } from "./morning-report.ts";

export interface RunReportOptions {
  budgetTokensUsed: number;
  budgetUsdUsed: number;
  gateVerdicts?: GateVerdict[];
}

const asString = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v));

/** Summarize an append-only run log into the honest morning report. Unknowns stay visible as failures. */
export async function morningReportFromRunLog(logPath: string, options: RunReportOptions): Promise<string> {
  const events = await readRunLog(logPath);
  const completed: string[] = [];
  const failed: string[] = [];
  for (const e of events) {
    const label = `${e.type}${e.data && Object.keys(e.data).length ? `: ${asString(e.data.summary ?? e.data.detail ?? e.data.message ?? "")}` : ""}`.trim();
    if (/fail|error|blocked|abort/i.test(e.type)) failed.push(label);
    else if (/done|complete|pass|merged|finished/i.test(e.type)) completed.push(label);
  }
  if (events.length === 0) failed.push("run log empty: nothing was recorded");
  const input: MorningReportInput = {
    runStartedAt: events[0]?.at ?? "unknown",
    runEndedAt: events[events.length - 1]?.at ?? "unknown",
    completed,
    failed,
    budgetTokensUsed: options.budgetTokensUsed,
    budgetUsdUsed: options.budgetUsdUsed,
    gateVerdicts: options.gateVerdicts,
  };
  return morningReport(input);
}

export type { RunEvent };
