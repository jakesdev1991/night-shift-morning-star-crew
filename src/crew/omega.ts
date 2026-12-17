import {
  createOmega,
  echoModel,
  gatewayModel,
  type ModelProvider,
  type OmegaApp,
  type RunOutput,
} from "@future-agi/omega-core";
import { CREW_ROLES } from "./roles.ts";
import { canHandOff } from "./delegation.ts";
import { createCrewAgents } from "./agents.ts";
import { brokeredProvider } from "./brokered-provider.ts";
import type { SafetyBroker } from "../safety/broker.ts";
import { CheckpointStore } from "../persistence/checkpoints.ts";
import { EventLog } from "../reporting/events.ts";

/**
 * Omega crew wiring. Agents are real `agent()` definitions run on
 * Future AGI Omega (@future-agi/omega-core) via `runAgent` / `createOmega`.
 * Every model call goes through the brokered provider — Omega never
 * calls a raw provider, and `vendor:model` zero-config inference is
 * never used (it would bypass the broker).
 */

export function crewDefinition(): { roles: string[]; framework: string } {
  return {
    roles: CREW_ROLES.map((r) => r.name),
    framework: "@future-agi/omega-core",
  };
}

/** Keyless echo provider for tests and offline wiring checks. No network, no keys. */
export function createEchoProvider(): ModelProvider {
  return echoModel("echo");
}

/**
 * Real provider from `OMEGA_MODEL_*` env vars (see `.env.example`).
 * Point it at any OpenAI-compatible endpoint (NVIDIA, OpenRouter, …)
 * with your own key. The returned provider is still wrapped by
 * `brokeredProvider` before any agent runs.
 */
export function createGatewayProvider(env: NodeJS.ProcessEnv = process.env): ModelProvider {
  return gatewayModel({ env });
}

export interface CrewRunResult {
  role: string;
  content: string;
  usage: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
  toolCalls: number;
  handoff: string | null;
}

function toCrewResult(role: string, output: RunOutput): CrewRunResult {
  const content =
    typeof output.content === "string"
      ? output.content
      : output.content
          .filter((p) => p.type === "text")
          .map((p) => p.text)
          .join("");
  return {
    role,
    content,
    usage: {
      inputTokens: output.usage?.inputTokens,
      outputTokens: output.usage?.outputTokens,
      totalTokens: output.usage?.totalTokens,
    },
    toolCalls: output.toolResults.length,
    handoff: output.handoff?.toAgentId ?? null,
  };
}

/**
 * Run one crew role for real through Omega, with the provider wrapped
 * by the broker. Returns the agent's answer plus usage and handoff.
 */
export async function runCrewRole(
  broker: SafetyBroker,
  innerProvider: ModelProvider,
  role: string,
  input: string,
  cwd: string,
): Promise<CrewRunResult> {
  const app = createCrewApp(broker, innerProvider, cwd);
  if (!CREW_ROLES.some((candidate) => candidate.name === role)) {
    throw new Error(`unknown crew role: ${role}`);
  }
  // Run in the registered multi-agent app. maxHandoffs: 0 makes Omega
  // surface a handoff request without silently routing past our explicit
  // checkpoint/transition validation in runCrewWorkflow.
  const output = await app.run(role, input, { maxHandoffs: 0 });
  return toCrewResult(role, output);
}

/**
 * Build the multi-agent Omega app with all five roles registered and
 * the brokered provider. `app.run(agentId, input)` runs one role with
 * handoff routing available; `runCrewWorkflow` below sequences the
 * full repair loop explicitly so every step checkpoints.
 */
export function createCrewApp(
  broker: SafetyBroker,
  innerProvider: ModelProvider,
  cwd: string,
): OmegaApp {
  const agents = createCrewAgents(innerProvider.id, cwd);
  const provider = brokeredProvider(innerProvider, broker, "crew");
  return createOmega({ agents, providers: [provider], defaultAgent: "investigator" });
}

export interface WorkflowStepResult {
  role: string;
  content: string;
  handoff: string | null;
}

export interface WorkflowResult {
  steps: WorkflowStepResult[];
  completedSteps: string[];
  budget: { committedTokens: number; committedUsd: number };
}

/**
 * The full repair loop: investigator -> architect ->
 * implementer-coordinator -> adversarial-reviewer -> recovery-supervisor.
 * Each role runs for real via Omega, each handoff is validated against
 * `CREW_ROLES`, and each step checkpoints so a restart resumes without
 * redoing finished work.
 */
export async function runCrewWorkflow(
  broker: SafetyBroker,
  innerProvider: ModelProvider,
  job: string,
  cwd: string,
  options: { checkpointPath?: string; eventLogPath?: string } = {},
): Promise<WorkflowResult> {
  const order = [
    "investigator",
    "architect",
    "implementer-coordinator",
    "adversarial-reviewer",
    "recovery-supervisor",
  ];
  const store = options.checkpointPath
    ? new CheckpointStore<{ completedSteps: string[]; steps: WorkflowStepResult[] }>(options.checkpointPath)
    : null;
  const events = options.eventLogPath ? new EventLog(options.eventLogPath) : null;

  const checkpoint = store ? await store.load() : null;
  const steps: WorkflowStepResult[] = checkpoint?.state.steps ?? [];
  const completedSteps: string[] = checkpoint?.state.completedSteps ?? [];
  if (completedSteps.some((role, i) => order[i] !== role)) {
    throw new Error("checkpoint does not match this workflow; refusing unsafe resume");
  }
  let input = steps.at(-1)?.content ?? job;

  for (let i = completedSteps.length; i < order.length; i++) {
    const role = order[i];
    const result = await runCrewRole(broker, innerProvider, role, input, cwd);
    steps.push({ role, content: result.content, handoff: result.handoff });
    completedSteps.push(role);
    if (store) await store.save(role, { completedSteps: [...completedSteps], steps: [...steps] });
    if (events) await events.log("crew.step", `${role} done`);
    if (i < order.length - 1) {
      const next = order[i + 1];
      if (!canHandOff(role, next)) {
        throw new Error(`invalid handoff: ${role} -> ${next}`);
      }
    }
    input = result.content;
  }

  const snap = broker.budget.snapshot();
  return {
    steps,
    completedSteps,
    budget: { committedTokens: snap.committedTokens, committedUsd: snap.committedUsd },
  };
}
