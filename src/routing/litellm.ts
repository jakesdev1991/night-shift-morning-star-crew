import { ChatCompletionsCompatibleProvider } from "@future-agi/omega-core";
import YAML from "yaml";
import type { RoutePolicy } from "./model-routing.ts";

export interface LiteLLMOptions {
  /** Base URL of the LiteLLM proxy, e.g. http://127.0.0.1:4000 (no trailing slash). */
  baseUrl: string;
  /** Env var holding the proxy master key (or a scoped virtual key). Never hardcoded. */
  apiKeyEnv?: string;
  route: RoutePolicy;
  env?: NodeJS.ProcessEnv;
}

/** Validate the proxy base URL: http(s) only, no credentials in the URL, no path traversal. */
export function assertLiteLLMBaseUrl(baseUrl: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error(`LiteLLM base URL is not a valid URL: ${baseUrl}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`LiteLLM base URL must be http(s), got ${url.protocol}`);
  }
  if (url.username || url.password) {
    throw new Error("LiteLLM base URL must not embed credentials; use apiKeyEnv");
  }
  return url.origin + url.pathname.replace(/\/$/, "");
}

/**
 * Build a provider for one LiteLLM route. The LiteLLM proxy owns model
 * selection, deployment health and provider adapters; SafetyBroker still
 * authorizes and meters the call (this provider is always wrapped by
 * brokeredProvider before use). Retries and fallbacks must be disabled in
 * the proxy config — see lintLitellmProxyConfig.
 */
export function createLiteLLMProvider(options: LiteLLMOptions): ChatCompletionsCompatibleProvider {
  if (options.route.backend !== "litellm") {
    throw new Error(`createLiteLLMProvider called for a non-litellm route (backend=${options.route.backend})`);
  }
  const env = options.env ?? process.env;
  const keyEnv = options.apiKeyEnv ?? "LITELLM_API_KEY";
  const apiKey = env[keyEnv];
  if (!apiKey) throw new Error(`missing ${keyEnv}: LiteLLM API key must come from the environment`);
  const baseUrl = assertLiteLLMBaseUrl(options.baseUrl);
  return new ChatCompletionsCompatibleProvider({
    id: `litellm:${options.route.account}:${options.route.model}`,
    model: options.route.model,
    baseUrl,
    apiKey,
    billingSource: "caller",
  } as ConstructorParameters<typeof ChatCompletionsCompatibleProvider>[0]);
}

const FORBIDDEN_KEYS = new Set([
  "fallbacks",
  "default_fallbacks",
  "fallbacks_by_model",
  "retry_policy",
  "retrypolicy",
]);

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Structurally lint a LiteLLM proxy config (real YAML parse, recursive walk).
 * The broker is the only authority over spend; the proxy must not retry,
 * fall back, or reroute across accounts on its own.
 *
 * Rejects anywhere in the tree: num_retries > 0, non-zero allowed_fails,
 * and any non-empty fallbacks/default_fallbacks/fallbacks_by_model/retry_policy
 * mapping or sequence. Also rejects configs that fail to parse.
 */
export function lintLitellmProxyConfig(yamlText: string): { ok: boolean; issues: string[] } {
  let doc: unknown;
  try {
    doc = YAML.parse(yamlText);
  } catch (error) {
    return { ok: false, issues: [`YAML parse error: ${(error as Error).message}`] };
  }
  const issues: string[] = [];
  const visit = (node: unknown, path: string): void => {
    if (Array.isArray(node)) {
      node.forEach((item, i) => visit(item, `${path}[${i}]`));
      return;
    }
    if (!isPlainObject(node)) return;
    for (const [key, value] of Object.entries(node)) {
      const here = path ? `${path}.${key}` : key;
      const normalized = key.toLowerCase();
      if (normalized === "num_retries") {
        const n = typeof value === "string" ? Number(value) : value;
        if (typeof n !== "number" || !Number.isFinite(n) || n !== 0) {
          issues.push(`${here}: num_retries must be 0 (got ${JSON.stringify(value)})`);
        }
      } else if (normalized === "allowed_fails") {
        const n = typeof value === "string" ? Number(value) : value;
        if (typeof n === "number" && n > 0) {
          issues.push(`${here}: allowed_fails=${n} — a deployment must fail, not failover silently`);
        }
      } else if (FORBIDDEN_KEYS.has(normalized)) {
        const empty =
          value === null || value === false ||
          (Array.isArray(value) && value.length === 0) ||
          (isPlainObject(value) && Object.keys(value).length === 0);
        if (!empty) {
          issues.push(`${here}: fallback/retry policy configured — cross-model or cross-account failover must not happen inside the proxy`);
        }
      }
      visit(value, here);
    }
  };
  visit(doc, "");
  return { ok: issues.length === 0, issues };
}
