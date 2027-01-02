/**
 * Operator preflight — one command that tells you whether this workspace is
 * actually ready to run an autonomous mission, and what to fix if not.
 *
 * Checks are explicitly separated: offline capability (codebase brain,
 * evidence, safety) does not require provider keys, while live dispatch does.
 */
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { bwrapAvailable } from "../execution/sandbox.ts";
import { litellmEnvIssues } from "../routing/litellm.ts";
import { verifyRunLog } from "../evidence/run-log.ts";
import { DEFAULT_LITELLM_CONFIG_PATH } from "../routing/litellm.ts";
import type { Workspace } from "./workspace.ts";

export type CheckStatus = "pass" | "warn" | "fail";

export interface DoctorCheck {
  id: string;
  title: string;
  status: CheckStatus;
  detail: string;
  /** Actionable operator fix, never credentials or secret values. */
  fix?: string;
  /** True when this check only affects live model dispatch. */
  liveOnly?: boolean;
}

export interface DoctorReport {
  ok: boolean;
  readyForLive: boolean;
  pass: number;
  warn: number;
  fail: number;
  checks: DoctorCheck[];
  generatedAt: string;
}

function git(args: string[], cwd: string): string | null {
  try {
    return execFileSync("git", args, { cwd, stdio: "pipe", encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

export async function runDoctor(workspace: Workspace): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const push = (check: DoctorCheck) => checks.push(check);

  const nodeMajor = Number(process.versions.node.split(".")[0]);
  const nodeMinor = Number(process.versions.node.split(".")[1] ?? 0);
  const nodeOk = nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 18);
  push({
    id: "runtime",
    title: "Node.js runtime",
    status: nodeOk ? "pass" : "fail",
    detail: `Node ${process.version} (requires >=22.18)`,
    fix: nodeOk ? undefined : "Install Node.js 22.18 or later",
  });

  const head = git(["rev-parse", "HEAD"], workspace.paths.root);
  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"], workspace.paths.root);
  push({
    id: "git",
    title: "Git worktree",
    status: head ? "pass" : "warn",
    detail: head ? `HEAD ${head.slice(0, 12)} on ${branch ?? "detached"}` : "not a git repository",
    fix: head ? undefined : "Run from inside a git repository for commit-bound evidence",
  });

  const configExists = existsSync(workspace.paths.config);
  let configDetail = "no .nightshift/config.json (using built-in safe defaults)";
  let configStatus: CheckStatus = "warn";
  try {
    const cfg = workspace.config();
    configDetail = `config v${cfg.version} · budget ${cfg.safety.maxTokens} tokens / $${cfg.safety.maxUsd} · ${cfg.safety.maxRpm} RPM · proposer≠certifier`;
    configStatus = configExists ? "pass" : "warn";
  } catch (error) {
    configStatus = "fail";
    configDetail = error instanceof Error ? error.message : String(error);
  }
  push({
    id: "config",
    title: "Operator configuration",
    status: configStatus,
    detail: configDetail,
    fix: configStatus === "pass" ? undefined : "Run `nightshift init` (or fix .nightshift/config.json)",
  });

  const sandbox = bwrapAvailable();
  const allowUnsandboxed = workspace.env.NIGHT_SHIFT_ALLOW_UNSANDBOXED === "1";
  push({
    id: "sandbox",
    title: "Candidate sandbox (bubblewrap)",
    status: sandbox ? "pass" : allowUnsandboxed ? "warn" : "fail",
    detail: sandbox
      ? "bubblewrap available (read-only root, isolated PID/net)"
      : allowUnsandboxed
        ? "bubblewrap missing; unsandboxed supervised opt-out is active"
        : "bubblewrap missing; candidate execution fails closed",
    fix: sandbox ? undefined : "Install bubblewrap (bwrap), or set NIGHT_SHIFT_BWRAP_PATH to an absolute binary; supervised opt-out: NIGHT_SHIFT_ALLOW_UNSANDBOXED=1",
  });

  const litellmIssues = litellmEnvIssues(workspace.env);
  push({
    id: "router",
    title: "LiteLLM dispatch route",
    status: litellmIssues.length === 0 ? "pass" : "warn",
    detail: litellmIssues.length === 0
      ? "proxy base URL, key and config lint clean (values never printed)"
      : `${litellmIssues.length} issue(s): ${litellmIssues[0]}`,
    fix: litellmIssues.length === 0
      ? undefined
      : `Set LITELLM_BASE_URL, LITELLM_API_KEY and a lint-clean config at ${workspace.env.LITELLM_CONFIG_PATH ?? DEFAULT_LITELLM_CONFIG_PATH}`,
    liveOnly: true,
  });

  try {
    const broker = workspace.broker();
    const status = broker.status();
    push({
      id: "broker",
      title: "Safety broker & kill switch",
      status: status.killEngaged ? "warn" : status.exhausted ? "warn" : "pass",
      detail: status.killEngaged
        ? "KILL SWITCH ENGAGED — all model calls blocked"
        : status.exhausted
          ? "budget exhausted — no further model calls"
          : `${status.committedTokens} tokens committed, ${status.openReservations} open reservations, ${status.committedUsd.toFixed(4)} USD accounted`,
      fix: status.killEngaged ? "Run `nightshift unkill` to resume" : status.exhausted ? "Raise the budget in config or start a new budget period" : undefined,
    });
  } catch (error) {
    push({
      id: "broker",
      title: "Safety broker & kill switch",
      status: "fail",
      detail: error instanceof Error ? error.message : String(error),
      fix: "Inspect or remove the corrupt broker state file; never reset a live budget silently",
    });
  }

  const logVerification = await verifyRunLog(workspace.paths.runLog);
  const logExists = existsSync(workspace.paths.runLog);
  push({
    id: "evidence",
    title: "Hash-chained run log",
    status: !logExists ? "warn" : logVerification.valid ? "pass" : "fail",
    detail: !logExists
      ? "no events recorded yet — chain starts on the first mission"
      : logVerification.valid
        ? `${logVerification.events} event(s), chain VALID`
        : `chain INVALID: ${logVerification.errors.join("; ")}`,
    fix: !logExists || logVerification.valid ? undefined : "Investigate tampering or truncation; do not continue appending to a broken chain",
  });

  let forgeDetail = "index empty — run `nightshift index`";
  let forgeStatus: CheckStatus = "warn";
  try {
    const forge = workspace.forge();
    const stats = forge.store.stats();
    forge.close();
    if (stats) {
      forgeDetail = `generation ${stats.generation} · commit ${stats.commit.slice(0, 12)} · ${stats.files} files / ${stats.symbols} symbols / ${stats.chunks} chunks`;
      forgeStatus = head && stats.commit !== head && stats.commit !== "worktree" ? "warn" : "pass";
      if (forgeStatus === "warn") forgeDetail += " (stale versus HEAD)";
    }
  } catch (error) {
    forgeStatus = "fail";
    forgeDetail = error instanceof Error ? error.message : String(error);
  }
  push({
    id: "forge",
    title: "Forge codebase index",
    status: forgeStatus,
    detail: forgeDetail,
    fix: forgeStatus === "pass" ? undefined : "Run `nightshift index`",
  });

  let knowledgeDetail = "knowledge store empty";
  try {
    const knowledge = workspace.knowledge();
    const stats = knowledge.stats();
    knowledge.close();
    knowledgeDetail = `${stats.current} current fact(s), ${stats.superseded} superseded`;
  } catch (error) {
    knowledgeDetail = error instanceof Error ? error.message : String(error);
  }
  push({
    id: "knowledge",
    title: "Project knowledge",
    status: "pass",
    detail: knowledgeDetail,
  });

  const fail = checks.filter((c) => c.status === "fail").length;
  const warn = checks.filter((c) => c.status === "warn").length;
  const pass = checks.filter((c) => c.status === "pass").length;
  const liveFail = checks.filter((c) => c.status === "fail" && !c.liveOnly).length;
  return {
    ok: fail === 0,
    readyForLive: liveFail === 0 && litellmIssues.length === 0 && sandbox,
    pass, warn, fail,
    checks,
    generatedAt: new Date().toISOString(),
  };
}

export function formatDoctorReport(report: DoctorReport): string {
  const mark: Record<CheckStatus, string> = { pass: "PASS", warn: "WARN", fail: "FAIL" };
  const lines = [
    `Night Shift doctor — ${report.generatedAt}`,
    `Offline readiness: ${report.ok ? "READY" : "BLOCKED"} | Live dispatch: ${report.readyForLive ? "READY" : "NOT READY"}`,
    "",
    ...report.checks.flatMap((check) => [
      `[${mark[check.status]}] ${check.title}${check.liveOnly ? " (live)" : ""}`,
      `        ${check.detail}`,
      ...(check.fix ? [`        fix: ${check.fix}`] : []),
    ]),
  ];
  return lines.join("\n");
}
