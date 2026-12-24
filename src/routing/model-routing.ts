/**
 * Stage routing for the Morning Star evolution engine.
 *
 * Definitive router (Jacob order 2026-12-24): every model dispatch —
 * proposal, critique, synthesis, implement, and the explicit implement
 * fallback — goes through the LiteLLM proxy, and every dispatch is wrapped
 * by the SafetyBroker (reservations, caps, pricing) before it can reach the
 * proxy. There is no direct-provider backend and no direct local backend:
 * a local model is reachable only as a LiteLLM alias (ns-local-critique)
 * whose upstream is the loopback llama.cpp server, so it is broker-metered
 * at explicit zero USD like every other lane. Route tables naming
 * backend "direct" or "local" are rejected, fail-closed.
 *
 * Hard rules enforced here, regardless of configuration:
 *  - backend is always "litellm". No exceptions in the route table.
 *  - No implicit fallback chains. A route names exactly one alias on one
 *    account pool. The single exception is the explicit implementFallback
 *    route: same account pool, priced, broker-metered, used once after an
 *    implement timeout (cycles 6/10, 2026-12-23).
 *  - No invisible retries. Retry behavior of the proxy is linted separately
 *    (see litellm.ts). This module rejects any route that smuggles
 *    retry/fallback keys into its config.
 *  - Output token caps are mandatory and conservative.
 *  - Pricing is mandatory per route (explicit, or a NIM_MODEL_PRICING entry
 *    for the named model). The broker never guesses a rate.
 */

export type RouteStage = "proposal" | "critique" | "synthesis";
/** The only dispatch backend. Direct and local backends were removed 2026-12-24. */
export type RouteBackend = "litellm";
/** NVIDIA account pools behind the proxy. Routing must never cross pools implicitly. */
export type AccountPool = "A" | "B" | "C" | "default";

/** Registered LiteLLM alias → account pool. Aliases must be registered here to claim a pool. */
export const ALIAS_ACCOUNTS: Record<string, AccountPool> = {
  "ns-reason-a": "A",
  "ns-reason-b": "B",
  "ns-implement-a": "A",
  "ns-implement-b": "B",
  "ns-implement-c": "C",
  "ns-implement-fallback-a": "A",
  "ns-implement-fallback-b": "B",
  "ns-reason-c": "C",
  "ns-implement-fallback-c": "C",
  // Local llama.cpp critique model, served only as a proxy alias (zero USD).
  "ns-local-critique": "default",
};

export interface RoutePolicy {
  backend: RouteBackend;
  /** LiteLLM model alias (model_name in the proxy config), never a raw vendor model id. */
  model: string;
  account: AccountPool;
  maxOutputTokens: number;
  reason: string;
  /**
   * Explicit per-token pricing for aliases absent from NIM_MODEL_PRICING.
   * Required for any alias the broker cannot price — routing never silently
   * falls back to a default rate. The local critique alias carries explicit
   * zero pricing; local compute is not an API invoice.
   */
  pricing?: { inputUsdPerToken: number; outputUsdPerToken: number; reasoningUsdPerToken?: number };
}

