import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

const BWRAP_CANDIDATES = ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"];

/** Resolve bwrap to a fixed absolute path (never PATH lookup). */
export function bwrapPath(): string | null {
  for (const candidate of BWRAP_CANDIDATES) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export interface SandboxedCommand {
  file: string;
  args: string[];
}

export function bwrapAvailable(): boolean {
  const bwrap = bwrapPath();
  if (!bwrap) return false;
  try {
    execFileSync(bwrap, ["--version"], { stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Wrap a command in a bubblewrap sandbox: whole filesystem read-only except
 * the candidate worktree and /tmp; no network; PID namespace; dies with parent.
 * The candidate cannot read the host's other files for writing, exfiltrate
 * over the network, or write outside its worktree. It can still read world-
 * readable files (e.g. /etc); secrets must not live there.
 */
export function sandboxCommand(
  worktree: string,
  file: string,
  args: string[],
  options: { allowNetwork?: boolean } = {},
): SandboxedCommand {
  if (!existsSync(worktree)) throw new Error(`sandbox worktree does not exist: ${worktree}`);
  const bwrapArgs = [
    "--ro-bind", "/", "/",
    "--tmpfs", "/tmp",
    "--bind", worktree, worktree,
    "--dev-bind", "/dev", "/dev",
    "--die-with-parent",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--chdir", worktree,
    ...(options.allowNetwork ? [] : ["--unshare-net"]),
    "--",
    file,
    ...args,
  ];
  const bwrap = bwrapPath();
  if (!bwrap) throw new Error("bubblewrap not found in known absolute locations");
  return { file: bwrap, args: bwrapArgs };
}

/**
 * Resolve how a command must be executed for candidate code.
 * - "bwrap" (default when available): sandbox required; throws if unavailable.
 * - "none": explicit opt-out; only for trusted, supervised contexts.
 */
export function resolveSandbox(
  mode: "bwrap" | "none" | undefined,
  env: NodeJS.ProcessEnv = process.env,
): "bwrap" | "none" {
  if (mode === "none") {
    if (env.NIGHT_SHIFT_ALLOW_UNSANDBOXED !== "1") {
      throw new Error("unsandboxed candidate execution requires NIGHT_SHIFT_ALLOW_UNSANDBOXED=1 (supervised use only)");
    }
    return "none";
  }
  if (mode === "bwrap" || mode === undefined) {
    if (bwrapAvailable()) return "bwrap";
    if (env.NIGHT_SHIFT_ALLOW_UNSANDBOXED === "1") return "none";
    throw new Error("bubblewrap (bwrap) is required for candidate execution; install it or set NIGHT_SHIFT_ALLOW_UNSANDBOXED=1 for supervised runs");
  }
  throw new Error(`unknown sandbox mode: ${String(mode)}`);
}
