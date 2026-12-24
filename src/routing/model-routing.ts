/**
 * Stage routing for the Morning Star evolution engine.
 *
 * Omega decides the work, SafetyBroker decides whether and whether it is
 * affordable, this module decides which backend serves a stage — never
 * whether the call is allowed (that is always the broker's call).
 *
 * Hard rules enforced here, regardless of configuration:
 *  - No implicit fallback chains. A route names exactly one model on one
 *    backend/account pool. The single exception is the explicit
 *    implementFallback route: same account pool, priced, broker-metered,
 *    used once after an implement timeout (cycles 6/10, 2026-12-23).
 *  - No invisible retries. Retry behavior of the proxy is linted separately
 *    (see litellm-config.ts). This module rejects any route that smuggles
 *    retry/fallback keys into its config.
 *  - Output token caps are mandatory and conservative.
 */

export type RouteStage = "proposal" | "critique" | "synthesis";
export type RouteBackend = "direct" | "litellm" | "local";
/** NVIDIA account pools. Routing must never cross pools implicitly. */
export type AccountPool = "A" | "B" | "default";

/** Registered alias → account pool. LiteLLM aliases must be registered here to claim a pool. */
export const ALIAS_ACCOUNTS: Record<string, AccountPool> = {
  "ns-reason-a": "A",
  "ns-reason-b": "B",
};

export interface RoutePolicy {
  backend: RouteBackend;
  model: string;
  account: AccountPool;
  maxOutputTokens: number;
  reason: string;
  /**
   * Explicit per-token pricing for models absent from NIM_MODEL_PRICING.
   * Required for any model the broker cannot price — routing never silently
   * falls back to a default rate.
   */
  pricing?: { inputUsdPerToken: number; outputUsdPerToken: number; reasoningUsdPerToken?: number };
  /**
   * Local loopback OpenAI-compatible endpoint (required when backend === "local").
   * Loopback-only, exact model pinning, zero monetary pricing, no tool calls,
   * no fallback. Local compute is tracked as compute metrics, not USD.
   */
  local?: { baseUrl: string; timeoutMs?: number; jsonMode?: boolean };
}

export interface RouteSet {
  proposal: RoutePolicy;
  critique: RoutePolicy;
  synthesis: RoutePolicy;
  /** Explicit same-pool fallback for implement timeouts only. */
  implementFallback?: RoutePolicy;
}

export const ROUTE_STAGES: readonly RouteStage[] = ["proposal", "critique", "synthesis"];

const FORBIDDEN_KEYS = new Set([
  "fallbacks", "fallback", "numretries", "retry", "retries",
  "allowedfails", "cooldown", "allowed_fails", "num_retries", "retry_policy",
]);

const FORBIDDEN = (obj: unknown): string | null => {
  if (obj === null || typeof obj !== "object") return null;
  for (const key of Object.keys(obj as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(key.toLowerCase())) return `forbidden routing key: ${key}`;
  }
  return null;
};

interface ParseOptions {
  accountRegistry?: Record<string, AccountPool>;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * Validate and normalize a local inference base URL. Only loopback http(s)
 * endpoints are accepted; credentials, queries, fragments and non-/v1 paths
 * are rejected so a local route can never point at a remote host.
 */
export function assertLoopbackBaseUrl(baseUrl: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error("local base URL is not a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`local base URL must be http(s), got ${url.protocol}`);
  }
  if (url.username || url.password) throw new Error("local base URL must not embed credentials");
  if (url.search || url.hash) throw new Error("local base URL must not carry a query or fragment");
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error(`local base URL must be loopback (127.0.0.1, localhost or [::1]), got ${url.hostname}`);
  }
  const path = url.pathname.replace(/\/+$/, "");
  if (path !== "" && path !== "/v1") {
    throw new Error(`local base URL path must be empty or /v1, got ${url.pathname}`);
  }
  return `${url.origin}/v1`;
}

/** Ceiling for routed output caps. Synthesis is a reasoning model whose visible JSON follows its reasoning budget. */
export const MAX_ROUTE_OUTPUT_TOKENS = 16384;

