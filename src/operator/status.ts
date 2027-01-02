/**
 * Aggregated operator status — one read-only snapshot of the entire crew.
 *
 * Powers `nightshift status`, the live dashboard, and report generation so
 * every surface shows the same honest numbers (including integrity failures).
 */
import { existsSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { readRunLog, verifyRunLog, type RunEvent } from "../evidence/run-log.ts";
import { bwrapAvailable } from "../execution/sandbox.ts";
import { litellmEnvIssues } from "../routing/litellm.ts";
import type { BrokerStatus } from "../safety/broker.ts";
import type { MissionRecord, CycleRecord, DecisionRecord, PromotionRecord } from "../mission/director.ts";
import { brainSnapshot, type BrainSnapshot } from "./brain.ts";
import { runDoctor, type DoctorReport } from "./doctor.ts";
import type { Workspace } from "./workspace.ts";

export interface MissionSummary {
  record: MissionRecord;
  cycles: CycleRecord[];
  decisions: DecisionRecord[];
  promotions: PromotionRecord[];
}

export interface OperatorStatus {
  generatedAt: string;
  project: {
    name: string;
    root: string;
    head: string | null;
    branch: string | null;
    goal: string;
  };
  broker: BrokerStatus;
  limits: { maxTokens: number; maxUsd: number; maxRpm: number };
  safety: {
    killSwitchEngaged: boolean;
    sandbox: "bwrap" | "unsandboxed-opt-out" | "blocked";
    routerReady: boolean;
    routerIssues: string[];
  };
  brain: BrainSnapshot;
  missions: MissionSummary[];
  runLog: {
    path: string;
    valid: boolean;
    events: number;
    errors: string[];
    lastEventAt: string | null;
    eventTypes: Record<string, number>;
  };
  recentEvents: RunEvent[];
  doctor: Pick<DoctorReport, "ok" | "readyForLive" | "pass" | "warn" | "fail">;
  artifacts: {
    reports: string[];
    capsules: string[];
  };
}

function git(args: string[], cwd: string): string | null {
  try {
    return execFileSync("git", args, { cwd, stdio: "pipe", encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

function listNames(dir: string): string[] {
  try {
    return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".md") || f.endsWith(".json")).sort().slice(-20) : [];
  } catch {
    return [];
  }
}

export async function operatorStatus(workspace: Workspace, options: { includeDoctor?: boolean; recentEvents?: number } = {}): Promise<OperatorStatus> {
  const config = workspace.config();
  const broker = workspace.broker();
  const doctor = options.includeDoctor === false ? null : await runDoctor(workspace);
  const verification = await verifyRunLog(workspace.paths.runLog);
  const logExists = existsSync(workspace.paths.runLog);
  const logValid = logExists ? verification.valid : true;
  let events: RunEvent[] = [];
  if (verification.valid) {
    try {
      events = await readRunLog(workspace.paths.runLog);
    } catch {
      // verifyRunLog already validated readability; keep empty on a race.
    }
  }
  const eventTypes: Record<string, number> = {};
  for (const event of events) eventTypes[event.type] = (eventTypes[event.type] ?? 0) + 1;

  const director = workspace.director();
  let missions: MissionSummary[] = [];
  try {
    missions = director.missions().map((record) => ({
      record,
      cycles: director.cycles(record.id).slice(-20),
      decisions: director.decisions(record.id).slice(-20),
      promotions: director.promotions(record.id).slice(-20),
    }));
  } finally {
    director.close();
  }

  const routerIssues = litellmEnvIssues(workspace.env);
  const sandbox = bwrapAvailable()
    ? "bwrap"
    : workspace.env.NIGHT_SHIFT_ALLOW_UNSANDBOXED === "1"
      ? "unsandboxed-opt-out"
      : "blocked";

  return {
    generatedAt: new Date().toISOString(),
    project: {
      name: config.project.name,
      root: workspace.paths.root,
      head: git(["rev-parse", "HEAD"], workspace.paths.root),
      branch: git(["rev-parse", "--abbrev-ref", "HEAD"], workspace.paths.root),
      goal: config.project.goal,
    },
    broker: broker.status(),
    limits: workspace.limits(),
    safety: {
      killSwitchEngaged: workspace.killSwitchEngaged(),
      sandbox,
      routerReady: routerIssues.length === 0,
      routerIssues,
    },
    brain: brainSnapshot(workspace),
    missions,
    runLog: {
      path: workspace.paths.runLog,
      valid: logValid,
      events: verification.events,
      errors: logExists ? verification.errors : [],
      lastEventAt: events.at(-1)?.at ?? null,
      eventTypes,
    },
    recentEvents: events.slice(-(options.recentEvents ?? 40)).reverse(),
    doctor: doctor
      ? { ok: doctor.ok, readyForLive: doctor.readyForLive, pass: doctor.pass, warn: doctor.warn, fail: doctor.fail }
      : { ok: true, readyForLive: true, pass: 0, warn: 0, fail: 0 },
    artifacts: {
      reports: listNames(workspace.paths.reportsDir),
      capsules: listNames(workspace.paths.capsulesDir),
    },
  };
}
