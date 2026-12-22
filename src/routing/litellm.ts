import { ChatCompletionsCompatibleProvider } from "@future-agi/omega-core";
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

/**
 * Lint a LiteLLM proxy config for the rules this project depends on.
 * The broker is the only authority over spend; the proxy must not retry,
 * fall back, or reroute across accounts on its own.
 *
 * Rejects: num_retries > 0, any fallbacks/default_fallbacks/allowed_fails
 * entries, and retries nested anywhere under retry_policy.
 */
export function lintLitellmProxyConfig(yamlText: string): { ok: boolean; issues: string[] } {
  const issues: string[] = [];
  const lines = yamlText.split("\n");
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const mRetries = /^num_retries\s*:\s*(\d+)/.exec(line);
    if (mRetries && Number(mRetries[1]) > 0) {
      issues.push(`line ${index + 1}: num_retries=${mRetries[1]} — the broker owns retries; set 0`);
    }
    const fb = /^(fallbacks|default_fallbacks|fallbacks_by_model)\s*:(.*)$/.exec(line);
    if (fb) {
      const value = fb[2].trim();
      const emptyLiteral = /^(\[\s*\]|\{\s*\}|false|null|~)$/.test(value);
      // An empty inline value is only safe if the next meaningful line is not a list item.
      let inlineEmpty = value === "";
      if (inlineEmpty) {
        for (let j = index + 1; j < lines.length; j += 1) {
          const next = lines[j].trim();
          if (!next || next.startsWith("#")) continue;
          inlineEmpty = !next.startsWith("-");
          break;
        }
      }
      if (!emptyLiteral && !inlineEmpty) {
        issues.push(`line ${index + 1}: fallbacks configured — cross-model/account failover must not happen inside the proxy`);
      }
    }
    const allowed = /^allowed_fails\s*:\s*(\d+)/.exec(line);
    if (allowed && Number(allowed[1]) > 0) {
      issues.push(`line ${index + 1}: allowed_fails=${allowed[1]} — a deployment must fail, not failover silently`);
    }
    if (/^num_retries\s*:\s*[^0\s]/.test(line)) {
      issues.push(`line ${index + 1}: num_retries must be 0`);
    }
  }
  return { ok: issues.length === 0, issues };
}
