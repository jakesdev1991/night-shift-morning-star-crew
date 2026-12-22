/**
 * Stage routing for the Morning Star evolution engine.
 *
 * Omega decides the work, SafetyBroker decides whether and whether it is
 * affordable, this module decides which backend serves a stage — never
 * whether the call is allowed (that is always the broker's call).
 *
 * Hard rules enforced here, regardless of configuration:
 *  - No fallback chains. A route names exactly one model on exactly one
 *    backend/account pool. Failover across pools is a policy decision a
 *    human makes by editing config, never an automatic retry.
 *  - No invisible retries. Retry behavior of the proxy is linted separately
 *    (see litellm-config.ts). This module rejects any route that smuggles
 *    retry/fallback keys into its config.
 *  - Output token caps are mandatory and conservative.
 */

export type RouteStage = "proposal" | "critique" | "synthesis";
export type RouteBackend = "direct" | "litellm";
/** NVIDIA account pools. Routing must never cross pools implicitly. */
export type AccountPool = "A" | "B" | "default";

export interface RoutePolicy {
  backend: RouteBackend;
  model: string;
  account: AccountPool;
  maxOutputTokens: number;
  reason: string;
}

export interface RouteSet {
  proposal: RoutePolicy;
  critique: RoutePolicy;
  synthesis: RoutePolicy;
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

function parseRoutePolicy(stage: RouteStage, raw: unknown): RoutePolicy {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`route ${stage}: expected an object`);
  }
  const forbidden = FORBIDDEN(raw);
  if (forbidden) throw new Error(`route ${stage}: ${forbidden}`);
  const o = raw as Record<string, unknown>;
  const backend = o.backend;
  if (backend !== "direct" && backend !== "litellm") {
    throw new Error(`route ${stage}: backend must be "direct" or "litellm", got ${String(backend)}`);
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
  if (!Number.isSafeInteger(maxOutputTokens) || (maxOutputTokens as number) < 1 || (maxOutputTokens as number) > 8192) {
    throw new Error(`route ${stage}: maxOutputTokens must be a safe integer in [1, 8192]`);
  }
  const reason = o.reason;
  if (typeof reason !== "string" || !reason.trim()) {
    throw new Error(`route ${stage}: reason must be a non-empty string (why this model for this stage)`);
  }
  return { backend, model: model.trim(), account, maxOutputTokens: maxOutputTokens as number, reason: reason.trim() };
}

/** Parse and validate a route table, e.g. from NIGHT_SHIFT_ROUTES. Fails closed on any invalid entry. */
export function parseRoutes(json: string): RouteSet {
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
    out[stage] = parseRoutePolicy(stage, obj[stage]);
  }
  for (const key of Object.keys(obj)) {
    if (!ROUTE_STAGES.includes(key as RouteStage)) throw new Error(`unknown route stage: ${key}`);
  }
  return out;
}

export const DEFAULT_ROUTES: RouteSet = {
  proposal: { backend: "direct", model: "nvidia/nemotron-3.5-super-vl-120b-a12b", account: "default", maxOutputTokens: 1500, reason: "direct NIM path; proven in supervised smoke" },
  critique: { backend: "direct", model: "nvidia/nemotron-3.5-super-vl-120b-a12b", account: "default", maxOutputTokens: 700, reason: "direct NIM path; critiques are short" },
  synthesis: { backend: "direct", model: "nvidia/nemotron-3.5-super-vl-120b-a12b", account: "default", maxOutputTokens: 2048, reason: "synthesis needs the strongest available reasoning" },
};

/** Load routes from env JSON, falling back to defaults. Fails closed on malformed JSON. */
export function loadRoutes(env: NodeJS.ProcessEnv = process.env): RouteSet {
  const raw = env.NIGHT_SHIFT_ROUTES;
  return raw ? parseRoutes(raw) : DEFAULT_ROUTES;
}