function parseRoutePolicy(stage: RouteStage, raw: unknown, options: ParseOptions = {}): RoutePolicy {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`route ${stage}: expected an object`);
  }
  const forbidden = FORBIDDEN(raw);
  if (forbidden) throw new Error(`route ${stage}: ${forbidden}`);
  const o = raw as Record<string, unknown>;
  const backend = o.backend;
  if (backend !== "direct" && backend !== "litellm" && backend !== "local") {
    throw new Error(`route ${stage}: backend must be "direct", "litellm" or "local", got ${String(backend)}`);
  }
  const model = o.model;
  if (typeof model !== "string" || !model.trim() || model.length > 200) {
    throw new Error(`route ${stage}: model must be a non-empty string of at most 200 chars`);
  }
  const account = o.account ?? "default";
  if (account !== "A" && account !== "B" && account !== "default") {
    throw new Error(`route ${stage}: account must be "A", "B" or "default", got ${String(account)}`);
  }
  const maxOutputTokens = o.maxOutputTokens;
  if (!Number.isSafeInteger(maxOutputTokens) || (maxOutputTokens as number) < 1 || (maxOutputTokens as number) > MAX_ROUTE_OUTPUT_TOKENS) {
    throw new Error(`route ${stage}: maxOutputTokens must be a safe integer in [1, ${MAX_ROUTE_OUTPUT_TOKENS}]`);
  }
  const reason = o.reason;
  if (typeof reason !== "string" || !reason.trim()) {
    throw new Error(`route ${stage}: reason must be a non-empty string (why this model for this stage)`);
  }
  // Account isolation: a registered alias must live in its registered pool;
  // an unregistered alias may not claim a pool at all.
  const registry = { ...ALIAS_ACCOUNTS, ...(options.accountRegistry ?? {}) };
  const registered = registry[model.trim()];
  if (registered !== undefined) {
    if (account !== registered) {
      throw new Error(`route ${stage}: alias ${model} is registered to account ${registered}, not ${account}`);
    }
  } else if (account !== "default") {
    throw new Error(`route ${stage}: alias ${model} is not registered to any account pool; only "default" is allowed for unregistered models`);
  }
  let pricing: RoutePolicy["pricing"];
  if (o.pricing !== undefined) {
    const p = o.pricing as Record<string, unknown>;
    const num = (v: unknown, name: string) => {
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new Error(`route ${stage}: pricing.${name} must be a finite non-negative number`);
      return v;
    };
    if (p === null || typeof p !== "object" || Array.isArray(p)) throw new Error(`route ${stage}: pricing must be an object`);
    pricing = {
      inputUsdPerToken: num(p.inputUsdPerToken, "inputUsdPerToken"),
      outputUsdPerToken: num(p.outputUsdPerToken, "outputUsdPerToken"),
      ...(p.reasoningUsdPerToken !== undefined ? { reasoningUsdPerToken: num(p.reasoningUsdPerToken, "reasoningUsdPerToken") } : {}),
    };
  }
  let local: RoutePolicy["local"];
  if (backend === "local") {
    if (account !== "default") {
      throw new Error(`route ${stage}: local backend requires account "default", got ${account}`);
    }
    if (/^nvidia\//i.test(model.trim())) {
      throw new Error(`route ${stage}: local backend cannot name an nvidia/ model (${model.trim()}); pin the local model alias instead`);
    }
    if (o.local === null || typeof o.local !== "object" || Array.isArray(o.local)) {
      throw new Error(`route ${stage}: local backend requires a local { baseUrl } object`);
    }
    const l = o.local as Record<string, unknown>;
    if (typeof l.baseUrl !== "string") throw new Error(`route ${stage}: local.baseUrl must be a string`);
    const baseUrl = assertLoopbackBaseUrl(l.baseUrl);
    let timeoutMs = 120_000;
    if (l.timeoutMs !== undefined) {
      if (!Number.isSafeInteger(l.timeoutMs) || (l.timeoutMs as number) < 1000 || (l.timeoutMs as number) > 600_000) {
        throw new Error(`route ${stage}: local.timeoutMs must be a safe integer in [1000, 600000]`);
      }
      timeoutMs = l.timeoutMs as number;
    }
    let jsonMode = true;
    if (l.jsonMode !== undefined) {
      if (typeof l.jsonMode !== "boolean") throw new Error(`route ${stage}: local.jsonMode must be a boolean`);
      jsonMode = l.jsonMode;
    }
    if (!pricing) {
      throw new Error(`route ${stage}: local backend requires explicit zero pricing { inputUsdPerToken: 0, outputUsdPerToken: 0 }`);
    }
    if (pricing.inputUsdPerToken !== 0 || pricing.outputUsdPerToken !== 0 || (pricing.reasoningUsdPerToken ?? 0) !== 0) {
      throw new Error(`route ${stage}: local backend pricing must be exactly zero (local inference has no API invoice; compute is tracked separately)`);
    }
    local = { baseUrl, timeoutMs, jsonMode };
  } else if (o.local !== undefined) {
    throw new Error(`route ${stage}: local configuration is only valid with backend "local"`);
  }
  return { backend, model: model.trim(), account, maxOutputTokens: maxOutputTokens as number, reason: reason.trim(), ...(pricing ? { pricing } : {}), ...(local ? { local } : {}) };
}

