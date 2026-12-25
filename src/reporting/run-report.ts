import { readRunLog, verifyRunLog, type RunEvent } from "../evidence/run-log.ts";
import { morningReport, type MorningReportInput, type GateVerdict } from "./morning-report.ts";

export interface RunReportOptions {
  budgetTokensUsed: number;
  budgetUsdUsed: number;
  gateVerdicts?: GateVerdict[];
}

const asString = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v));

const isSuccess = (t: string): boolean =>
  /^evolution\.(proposal|critique|variant)$/.test(t) ||
  t === "evolution.proposal_retry_succeeded" ||
  t === "evolution.proposal_declined" ||
  /^(step\.done|cycle\.complete|smoke\.complete|run\.complete|mission\.planned|mission\.tournament|mission\.settled)$/.test(t);

export const isFailure = (t: string): boolean =>
  /fail|error|blocked|abort/.test(t) || t === "evolution.critique_failed" || t === "evolution.proposal_failed";

/** Summarize an append-only run log into the honest morning report. Unknowns stay visible as failures. */
export async function morningReportFromRunLog(logPath: string, options: RunReportOptions): Promise<string> {
  // A malformed or unreadable log must still produce a report that fails
  // closed: the integrity check below marks it INVALID and no event-derived
  // success is ever shown.
  let events: RunEvent[] = [];
  let readError: string | undefined;
  try {
    events = await readRunLog(logPath);
  } catch (err) {
    events = [];
    readError = err instanceof Error ? err.message : String(err);
  }
  const completed: string[] = [];
  const failed: string[] = [];
  const notes: string[] = [];
  let retries = 0;
  for (const e of events) {
    const data = e.data ?? {};
    const detail = asString(data.summary ?? data.detail ?? data.message ?? data.error ?? "").trim();
    const label = detail ? `${e.type}: ${detail}` : e.type;
    if (e.type === "evolution.proposal_retry") { retries += 1; continue; }
    if (e.type === "mission.tournament") {
      const status = asString((data as Record<string, unknown>).status ?? "unknown");
      if (status === "selected") completed.push(`tournament: winner selected (${asString((data as Record<string, unknown>).winner ?? "?")})`);
      else failed.push(`tournament: no winner (status ${status})`);
      continue;
    }
    if (e.type === "evolution.proposal") { completed.push(`proposal ${asString(data.role ?? "?")} recorded (${asString(data.id ?? "?")})`); continue; }
    if (e.type === "evolution.proposal_declined") { completed.push(`proposal ${asString(data.role ?? "?")} declined: ${asString(data.reason ?? "no reason")}`); continue; }
    if (e.type === "evolution.critique") { completed.push(`critique by ${asString(data.critic ?? "?")} (${asString(data.verdict ?? "?")})`); continue; }
    if (e.type === "evolution.variant") { completed.push(`synthesis variant: ${asString(data.kind ?? "?")}`); continue; }
    if (e.type === "mission.settled") { notes.push(`broker drained at mission end: ${detail || JSON.stringify(data)}`); continue; }
    if (isFailure(e.type)) failed.push(label);
    else if (isSuccess(e.type)) completed.push(label);
  }
  if (retries) notes.push(`${retries} proposal retry${retries === 1 ? "" : "ies"} recorded`);
  if (readError) failed.push(`run log read failure: ${readError}`);
  const verification = await verifyRunLog(logPath);
  notes.push(`run log integrity: ${verification.valid ? "VALID" : `INVALID (${verification.errors.join("; ")})`}, ${verification.events} events`);
  if (!verification.valid) {
    // Never present events from a broken chain as completed work. Keep the
    // raw failure visible, but downgrade all event-derived successes.
    completed.length = 0;
    failed.unshift(`run log integrity failure: ${verification.errors.join("; ")}`);
  }
  if (events.length === 0 && verification.valid) failed.push("run log empty: nothing was recorded");
  const input: MorningReportInput = {
    runStartedAt: events[0]?.at ?? "unknown",
    runEndedAt: events[events.length - 1]?.at ?? "unknown",
    completed,
    failed,
    budgetTokensUsed: options.budgetTokensUsed,
    budgetUsdUsed: options.budgetUsdUsed,
    gateVerdicts: options.gateVerdicts,
    notes,
  };
  return morningReport(input);
}

export type { RunEvent };
