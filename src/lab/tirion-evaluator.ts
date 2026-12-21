import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, rm, writeFile, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attestationEvidence, evidenceBindsCandidate, sha256, type CandidateAttestation } from "./candidate-attestation.ts";
import { resolveSandbox, sandboxCommand } from "../execution/sandbox.ts";
import type { CandidateEvaluation, LabCandidate, LabGate } from "./tournament.ts";

const exec = promisify(execFile);

export interface TirionExecution {
  /** Free-form summary of what the executor did; recorded, not trusted. */
  summary?: string;
}

export interface ArenaVerification {
  gates: LabGate[];
  scores: CandidateEvaluation["scores"];
  regressionRefs?: string[];
}

export interface TirionArenaOptions {
  repo: string;
  baseCommit: string;
  /**
   * Runs the candidate work inside the prepared worktree (cwd = worktree).
   * Injected so tests can use fakes and production can wire Tirion via the
   * broker. NOTE: the existing broker reservation is NOT per-call metering;
   * unattended live runs remain blocked until per-call metering exists.
   */
  execute: (worktree: string, candidate: LabCandidate) => Promise<TirionExecution>;
  testCommand: { file: string; args: string[]; timeoutMs?: number };
  /** Supplies sonar/review gates AFTER the candidate commit exists. Evidence must cite the candidate commit or the gate is failed closed. */
  verify: (candidate: LabCandidate, attestation: CandidateAttestation, worktree: string) => Promise<ArenaVerification>;
  /** Directory for resumable per-candidate records. Omit to disable resume. */
  stateDir?: string;
  keepWorktree?: boolean;
  /**
   * OS sandbox for the candidate test command. "bwrap" (default when
   * available): read-only root, writable worktree + /tmp, no network.
   * "none" requires NIGHT_SHIFT_ALLOW_UNSANDBOXED=1 and is for supervised use only.
   */
  sandbox?: "bwrap" | "none";
  /**
   * The injected executor runs with host privileges unless it is itself
   * sandboxed (see createSandboxedTirionExecutor). Set true only for a
   * sandboxed or otherwise trusted executor (e.g. tests with fakes).
   * Refuses to run otherwise.
   */
  trustedExecutor?: boolean;
}

interface ArenaRecord {
  candidateId: string;
  baseCommit: string;
  status: "done";
  attestation: CandidateAttestation;
  evaluation: CandidateEvaluation;
}

async function recordPath(dir: string, id: string): Promise<string> {
  const safe = id.replace(/[^A-Za-z0-9_.-]/g, "_");
  return join(dir, `${safe}.json`);
}

async function loadRecord(dir: string, candidate: LabCandidate, baseCommit: string): Promise<ArenaRecord | null> {
  try {
    const raw = JSON.parse(await readFile(await recordPath(dir, candidate.id), "utf8")) as ArenaRecord;
    if (raw.status === "done" && raw.baseCommit === baseCommit && raw.attestation?.candidateCommit) return raw;
    return null;
  } catch {
    return null;
  }
}

async function storeRecord(dir: string, record: ArenaRecord): Promise<void> {
  await mkdir(dir, { recursive: true });
  const target = await recordPath(dir, record.candidateId);
  const tmp = `${target}.tmp-${process.pid}`;
  await writeFile(tmp, JSON.stringify(record, null, 2));
  await rename(tmp, target);
}

