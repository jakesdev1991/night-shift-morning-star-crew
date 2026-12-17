import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Persistent kill switch.
 *
 * Engaged when EITHER the env var is `1` OR the kill file exists. The file
 * is checked on every broker call with no caching, so engaging it blocks
 * new work immediately — even for a broker instance that is already
 * running — and it survives a restart until explicitly disengaged.
 */

export function killSwitchPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.NIGHT_SHIFT_KILL_SWITCH_FILE ?? "runs/kill-switch";
}

export function killSwitchEngaged(
  env: NodeJS.ProcessEnv = process.env,
  filePath?: string,
): boolean {
  if (env.NIGHT_SHIFT_KILL_SWITCH === "1") return true;
  return existsSync(filePath ?? killSwitchPath(env));
}

export function engageKillSwitch(
  reason = "manual stop",
  env: NodeJS.ProcessEnv = process.env,
  filePath?: string,
): string {
  const path = filePath ?? killSwitchPath(env);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({ engagedAt: new Date().toISOString(), reason }, null, 2),
    "utf8",
  );
  return path;
}

export function disengageKillSwitch(
  env: NodeJS.ProcessEnv = process.env,
  filePath?: string,
): void {
  rmSync(filePath ?? killSwitchPath(env), { force: true });
}
