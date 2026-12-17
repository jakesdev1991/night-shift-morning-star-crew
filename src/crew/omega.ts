import { CREW_ROLES } from "./roles.ts";

/**
 * Omega crew wiring. The crew definition lives here; agent execution runs
 * on Future AGI Omega (@future-agi/omega-core). Model access from agents
 * goes through the safety broker, never directly to a provider.
 */
export function crewDefinition(): { roles: string[]; framework: string } {
  return {
    roles: CREW_ROLES.map((r) => r.name),
    framework: "@future-agi/omega-core",
  };
}
