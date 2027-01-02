/**
 * Local pre-flight gates. These mirror what the external evaluator checks, so
 * a candidate that fails here is never sent to a timed run. They are NOT a
 * substitute for the official Lean certificate check or the secure replay:
 * every result records which gates ran and which were not run.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ChallengeContract } from "./contract.ts";

export type GateStatus = "pass" | "fail" | "not-run";

export interface Gate {
  id: string;
  status: GateStatus;
  detail: string;
}

export function median(values: number[]): number {
  if (values.length === 0) throw new Error("median of empty sample");
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * Times a verifier command `runs` times (fresh process each run) and compares
 * the median to the cap. `argv` is executed directly, never through a shell.
 */
export function timeVerifier(
  argv: string[],
  contract: ChallengeContract,
  options: { runs?: number; cwd?: string } = {},
): Gate & { samplesMs: number[]; medianMs: number | null } {
  const runs = options.runs ?? contract.caps.verifyRuns;
  if (argv.length === 0) {
    return { id: "verify-time", status: "not-run", detail: "no verifier command configured", samplesMs: [], medianMs: null };
  }
  const samplesMs: number[] = [];
  for (let i = 0; i < runs; i += 1) {
    const start = process.hrtime.bigint();
    const res = spawnSync(argv[0], argv.slice(1), { cwd: options.cwd, stdio: "ignore", timeout: 60_000 });
    const elapsed = Number(process.hrtime.bigint() - start) / 1e6;
    if (res.status !== 0) {
      return {
        id: "verify-time",
        status: "fail",
        detail: `verifier exited ${res.status ?? res.signal} on run ${i + 1}`,
        samplesMs,
        medianMs: null,
      };
    }
    samplesMs.push(elapsed);
  }
  const med = median(samplesMs);
  const cap = contract.caps.verifyMsMedian;
  return {
    id: "verify-time",
    status: med <= cap ? "pass" : "fail",
    detail: `median ${med.toFixed(3)} ms over ${runs} run(s), cap ${cap} ms`,
    samplesMs,
    medianMs: med,
  };
}

function hashTree(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name);
      const st = statSync(abs);
      if (st.isDirectory()) walk(abs);
      else if (st.isFile()) {
        const rel = abs.slice(root.length + 1);
        out.set(rel, createHash("sha256").update(readFileSync(abs)).digest("hex"));
      }
    }
  };
  walk(root);
  return out;
}

/** Byte-identical replay: same file set, same bytes. Returns the first differences. */
export function compareReplay(firstDir: string, replayDir: string): Gate & { differences: string[] } {
  const a = hashTree(firstDir);
  const b = hashTree(replayDir);
  const differences: string[] = [];
  for (const [path, digest] of a) {
    if (!b.has(path)) differences.push(`missing in replay: ${path}`);
    else if (b.get(path) !== digest) differences.push(`bytes differ: ${path}`);
  }
  for (const path of b.keys()) if (!a.has(path)) differences.push(`extra in replay: ${path}`);
  return {
    id: "replay-identical",
    status: differences.length === 0 ? "pass" : "fail",
    detail: differences.length === 0 ? `${a.size} file(s) byte-identical` : `${differences.length} difference(s)`,
    differences: differences.slice(0, 20),
  };
}

/** Every output file must be within the per-output cap, the final proof included. */
export function checkOutputSizes(dir: string, contract: ChallengeContract): Gate & { oversized: string[] } {
  const oversized: string[] = [];
  for (const [path] of hashTree(dir)) {
    if (statSync(join(dir, path)).size > contract.caps.outputBytes) oversized.push(path);
  }
  return {
    id: "output-size",
    status: oversized.length === 0 ? "pass" : "fail",
    detail: oversized.length === 0
      ? `all outputs within ${contract.caps.outputBytes} bytes`
      : `${oversized.length} output(s) over cap`,
    oversized,
  };
}

/** Lean certificate gate: runs a configured build command; it does not reinterpret the result. */
export function leanGate(argv: string[] | undefined, cwd: string): Gate {
  if (!argv || argv.length === 0) {
    return { id: "lean-certificate", status: "not-run", detail: "no Lean build command configured; the official certificate check has not run" };
  }
  const res = spawnSync(argv[0], argv.slice(1), { cwd, stdio: "pipe", timeout: 30 * 60_000, encoding: "utf8" });
  return res.status === 0
    ? { id: "lean-certificate", status: "pass", detail: "build succeeded (local pre-check only)" }
    : { id: "lean-certificate", status: "fail", detail: `build exited ${res.status ?? res.signal}` };
}
