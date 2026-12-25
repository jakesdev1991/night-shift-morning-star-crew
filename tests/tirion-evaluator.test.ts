import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTirionEvaluator } from "../src/lab/tirion-evaluator.ts";
import { attestationEvidence } from "../src/lab/candidate-attestation.ts";

const sh = promisify(execFile);

async function makeRepo(): Promise<{ repo: string; base: string }> {
  const dir = await mkdtemp(join(tmpdir(), "tirion-arena-test-"));
  await sh("git", ["init", "-b", "main"], { cwd: dir });
  await sh("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  await sh("git", ["config", "user.name", "test"], { cwd: dir });
  await writeFile(join(dir, "base.txt"), "base\n");
  await sh("git", ["add", "."], { cwd: dir });
  await sh("git", ["commit", "-m", "base"], { cwd: dir });
  const base = (await sh("git", ["rev-parse", "HEAD"], { cwd: dir })).stdout.trim();
  return { repo: dir, base };
}

const candidate = { id: "cand-1", description: "test candidate", changedPaths: ["feature.txt"] };

function verifyWith(att?: { candidateCommit: string; diffSha256: string }) {
  return async () => ({
    gates: [
      { name: "sonar", state: "pass" as const, evidence: att ? `sonar ok ${att.candidateCommit} ${att.diffSha256}` : "sonar ok (stale, unpinned)" },
      { name: "review", state: "pass" as const, evidence: att ? `review ok ${att.candidateCommit} ${att.diffSha256}` : "review ok unpinned" },
    ],
    scores: { maintainability: 0.8, simplicity: 0.9, impact: 0.7 },
  });
}

test("candidate is committed, attested, and gates bound to its commit", { skip: process.env.NS_CANDIDATE_SANDBOX === "1" ? "nested candidate sandbox" : false }, async () => {
  const { repo, base } = await makeRepo();
  let executions = 0;
  const evaluator = createTirionEvaluator({
    repo,
    baseCommit: base,
    trustedExecutor: true,
    execute: async (worktree) => {
      executions += 1;
      await writeFile(join(worktree, "feature.txt"), "implemented\n");
      return { summary: "wrote feature.txt" };
    },
    testCommand: { file: "node", args: ["-e", "process.exit(0)"] },
    verify: async (_c, att) => verifyWith(att)(),
  });
  const result = await evaluator(candidate);
  assert.equal(executions, 1);
  assert.deepEqual(result.changedPaths, ["feature.txt"]);
  assert.match(result.diffRef ?? "", /^git:[0-9a-f]{40}$/);
  const testsGate = result.gates.find((g) => g.name === "tests")!;
  assert.equal(testsGate.state, "pass");
  assert.match(testsGate.evidence ?? "", new RegExp(result.diffRef!.slice(4)));
  const sonar = result.gates.find((g) => g.name === "sonar")!;
  assert.equal(sonar.state, "pass");
});

test("stale (unpinned) sonar evidence is failed closed", async () => {
  const { repo, base } = await makeRepo();
  const evaluator = createTirionEvaluator({
    repo,
    baseCommit: base,
    trustedExecutor: true,
    execute: async (worktree) => { await writeFile(join(worktree, "feature.txt"), "x\n"); return {}; },
    testCommand: { file: "node", args: ["-e", "process.exit(0)"] },
    verify: async () => verifyWith(undefined)(), // evidence without candidate SHA
  });
  const result = await evaluator(candidate);
  const sonar = result.gates.find((g) => g.name === "sonar")!;
  const review = result.gates.find((g) => g.name === "review")!;
  assert.equal(sonar.state, "fail");
  assert.equal(review.state, "fail");
});

test("failing tests produce a failing tests gate", async () => {
  const { repo, base } = await makeRepo();
  const evaluator = createTirionEvaluator({
    repo,
    baseCommit: base,
    trustedExecutor: true,
    execute: async (worktree) => { await writeFile(join(worktree, "feature.txt"), "x\n"); return {}; },
    testCommand: { file: "node", args: ["-e", "process.exit(1)"] },
    verify: async (_c, att) => verifyWith(att)(),
  });
  const result = await evaluator(candidate);
  assert.equal(result.gates.find((g) => g.name === "tests")!.state, "fail");
});

test("state dir resumes without re-executing a completed candidate", async () => {
  const { repo, base } = await makeRepo();
  const stateDir = await mkdtemp(join(tmpdir(), "arena-state-"));
  let executions = 0;
  const make = () => createTirionEvaluator({
    repo,
    baseCommit: base,
    stateDir,
    trustedExecutor: true,
    execute: async (worktree) => { executions += 1; await writeFile(join(worktree, "feature.txt"), "x\n"); return {}; },
    testCommand: { file: "node", args: ["-e", "process.exit(0)"] },
    verify: async (_c, att) => verifyWith(att)(),
  });
  const first = await make()(candidate);
  const second = await make()(candidate);
  assert.equal(executions, 1);
  assert.equal(second.diffRef, first.diffRef);
  assert.deepEqual(second.gates, first.gates);
  assert.deepEqual(second.changedPaths, first.changedPaths);
});

test("attestationEvidence is stable and contains commit and diff hash", async () => {
  const ev = attestationEvidence({ baseCommit: "a".repeat(40), candidateCommit: "b".repeat(40), diffSha256: "c".repeat(64), changedPaths: ["x"] });
  assert.match(ev, /commit:b{40}/);
  assert.match(ev, /diff:c{64}/);
});
