import { rm } from "node:fs/promises";
import { join } from "node:path";
import { bwrapPath } from "./sandbox.ts";
import { runMeteredTirion, type TirionResult } from "./tirion.ts";
import type { SafetyBroker } from "../safety/broker.ts";
import type { LabCandidate } from "../lab/tournament.ts";

/**
 * bubblewrap flags that confine the Tirion CLI: read-only root, writable
 * candidate worktree, scratch HOME (hides ~/.ssh, ~/.config, ~/.git-credentials,
 * etc.), tmpfs /tmp. Network stays available by default because Tirion must
 * reach the loopback SafetyBroker proxy; set allowNetwork: false to cut it
 * entirely (the metered executor refuses that mode — it needs loopback).
 *
 * NOTE: the root filesystem is still readable. This narrows the blast radius;
 * it does not make Tirion trusted.
 */
export function buildTirionSandboxPrefix(worktree: string, options: { allowNetwork?: boolean; home?: string } = {}): string[] {
  const bwrap = bwrapPath();
  if (!bwrap) throw new Error("bubblewrap not found in known absolute locations");
  const home = options.home ?? process.env.HOME ?? "/tmp";
  const args = [
    "--ro-bind", "/", "/",
    "--tmpfs", "/tmp",
    "--tmpfs", home,
    "--bind", worktree, worktree,
    "--dev-bind", "/dev", "/dev",
    "--die-with-parent",
    "--unshare-pid",
    "--unshare-ipc",
    "--chdir", worktree,
  ];
  if (options.allowNetwork === false) args.push("--unshare-net");
  return args;
}

/** Full argv for a plain sandboxed `tirion --prompt` launch (inspection helper). */
export function buildTirionSandboxArgs(worktree: string, prompt: string, options: { allowNetwork?: boolean; home?: string } = {}): string[] {
  return [...buildTirionSandboxPrefix(worktree, options), "--", "tirion", "--prompt", prompt];
}

/**
 * Executor for the Tirion candidate arena that runs Tirion inside bubblewrap
 * AND routes its provider requests through the loopback brokered proxy, so
 * every candidate model request is budget-gated and metered per call. The
 * generated TIRION_HOME lives inside the worktree (the sandbox masks /tmp and
 * $HOME) and is removed after the run.
 *
 * Unattended execution still requires the live-provider demonstration:
 * TIRION_PER_CALL_METERING stays false until that exists.
 */
export function createSandboxedTirionExecutor(options: {
  broker?: SafetyBroker;
  timeoutMs?: number;
  allowNetwork?: boolean;
  agentId?: string;
  maxOutputTokens?: number;
  upstreamBaseUrl?: string;
  upstreamApiKeyEnv?: string;
  onRequest?: Parameters<typeof runMeteredTirion>[0]["onRequest"];
}): (worktree: string, candidate: LabCandidate) => Promise<{ summary: string; metering: TirionResult["metering"]; requests: number }> {
  const bwrap = bwrapPath();
  if (!bwrap) throw new Error("bubblewrap is required for sandboxed Tirion execution");
  const timeout = options.timeoutMs ?? 30 * 60 * 1000;
  return async (worktree, candidate) => {
    if (!options.broker) {
      throw new Error("sandboxed Tirion requires a SafetyBroker: provider requests are metered through the loopback proxy");
    }
    if (options.allowNetwork === false) {
      throw new Error("metered Tirion needs loopback access to the broker proxy; allowNetwork:false is not supported");
    }
    const prompt = `Implement candidate ${candidate.id}: ${candidate.description}. Change only what is required. Do not push, merge, or deploy.`.slice(0, 8000);
    const homeDir = join(worktree, ".night-shift-tirion-home");
    try {
      const result = await runMeteredTirion({
        stage: "implement",
        broker: options.broker,
        cwd: worktree,
        prompt,
        agentId: options.agentId ?? "tirion-arena",
        scope: { candidate: candidate.id },
        homeDir,
        timeoutMs: timeout,
        maxOutputTokens: options.maxOutputTokens,
        upstreamBaseUrl: options.upstreamBaseUrl,
        upstreamApiKeyEnv: options.upstreamApiKeyEnv,
        onRequest: options.onRequest,
        wrap: (bin, args) => ({ file: bwrap, args: [...buildTirionSandboxPrefix(worktree), "--", bin, ...args] }),
      });
      return { summary: result.stdout.slice(0, 2000), metering: result.metering, requests: result.requests.length };
    } finally {
      await rm(homeDir, { recursive: true, force: true });
    }
  };
}
