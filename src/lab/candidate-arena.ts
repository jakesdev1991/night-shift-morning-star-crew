/**
 * The candidate arena: real evaluation of implemented synthesis variants.
 *
 * For each candidate carrying an implementation patch this module:
 *   1. creates an isolated git worktree at the base commit on a candidate branch,
 *   2. applies the patch (`git apply`), observes the changed paths and commits them,
 *   3. runs the real check suite (typecheck + tests) in that worktree,
 *   4. reviews the applied diff deterministically (scope, size, secret scan),
 *   5. pushes the candidate commit and opens a draft PR so SonarCloud analyzes
 *      exactly that revision, then waits for the candidate-bound quality gate.
 *
 * Every gate carries evidence binding the candidate commit and diff hash.
 * A gate that cannot run is reported as `fail` with the real reason; there
 * is no `unknown` verdict in this path.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveBinary } from "../execution/binaries.ts";
import { attestationEvidence, sha256, type CandidateAttestation } from "./candidate-attestation.ts";
import type { CandidateEvaluation, LabCandidate, LabGate } from "./tournament.ts";
import { reviewDiff } from "../verification/diff-review.ts";
import { PATCH_APPLY_MODES } from "./worktree.ts";
import { resolveSandbox, sandboxCommand } from "../execution/sandbox.ts";
import type { SonarVerification } from "../verification/candidate-sonar.ts";

const execFileAsync = promisify(execFile);

export interface CheckOutcome {
  passed: boolean;
  exitCode: number | null;
  evidence: string;
}

export interface ArenaPull {
  candidateId: string;
  prNumber: number;
  prUrl: string;
  branch: string;
  candidateCommit: string;
  diffSha256: string;
}

export interface CandidateArenaDeps {
  repoRoot: string;
  baseCommit: string;
  worktreeRoot?: string;
  /** Max candidates per arena that may push a PR for Sonar verification. */
  maxSonarCandidates?: number;
  nodeModulesSource?: string;
  runChecks?: (worktree: string) => Promise<CheckOutcome>;
  pushAndOpenPr: (input: { worktree: string; branch: string; commit: string; candidateId: string; title: string; body: string }) => Promise<{ prNumber: number; prUrl: string }>;
  verifySonar: (input: { baseCommit: string; candidateCommit: string; diffSha256: string; changedPaths: string[]; prNumber: number; branch: string }) => Promise<SonarVerification>;
  onEvent?: (type: string, data: Record<string, unknown>) => void | Promise<void>;
  keepWorktrees?: boolean;
  branchPrefix?: string;
}

export interface CandidateArena {
  evaluate: (candidate: LabCandidate) => Promise<CandidateEvaluation>;
  pulls: () => ArenaPull[];
}

interface GitResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

const clamp01 = (value: number): number => Math.max(0, Math.min(1, value));
const round3 = (value: number): number => Math.round(value * 1000) / 1000;

/** Deterministically rank eligible candidates from measured diff size. Gates decide eligibility. */
export function candidateScores(changedPaths: string[], addedLines: number, removedLines: number): CandidateEvaluation["scores"] {
  const changedLines = addedLines + removedLines;
  return {
    maintainability: round3(clamp01(1 - changedPaths.length / 8)),
    simplicity: round3(clamp01(1 - changedLines / 80)),
    impact: round3(clamp01(changedPaths.length / 4)), // breadth, not line count: a 2-line security fix is not low-impact
  };
}

export function buildCandidatePrBody(options: {
  attestation: CandidateAttestation;
  addedLines: number;
  removedLines: number;
  reviewReasons: string[];
  checksEvidence: string;
}): string {
  const att = options.attestation;
  return [
    "Automated candidate from the Night Shift candidate arena.",
    "",
    `- base commit: ${att.baseCommit}`,
    `- candidate commit: ${att.candidateCommit}`,
    `- diff sha256: ${att.diffSha256}`,
    `- changed paths: ${att.changedPaths.join(", ") || "(none)"}`,
    `- diff size: +${options.addedLines} -${options.removedLines}`,
    "",
    "This PR is merged only when the tests, SonarCloud candidate-bound quality gate and deterministic diff review are all green.",
    `Checks: ${options.checksEvidence.slice(0, 400)}`,
    ...(options.reviewReasons.length ? [`Review: ${options.reviewReasons.join("; ")}`] : []),
  ].join("\n");
}

/** Default real check runner: typecheck then tests with the absolute npm binary. */
/** Env allowlist for untrusted candidate code: never provider credentials. */
export function candidateCheckEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { HOME: "/nonexistent", CI: "1", npm_config_cache: ".npm-cache", NS_CANDIDATE_SANDBOX: "1" };
  for (const key of ["PATH", "LANG", "LC_ALL", "TERM"]) if (env[key] !== undefined) out[key] = env[key];
  return out;
}

