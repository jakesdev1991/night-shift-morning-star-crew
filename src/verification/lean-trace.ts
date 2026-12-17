import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import type { SafetyBroker } from "../safety/broker.ts";
import { renderLeanTrace } from "../safety/ledger-trace.ts";

const execFileAsync = promisify(execFile);
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;

export interface LeanTraceProof {
  verified: true;
  protocol: "night-shift-budget-ledger/v1";
  completeHistory: boolean;
  eventCount: number;
  headHash: string;
  proofSourceHash: string;
  tokenCapacity: number;
  usdCapacity: number;
  leanVersion: string;
  checkedAt: string;
}

export interface LeanTraceOptions {
  projectDir: string;
  timeoutMs?: number;
}

/**
 * Replay the persisted broker budget journal in Lean's kernel. The generated
 * Lean source contains only numeric action literals derived from the validated
 * hash chain; it never includes model output or workspace source text.
 */
export async function verifyBudgetTraceWithLean(
  broker: SafetyBroker,
  options: LeanTraceOptions,
): Promise<LeanTraceProof> {
  if (!options.projectDir.trim()) throw new Error("Lean project directory is required");
  const timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const trace = broker.budget.traceSnapshot();
  const limits = broker.budget.limitsSnapshot();
  const source = renderLeanTrace(trace, limits.maxTokens, limits.maxUsd);
  const tempDir = await mkdtemp(join(tmpdir(), "night-shift-lean-trace-"));
  const file = join(tempDir, "NightShiftTraceReplay.lean");

  try {
    await writeFile(file, source, { encoding: "utf8", flag: "wx" });
    const build = await execFileAsync("lake", ["build", "CBwK_Budget_Pacer"], {
      cwd: options.projectDir,
      timeout,
      maxBuffer: 2 * 1024 * 1024,
    });
    const check = await execFileAsync("lake", ["env", "lean", file], {
      cwd: options.projectDir,
      timeout,
      maxBuffer: 2 * 1024 * 1024,
    });
    const version = await execFileAsync("lean", ["--version"], {
      cwd: options.projectDir,
      timeout: 10_000,
      maxBuffer: 16 * 1024,
    });
    // Do not retain potentially noisy build output in the proof receipt.
    void build;
    void check;
    return {
      verified: true,
      protocol: "night-shift-budget-ledger/v1",
      completeHistory: trace.completeHistory,
      eventCount: trace.events.length,
      headHash: trace.headHash,
      proofSourceHash: createHash("sha256").update(source).digest("hex"),
      tokenCapacity: limits.maxTokens,
      usdCapacity: limits.maxUsd,
      leanVersion: version.stdout.trim(),
      checkedAt: new Date().toISOString(),
    };
  } catch (error) {
    const e = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string; killed?: boolean };
    const diagnostic = [e.killed ? "Lean trace replay timed out" : e.message, e.stdout, e.stderr]
      .filter(Boolean)
      .join("\n")
      .slice(-6000);
    throw new Error(`Lean budget trace verification failed: ${diagnostic}`);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}
