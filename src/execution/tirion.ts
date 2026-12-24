import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { SafetyBroker } from "../safety/broker.ts";
import { NIM_MODEL_PRICING, pricingForModel, type ModelPricing } from "../crew/brokered-provider.ts";
import { startBrokeredProxy, type ProxyRequestRecord } from "./brokered-proxy.ts";

const execFileAsync = promisify(execFile);

/**
 * Live-provider per-call metering status. The loopback brokered proxy
 * (src/execution/brokered-proxy.ts) meters every Tirion provider request
 * through the SafetyBroker and is verified against a loopback
 * OpenAI-compatible upstream with the real tirion binary
 * (tests/tirion-metering.test.ts). It has NOT been demonstrated against the
 * live NVIDIA endpoint, so this stays false: no live per-call spend claim and
 * no unattended Tirion until that demonstration exists.
 */
export const TIRION_PER_CALL_METERING = false as const;
/** Tirion provider requests are routed through the loopback SafetyBroker proxy. */
export const TIRION_BROKERED_PROXY = true as const;

export const TIRION_BROKER_TOKEN_ENV = "NIGHT_SHIFT_TIRION_TOKEN";
/** Tirion's model is a LiteLLM alias; the proxy owns the upstream deployment. */
export const TIRION_DEFAULT_MODEL = "ns-reason-a";
/**
 * Tirion is a coding agent and belongs to the implement stage only, where
 * tool-using file edits are the capability being bought. Proposal, critique,
 * and synthesis are single JSON turns through the brokered LiteLLM lanes and
 * must never launch Tirion. Enforced by assertTirionStage at every entry.
 */
export type TirionStage = "implement";
export function assertTirionStage(stage: unknown): asserts stage is TirionStage {
  if (stage !== "implement") {
    throw new Error(
      `tirion is implement-stage only (coding-agent capability); refusing stage ${String(stage)} — ` +
      `proposal/critique/synthesis dispatch through the brokered LiteLLM lanes, never Tirion`,
    );
  }
}
/** Broker accounting rate for the default alias (Nemotron Super, see brokered-provider.ts). */
const TIRION_ALIAS_PRICING: Record<string, ModelPricing> = {
  "ns-reason-a": { inputUsdPerToken: 0.10e-6, outputUsdPerToken: 0.40e-6, reasoningUsdPerToken: 0.40e-6 },
  "ns-reason-b": { inputUsdPerToken: 0.10e-6, outputUsdPerToken: 0.40e-6, reasoningUsdPerToken: 0.40e-6 },
  "ns-reason-c": { inputUsdPerToken: 0.10e-6, outputUsdPerToken: 0.40e-6, reasoningUsdPerToken: 0.40e-6 },
  "ns-implement-fallback-a": { inputUsdPerToken: 0.025e-6, outputUsdPerToken: 0.10e-6, reasoningUsdPerToken: 0.10e-6 },
  "ns-implement-fallback-b": { inputUsdPerToken: 0.025e-6, outputUsdPerToken: 0.10e-6, reasoningUsdPerToken: 0.10e-6 },
};

export interface TirionResult {
  stdout: string;
  stderr: string;
  /**
   * "brokered-per-call" when the proxy observed and settled at least one
   * provider request through the broker; "no-provider-request" when the run
   * made none (or ran unbrokered in supervised manual mode).
   */
  metering: "brokered-per-call" | "no-provider-request";
  requests: ProxyRequestRecord[];
  committedTokens: number;
  committedUsd: number;
}

export interface TirionEstimate {
  tokens: number;
  usd: number;
}

/**
 * Provider keys that must never reach a Tirion subprocess directly.
 * The metered path gives the child only a per-launch bearer token that the
 * loopback proxy accepts; the real upstream key stays in this process.
 */
