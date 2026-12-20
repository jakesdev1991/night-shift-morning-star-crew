import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { runTournament, renderTournamentReplay } from "../src/lab/tournament.ts";
import { trialPatch } from "../src/lab/worktree.ts";

const candidates = [
  { id: "a", description: "simple", changedPaths: ["src/a.ts"] },
  { id: "b", description: "risky", changedPaths: ["src/safety/b.ts"] },
];
const pass = (changedPaths = ["src/a.ts"]) => ({ changedPaths, gates: ["tests", "sonar", "review"].map((name) => ({ name, state: "pass" as const, evidence: `artifact:${name}` })), scores: { maintainability: 1, simplicity: 1, impact: 1 } });
test("evolution tournament never lets scores override gates or sensitive path approval", async () => {
  const result = await runTournament({ mission: { kind: "evolution", goal: "improve API", baseCommit: "abc" }, candidates, maxCandidates: 2, evaluate: async (candidate) => pass(candidate.changedPaths) });
  assert.equal(result.winnerId, "a");
  assert.match(result.candidates[1].decision, /human-approval/);
  assert.match(renderTournamentReplay(result), /Winner: a/);
  const failed = await runTournament({ mission: { kind: "repair", goal: "fix", baseCommit: "abc" }, candidates: [candidates[0]], maxCandidates: 1, evaluate: async () => ({ ...pass(), gates: [{ name: "tests", state: "fail", evidence: "test output" }] }) });
  assert.equal(failed.status, "blocked");
  assert.equal(failed.winnerId, null);
});
test("candidate work limit reports partial and does not dispatch extra work", async () => {
  let calls = 0;
  const result = await runTournament({ mission: { kind: "repair", goal: "fix", baseCommit: "abc" }, candidates, maxCandidates: 1, evaluate: async () => { calls++; return pass(); } });
  assert.equal(calls, 1); assert.equal(result.status, "partial"); assert.equal(result.winnerId, "a");
});
test("patch trial executes a real test in a temporary detached worktree", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lab-test-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  try {
    git("init", "-q"); git("config", "user.email", "test@example.invalid"); git("config", "user.name", "Test");
    await writeFile(join(dir, "value.txt"), "old\n"); git("add", "value.txt"); git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD").trim();
    await writeFile(join(dir, "value.txt"), "new\n"); const patch = git("diff"); git("checkout", "--", "value.txt");
    const result = await trialPatch({ repo: dir, baseCommit: base, patch, testCommand: { file: process.execPath, args: ["-e", "if(require('fs').readFileSync('value.txt','utf8') !== 'new\\n') process.exit(1)"] } });
    assert.equal(result.testsPassed, true); assert.deepEqual(result.changedPaths, ["value.txt"]);
    assert.match(result.diff, /\+new/); assert.equal(git("status", "--porcelain"), "");
    assert.equal(git("worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("budget planning bounds work and changed-path discrepancies block a candidate", async () => {
  const { planCandidateLimit } = await import("../src/lab/tournament.ts");
  assert.equal(planCandidateLimit({ requested: 5, remainingTokens: 300, remainingUsd: 0.15, estimatedTokensPerCandidate: 100, estimatedUsdPerCandidate: 0.1 }), 1);
  assert.throws(() => planCandidateLimit({ requested: 1, remainingTokens: 10, remainingUsd: 1, estimatedTokensPerCandidate: 0, estimatedUsdPerCandidate: 1 }), /invalid/);
  const result = await runTournament({ mission: { kind: "repair", goal: "fix", baseCommit: "abc" }, candidates: [candidates[0]], maxCandidates: 1,
    evaluate: async () => ({ ...pass(), changedPaths: ["src/safety/b.ts"] }) });
  assert.equal(result.winnerId, null); assert.match(result.candidates[0].decision, /paths differ/);
});
