/**
 * Night Shift workspace — one durable, predictable home for every artifact.
 *
 * All operational state lives under `<repo>/.nightshift/` (or the explicit
 * `NIGHT_SHIFT_HOME` override): config, broker state, kill switch,
 * hash-chained run log, mission ledger, project knowledge, Forge index,
 * reports and evidence capsules. Opening a workspace never creates files;
 * `ensure()` is the explicit initialization step.
 */
import { existsSync, mkdirSync, writeFileSync, readFileSync, appendFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { SafetyBroker, type BrokerConfig } from "../safety/broker.ts";
import { RunLog } from "../evidence/run-log.ts";
import { MissionDirector } from "../mission/director.ts";
import { ProjectKnowledge } from "../forge/knowledge.ts";
import { Forge } from "../forge/forge.ts";
import { engageKillSwitch, disengageKillSwitch, killSwitchEngaged } from "../safety/kill-switch.ts";
import { CONFIG_FILENAME, loadConfig, writeConfig, type NightShiftConfig } from "./config.ts";

export const DEFAULT_WORKSPACE_DIR = ".nightshift";

export interface WorkspacePaths {
  root: string;
  dir: string;
  config: string;
  brokerState: string;
  killSwitch: string;
  runLog: string;
  missionDb: string;
  knowledgeDb: string;
  forgeDb: string;
  reportsDir: string;
  capsulesDir: string;
}

export class Workspace {
  readonly paths: WorkspacePaths;
  readonly env: NodeJS.ProcessEnv;

  constructor(root: string, env: NodeJS.ProcessEnv = process.env, homeOverride?: string) {
    const resolvedRoot = resolve(root);
    const dir = homeOverride
      ? (isAbsolute(homeOverride) ? homeOverride : resolve(resolvedRoot, homeOverride))
      : env.NIGHT_SHIFT_HOME
        ? (isAbsolute(env.NIGHT_SHIFT_HOME) ? env.NIGHT_SHIFT_HOME : resolve(resolvedRoot, env.NIGHT_SHIFT_HOME))
        : join(resolvedRoot, DEFAULT_WORKSPACE_DIR);
    this.env = env;
    this.paths = {
      root: resolvedRoot,
      dir,
      config: join(dir, CONFIG_FILENAME),
      brokerState: join(dir, "broker-state.json"),
      killSwitch: join(dir, "kill-switch"),
      runLog: join(dir, "run-log.jsonl"),
      missionDb: join(dir, "missions.db"),
      knowledgeDb: join(dir, "knowledge.db"),
      forgeDb: join(dir, "forge.db"),
      reportsDir: join(dir, "reports"),
      capsulesDir: join(dir, "capsules"),
    };
  }

  static open(root: string = process.cwd(), env: NodeJS.ProcessEnv = process.env, homeOverride?: string): Workspace {
    return new Workspace(root, env, homeOverride);
  }

  /** Initialize the workspace directory, config, gitignore entry and durable ledgers. */
  init(options: { force?: boolean; config?: Partial<NightShiftConfig> } = {}): {
    created: boolean;
    paths: WorkspacePaths;
    config: NightShiftConfig;
    gitignoreUpdated: boolean;
  } {
    const existed = existsSync(this.paths.config);
    if (existed && !options.force) {
      return { created: false, paths: this.paths, config: this.config(), gitignoreUpdated: this.ensureGitignore() };
    }
    mkdirSync(this.paths.dir, { recursive: true });
    mkdirSync(this.paths.reportsDir, { recursive: true });
    mkdirSync(this.paths.capsulesDir, { recursive: true });
    const base = existed ? this.config() : undefined;
    const defaults = base ?? loadConfig(this.paths.config);
    const config = writeConfig(this.paths.config, {
      ...defaults,
      ...options.config,
      project: { ...defaults.project, ...options.config?.project },
      safety: { ...defaults.safety, ...options.config?.safety },
      mission: { ...defaults.mission, ...options.config?.mission },
      forge: { ...defaults.forge, ...options.config?.forge },
    });
    // Initialize SQLite ledgers so subsequent read-only commands see clean schemas.
    this.director().close();
    this.knowledge().close();
    this.forge().close();
    return { created: !existed, paths: this.paths, config, gitignoreUpdated: this.ensureGitignore() };
  }

  /** Keep operational state out of git without staging any user files. */
  ensureGitignore(): boolean {
    const gitignore = join(this.paths.root, ".gitignore");
    const rel = this.paths.dir === join(this.paths.root, DEFAULT_WORKSPACE_DIR)
      ? `${DEFAULT_WORKSPACE_DIR}/`
      : this.paths.dir.slice(this.paths.root.length + 1).replace(/\\/g, "/") + "/";
    let existing = "";
    try {
      existing = readFileSync(gitignore, "utf8");
    } catch {
      // No .gitignore yet; create one with just the workspace entry.
    }
    if (existing.split(/\r?\n/).some((line) => line.trim() === rel || line.trim() === `.${rel}`)) return false;
    const prefix = existing.length && !existing.endsWith("\n") ? "\n" : "";
    appendFileSync(gitignore, `${prefix}${rel}\n`, "utf8");
    return true;
  }

  config(): NightShiftConfig {
    return loadConfig(this.paths.config);
  }

  /** Effective broker limits after environment overrides (values only, never keys). */
  limits(): { maxTokens: number; maxUsd: number; maxRpm: number } {
    const safety = this.config().safety;
    const num = (raw: string | undefined, fallback: number): number => {
      if (raw === undefined) return fallback;
      const n = Number(raw);
      return Number.isFinite(n) && n > 0 ? n : fallback;
    };
    return {
      maxTokens: num(this.env.NIGHT_SHIFT_BUDGET_TOKENS, safety.maxTokens),
      maxUsd: num(this.env.NIGHT_SHIFT_BUDGET_USD, safety.maxUsd),
      maxRpm: num(this.env.NIGHT_SHIFT_MAX_RPM, safety.maxRpm),
    };
  }

  /** Broker configured from the operator config, with env overrides taking precedence. */
  broker(options: Partial<BrokerConfig> = {}): SafetyBroker {
    const config = this.config();
    const env = this.env;
    const num = (raw: string | undefined, fallback: number): number => {
      if (raw === undefined) return fallback;
      const n = Number(raw);
      return Number.isFinite(n) && n > 0 ? n : fallback;
    };
    return new SafetyBroker({
      maxTokens: num(env.NIGHT_SHIFT_BUDGET_TOKENS, config.safety.maxTokens),
      maxUsd: num(env.NIGHT_SHIFT_BUDGET_USD, config.safety.maxUsd),
      maxRpm: num(env.NIGHT_SHIFT_MAX_RPM, config.safety.maxRpm),
      reservationTtlMs: num(env.NIGHT_SHIFT_RESERVATION_TTL_MS, config.safety.reservationTtlMs),
      perAgentMaxTokens: env.NIGHT_SHIFT_PER_AGENT_TOKENS
        ? num(env.NIGHT_SHIFT_PER_AGENT_TOKENS, config.safety.perAgentMaxTokens ?? 1)
        : config.safety.perAgentMaxTokens,
      perAgentMaxUsd: env.NIGHT_SHIFT_PER_AGENT_USD
        ? num(env.NIGHT_SHIFT_PER_AGENT_USD, config.safety.perAgentMaxUsd ?? 1)
        : config.safety.perAgentMaxUsd,
      stateFile: env.NIGHT_SHIFT_STATE_FILE ?? this.paths.brokerState,
      killSwitchFile: this.paths.killSwitch,
      // Also honor the legacy broker CLI kill switch path so either control
      // surface stops both operator and legacy broker lanes.
      preflight: async () => !killSwitchEngaged(env, "runs/kill-switch"),
      ...options,
    });
  }

  runLog(runId = `nightshift-${new Date().toISOString().replace(/[:.]/g, "-")}`): RunLog {
    return new RunLog(this.paths.runLog, runId);
  }

  director(): MissionDirector {
    return new MissionDirector(this.paths.missionDb);
  }

  knowledge(): ProjectKnowledge {
    return new ProjectKnowledge(this.paths.knowledgeDb);
  }

  forge(): Forge {
    return Forge.open(this.paths.root, { dbPath: this.paths.forgeDb });
  }

  killSwitchEngaged(): boolean {
    return killSwitchEngaged(this.env, this.paths.killSwitch)
      || killSwitchEngaged(this.env, "runs/kill-switch");
  }

  engageKillSwitch(reason = "operator"): string {
    return engageKillSwitch(reason, this.env, this.paths.killSwitch);
  }

  disengageKillSwitch(): void {
    disengageKillSwitch(this.env, this.paths.killSwitch);
  }

  /** Write an honest Markdown report into the workspace reports directory. */
  saveReport(name: string, content: string): string {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw new Error("report name must be a safe identifier");
    mkdirSync(this.paths.reportsDir, { recursive: true });
    const file = join(this.paths.reportsDir, `${name}.md`);
    writeFileSync(file, content, "utf8");
    return file;
  }
}
