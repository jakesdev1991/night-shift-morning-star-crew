import { createHash } from "node:crypto";
import {
  createOmega,
  echoModel,
  type ModelProvider,
  type OmegaApp,
  type RunOutput,
} from "@future-agi/omega-core";
import { CREW_ROLES } from "./roles.ts";
import { canHandOff } from "./delegation.ts";
import { classifyHandoff } from "./handoffs.ts";
import { createCrewAgents } from "./agents.ts";
import { brokeredProvider } from "./brokered-provider.ts";
import type { SafetyBroker } from "../safety/broker.ts";
import { CheckpointStore } from "../persistence/checkpoints.ts";
import { EventLog } from "../reporting/events.ts";
import { isApprovedLiteLLMAlias } from "./provider-policy.ts";
import { createLiteLLMProvider, requireLiteLLMEnv } from "../routing/litellm.ts";
import { ALIAS_ACCOUNTS, DEFAULT_ROUTES } from "../routing/model-routing.ts";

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

/** Reasoning-model first byte routinely exceeds the Omega 60s default live. */
export const DEFAULT_FIRST_BYTE_TIMEOUT_MS = "240000";
export function firstByteTimeoutMs(env: NodeJS.ProcessEnv): string {
  const raw = env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS?.trim();
  return raw && /^\d+$/.test(raw) ? raw : DEFAULT_FIRST_BYTE_TIMEOUT_MS;
}

/**
 * The crew's production provider: a LiteLLM proxy alias, broker-wrapped by
 * createCrewApp before any agent sees it. Direct provider dispatch was
 * removed 2026-12-24; construction runs the fail-closed LiteLLM preflight
 * (LITELLM_BASE_URL + LITELLM_API_KEY + lint-clean proxy config).
 * NIGHT_SHIFT_CREW_MODEL may select another approved alias.
 */
export function createLiteLLMCrewProvider(env: NodeJS.ProcessEnv = process.env): ModelProvider {
  const { baseUrl } = requireLiteLLMEnv(env);
  const alias = env.NIGHT_SHIFT_CREW_MODEL?.trim() || DEFAULT_ROUTES.proposal.model;
  if (!isApprovedLiteLLMAlias(alias)) {
    throw new Error(`NIGHT_SHIFT_CREW_MODEL must be an approved LiteLLM alias, got ${alias}`);
  }
  // The stall guard resolves OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS from
  // process.env only (proven live 2026-12-22); reasoning models routinely
  // exceed the 60s default first-byte limit.
  process.env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS = firstByteTimeoutMs(env);
  return createLiteLLMProvider({
    baseUrl,
    env,
    route: {
      backend: "litellm",
      model: alias,
      account: ALIAS_ACCOUNTS[alias] ?? "default",
      maxOutputTokens: DEFAULT_ROUTES.proposal.maxOutputTokens,
      reason: "crew provider alias",
      pricing: DEFAULT_ROUTES.proposal.pricing,
    },
  });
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
async function runRoleOnApp(app: OmegaApp, role: string, input: string): Promise<CrewRunResult> {
  if (!CREW_ROLES.some((candidate) => candidate.name === role)) {
    throw new Error(`unknown crew role: ${role}`);
  }
  // maxHandoffs: 0 surfaces a request without routing past controller policy.
  const output = await app.run(role, input, { maxHandoffs: 0 });
  return toCrewResult(role, output);
}

export async function runCrewRole(
  broker: SafetyBroker,
  innerProvider: ModelProvider,
  role: string,
  input: string,
  cwd: string,
): Promise<CrewRunResult> {
  return runRoleOnApp(createCrewApp(broker, innerProvider, cwd), role, input);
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
  const agents = createCrewAgents(innerProvider.id, cwd, broker);
  const provider = brokeredProvider(innerProvider, broker, "crew");
  return createOmega({ agents, providers: [provider], defaultAgent: "investigator" });
}

export interface WorkflowStepResult {
  role: string;
  content: string;
  /** Omega's requested handoff, if one was returned. */
  handoff: string | null;
  /** The controller-approved next role; this is policy-driven, not agent-selected. */
  nextRole: string | null;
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
  const jobFingerprint = createHash("sha256").update(`${cwd}\0${job}`).digest("hex");
  const store = options.checkpointPath
    ? new CheckpointStore<{ jobFingerprint: string; completedSteps: string[]; steps: WorkflowStepResult[] }>(options.checkpointPath)
    : null;
  const events = options.eventLogPath ? new EventLog(options.eventLogPath) : null;

  const checkpoint = store ? await store.load() : null;
  if (checkpoint && checkpoint.state.jobFingerprint !== jobFingerprint) {
    throw new Error("checkpoint belongs to a different job or workspace; refusing unsafe resume");
  }
  const steps: WorkflowStepResult[] = checkpoint?.state.steps ?? [];
  const completedSteps: string[] = checkpoint?.state.completedSteps ?? [];
  if (
    completedSteps.length > order.length ||
    completedSteps.some((role, i) => order[i] !== role) ||
    steps.length !== completedSteps.length ||
    steps.some((step, i) => step.role !== completedSteps[i] || step.nextRole !== (order[i + 1] ?? null))
  ) {
    throw new Error("checkpoint is inconsistent with this workflow; refusing unsafe resume");
  }
  let input = steps.at(-1)?.content ?? job;
  const app = completedSteps.length < order.length ? createCrewApp(broker, innerProvider, cwd) : null;

  for (let i = completedSteps.length; i < order.length; i++) {
    const role = order[i];
    const result = await runRoleOnApp(app!, role, input);
    const next = order[i + 1] ?? null;
    if (next && !canHandOff(role, next)) {
      throw new Error(`controller policy has invalid transition: ${role} -> ${next}`);
    }
    const verdict = classifyHandoff(result.handoff, next);
    if (verdict === "conflicting") {
      throw new Error(`conflicting handoff: Omega requested ${role} -> ${result.handoff}, but controller policy requires ${next ?? "workflow completion"}`);
    }
    if (verdict === "missing" && events) {
      await events.log("crew.handoff.missing", `${role} requested no handoff; controller routes to ${next}`);
    }
    steps.push({ role, content: result.content, handoff: result.handoff, nextRole: next });
    completedSteps.push(role);
    if (store) {
      await store.save(role, {
        jobFingerprint,
        completedSteps: [...completedSteps],
        steps: [...steps],
      });
    }
    if (events) await events.log("crew.step", `${role} done; controller next=${next ?? "complete"}`);
    input = result.content;
  }

  const snap = broker.budget.snapshot();
  return {
    steps,
    completedSteps,
    budget: { committedTokens: snap.committedTokens, committedUsd: snap.committedUsd },
  };
}