export const PROVIDER_ENV_KEYS = [
  "LITELLM_API_KEY",
  "NVIDIA_API_KEY",
  "NVIDIA_NIM_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
  "SONAR_TOKEN",
  "OMEGA_MODEL_API_KEY",
] as const;

const SENSITIVE_ENV_NAME = /(API[_-]?KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTHORIZATION)/i;

/** Copy of `env` with all provider keys and credential-looking values removed. */
export function scrubEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const key of Object.keys(out)) {
    if (PROVIDER_ENV_KEYS.includes(key as (typeof PROVIDER_ENV_KEYS)[number]) || SENSITIVE_ENV_NAME.test(key)) {
      delete out[key];
    }
  }
  return out;
}

/** Resolve the Tirion binary to an absolute path (never a bare PATH lookup). */
export function resolveTirionBinary(override?: string, env: NodeJS.ProcessEnv = process.env): string {
  const candidates = [
    override,
    env.NIGHT_SHIFT_TIRION_BIN,
    join(env.HOME ?? "", ".local", "bin", "tirion"),
    "/usr/local/bin/tirion",
    "/usr/bin/tirion",
  ].filter((p): p is string => typeof p === "string" && p.length > 0);
  for (const candidate of candidates) {
    if (isAbsolute(candidate) && existsSync(candidate)) return candidate;
  }
  throw new Error("tirion binary not found; install it or set NIGHT_SHIFT_TIRION_BIN to an absolute path");
}

/** Per-launch user settings: an OpenAI-compatible profile pointed at the loopback proxy. */
export function buildTirionSettings(proxyUrl: string, model: string): string {
  const quotedModel = JSON.stringify(model);
  const quotedUrl = JSON.stringify(proxyUrl);
  return [
    "schema_version = 1",
    "[roles]",
    'build = "brokered"',
    'utility = "brokered"',
    "",
    "[model_profiles.brokered]",
    'provider_profile = "night-shift-broker"',
    `base_model = ${quotedModel}`,
    "",
    "[provider_profiles.night-shift-broker]",
    'service = "openai_compatible"',
    `base_url = ${quotedUrl}`,
    `default_build_base_model = ${quotedModel}`,
    `default_utility_base_model = ${quotedModel}`,
    `authentication = { primary = { source = "environment", name = "${TIRION_BROKER_TOKEN_ENV}" } }`,
    "",
    "[update]",
    'channel = "release"',
    "",
  ].join("\n");
}

export interface MeteredTirionLaunch {
  broker: SafetyBroker;
  cwd: string;
  prompt: string;
  /** Must be "implement" — Tirion never serves proposal/critique/synthesis. */
  stage: TirionStage;
  /** LiteLLM alias pinned in the generated provider profile; defaults to ns-reason-a. */
  model?: string;
  /**
   * Upstream the loopback broker proxy forwards to. Defaults to the LiteLLM
   * proxy (LITELLM_BASE_URL + /v1). An explicit value must be that same proxy
   * or a loopback test upstream; direct provider URLs are refused.
   */
  upstreamBaseUrl?: string;
  /** Env var holding the upstream key (read by the proxy, never handed to the child). Defaults to LITELLM_API_KEY. */
  upstreamApiKeyEnv?: string;
  /** Hard per-request output-token cap. */
  maxOutputTokens?: number;
  agentId?: string;
  scope?: Record<string, string>;
  env?: NodeJS.ProcessEnv;
  tirionBin?: string;
  timeoutMs?: number;
  pricing?: ModelPricing;
  onRequest?: (record: ProxyRequestRecord) => void | Promise<void>;
  /** Optional command wrapper (e.g. bubblewrap). */
  wrap?: (bin: string, args: string[]) => { file: string; args: string[] };
  /** TIRION_HOME directory. Defaults to a fresh temp dir; sandboxed callers pass a path inside the worktree. */
  homeDir?: string;
  /** Extra CLI flags appended after the standard metered flags. */
  extraArgs?: string[];
}

