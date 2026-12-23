/**
 * Fixed absolute binary resolution. Candidate evaluation, git worktrees and
 * GitHub PR operations must never rely on PATH lookup: a PATH hijack would
 * let a candidate change which `git`, `npm` or `gh` runs (Sonar S4036).
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

export type BinaryName = "git" | "npm" | "gh";

const ENV_OVERRIDES: Record<BinaryName, string> = {
  git: "NIGHT_SHIFT_GIT_BIN",
  npm: "NIGHT_SHIFT_NPM_BIN",
  gh: "NIGHT_SHIFT_GH_BIN",
};

/** Absolute candidate paths for a binary, in priority order. */
export function binaryCandidates(name: BinaryName, env: NodeJS.ProcessEnv = process.env, execPath: string = process.execPath): string[] {
  const out: string[] = [];
  const override = env[ENV_OVERRIDES[name]];
  if (override && override.startsWith("/")) out.push(override);
  if (name === "git") out.push("/usr/bin/git", "/usr/local/bin/git", "/bin/git");
  if (name === "npm") out.push(join(dirname(execPath), "npm"), "/usr/bin/npm", "/usr/local/bin/npm");
  if (name === "gh") {
    const home = env.HOME ?? "";
    if (home.startsWith("/")) out.push(join(home, ".local", "bin", "gh"));
    out.push("/usr/local/bin/gh", "/usr/bin/gh");
  }
  return out;
}

/** Resolve a binary to an existing absolute path, or throw with the tried candidates. */
export function resolveBinary(
  name: BinaryName,
  env: NodeJS.ProcessEnv = process.env,
  execPath: string = process.execPath,
  exists: (path: string) => boolean = existsSync,
): string {
  const candidates = binaryCandidates(name, env, execPath);
  for (const candidate of candidates) {
    if (candidate.startsWith("/") && exists(candidate)) return candidate;
  }
  throw new Error(`${name} binary not found; set ${ENV_OVERRIDES[name]} to an absolute path (tried: ${candidates.join(", ")})`);
}
