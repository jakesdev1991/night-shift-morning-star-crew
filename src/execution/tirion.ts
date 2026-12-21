import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { SafetyBroker } from "../safety/broker.ts";

const execFileAsync = promisify(execFile);

/**
 * Per-call metering status for Tirion. The broker reserves a fixed launch
 * allowance, but Tirion's internal provider requests are not metered
 * per call. This constant is load-bearing documentation enforced by tests:
 * it must remain false until a verified per-call accounting path exists.
 */
export const TIRION_PER_CALL_METERING = false as const;

export interface TirionResult {
  stdout: string;
  stderr: string;
  /** Always "reservation-only" until per-call metering is verified. Never "metered". */
  metering: "reservation-only";
}

export interface TirionEstimate {
  tokens: number;
  usd: number;
}

/**
 * Provider keys that must never reach a Tirion subprocess directly.
 * The broker gates the process launch and known credential-like env vars
 * are scrubbed. This does not meter Tirion's internal model requests;
 * unattended execution is not approved until a supported per-call
 * broker/proxy integration is verified.
 */
export const PROVIDER_ENV_KEYS = [
  "NVIDIA_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
  "SONAR_TOKEN",
  "OMEGA_MODEL_API_KEY",
] as const;

const SENSITIVE_ENV_NAME = /(API[_-]?KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTHORIZATION)/i;

/** Copy of `env` with all provider keys removed. */
export function scrubEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const key of Object.keys(out)) {
    if (PROVIDER_ENV_KEYS.includes(key as (typeof PROVIDER_ENV_KEYS)[number]) || SENSITIVE_ENV_NAME.test(key)) {
      delete out[key];
    }
  }
  return out;
}

/**
 * Tirion runs as a real CLI subprocess after a broker reservation; this
 * process-level gate is not per-request spend metering. The child gets a
 * scrubbed environment. Calling without a broker throws
 * unless the operator explicitly opts into supervised unbrokered mode
 * (`NIGHT_SHIFT_ALLOW_UNBROKERED_TIRION=1`), which is for manual,
 * supervised work only — never for unattended runs.
 */
export async function runTirion(
  prompt: string,
  cwd: string,
  options: {
    broker?: SafetyBroker;
    estimate?: TirionEstimate;
    agentId?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<TirionResult> {
  if (!prompt.trim()) throw new Error("tirion prompt must not be empty");
  if (prompt.length > 8_000) throw new Error("tirion prompt exceeds 8000 characters");

  const env = options.env ?? process.env;
  const broker = options.broker;
  const allowUnbrokered = env.NIGHT_SHIFT_ALLOW_UNBROKERED_TIRION === "1";
  if (!broker && !allowUnbrokered) {
    throw new Error(
      "tirion must run through SafetyBroker: pass { broker } or set NIGHT_SHIFT_ALLOW_UNBROKERED_TIRION=1 for supervised manual work",
    );
  }

  const spawn = async (): Promise<TirionResult> => {
    const { stdout, stderr } = await execFileAsync("tirion", ["--prompt", prompt], {
      cwd,
      timeout: 30 * 60 * 1000,
      maxBuffer: 16 * 1024 * 1024,
      env: scrubEnv(env),
    });
    return { stdout, stderr, metering: "reservation-only" };
  };

  if (!broker) return spawn();

  const estimate = options.estimate ?? { tokens: 2_000, usd: 0.05 };
  return broker.run(
    estimate,
    async () => {
      const { stdout, stderr } = await spawn();
      // The CLI does not expose verified per-request usage here. Charge
      // the full reserved allowance rather than treating output bytes as
      // usage. This is accounting for the launch allocation, NOT proof
      // that Tirion's internal provider spend is metered or bounded.
      return {
        result: { stdout, stderr, metering: "reservation-only" },
        actualTokens: estimate.tokens,
        actualUsd: estimate.usd,
      };
    },
    options.agentId ?? "tirion",
  );
}
