/** Contest route policy: mandatory contest runtime stays on Omega + Tirion; NVIDIA NIM is the sole active model route. */
export const CONTEST_APPROVED_NIM_MODELS = ["nvidia/nemotron-3.5-super-vl-120b-a12b"] as const;

export const CONTEST_PROVIDER_PROFILES = {
  "nvidia-nim": { enabled: true, endpoint: "https://integrate.api.nvidia.com/v1", adapter: "omega-gateway-chat-completions" },
  openai: { enabled: false, endpoint: "https://api.openai.com/v1", adapter: "not-installed" },
  anthropic: { enabled: false, endpoint: "https://api.anthropic.com/v1", adapter: "not-installed" },
  "google-gemini": { enabled: false, endpoint: "https://generativelanguage.googleapis.com/v1beta/openai", adapter: "not-installed" },
  openrouter: { enabled: false, endpoint: "https://openrouter.ai/api/v1", adapter: "not-installed" },
} as const;

export type ContestProviderId = keyof typeof CONTEST_PROVIDER_PROFILES;

export function isContestApprovedNimModel(model: string): boolean {
  return (CONTEST_APPROVED_NIM_MODELS as readonly string[]).includes(model);
}