export async function runCandidateChecks(worktree: string): Promise<CheckOutcome> {
  const npm = resolveBinary("npm");
  const mode = process.env.NS_CANDIDATE_SANDBOX === "1" ? "none" : resolveSandbox(undefined); // already inside candidate bwrap: nested unshare fails
  const step = async (args: string[], timeoutMs: number): Promise<{ ok: boolean; exitCode: number | null; output: string }> => {
    try {
      const cmd = mode === "bwrap" ? sandboxCommand(worktree, npm, args) : { file: npm, args };
      const result = await execFileAsync(cmd.file, cmd.args, { cwd: worktree, timeout: timeoutMs, maxBuffer: 8_000_000, env: candidateCheckEnv() });
      return { ok: true, exitCode: 0, output: `${result.stdout}${result.stderr}` };
    } catch (error) {
      const failure = error as { code?: unknown; stdout?: string; stderr?: string; killed?: boolean };
      const output = `${failure.stdout ?? ""}${failure.stderr ?? ""}${failure.killed ? "\n[command timed out]" : ""}`;
      return { ok: false, exitCode: typeof failure.code === "number" ? failure.code : null, output };
    }
  };
  const typecheck = await step(["run", "typecheck"], 300_000);
  if (!typecheck.ok) {
    return { passed: false, exitCode: typecheck.exitCode, evidence: `typecheck exit=${typecheck.exitCode ?? "null"} ${typecheck.output.trim().slice(-400)}` };
  }
  const test = await step(["test"], 600_000);
  const summary = test.output
    .split("\n")
    .filter((line) => /^ℹ (tests|pass|fail|duration_ms) /.test(line))
    .map((line) => line.trim())
    .join("; ");
  return {
    passed: test.ok,
    exitCode: test.exitCode,
    evidence: `typecheck exit=0; test exit=${test.exitCode ?? "null"}; ${(summary || test.output.trim().slice(-400)).slice(0, 600)}`,
  };
}