export function createTirionEvaluator(options: TirionArenaOptions): (candidate: LabCandidate) => Promise<CandidateEvaluation> {
  if (options.trustedExecutor !== true && process.env.NIGHT_SHIFT_ALLOW_UNSANDBOXED_TIRION !== "1") {
    throw new Error(
      "refusing to run an unsandboxed Tirion executor: pass trustedExecutor: true for a sandboxed/known executor (see createSandboxedTirionExecutor) or set NIGHT_SHIFT_ALLOW_UNSANDBOXED_TIRION=1 for supervised use",
    );
  }
  const timeout = options.testCommand.timeoutMs ?? 120_000;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 1_800_000) {
    throw new Error("invalid test timeout");
  }

  return async (candidate: LabCandidate): Promise<CandidateEvaluation> => {
    const base = (await exec("git", ["rev-parse", "--verify", "--end-of-options", `${options.baseCommit}^{commit}`], { cwd: options.repo })).stdout.trim();
    if (!/^[a-f0-9]{40,64}$/.test(base)) throw new Error("invalid base commit");

    if (options.stateDir) {
      const cached = await loadRecord(options.stateDir, candidate, base);
      if (cached) return cached.evaluation; // resume: skip completed candidates entirely
    }

    const dir = await mkdtemp(join(tmpdir(), "tirion-arena-"));
    const worktree = join(dir, "worktree");
    let added = false;
    try {
      await exec("git", ["worktree", "add", "--detach", worktree, base], { cwd: options.repo });
      added = true;

      await options.execute(worktree, candidate);

      await exec("git", ["add", "-A"], { cwd: worktree });
      // An empty diff means the candidate did nothing; still commit so the SHA binds to an empty change honestly.
      await exec("git", ["-c", "user.name=night-shift-arena", "-c", "user.email=night-shift-arena@localhost", "commit", "--allow-empty", "-m", `candidate ${candidate.id}`], { cwd: worktree });
      const candidateCommit = (await exec("git", ["rev-parse", "HEAD"], { cwd: worktree })).stdout.trim();
      const diff = (await exec("git", ["diff", "--binary", `${base}..${candidateCommit}`], { cwd: worktree, maxBuffer: 32_000_000 })).stdout;
      const changed = (await exec("git", ["diff", "--name-only", `${base}..${candidateCommit}`], { cwd: worktree, maxBuffer: 4_000_000 })).stdout.split("\n").filter(Boolean);
      const attestation: CandidateAttestation = {
        baseCommit: base,
        candidateCommit,
        diffSha256: sha256(diff),
        changedPaths: changed,
      };

      let testsPassed = false;
      let testExit: number | null = null;
      let testOutput = "";
      const sandboxMode = resolveSandbox(options.sandbox);
      const testCmd = sandboxMode === "bwrap"
        ? sandboxCommand(worktree, options.testCommand.file, options.testCommand.args)
        : { file: options.testCommand.file, args: options.testCommand.args };
      try {
        const test = await exec(testCmd.file, testCmd.args, { cwd: worktree, timeout, maxBuffer: 1_000_000 });
        testsPassed = true;
        testExit = 0;
        testOutput = `${test.stdout}${test.stderr}`;
      } catch (error) {
        const failure = error as { code?: unknown; stdout?: string; stderr?: string };
        testExit = typeof failure.code === "number" ? failure.code : null;
        testOutput = `${failure.stdout ?? ""}${failure.stderr ?? ""}`;
      }

      const verification = await options.verify(candidate, attestation, worktree);
      const attest = attestationEvidence(attestation);
      const gates: LabGate[] = [
        { name: "tests", state: testsPassed ? "pass" : "fail", evidence: `${attest} exit=${testExit ?? "timeout"} ${testOutput.slice(0, 200)}`.trim() },
        ...verification.gates.map((gate): LabGate => {
          if (gate.name === "tests") return { ...gate, state: "fail", evidence: `${gate.evidence ?? ""} [duplicate tests gate rejected]` };
          // Gates other than tests must carry candidate-bound evidence, or they fail closed.
          if (!evidenceBindsCandidate(gate.evidence, attestation)) {
            return { ...gate, state: "fail", evidence: `${gate.evidence ?? "no evidence"} [not bound to candidate commit ${attestation.candidateCommit}; rejected as stale]` };
          }
          return gate;
        }),
      ];

      const evaluation: CandidateEvaluation = {
        gates,
        changedPaths: changed,
        scores: verification.scores,
        diffRef: `git:${attestation.candidateCommit}`,
        regressionRefs: verification.regressionRefs,
      };
      if (options.stateDir) {
        await storeRecord(options.stateDir, { candidateId: candidate.id, baseCommit: base, status: "done", attestation, evaluation });
      }
      return evaluation;
    } finally {
      if (added && !options.keepWorktree) {
        await exec("git", ["worktree", "remove", "--force", worktree], { cwd: options.repo }).catch(() => undefined);
        await rm(dir, { recursive: true, force: true });
      }
    }
  };
}