/**
 * Resolve and guard Tirion's upstream: the LiteLLM proxy, full stop.
 * Tirion's requests flow child -> loopback SafetyBroker proxy -> LiteLLM
 * proxy -> deployment, metered at both hops. A direct provider URL (the old
 * NVIDIA default) is refused; the only other accepted value is a loopback
 * test upstream. Missing LITELLM_BASE_URL fails closed.
 */
export function resolveTirionUpstream(explicit: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  const normalize = (value: string): string => {
    const url = new URL(value);
    if (url.username || url.password) throw new Error("tirion upstream URL must not embed credentials");
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  };
  const proxyBase = env.LITELLM_BASE_URL?.trim();
  const proxyUpstream = proxyBase ? `${normalize(proxyBase)}/v1`.replace(/\/v1\/v1$/, "/v1") : null;
  if (!explicit) {
    if (!proxyUpstream) {
      throw new Error("LITELLM_BASE_URL is not set: tirion dispatches through the LiteLLM proxy behind the SafetyBroker; there is no direct upstream fallback");
    }
    return proxyUpstream;
  }
  const upstream = normalize(explicit);
  const host = new URL(upstream).hostname;
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(host);
  if (proxyUpstream && upstream === proxyUpstream) return upstream;
  if (loopback) return upstream;
  throw new Error(`tirion upstream ${upstream} refused: upstream must be the LiteLLM proxy (LITELLM_BASE_URL) — direct provider dispatch was removed 2026-12-24`);
}

/**
 * Run Tirion headlessly with every provider request routed through the
 * loopback SafetyBroker proxy. The child gets a per-launch bearer token and a
 * generated provider profile; it never sees a provider key. Each request is
 * reserved before dispatch and settled from the upstream's reported usage.
 */
export async function runMeteredTirion(launch: MeteredTirionLaunch): Promise<TirionResult> {
  const env = launch.env ?? process.env;
  assertTirionStage(launch.stage);
  if (!launch.prompt.trim()) throw new Error("tirion prompt must not be empty");
  if (launch.prompt.length > 8_000) throw new Error("tirion prompt exceeds 8000 characters");
  const model = launch.model ?? TIRION_DEFAULT_MODEL;
  const pricing = launch.pricing ?? TIRION_ALIAS_PRICING[model] ?? NIM_MODEL_PRICING[model] ?? pricingForModel(model);
  const upstreamBaseUrl = resolveTirionUpstream(launch.upstreamBaseUrl, env);
  const maxOutputTokens = launch.maxOutputTokens ?? 2048;
  const bin = resolveTirionBinary(launch.tirionBin, env);
  const ownedHome = launch.homeDir === undefined;
  const homeDir = launch.homeDir ?? await mkdtemp(join(tmpdir(), "tirion-home-"));
  const proxy = await startBrokeredProxy({
    broker: launch.broker,
    upstreamBaseUrl,
    model,
    pricing,
    upstreamApiKeyEnv: launch.upstreamApiKeyEnv ?? "LITELLM_API_KEY",
    maxOutputTokens,
    agentId: launch.agentId ?? "tirion",
    scope: launch.scope,
    onRequest: launch.onRequest,
  });
  try {
    await mkdir(join(homeDir, "config"), { recursive: true });
    await writeFile(join(homeDir, "config", "user-settings.toml"), buildTirionSettings(proxy.url, model), { mode: 0o600 });
    const args = [
      "--prompt", launch.prompt,
      "--cd", launch.cwd,
      "--format", "jsonl",
      "--prompt-permission-mode", "fail-on-ask",
      "--access", "workspace",
      "--max-output-tokens", String(maxOutputTokens),
      ...(launch.extraArgs ?? []),
    ];
    const command = launch.wrap ? launch.wrap(bin, args) : { file: bin, args };
    const childEnv: NodeJS.ProcessEnv = {
      ...scrubEnv(env),
      TIRION_HOME: homeDir,
      [TIRION_BROKER_TOKEN_ENV]: proxy.token,
      // Loopback only: external providers, catalogs, telemetry and updates are blocked.
      TIRION_OFFLINE: "1",
    };
    // The upstream key is read by this process only — never handed to the child.
    for (const key of PROVIDER_ENV_KEYS) delete childEnv[key];
    if (launch.upstreamApiKeyEnv) delete childEnv[launch.upstreamApiKeyEnv];
    const { stdout, stderr } = await execFileAsync(command.file, command.args, {
      cwd: launch.cwd,
      timeout: launch.timeoutMs ?? 30 * 60 * 1000,
      maxBuffer: 16 * 1024 * 1024,
      env: childEnv,
    });
    const committedTokens = proxy.requests.reduce((sum, r) => sum + r.actualTokens, 0);
    const committedUsd = proxy.requests.reduce((sum, r) => sum + r.actualUsd, 0);
    return {
      stdout,
      stderr,
      metering: proxy.requests.length > 0 ? "brokered-per-call" : "no-provider-request",
      requests: proxy.requests,
      committedTokens,
      committedUsd,
    };
  } finally {
    await proxy.close();
    if (ownedHome) await rm(homeDir, { recursive: true, force: true });
  }
}