function gitEnv(): NodeJS.ProcessEnv {
  // git needs HOME for the credential store; no provider keys are forwarded.
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["HOME", "PATH", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_ASKPASS", "SSH_AUTH_SOCK", "TMPDIR"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

export function createCandidateArena(deps: CandidateArenaDeps): CandidateArena {
  if (!deps.repoRoot.trim()) throw new Error("candidate arena requires a repoRoot");
  const git = resolveBinary("git");
  const baseCommit = deps.baseCommit.trim();
  if (!/^[a-f0-9]{40,64}$/.test(baseCommit)) throw new Error(`candidate arena base commit must be a full object id, got: ${deps.baseCommit}`);
  const worktreeRoot = deps.worktreeRoot ?? join(deps.repoRoot, ".forge", "candidates");
  const nodeModulesSource = deps.nodeModulesSource ?? join(deps.repoRoot, "node_modules");
  const maxSonarCandidates = deps.maxSonarCandidates ?? 2;
  if (!Number.isSafeInteger(maxSonarCandidates) || maxSonarCandidates < 0) throw new Error("invalid maxSonarCandidates");
  const branchPrefix = deps.branchPrefix ?? "arena";
  const pulls: ArenaPull[] = [];
  let sonarSlots = maxSonarCandidates;
  let sequence = 0;

  const emit = async (type: string, data: Record<string, unknown>): Promise<void> => {
    await deps.onEvent?.(type, data);
  };

  const runGit = async (args: string[], cwd: string): Promise<GitResult> => {
    try {
      const result = await execFileAsync(git, args, { cwd, maxBuffer: 16_000_000, env: gitEnv(), timeout: 180_000 });
      return { ok: true, exitCode: 0, stdout: result.stdout, stderr: result.stderr };
    } catch (error) {
      const failure = error as { code?: unknown; stdout?: string; stderr?: string };
      return {
        ok: false,
        exitCode: typeof failure.code === "number" ? failure.code : null,
        stdout: failure.stdout ?? "",
        stderr: failure.stderr ?? "",
      };
    }
  };

  const failedGates = (reason: string): { gates: LabGate[]; changedPaths: string[]; scores: CandidateEvaluation["scores"] } => ({
    changedPaths: [],
    scores: { maintainability: 0, simplicity: 0, impact: 0 },
    gates: [
      { name: "tests", state: "fail", evidence: `implementation failed: ${reason}` },
      { name: "sonar", state: "fail", evidence: "sonar:not-requested(implementation failed; no candidate commit exists)" },
      { name: "review", state: "fail", evidence: "review:not-requested(implementation failed; no diff exists)" },
    ],
  });

  const evaluate = async (candidate: LabCandidate): Promise<CandidateEvaluation> => {
    if (candidate.implementationError || !candidate.patch?.trim()) {
      const reason = candidate.implementationError ?? "no implementation patch was supplied for this candidate";
      await emit("evolution.candidate_rejected", { candidateId: candidate.id, reason: reason.slice(0, 300) });
      return failedGates(reason);
    }
    const patch = candidate.patch;
    const safeId = candidate.id.replace(/[^a-zA-Z0-9-]+/g, "-").toLowerCase().slice(0, 48);
    sequence += 1;
    const branch = `${branchPrefix}/${baseCommit.slice(0, 8)}/${safeId}-${Date.now().toString(36)}-${sequence}`;
    await mkdir(worktreeRoot, { recursive: true });
    const worktree = join(worktreeRoot, `candidate-${safeId}-${sequence}-${Date.now().toString(36)}`);
    const patchDir = await mkdtemp(join(tmpdir(), "ns-candidate-patch-"));
    const patchFile = join(patchDir, "candidate.patch");
    let worktreeAdded = false;
    let branchCreated = false;
    try {
      await writeFile(patchFile, patch, { mode: 0o400 });
      const add = await runGit(["worktree", "add", "-b", branch, worktree, baseCommit], deps.repoRoot);
      if (!add.ok) {
        const reason = `git worktree add failed: ${(add.stderr || add.stdout).trim().slice(0, 200)}`;
        await emit("evolution.candidate_worktree_failed", { candidateId: candidate.id, reason });
        return failedGates(reason);
      }
      worktreeAdded = true;
      branchCreated = true;
      if (existsSync(nodeModulesSource)) {
        try {
          await symlink(nodeModulesSource, join(worktree, "node_modules"));
        } catch {
          // A missing dependency link surfaces as a check failure below.
        }
      }
      // Apply with the same fallback chain previewPatch used: strict first,
      // then hunk recount, then whitespace-tolerant recount.
      let appliedArgs: readonly string[] = [];
      let appliedMode = "";
      let applyFailure: GitResult | null = null;
      for (const candidateMode of PATCH_APPLY_MODES) {
        const check = await runGit(["apply", "--check", ...candidateMode, "--", patchFile], worktree);
        if (!check.ok) {
          applyFailure = check;
          continue;
        }
        const applied = await runGit(["apply", ...candidateMode, "--", patchFile], worktree);
        if (!applied.ok) {
          applyFailure = applied;
          continue;
        }
        appliedArgs = candidateMode;
        appliedMode = candidateMode.join(" ").trim() || "strict";
        applyFailure = null;
        break;
      }
      if (applyFailure) {
        const reason = `patch does not apply: ${(applyFailure.stderr || applyFailure.stdout).trim().slice(0, 300)}`;
        await emit("evolution.candidate_patch_failed", { candidateId: candidate.id, gitStatus: errorEvidence(applyFailure) });
        return failedGates(reason);
      }
      // The changed paths come from the patch itself (`git apply --numstat`
      // with the same mode), never from the worktree status: a linked
      // node_modules directory is untracked and must never enter the commit.
      const numstat = await runGit(["apply", "--numstat", ...appliedArgs, "--", patchFile], worktree);
      const changedPaths = numstat.stdout
        .split("\n")
        .map((line) => line.split("\t"))
        .filter((parts) => parts.length >= 3 && parts[2].trim())
        .map((parts) => parts[2].trim());
      if (changedPaths.length === 0) {
        const reason = "patch applied but changed no files";
        await emit("evolution.candidate_patch_failed", { candidateId: candidate.id, reason });
        return failedGates(reason);
      }
      await runGit(["add", "--", ...changedPaths], worktree);
      const diff = await runGit(["diff", "--cached", "--binary", "--", "."], worktree);
      const diffText = diff.stdout;
      const diffSha256 = sha256(diffText);
      const message = `candidate ${candidate.id}: ${candidate.description.slice(0, 72)}`;
      const commit = await runGit(
        ["-c", "user.name=Night Shift Arena", "-c", "user.email=arena@night-shift.invalid", "commit", "-q", "-m", message],
        worktree,
      );
      if (!commit.ok) {
        const reason = `git commit failed: ${(commit.stderr || commit.stdout).trim().slice(0, 200)}`;
        await emit("evolution.candidate_commit_failed", { candidateId: candidate.id, reason });
        return failedGates(reason);
      }
      const head = await runGit(["rev-parse", "HEAD"], worktree);
      const candidateCommit = head.stdout.trim();
      if (!/^[a-f0-9]{40,64}$/.test(candidateCommit)) {
        return failedGates(`could not resolve candidate commit: ${candidateCommit.slice(0, 80)}`);
      }
      const attestation: CandidateAttestation = { baseCommit, candidateCommit, diffSha256, changedPaths };

      const checks = await (deps.runChecks ?? runCandidateChecks)(worktree);
      const testsGate: LabGate = {
        name: "tests",
        state: checks.passed ? "pass" : "fail",
        evidence: `${attestationEvidence(attestation)} patch=${appliedMode} checks: ${checks.evidence}`,
      };
      const review = reviewDiff({ diff: diffText, changedPaths });
      const reviewGate: LabGate = {
        name: "review",
        state: review.approved ? "pass" : "fail",
        evidence: `${attestationEvidence(attestation)} review: diff=${review.checklist.diffReviewed} secrets=${review.checklist.noSecretsInDiff} scope=${review.checklist.scopeBounded} files=${changedPaths.length} lines=+${review.addedLines}/-${review.removedLines}${review.reasons.length ? ` (${review.reasons.join("; ").slice(0, 240)})` : ""}`,
      };

      let sonarGate: LabGate;
      if (!checks.passed) {
        sonarGate = { name: "sonar", state: "fail", evidence: `${attestationEvidence(attestation)} sonar:not-requested(check gate failed)` };
      } else if (!review.approved) {
        sonarGate = { name: "sonar", state: "fail", evidence: `${attestationEvidence(attestation)} sonar:not-requested(review gate failed)` };
      } else if (sonarSlots <= 0) {
        sonarGate = {
          name: "sonar",
          state: "fail",
          evidence: `${attestationEvidence(attestation)} sonar:not-requested(candidate PR limit ${maxSonarCandidates} reached for this arena)`,
        };
      } else {
        sonarSlots -= 1;
        const title = `candidate ${candidate.id}: ${candidate.description.slice(0, 60)}`;
        const body = buildCandidatePrBody({
          attestation,
          addedLines: review.addedLines,
          removedLines: review.removedLines,
          reviewReasons: review.reasons,
          checksEvidence: checks.evidence,
        });
        try {
          const pr = await deps.pushAndOpenPr({ worktree, branch, commit: candidateCommit, candidateId: candidate.id, title, body });
          pulls.push({ candidateId: candidate.id, prNumber: pr.prNumber, prUrl: pr.prUrl, branch, candidateCommit, diffSha256 });
          await emit("evolution.candidate_pr", {
            candidateId: candidate.id,
            prNumber: pr.prNumber,
            prUrl: pr.prUrl,
            branch,
            candidateCommit,
            diffSha256,
          });
          const verdict = await deps.verifySonar({ baseCommit, candidateCommit, diffSha256, changedPaths, prNumber: pr.prNumber, branch });
          sonarGate = { name: "sonar", state: verdict.ok ? "pass" : "fail", evidence: verdict.evidence };
          await emit("evolution.candidate_sonar", {
            candidateId: candidate.id,
            prNumber: pr.prNumber,
            ok: verdict.ok,
            analysisId: verdict.analysisId,
            gateStatus: verdict.gateStatus,
            reason: verdict.reason.slice(0, 300),
          });
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          sonarGate = { name: "sonar", state: "fail", evidence: `${attestationEvidence(attestation)} sonar:error(${reason.slice(0, 240)})` };
          await emit("evolution.candidate_pr_failed", { candidateId: candidate.id, error: reason.slice(0, 300) });
        }
      }

      const scores = candidateScores(changedPaths, review.addedLines, review.removedLines);
      await emit("evolution.candidate_evaluated", {
        candidateId: candidate.id,
        candidateCommit,
        diffSha256,
        changedPaths,
        gates: [testsGate, sonarGate, reviewGate].map((gate) => `${gate.name}:${gate.state}`),
        scores,
      });
      return {
        changedPaths,
        gates: [testsGate, sonarGate, reviewGate],
        scores,
        diffRef: `commit:${candidateCommit} diff:${diffSha256}`,
        ...(checks.passed ? {} : { regressionRefs: [`checks:${checks.exitCode ?? "null"}`] }),
      };
    } finally {
      await rm(patchDir, { recursive: true, force: true });
      if (worktreeAdded && !deps.keepWorktrees) {
        await runGit(["worktree", "remove", "--force", worktree], deps.repoRoot);
      }
      if (branchCreated && !deps.keepWorktrees) {
        await runGit(["branch", "-D", branch], deps.repoRoot);
      }
    }
  };

  return { evaluate, pulls: () => [...pulls] };
}

function errorEvidence(result: GitResult): string {
  return (result.stderr || result.stdout).trim().slice(0, 200);
}
