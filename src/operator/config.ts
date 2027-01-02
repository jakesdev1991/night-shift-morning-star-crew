/**
 * Night Shift operator configuration.
 *
 * One small, explicit JSON file (`.nightshift/config.json`) describes the
 * operator's safety envelope and crew identities. It never holds credentials:
 * keys stay in environment variables. Invalid or unknown-version configs fail
 * closed instead of silently falling back to permissive defaults.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const CONFIG_VERSION = 1 as const;
export const CONFIG_FILENAME = "config.json";

export interface NightShiftConfig {
  version: typeof CONFIG_VERSION;
  project: {
    name: string;
    /** What the crew is ultimately trying to achieve in this repository. */
    goal: string;
  };
  safety: {
    maxTokens: number;
    maxUsd: number;
    maxRpm: number;
    reservationTtlMs: number;
    perAgentMaxTokens?: number;
    perAgentMaxUsd?: number;
    /** Explicit supervised opt-out for candidate execution without bwrap. */
    allowUnsandboxed: boolean;
  };
  mission: {
    /** Identity that produces candidate patches. Must differ from certifier. */
    proposer: string;
    /** Independent identity that records gate verification. */
    certifier: string;
    maxCycles: number;
  };
  forge: {
    /** Lexical-only by default; opt into hosted embeddings explicitly. */
    embeddings: "off" | "nvidia";
  };
}

export function defaultConfig(root: string): NightShiftConfig {
  return {
    version: CONFIG_VERSION,
    project: {
      name: root.split(/[\\/]/).filter(Boolean).at(-1) ?? "project",
      goal: "Improve this repository while keeping tests and quality gates green",
    },
    safety: {
      maxTokens: 200_000,
      maxUsd: 5,
      maxRpm: 40,
      reservationTtlMs: 10 * 60_000,
      allowUnsandboxed: false,
    },
    mission: {
      proposer: "omega-proposer",
      certifier: "sonar-certifier",
      maxCycles: 10,
    },
    forge: {
      embeddings: "off",
    },
  };
}

function positiveNumber(value: unknown, label: string, max?: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`config: ${label} must be a positive finite number`);
  }
  if (max !== undefined && value > max) throw new Error(`config: ${label} exceeds upper bound ${max}`);
  return value;
}

function nonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`config: ${label} must be a non-empty string`);
  return value.trim();
}

/** Validate untrusted config data. Never mutates the input. */
export function validateConfig(raw: unknown): NightShiftConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("config: expected a JSON object");
  const obj = raw as Record<string, unknown>;
  if (obj.version !== CONFIG_VERSION) {
    throw new Error(`config: unsupported version ${JSON.stringify(obj.version)}; expected ${CONFIG_VERSION}`);
  }
  const project = obj.project as Record<string, unknown> | undefined;
  const safety = obj.safety as Record<string, unknown> | undefined;
  const mission = obj.mission as Record<string, unknown> | undefined;
  const forge = obj.forge as Record<string, unknown> | undefined;
  if (!project || typeof project !== "object") throw new Error("config: project section is required");
  if (!safety || typeof safety !== "object") throw new Error("config: safety section is required");
  if (!mission || typeof mission !== "object") throw new Error("config: mission section is required");
  if (!forge || typeof forge !== "object") throw new Error("config: forge section is required");

  const maxCycles = positiveNumber(mission.maxCycles, "mission.maxCycles", 1000);
  if (!Number.isInteger(maxCycles)) throw new Error("config: mission.maxCycles must be an integer");
  const proposer = nonEmptyString(mission.proposer, "mission.proposer");
  const certifier = nonEmptyString(mission.certifier, "mission.certifier");
  if (proposer === certifier) {
    throw new Error("config: mission.proposer and mission.certifier must be distinct (no self-certification)");
  }
  if (forge.embeddings !== "off" && forge.embeddings !== "nvidia") {
    throw new Error("config: forge.embeddings must be \"off\" or \"nvidia\"");
  }
  if (typeof safety.allowUnsandboxed !== "boolean") {
    throw new Error("config: safety.allowUnsandboxed must be a boolean");
  }
  const perAgentMaxTokens = safety.perAgentMaxTokens === undefined
    ? undefined
    : positiveNumber(safety.perAgentMaxTokens, "safety.perAgentMaxTokens");
  const perAgentMaxUsd = safety.perAgentMaxUsd === undefined
    ? undefined
    : positiveNumber(safety.perAgentMaxUsd, "safety.perAgentMaxUsd");

  return {
    version: CONFIG_VERSION,
    project: {
      name: nonEmptyString(project.name, "project.name"),
      goal: nonEmptyString(project.goal, "project.goal"),
    },
    safety: {
      maxTokens: positiveNumber(safety.maxTokens, "safety.maxTokens"),
      maxUsd: positiveNumber(safety.maxUsd, "safety.maxUsd"),
      maxRpm: positiveNumber(safety.maxRpm, "safety.maxRpm"),
      reservationTtlMs: positiveNumber(safety.reservationTtlMs, "safety.reservationTtlMs"),
      perAgentMaxTokens,
      perAgentMaxUsd,
      allowUnsandboxed: safety.allowUnsandboxed,
    },
    mission: { proposer, certifier, maxCycles },
    forge: { embeddings: forge.embeddings },
  };
}

export function loadConfig(path: string): NightShiftConfig {
  if (!existsSync(path)) return defaultConfig(dirname(dirname(path)));
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`config: ${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  return validateConfig(parsed);
}

export function writeConfig(path: string, config: NightShiftConfig): NightShiftConfig {
  const validated = validateConfig(config);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(validated, null, 2)}\n`, "utf8");
  return validated;
}