/**
 * Run Tirion on a repair prompt. With a broker (the normal path) every
 * provider request goes through the loopback SafetyBroker proxy and is
 * metered per call. Without a broker, only explicit supervised manual mode
 * (`NIGHT_SHIFT_ALLOW_UNBROKERED_TIRION=1`) is permitted; the child then gets
 * a scrubbed environment and no spend accounting — never use that for
 * unattended runs.
 */
export async function runTirion(
  prompt: string,
  cwd: string,
  options: {
    /** Must be "implement" — Tirion never serves proposal/critique/synthesis. */
    stage: TirionStage;
    broker?: SafetyBroker;
    agentId?: string;
    env?: NodeJS.ProcessEnv;
    scope?: Record<string, string>;
    onRequest?: (record: ProxyRequestRecord) => void | Promise<void>;
    tirionBin?: string;
    model?: string;
    upstreamBaseUrl?: string;
    upstreamApiKeyEnv?: string;
    maxOutputTokens?: number;
    timeoutMs?: number;
  },
): Promise<TirionResult> {
  assertTirionStage(options.stage);
  if (!prompt.trim()) throw new Error("tirion prompt must not be empty");
  if (prompt.length > 8_000) throw new Error("tirion prompt exceeds 8000 characters");

  const env = options.env ?? process.env;
  if (!options.broker) {
    if (env.NIGHT_SHIFT_ALLOW_UNBROKERED_TIRION !== "1") {
      throw new Error(
        "tirion must run through SafetyBroker: pass { broker } or set NIGHT_SHIFT_ALLOW_UNBROKERED_TIRION=1 for supervised manual work",
      );
    }
    const bin = resolveTirionBinary(options.tirionBin, env);
    const { stdout, stderr } = await execFileAsync(bin, ["--prompt", prompt], {
      cwd,
      timeout: 30 * 60 * 1000,
      maxBuffer: 16 * 1024 * 1024,
      env: scrubEnv(env),
    });
    return {
      stdout,
      stderr,
      metering: "no-provider-request",
      requests: [],
      committedTokens: 0,
      committedUsd: 0,
    };
  }

  return runMeteredTirion({
    stage: options.stage,
    broker: options.broker,
    cwd,
    prompt,
    agentId: options.agentId,
    env,
    scope: options.scope,
    onRequest: options.onRequest,
    tirionBin: options.tirionBin,
    model: options.model,
    upstreamBaseUrl: options.upstreamBaseUrl,
    upstreamApiKeyEnv: options.upstreamApiKeyEnv,
    maxOutputTokens: options.maxOutputTokens,
    timeoutMs: options.timeoutMs,
  });
}