export interface RouteSet {
  proposal: RoutePolicy;
  critique: RoutePolicy;
  synthesis: RoutePolicy;
  /** Dedicated non-thinking direct-code implement lane (Laguna XS, zero reasoning live 2026-12-24). */
  implement?: RoutePolicy;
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
 * Validate and normalize a loopback base URL. Used by the local critique
 * runtime health checks (critique-runtime.ts) to verify the llama.cpp
 * upstream that the ns-local-critique proxy alias points at. It is a
 * health-check helper only; no dispatch path uses it to call a model.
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
  if (backend !== "litellm") {
    throw new Error(
      `route ${stage}: backend must be "litellm", got ${String(backend)} — direct and local backends were removed ` +
      `(2026-12-24); every stage dispatches through the LiteLLM proxy behind the SafetyBroker, ` +
      `and a local model is reachable only via the ns-local-critique proxy alias`,
    );
  }
  if (o.local !== undefined) {
    throw new Error(`route ${stage}: local configuration is not a dispatch lane; use the ns-local-critique LiteLLM alias`);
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
  // The local critique alias is zero-USD by definition; a priced local lane
  // would be a billing claim about hardware we own, and an unpriced one
  // would be an unmetered lane. Both are rejected.
  if (model.trim() === "ns-local-critique") {
    if (!pricing || pricing.inputUsdPerToken !== 0 || pricing.outputUsdPerToken !== 0 || (pricing.reasoningUsdPerToken ?? 0) !== 0) {
      throw new Error(`route ${stage}: ns-local-critique requires explicit zero pricing { inputUsdPerToken: 0, outputUsdPerToken: 0 } (broker-metered at zero USD)`);
    }
  }
  return { backend, model: model.trim(), account, maxOutputTokens: maxOutputTokens as number, reason: reason.trim(), ...(pricing ? { pricing } : {}) };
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
  if (obj.implement !== undefined) out.implement = parseRoutePolicy("synthesis", obj.implement, options);
  if (obj.implementFallback !== undefined) {
    out.implementFallback = parseRoutePolicy("synthesis", obj.implementFallback, options);
    const primary = out.implement ?? out.synthesis;
    if (out.implementFallback.account !== primary.account) {
      throw new Error("route implementFallback: account must match implement account (no cross-pool failover)");
    }
    if (out.implementFallback.model === primary.model) {
      throw new Error("route implementFallback: model must differ from implement model");
    }
  }
  for (const key of Object.keys(obj)) {
    if (!ROUTE_STAGES.includes(key as RouteStage) && key !== "implementFallback" && key !== "implement") throw new Error(`unknown route stage: ${key}`);
  }
  return out;
}

// Broker accounting rates for the aliases below, at the sourced market rates
// documented in src/crew/brokered-provider.ts (NIM_MODEL_PRICING): Nemotron
// 3.5 Super VL 120B $0.10 in / $0.40 out per M tokens; Lightning 30B
// $0.025/$0.10. Reasoning tokens priced at the output rate.
const SUPER_PRICING = { inputUsdPerToken: 0.10e-6, outputUsdPerToken: 0.40e-6, reasoningUsdPerToken: 0.40e-6 };
// Laguna XS / Qwen4 broker accounting at the documented estimate $0.06/$0.24 per M.
const CODE_PRICING = { inputUsdPerToken: 0.06e-6, outputUsdPerToken: 0.24e-6, reasoningUsdPerToken: 0.24e-6 };
const LIGHTNING_PRICING = { inputUsdPerToken: 0.025e-6, outputUsdPerToken: 0.10e-6, reasoningUsdPerToken: 0.10e-6 };

export const DEFAULT_ROUTES: RouteSet = {
  proposal: { backend: "litellm", model: "ns-reason-a", account: "A", maxOutputTokens: 8192, reason: "reasoning model burns ~4000 reasoning tokens before answering; smaller caps truncate or force declines", pricing: SUPER_PRICING },
  critique: { backend: "litellm", model: "ns-reason-a", account: "A", maxOutputTokens: 8192, reason: "reasoning model: 4096 still truncated critiques live 2026-12-22 (unterminated JSON, length)", pricing: SUPER_PRICING },
  synthesis: { backend: "litellm", model: "ns-reason-a", account: "A", maxOutputTokens: 16384, reason: "synthesis JSON truncated at 2048 and 8192 ended with length and zero visible content live 2026-12-23; reasoning needs headroom", pricing: SUPER_PRICING },
  implement: { backend: "litellm", model: "ns-implement-a", account: "A", maxOutputTokens: 8192, reason: "direct-code model: Qwen4 probed live 2026-12-24, small reasoning overhead, clean diff; Laguna queue stalled >10min live, reasoning lanes burned 22k chars zero content", pricing: CODE_PRICING },
  implementFallback: { backend: "litellm", model: "ns-implement-fallback-a", account: "A", maxOutputTokens: 8192, reason: "Laguna XS non-thinking fallback, same pool, priced, broker-metered; probed live 2026-12-24 zero reasoning clean diff", pricing: CODE_PRICING },
};

/** Load routes from env JSON, falling back to defaults. Fails closed on malformed JSON. */
export function loadRoutes(env: NodeJS.ProcessEnv = process.env): RouteSet {
  const raw = env.NIGHT_SHIFT_ROUTES;
  return raw ? parseRoutes(raw) : DEFAULT_ROUTES;
}

/**
 * Runtime guard for programmatically constructed route sets (which bypass
 * parseRoutes): every stage, and the implement fallback when present, must
 * name the litellm backend. Anything else is a dispatch lane that skips the
 * proxy and is refused at construction.
 */
export function assertAllRoutesLiteLLM(routes: RouteSet): void {
  const entries: Array<[string, RoutePolicy | undefined]> = [
    ...ROUTE_STAGES.map((stage) => [stage, routes[stage]] as [string, RoutePolicy]),
    ["implement", routes.implement],
    ["implementFallback", routes.implementFallback],
  ];
  for (const [stage, route] of entries) {
    if (!route) continue;
    if (route.backend !== "litellm") {
      throw new Error(
        `route ${stage}: backend ${String(route.backend)} is not a dispatch lane — all stages route through the LiteLLM proxy ` +
        `behind the SafetyBroker (direct/local backends removed 2026-12-24)`,
      );
    }
  }
}