/** Parse and validate a route table, e.g. from NIGHT_SHIFT_ROUTES. Fails closed on any invalid entry. */
export function parseRoutes(json: string, options: ParseOptions = {}): RouteSet {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new Error("NIGHT_SHIFT_ROUTES is not valid JSON");
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("NIGHT_SHIFT_ROUTES must be an object keyed by stage");
  }
  const obj = raw as Record<string, unknown>;
  const out = {} as RouteSet;
  for (const stage of ROUTE_STAGES) {
    if (!(stage in obj)) throw new Error(`NIGHT_SHIFT_ROUTES missing stage: ${stage}`);
    out[stage] = parseRoutePolicy(stage, obj[stage], options);
  }
  if (obj.implementFallback !== undefined) {
    out.implementFallback = parseRoutePolicy("synthesis", obj.implementFallback, options);
    if (out.implementFallback.account !== out.synthesis.account) {
      throw new Error("route implementFallback: account must match synthesis account (no cross-pool failover)");
    }
    if (out.implementFallback.model === out.synthesis.model) {
      throw new Error("route implementFallback: model must differ from synthesis model");
    }
  }
  for (const key of Object.keys(obj)) {
    if (!ROUTE_STAGES.includes(key as RouteStage) && key !== "implementFallback") throw new Error(`unknown route stage: ${key}`);
  }
  return out;
}

export const DEFAULT_ROUTES: RouteSet = {
  proposal: { backend: "direct", model: "nvidia/nemotron-3.5-super-vl-120b-a12b", account: "default", maxOutputTokens: 8192, reason: "reasoning model burns ~4000 reasoning tokens before answering; smaller caps truncate or force declines" },
  critique: { backend: "direct", model: "nvidia/nemotron-3.5-super-vl-120b-a12b", account: "default", maxOutputTokens: 8192, reason: "reasoning model: 4096 still truncated critiques live 2026-12-22 (unterminated JSON, length)" },
  synthesis: { backend: "direct", model: "nvidia/nemotron-3.5-super-vl-120b-a12b", account: "default", maxOutputTokens: 16384, reason: "synthesis JSON truncated at 2048 and 8192 ended with length and zero visible content live 2026-12-23; reasoning needs headroom" },
  implementFallback: { backend: "direct", model: "nvidia/nemotron-3.5-lightning-30b-a3b", account: "default", maxOutputTokens: 16384, reason: "implement timeouts killed cycles 6 and 10 on 2026-12-23; one same-pool priced fallback attempt, broker-metered under the same caps" },
};

/** Load routes from env JSON, falling back to defaults. Fails closed on malformed JSON. */
export function loadRoutes(env: NodeJS.ProcessEnv = process.env): RouteSet {
  const raw = env.NIGHT_SHIFT_ROUTES;
  return raw ? parseRoutes(raw) : DEFAULT_ROUTES;
}

/**
 * Runtime guard: every direct-backend route must name exactly the model the
 * direct provider was constructed with. Otherwise the route table would
 * claim one model while the provider silently serves another.
 */
export function assertDirectRoutesMatch(routes: RouteSet, directModel: string): void {
  for (const stage of ROUTE_STAGES) {
    const route = routes[stage];
    if (route.backend === "direct" && route.model !== directModel) {
      throw new Error(`route ${stage}: direct model mismatch: route names ${route.model}, direct provider is ${directModel}`);
    }
  }
}
