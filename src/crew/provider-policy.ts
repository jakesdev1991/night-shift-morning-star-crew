/**
 * Route policy (2026-12-24): the LiteLLM proxy is the only model dispatch
 * path, behind the SafetyBroker. Provider endpoints and keys live in the
 * proxy config/environment, never in this process. The aliases below are
 * the model_name entries the shipped proxy config serves; account pools are
 * registered in src/routing/model-routing.ts (ALIAS_ACCOUNTS).
 */
export const APPROVED_LITELLM_ALIASES = [
  "ns-reason-a",
  "ns-reason-b",
  "ns-implement-fallback-a",
  "ns-implement-fallback-b",
  "ns-reason-c",
  "ns-implement-fallback-c",
  "ns-local-critique",
] as const;

export const PROVIDER_PROFILES = {
  litellm: { enabled: true, endpoint: "env:LITELLM_BASE_URL", adapter: "litellm-proxy-chat-completions" },
  "direct-nvidia-nim": { enabled: false, endpoint: "https://integrate.api.nvidia.com/v1", adapter: "removed-2026-12-24" },
  "direct-local": { enabled: false, endpoint: "loopback", adapter: "removed-2026-12-24-use-ns-local-critique-alias" },
  openai: { enabled: false, endpoint: "https://api.openai.com/v1", adapter: "not-installed" },
  anthropic: { enabled: false, endpoint: "https://api.anthropic.com/v1", adapter: "not-installed" },
  openrouter: { enabled: false, endpoint: "https://openrouter.ai/api/v1", adapter: "not-installed" },
} as const;

export type ProviderProfileId = keyof typeof PROVIDER_PROFILES;

export function isApprovedLiteLLMAlias(model: string): boolean {
  return (APPROVED_LITELLM_ALIASES as readonly string[]).includes(model);
}
