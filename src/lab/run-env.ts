import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { litellmEnvIssues } from "../routing/litellm.ts";

/**
 * Load the run env file (default ~/ns6.env, override NIGHT_SHIFT_ENV_FILE)
 * into process.env without overwriting already-set values, then fail closed
 * if required keys are still missing. Extension cycles 7-9 on 2026-12-23
 * died instantly because a watcher relaunch omitted this file; a relaunch
 * must never start a cycle that cannot call the provider. Values are never
 * printed or returned.
 */
export function loadRunEnvFile(env: NodeJS.ProcessEnv = process.env): string | null {
  const candidates = env.NIGHT_SHIFT_ENV_FILE ? [env.NIGHT_SHIFT_ENV_FILE] : [join(homedir(), "ns6.env"), join(homedir(), ".hermes", "cache", "scratch", "ns6.env")];
  const path = candidates.find((candidate) => existsSync(candidate));
  if (!path) return null;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!m) continue;
    const [, key, raw] = m;
    if (env[key] === undefined) env[key] = raw.trim().replace(/^["']|["']$/g, "");
  }
  return path;
}

/**
 * Runner preflight: the LiteLLM proxy is the only dispatch path, so a cycle
 * refuses to start unless LITELLM_BASE_URL and LITELLM_API_KEY are set and
 * the proxy config exists and lints clean (no proxy retries/fallbacks).
 * Provider keys belong to the proxy process, not this one.
 */
export function requireRunEnv(env: NodeJS.ProcessEnv = process.env): void {
  loadRunEnvFile(env);
  const issues = litellmEnvIssues(env);
  if (issues.length > 0) {
    throw new Error(`run env incomplete, refusing to start cycle: ${issues.join("; ")} (load ~/ns6.env or set NIGHT_SHIFT_ENV_FILE; values are never printed)`);
  }
}
