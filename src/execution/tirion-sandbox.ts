import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { bwrapPath } from "./sandbox.ts";
import { scrubEnv, type TirionEstimate } from "./tirion.ts";
import type { SafetyBroker } from "../safety/broker.ts";
import type { LabCandidate } from "../lab/tournament.ts";

const execFileAsync = promisify(execFile);

/**
 * Build the argv that confines the Tirion CLI with bubblewrap:
 * read-only root, writable candidate worktree, scratch HOME (hides
 * ~/.ssh, ~/.config, ~/.git-credentials, etc.), tmpfs /tmp, scrubbed
 * environment. Network stays available by default because Tirion must
 * reach its provider; set allowNetwork: false to cut it entirely.
 *
 * NOTE: the root filesystem is still readable, and Tirion is a real
 * provider-calling process. This narrows the blast radius; it does not
 * make Tirion trusted.
 */
export function buildTirionSandboxArgs(worktree: string, prompt: string, options: { allowNetwork?: boolean; home?: string } = {}): string[] {
  const bwrap = bwrapPath();
  if (!bwrap) throw new Error("bubblewrap not found in known absolute locations");
  const home = options.home ?? process.env.HOME ?? "/tmp";
  const args = [
    "--ro-bind", "/", "/",
    "--tmpfs", "/tmp",
    "--tmpfs", home,
    "--bind", worktree, worktree,
    "--dev-bind", "/dev", "/dev",
    "--proc", "/proc",
    "--die-with-parent",
    "--chdir", worktree,
  ];
  if (options.allowNetwork === false) args.push("--unshare-net");
  args.push("--", "tirion", "--prompt", prompt);
  return args;
}

/**
 * Executor for the Tirion candidate arena that runs Tirion itself inside
 * the sandbox. Use this (not an arbitrary closure) for unattended runs.
 * Reservation-only accounting, same as runTirion: NOT per-call metering.
 */
export function createSandboxedTirionExecutor(options: {
  broker?: SafetyBroker;
  estimate?: TirionEstimate;
  timeoutMs?: number;
  allowNetwork?: boolean;
  agentId?: string;
}): (worktree: string, candidate: LabCandidate) => Promise<{ summary: string }> {
  const bwrap = bwrapPath();
  if (!bwrap) throw new Error("bubblewrap is required for sandboxed Tirion execution");
  const timeout = options.timeoutMs ?? 30 * 60 * 1000;
  return async (worktree, candidate) => {
    const prompt = `Implement candidate ${candidate.id}: ${candidate.description}. Change only what is required. Do not push, merge, or deploy.`.slice(0, 8000);
    const args = buildTirionSandboxArgs(worktree, prompt, { allowNetwork: options.allowNetwork });
    const env = scrubEnv(process.env);
    const spawn = () => execFileAsync(bwrap, args, { cwd: worktree, env, timeout, maxBuffer: 16 * 1024 * 1024 });
    if (!options.broker) {
      const { stdout } = await spawn();
      return { summary: stdout.slice(0, 2000) };
    }
    const estimate = options.estimate ?? { tokens: 2_000, usd: 0.05 };
    const out = await options.broker.run(estimate, async () => {
      const { stdout } = await spawn();
      return { result: { stdout }, actualTokens: estimate.tokens, actualUsd: estimate.usd };
    }, options.agentId ?? "tirion-arena");
    return { summary: out.stdout.slice(0, 2000) };
  };
}
