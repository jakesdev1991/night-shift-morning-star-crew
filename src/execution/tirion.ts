import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { SafetyBroker } from "../safety/broker.ts";

const execFileAsync = promisify(execFile);

export interface TirionResult {
  stdout: string;
  stderr: string;
}

export interface TirionEstimate {
  tokens: number;
  usd: number;
}

/**
 * Provider keys that must never reach a Tirion subprocess directly.
 * Tirion's model usage is accounted through the broker reservation that
 * gates the spawn; handing the raw keys to the child would let it call
 * providers outside the controlled boundary.
 */
export const PROVIDER_ENV_KEYS = [
  "NVIDIA_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
  "SONAR_TOKEN",
] as const;

/** Copy of `env` with all provider keys removed. */
export function scrubEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const key of PROVIDER_ENV_KEYS) delete out[key];
  return out;
}

/**
 * Tirion runs as a real CLI subprocess, but only through the broker.
 * The broker reserves budget before the spawn and commits actuals after;
 * the child gets a scrubbed environment. Calling without a broker throws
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
    return { stdout, stderr };
  };

  if (!broker) return spawn();

  const estimate = options.estimate ?? { tokens: 2_000, usd: 0.05 };
  return broker.run(
    estimate,
    async () => {
      const { stdout, stderr } = await spawn();
      // Tirion usage is estimated from output size until the CLI reports
      // real usage; the reservation still bounds the spend.
      const tokens = Math.ceil((stdout.length + stderr.length) / 4);
      return { result: { stdout, stderr }, actualTokens: tokens, actualUsd: estimate.usd };
    },
    options.agentId ?? "tirion",
  );
}
