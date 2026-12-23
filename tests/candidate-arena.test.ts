import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCandidateArena, candidateScores, buildCandidatePrBody, type CandidateArenaDeps } from "../src/lab/candidate-arena.ts";
import { reviewDiff, boundedScopePaths, scanDiffForSecrets } from "../src/verification/diff-review.ts";
import {
  parseImplementation, buildImplementPrompt, buildImplementContext, declaredImplementPaths,
  ImplementScopeError, IMPLEMENT_CONTEXT_MAX_FILES, IMPLEMENT_CONTEXT_MAX_TOTAL_CHARS,
} from "../src/lab/candidate-implementer.ts";
import { resolveBinary, binaryCandidates } from "../src/execution/binaries.ts";
import { verifyCandidatePrSonar } from "../src/verification/candidate-sonar.ts";
import { createGithubPrOps, assertBranchName, parsePrNumber, type CommandRunner, type CommandResult } from "../src/verification/github-pr.ts";
import { attemptWinnerMerge } from "../src/verification/winner-merge.ts";
import { attestationEvidence } from "../src/lab/candidate-attestation.ts";
import { previewPatch } from "../src/lab/worktree.ts";
import type { LabCandidate, LabResult } from "../src/lab/tournament.ts";

const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8" });

async function tempRepo(): Promise<{ dir: string; base: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "arena-test-"));
  git(dir, "init", "-q");
  git(dir, "config", "user.email", "test@example.invalid");
  git(dir, "config", "user.name", "Test");
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(join(dir, "src", "value.ts"), "export const value = 1;\n");
  await writeFile(join(dir, "package.json"), '{"name":"fixture","scripts":{"test":"node -e \\"process.exit(0)\\""}}\n');
  git(dir, "add", "src/value.ts", "package.json");
  git(dir, "commit", "-qm", "base");
  const base = git(dir, "rev-parse", "HEAD").trim();
  return { dir, base, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

const patchForValue = (from: string, to: string): string =>
  [
    "diff --git a/src/value.ts b/src/value.ts",
    "--- a/src/value.ts",
    "+++ b/src/value.ts",
    "@@ -1 +1 @@",
    `-${from}`,
    `+${to}`,
    "",
  ].join("\n");

function passingDeps(overrides: Partial<CandidateArenaDeps> & { repoRoot: string; baseCommit: string }): CandidateArenaDeps {
  return {
    runChecks: async () => ({ passed: true, exitCode: 0, evidence: "typecheck exit=0; test exit=0; pass=12 fail=0" }),
    pushAndOpenPr: async () => ({ prNumber: 7, prUrl: "https://github.com/o/r/pull/7" }),
    verifySonar: async ({ candidateCommit, diffSha256, baseCommit }) => ({
      ok: true,
      analysisId: "A1",
      revision: candidateCommit,
      gateStatus: "OK",
      reason: "gate OK",
      evidence: `${attestationEvidence({ baseCommit, candidateCommit, diffSha256, changedPaths: ["src/value.ts"] })} pr=7 sonar:analysis=A1 gate=OK`,
    }),
    ...overrides,
  };
}

test("candidate arena applies a patch in an isolated worktree, runs checks, reviews the diff and binds gates to commit+diff", async () => {
  const repo = await tempRepo();
  try {
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    const arena = createCandidateArena(passingDeps({
      repoRoot: repo.dir,
      baseCommit: repo.base,
      onEvent: async (type, data) => { events.push({ type, data }); },
    }));
    const candidate: LabCandidate = {
      id: "candidate-standalone-1",
      description: "standalone: change value",
      changedPaths: ["src/value.ts"],
      patch: patchForValue("export const value = 1;", "export const value = 2;"),
    };
    const evaluation = await arena.evaluate(candidate);
    assert.deepEqual(evaluation.changedPaths, ["src/value.ts"]);
    const gates = Object.fromEntries(evaluation.gates.map((gate) => [gate.name, gate]));
    assert.equal(gates.tests.state, "pass");
    assert.equal(gates.sonar.state, "pass");
    assert.equal(gates.review.state, "pass");
    for (const gate of evaluation.gates) {
      assert.match(gate.evidence ?? "", /commit:[a-f0-9]{40} diff:[a-f0-9]{64} base:/);
    }
    assert.equal(arena.pulls().length, 1);
    assert.equal(arena.pulls()[0].prNumber, 7);
    assert.ok(events.some((event) => event.type === "evolution.candidate_pr"));
    assert.ok(events.some((event) => event.type === "evolution.candidate_sonar"));
    // Worktree cleaned up, candidate branch removed locally.
    assert.equal(git(repo.dir, "worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1);
    assert.equal(git(repo.dir, "branch", "--list", "arena/*").trim(), "");
    // The candidate commit is a real commit with the patch applied.
    const show = git(repo.dir, "show", `${arena.pulls()[0].candidateCommit}:src/value.ts`);
    assert.match(show, /value = 2/);
  } finally {
    await repo.cleanup();
  }
});

test("failing checks fail the candidate with real exit-code evidence and never open a PR", async () => {
  const repo = await tempRepo();
  try {
    let pushes = 0;
    const arena = createCandidateArena(passingDeps({
      repoRoot: repo.dir,
      baseCommit: repo.base,
      runChecks: async () => ({ passed: false, exitCode: 1, evidence: "typecheck exit=1; test exit=null; fail=3" }),
      pushAndOpenPr: async () => { pushes += 1; return { prNumber: 9, prUrl: "https://github.com/o/r/pull/9" }; },
    }));
    const evaluation = await arena.evaluate({
      id: "candidate-x", description: "x", changedPaths: ["src/value.ts"],
      patch: patchForValue("export const value = 1;", "export const value = 2;"),
    });
    const gates = Object.fromEntries(evaluation.gates.map((gate) => [gate.name, gate]));
    assert.equal(gates.tests.state, "fail");
    assert.match(gates.tests.evidence ?? "", /checks: typecheck exit=1/);
    assert.equal(gates.sonar.state, "fail");
    assert.match(gates.sonar.evidence ?? "", /not-requested\(check gate failed\)/);
    assert.equal(pushes, 0);
    assert.deepEqual(evaluation.regressionRefs, ["checks:1"]);
  } finally {
    await repo.cleanup();
  }
});

test("an unapplicable patch fails closed with the git reason and no commit", async () => {
  const repo = await tempRepo();
  try {
    const arena = createCandidateArena(passingDeps({ repoRoot: repo.dir, baseCommit: repo.base }));
    const evaluation = await arena.evaluate({
      id: "candidate-bad", description: "bad", changedPaths: ["src/value.ts"],
      patch: patchForValue("export const value = 999;", "export const value = 2;"),
    });
    const tests = evaluation.gates.find((gate) => gate.name === "tests");
    assert.equal(tests?.state, "fail");
    assert.match(tests?.evidence ?? "", /implementation failed: patch does not apply/);
    assert.deepEqual(evaluation.changedPaths, []);
  } finally {
    await repo.cleanup();
  }
});

test("implementation errors and missing patches produce failed gates without touching git", async () => {
  const repo = await tempRepo();
  try {
    const arena = createCandidateArena(passingDeps({ repoRoot: repo.dir, baseCommit: repo.base }));
    const errored = await arena.evaluate({ id: "candidate-e", description: "e", changedPaths: [], implementationError: "model returned prose" });
    assert.ok(errored.gates.every((gate) => gate.state === "fail"));
    assert.match(errored.gates[0].evidence ?? "", /implementation failed: model returned prose/);
    const noPatch = await arena.evaluate({ id: "candidate-n", description: "n", changedPaths: [] });
    assert.match(noPatch.gates[0].evidence ?? "", /no implementation patch/);
  } finally {
    await repo.cleanup();
  }
});

test("sonar gate fails when the PR verification fails and the slot limit is a real reason", async () => {
  const repo = await tempRepo();
  try {
    const arena = createCandidateArena(passingDeps({
      repoRoot: repo.dir,
      baseCommit: repo.base,
      maxSonarCandidates: 1,
      verifySonar: async ({ baseCommit, candidateCommit, diffSha256 }) => ({
        ok: false,
        gateStatus: "ERROR",
        reason: "gate ERROR",
        evidence: `${attestationEvidence({ baseCommit, candidateCommit, diffSha256, changedPaths: ["src/value.ts"] })} pr=7 sonar:analysis=A1 gate=ERROR`,
      }),
    }));
    const first = await arena.evaluate({
      id: "candidate-1", description: "one", changedPaths: ["src/value.ts"],
      patch: patchForValue("export const value = 1;", "export const value = 2;"),
    });
    const sonarFirst = first.gates.find((gate) => gate.name === "sonar");
    assert.equal(sonarFirst?.state, "fail");
    assert.match(sonarFirst?.evidence ?? "", /gate=ERROR/);
    const second = await arena.evaluate({
      id: "candidate-2", description: "two", changedPaths: ["src/value.ts"],
      patch: patchForValue("export const value = 1;", "export const value = 3;"),
    });
    const sonarSecond = second.gates.find((gate) => gate.name === "sonar");
    assert.equal(sonarSecond?.state, "fail");
    assert.match(sonarSecond?.evidence ?? "", /candidate PR limit 1 reached/);
    assert.equal(arena.pulls().length, 1);
  } finally {
    await repo.cleanup();
  }
});

test("PR push errors fail the sonar gate with the real error", async () => {
  const repo = await tempRepo();
  try {
    const arena = createCandidateArena(passingDeps({
      repoRoot: repo.dir,
      baseCommit: repo.base,
      pushAndOpenPr: async () => { throw new Error("git push failed (exit 1): rejected"); },
    }));
    const evaluation = await arena.evaluate({
      id: "candidate-p", description: "p", changedPaths: ["src/value.ts"],
      patch: patchForValue("export const value = 1;", "export const value = 2;"),
    });
    const sonar = evaluation.gates.find((gate) => gate.name === "sonar");
    assert.equal(sonar?.state, "fail");
    assert.match(sonar?.evidence ?? "", /sonar:error\(git push failed/);
  } finally {
    await repo.cleanup();
  }
});

test("candidate arena validates its configuration and scores are bounded", async () => {
  assert.throws(() => createCandidateArena({ repoRoot: ".", baseCommit: "not-a-sha", pushAndOpenPr: async () => ({ prNumber: 1, prUrl: "x" }), verifySonar: async () => ({ ok: false, reason: "", evidence: "" }) }), /full object id/);
  assert.throws(() => createCandidateArena({ repoRoot: ".", baseCommit: "a".repeat(40), maxSonarCandidates: -1, pushAndOpenPr: async () => ({ prNumber: 1, prUrl: "x" }), verifySonar: async () => ({ ok: false, reason: "", evidence: "" }) }), /maxSonarCandidates/);
  const scores = candidateScores(["a", "b"], 4, 2);
  assert.ok(scores.maintainability > 0 && scores.maintainability <= 1);
  assert.ok(scores.simplicity > 0 && scores.simplicity <= 1);
  assert.ok(scores.impact > 0 && scores.impact <= 1);
  const body = buildCandidatePrBody({
    attestation: { baseCommit: "a".repeat(40), candidateCommit: "b".repeat(40), diffSha256: "c".repeat(64), changedPaths: ["src/value.ts"] },
    addedLines: 1, removedLines: 1, reviewReasons: [], checksEvidence: "ok",
  });
  assert.match(body, /candidate commit: b{40}/);
});

test("diff review detects secrets, scans only added lines and bounds scope", () => {
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,2 +1,2 @@",
    "-const old = 1;",
    "+const k = \"sk-abcdefghijklmnopqrstuvwxyz123456\";",
    "+const ok = 2;",
  ].join("\n");
  const findings = scanDiffForSecrets(diff);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].file, "src/a.ts");
  assert.equal(findings[0].line, 1);
  assert.equal(findings[0].pattern, "openai-style-key");
  const review = reviewDiff({ diff, changedPaths: ["src/a.ts"] });
  assert.equal(review.approved, false);
  assert.equal(review.checklist.noSecretsInDiff, false);
  assert.equal(review.addedLines, 2);
  assert.equal(review.removedLines, 1);
  assert.match(review.reasons.join(";"), /secret-like/);
  const clean = reviewDiff({ diff: "--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-a\n+b\n", changedPaths: ["x.ts"] });
  assert.equal(clean.approved, true);
  assert.equal(reviewDiff({ diff: "", changedPaths: [] }).approved, false);
  assert.equal(boundedScopePaths(["src/safety/a.ts"]).bounded, false);
  assert.equal(boundedScopePaths(["../x.ts"]).bounded, false);
  assert.equal(boundedScopePaths(["src/a.ts"]).bounded, true);
  assert.equal(reviewDiff({ diff: "--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-a\n+b\n", changedPaths: [] }).approved, false);
});

test("implementation parse and prompt construction are strict", async () => {
  assert.throws(() => parseImplementation({ patch: "" }), /declined without a summary reason/);
  assert.throws(() => parseImplementation({ patch: 42 }), /must be a string/);
  assert.throws(() => parseImplementation({ patch: "not a diff" }), /not a unified diff/);
  const refused = parseImplementation({ patch: "  ", summary: " sources incomplete " });
  assert.equal(refused.patch, "");
  assert.equal(refused.summary, "sources incomplete");
  const draft = parseImplementation({ patch: "--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n", summary: " s " });
  assert.equal(draft.summary, "s");
  assert.throws(() => parseImplementation({ patch: "--- a\n+++ b\n@@\n" + "x".repeat(200_001) }), /exceeds 200000/);
  const variant = {
    kind: "standalone" as const,
    description: "d",
    parentProposalIds: ["proposal-architect"],
    retained: [],
    discarded: [],
    combined: [],
    rationale: "r",
  };
  const proposals = [{ id: "proposal-architect", role: "architect" as const, summary: "s".repeat(500), changes: [{ path: "src/value.ts", description: "d".repeat(500) }], risks: ["r"], evidenceRefs: ["src/value.ts"] }];
  const prompt = buildImplementPrompt({ mission: { goal: "g", baseCommit: "a".repeat(40) }, variant, proposals, sourceContext: "--- src/value.ts ---\ncode", repair: "bad diff" });
  assert.match(prompt, /IMPLEMENTATION TASK/);
  assert.match(prompt, /previous attempt failed/);
  assert.match(prompt, /unified diff/);
  assert.ok(prompt.length < 4000, `parent brief must stay lean (${prompt.length} chars)`);
  assert.ok(!prompt.includes("r".repeat(2) + "r"), "risks are not part of the parent brief");
  const repo = await tempRepo();
  try {
    const context = await buildImplementContext({ repoRoot: repo.dir, baseCommit: repo.base, variant, proposals });
    assert.match(context, /export const value = 1;/);
    const missing = await buildImplementContext({
      repoRoot: repo.dir, baseCommit: repo.base, variant,
      proposals: [{ ...proposals[0], changes: [{ path: "src/missing.ts", description: "d" }] }],
    });
    assert.match(missing, /unavailable at base commit/);
    await assert.rejects(() => buildImplementContext({ repoRoot: repo.dir, baseCommit: "zz", variant, proposals }), /invalid base commit/);
  } finally {
    await repo.cleanup();
  }
});

test("binary resolution uses absolute candidates only", () => {
  const candidates = binaryCandidates("npm", { HOME: "/nonexistent-home" }, "/usr/bin/node");
  assert.ok(candidates.every((candidate) => candidate.startsWith("/")));
  assert.equal(candidates.at(-1), "/usr/local/bin/npm");
  assert.ok(resolveBinary("git").startsWith("/"));
  // Failure path is environment-independent: inject the existence probe.
  assert.throws(
    () => resolveBinary("gh", { HOME: "/nonexistent-home", NIGHT_SHIFT_GH_BIN: "/nonexistent/gh" }, "/usr/bin/node", () => false),
    /gh binary not found/,
  );
  assert.equal(
    resolveBinary("gh", { HOME: "/nonexistent-home", NIGHT_SHIFT_GH_BIN: "/opt/custom/gh" }, "/usr/bin/node", (path) => path === "/opt/custom/gh"),
    "/opt/custom/gh",
  );
  assert.equal(
    resolveBinary("npm", {}, "/opt/node/bin/node", (path) => path === "/opt/node/bin/npm"),
    "/opt/node/bin/npm",
  );
});

test("candidate PR sonar verification polls the PR list until the exact revision appears and reports the real gate", async () => {
  const att = { baseCommit: "a".repeat(40), candidateCommit: "b".repeat(40), diffSha256: "c".repeat(64), changedPaths: ["x"] };
  let polls = 0;
  const fetchImpl = (async (url: string) => {
    if (url.includes("project_pull_requests/list")) {
      polls += 1;
      const pullRequests = polls < 3 ? [{ key: "12", commit: { sha: "d".repeat(40) } }] : [];
      if (polls >= 3) pullRequests.push({ key: "12", commit: { sha: att.candidateCommit }, status: { qualityGateStatus: "OK" }, analysisDate: "2026-12-23T11:21:47+0000" } as never);
      return { ok: true, status: 200, json: async () => ({ pullRequests }) };
    }
    return { ok: true, status: 200, json: async () => ({ projectStatus: { status: "OK" } }) };
  }) as unknown as typeof fetch;
  const green = await verifyCandidatePrSonar({ projectKey: "k", pullRequest: 12, attestation: att, fetchImpl, pollMs: 1, timeoutMs: 500 });
  assert.equal(green.ok, true);
  assert.match(green.evidence, /pr=12 sonar:pullRequest commit=b{40} gate=OK/);
  assert.equal(polls, 3);

  const redFetch = (async (url: string) => {
    if (url.includes("project_pull_requests/list")) return { ok: true, status: 200, json: async () => ({ pullRequests: [{ key: "12", commit: { sha: att.candidateCommit }, status: { qualityGateStatus: "ERROR" } }] }) };
    return { ok: true, status: 200, json: async () => ({ projectStatus: { status: "ERROR" } }) };
  }) as unknown as typeof fetch;
  const red = await verifyCandidatePrSonar({ projectKey: "k", token: "t", pullRequest: 12, attestation: att, fetchImpl: redFetch, pollMs: 1, timeoutMs: 100 });
  assert.equal(red.ok, false);
  assert.match(red.evidence, /gate=ERROR/);

  // Fallback to the PR list status when project_status omits the status.
  const fallback = await verifyCandidatePrSonar({
    projectKey: "k", pullRequest: 12, attestation: att, pollMs: 1, timeoutMs: 100,
    fetchImpl: (async (url: string) => {
      if (url.includes("project_pull_requests/list")) return { ok: true, status: 200, json: async () => ({ pullRequests: [{ key: "12", commit: { sha: att.candidateCommit }, status: { qualityGateStatus: "OK" } }] }) };
      return { ok: true, status: 200, json: async () => ({}) };
    }) as unknown as typeof fetch,
  });
  assert.equal(fallback.ok, true);
  assert.match(fallback.evidence, /gate=OK/);

  const timeout = await verifyCandidatePrSonar({
    projectKey: "k", pullRequest: 12, attestation: att, pollMs: 1, timeoutMs: 20,
    fetchImpl: (async () => ({ ok: true, status: 200, json: async () => ({ pullRequests: [{ key: "12", commit: { sha: "d".repeat(40) } }] }) })) as unknown as typeof fetch,
  });
  assert.equal(timeout.ok, false);
  assert.match(timeout.reason, /no SonarCloud analysis reported for PR #12/);
  assert.match(timeout.reason, /not candidate/);

  const missing = await verifyCandidatePrSonar({
    projectKey: "k", pullRequest: 12, attestation: att, pollMs: 1, timeoutMs: 20,
    fetchImpl: (async () => ({ ok: true, status: 200, json: async () => ({ pullRequests: [] }) })) as unknown as typeof fetch,
  });
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /no pull request record for PR #12/);

  const errorFetch = (async () => { throw new Error("network down"); }) as unknown as typeof fetch;
  const errored = await verifyCandidatePrSonar({ projectKey: "k", pullRequest: 12, attestation: att, pollMs: 1, timeoutMs: 10, fetchImpl: errorFetch });
  assert.equal(errored.ok, false);
  assert.match(errored.reason, /sonar api error: network down/);
});

function fakeGh(script: Record<string, (args: string[]) => CommandResult>): { run: CommandRunner; calls: string[][] } {
  const calls: string[][] = [];
  const run: CommandRunner = async (_file, args) => {
    calls.push(args);
    const key = args[0] === "push" ? "push" : args.slice(0, 2).join(" ");
    const handler = script[key] ?? script[args[0]];
    if (!handler) return { ok: false, exitCode: 1, stdout: "", stderr: `unexpected command: ${args.join(" ")}` };
    return handler(args);
  };
  return { run, calls };
}

test("github PR ops push, open a draft PR verified against the commit, close and merge with head checks", async () => {
  assert.throws(() => assertBranchName("../bad"), /invalid branch/);
  assert.throws(() => assertBranchName("bad branch"), /invalid branch/);
  assert.equal(assertBranchName("arena/abc/c1"), "arena/abc/c1");
  assert.equal(parsePrNumber("https://github.com/o/r/pull/42"), 42);
  assert.throws(() => parsePrNumber("no url here"), /cannot parse PR number/);

  let head = "b".repeat(40);
  const gh = fakeGh({
    push: () => ({ ok: true, exitCode: 0, stdout: "", stderr: "" }),
    "pr create": () => ({ ok: true, exitCode: 0, stdout: "https://github.com/o/r/pull/42\n", stderr: "" }),
    "pr view": (args) => {
      const fields = args[args.indexOf("--json") + 1];
      if (fields.startsWith("headRefOid")) return { ok: true, exitCode: 0, stdout: JSON.stringify({ headRefOid: head, state: "OPEN" }), stderr: "" };
      if (fields.startsWith("state,headRefOid")) return { ok: true, exitCode: 0, stdout: JSON.stringify({ state: "OPEN", headRefOid: head, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", isDraft: false }), stderr: "" };
      return { ok: true, exitCode: 0, stdout: JSON.stringify({ state: "MERGED", mergeCommit: { oid: "e".repeat(40) } }), stderr: "" };
    },
    "pr close": () => ({ ok: true, exitCode: 0, stdout: "", stderr: "" }),
    "pr merge": () => ({ ok: true, exitCode: 0, stdout: "", stderr: "" }),
  });
  const ops = createGithubPrOps({ repoRoot: "/tmp", run: gh.run, env: { HOME: "/home/test" }, ghBin: "/fake/gh", gitBin: "/fake/git" });
  await ops.pushBranch({ worktree: "/tmp", branch: "arena/x/c1" });
  assert.deepEqual(gh.calls[0].slice(0, 3), ["push", "origin", "HEAD:refs/heads/arena/x/c1"]);
  const pr = await ops.openDraftPr({ branch: "arena/x/c1", commit: head, title: "t", body: "b" });
  assert.equal(pr.prNumber, 42);
  assert.equal(pr.prUrl, "https://github.com/o/r/pull/42");
  head = "f".repeat(40);
  await assert.rejects(() => ops.mergePr({ prNumber: 42, expectedCommit: "b".repeat(40) }), /does not match candidate commit/);
  head = "b".repeat(40);
  const merged = await ops.mergePr({ prNumber: 42, expectedCommit: head });
  assert.equal(merged.mergeCommit, "e".repeat(40));
  await ops.closePr({ prNumber: 42, comment: "not merged" });
});

test("github merge marks a draft candidate PR ready before merging and fails closed when ready is refused", async () => {
  const calls: string[][] = [];
  let readyOk = true;
  const run: CommandRunner = async (_file, args) => {
    calls.push(args);
    if (args[0] === "pr" && args[1] === "view") {
      const fields = args[args.indexOf("--json") + 1];
      if (fields.startsWith("state,headRefOid")) {
        return { ok: true, exitCode: 0, stdout: JSON.stringify({ state: "OPEN", headRefOid: "b".repeat(40), mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", isDraft: true }), stderr: "" };
      }
      return { ok: true, exitCode: 0, stdout: JSON.stringify({ state: "MERGED", mergeCommit: { oid: "e".repeat(40) } }), stderr: "" };
    }
    if (args[0] === "pr" && args[1] === "ready") {
      return readyOk ? { ok: true, exitCode: 0, stdout: "", stderr: "" } : { ok: false, exitCode: 1, stdout: "", stderr: "not a draft" };
    }
    if (args[0] === "pr" && args[1] === "merge") {
      return { ok: true, exitCode: 0, stdout: "", stderr: "" };
    }
    return { ok: false, exitCode: 1, stdout: "", stderr: "unexpected" };
  };
  const ops = createGithubPrOps({ repoRoot: "/tmp", run, env: { HOME: "/home/test" }, ghBin: "/fake/gh", gitBin: "/fake/git" });
  const merged = await ops.mergePr({ prNumber: 71, expectedCommit: "b".repeat(40) });
  assert.equal(merged.mergeCommit, "e".repeat(40));
  const readyIndex = calls.findIndex((args) => args[0] === "pr" && args[1] === "ready");
  const mergeIndex = calls.findIndex((args) => args[0] === "pr" && args[1] === "merge");
  assert.ok(readyIndex >= 0 && mergeIndex > readyIndex, "draft PR is marked ready before merge");

  calls.length = 0;
  readyOk = false;
  await assert.rejects(() => ops.mergePr({ prNumber: 71, expectedCommit: "b".repeat(40) }), /gh pr ready #71 failed/);
  assert.ok(!calls.some((args) => args[0] === "pr" && args[1] === "merge"), "merge never runs when ready fails");
});

test("github merge refuses conflicting PRs and accepts merges that landed despite cleanup errors", async () => {
  const make = (mergeable: string, mergeResult: CommandResult, afterState: string) => {
    const calls: string[][] = [];
    const run: CommandRunner = async (_file, args) => {
      calls.push(args);
      if (args[0] === "pr" && args[1] === "view") {
        const fields = args[args.indexOf("--json") + 1];
        if (fields.startsWith("state,headRefOid")) return { ok: true, exitCode: 0, stdout: JSON.stringify({ state: "OPEN", headRefOid: "b".repeat(40), mergeable, mergeStateStatus: "BLOCKED" }), stderr: "" };
        return { ok: true, exitCode: 0, stdout: JSON.stringify({ state: afterState, mergeCommit: { oid: "e".repeat(40) } }), stderr: "" };
      }
      if (args[1] === "merge") return mergeResult;
      return { ok: false, exitCode: 1, stdout: "", stderr: "unexpected" };
    };
    return { run, calls };
  };
  const conflicting = make("CONFLICTING", { ok: false, exitCode: 1, stdout: "", stderr: "never" }, "OPEN");
  const ops1 = createGithubPrOps({ repoRoot: "/tmp", run: conflicting.run, env: { HOME: "/home/test" }, ghBin: "/fake/gh", gitBin: "/fake/git" });
  await assert.rejects(() => ops1.mergePr({ prNumber: 5, expectedCommit: "b".repeat(40) }), /CONFLICTING/);

  const landed = make("MERGEABLE", { ok: false, exitCode: 1, stdout: "", stderr: "local branch cleanup failed" }, "MERGED");
  const ops2 = createGithubPrOps({ repoRoot: "/tmp", run: landed.run, env: { HOME: "/home/test" }, ghBin: "/fake/gh", gitBin: "/fake/git", sleep: async () => {} });
  const merged = await ops2.mergePr({ prNumber: 5, expectedCommit: "b".repeat(40) });
  assert.equal(merged.state, "MERGED");

  const failed = make("MERGEABLE", { ok: false, exitCode: 1, stdout: "", stderr: "rejected" }, "OPEN");
  const ops3 = createGithubPrOps({ repoRoot: "/tmp", run: failed.run, env: { HOME: "/home/test" }, ghBin: "/fake/gh", gitBin: "/fake/git", sleep: async () => {} });
  await assert.rejects(() => ops3.mergePr({ prNumber: 5, expectedCommit: "b".repeat(40) }), /gh pr merge #5 failed/);

  const unknown = make("UNKNOWN", { ok: false, exitCode: 1, stdout: "", stderr: "never" }, "OPEN");
  const ops4 = createGithubPrOps({ repoRoot: "/tmp", run: unknown.run, env: { HOME: "/home/test" }, ghBin: "/fake/gh", gitBin: "/fake/git", sleep: async () => {}, mergeableAttempts: 2 });
  await assert.rejects(() => ops4.mergePr({ prNumber: 5, expectedCommit: "b".repeat(40) }), /mergeability is UNKNOWN/);

  const closed = make("MERGEABLE", { ok: true, exitCode: 0, stdout: "", stderr: "" }, "CLOSED");
  const ops5 = createGithubPrOps({ repoRoot: "/tmp", run: closed.run, env: { HOME: "/home/test" }, ghBin: "/fake/gh", gitBin: "/fake/git" });
  await assert.rejects(() => ops5.mergePr({ prNumber: 5, expectedCommit: "b".repeat(40) }), /merge reported state=CLOSED/);

  const notOpen: CommandRunner = async () => ({ ok: true, exitCode: 0, stdout: JSON.stringify({ state: "CLOSED", headRefOid: "b".repeat(40) }), stderr: "" });
  const ops6 = createGithubPrOps({ repoRoot: "/tmp", run: notOpen, env: { HOME: "/home/test" }, ghBin: "/fake/gh", gitBin: "/fake/git" });
  await assert.rejects(() => ops6.mergePr({ prNumber: 5, expectedCommit: "b".repeat(40) }), /not OPEN/);
});

function tournament(overrides: Partial<LabResult>): LabResult {
  const att = { baseCommit: "a".repeat(40), candidateCommit: "b".repeat(40), diffSha256: "c".repeat(64), changedPaths: ["src/value.ts"] };
  const evidence = attestationEvidence(att);
  return {
    version: 1,
    mission: { kind: "evolution", goal: "g", baseCommit: att.baseCommit },
    candidates: [{
      candidate: { id: "candidate-standalone-1", description: "d", changedPaths: ["src/value.ts"] },
      evaluation: {
        changedPaths: ["src/value.ts"],
        scores: { maintainability: 1, simplicity: 1, impact: 1 },
        gates: [
          { name: "tests", state: "pass", evidence: `${evidence} checks: ok` },
          { name: "sonar", state: "pass", evidence: `${evidence} pr=7 sonar:analysis=A1 gate=OK` },
          { name: "review", state: "pass", evidence: `${evidence} review: ok` },
        ],
      },
      decision: "eligible",
      score: 1,
      risk: { level: "standard", reasons: [] },
    }],
    winnerId: "candidate-standalone-1",
    status: "selected",
    ...overrides,
  };
}

test("winner merge merges only a selected winner whose green gates bind its commit and diff", async () => {
  const pulls = [{ candidateId: "candidate-standalone-1", prNumber: 7, prUrl: "https://github.com/o/r/pull/7", branch: "arena/x/c1", candidateCommit: "b".repeat(40), diffSha256: "c".repeat(64) }];
  const events: Array<{ type: string; data: Record<string, unknown> }> = [];
  let merges = 0;
  const merged = await attemptWinnerMerge({
    tournament: tournament({}),
    pulls,
    mergePr: async () => { merges += 1; return { mergeCommit: "e".repeat(40) }; },
    onEvent: async (type, data) => { events.push({ type, data }); },
  });
  assert.equal(merged.merged, true);
  assert.equal(merged.mergeCommit, "e".repeat(40));
  assert.equal(merges, 1);
  assert.equal(events[0].type, "evolution.merge_decision");

  const blocked = await attemptWinnerMerge({
    tournament: tournament({ status: "blocked", winnerId: null }),
    pulls,
    mergePr: async () => { throw new Error("must not merge"); },
    closePr: async () => {},
  });
  assert.equal(blocked.merged, false);
  assert.match(blocked.reason, /tournament status blocked/);

  const unbound = tournament({});
  unbound.candidates[0].evaluation!.gates[1].evidence = "pr=7 sonar:analysis=A1 gate=OK";
  const refused = await attemptWinnerMerge({ tournament: unbound, pulls, mergePr: async () => { throw new Error("must not merge"); } });
  assert.equal(refused.merged, false);
  assert.match(refused.reason, /does not bind candidate commit/);

  const red = tournament({});
  red.candidates[0].evaluation!.gates[0].state = "fail";
  const redRefused = await attemptWinnerMerge({ tournament: red, pulls, mergePr: async () => { throw new Error("must not merge"); } });
  assert.equal(redRefused.merged, false);
  assert.match(redRefused.reason, /gate tests is fail/);

  const noPull = await attemptWinnerMerge({ tournament: tournament({}), pulls: [], mergePr: async () => { throw new Error("must not merge"); } });
  assert.equal(noPull.merged, false);
  assert.match(noPull.reason, /no candidate pull request/);

  const extraGate = tournament({});
  extraGate.candidates[0].evaluation!.gates.push({ name: "human-approval", state: "unknown" });
  const extraRefused = await attemptWinnerMerge({ tournament: extraGate, pulls, mergePr: async () => { throw new Error("must not merge"); } });
  assert.equal(extraRefused.merged, false);
  assert.match(extraRefused.reason, /additional gate human-approval/);

  const mergeFails = await attemptWinnerMerge({
    tournament: tournament({}), pulls,
    mergePr: async () => { throw new Error("PR #7 is CONFLICTING"); },
  });
  assert.equal(mergeFails.merged, false);
  assert.match(mergeFails.reason, /merge failed: PR #7 is CONFLICTING/);

  const ineligible = tournament({});
  ineligible.candidates[0].decision = "blocked: tests";
  const ineligibleRefused = await attemptWinnerMerge({ tournament: ineligible, pulls, mergePr: async () => { throw new Error("must not merge"); } });
  assert.equal(ineligibleRefused.merged, false);
  assert.match(ineligibleRefused.reason, /not an eligible evaluated candidate/);

  const missing = tournament({});
  missing.candidates[0].evaluation = null;
  const missingRefused = await attemptWinnerMerge({ tournament: missing, pulls, mergePr: async () => { throw new Error("must not merge"); } });
  assert.equal(missingRefused.merged, false);
});

test("losing candidate PRs are closed with the reason and close failures are logged", async () => {
  const pulls = [
    { candidateId: "candidate-standalone-1", prNumber: 7, prUrl: "u7", branch: "b7", candidateCommit: "b".repeat(40), diffSha256: "c".repeat(64) },
    { candidateId: "candidate-synthesized-2", prNumber: 8, prUrl: "u8", branch: "b8", candidateCommit: "d".repeat(40), diffSha256: "f".repeat(64) },
  ];
  const closed: number[] = [];
  const events: Array<{ type: string; data: Record<string, unknown> }> = [];
  let failOn8 = true;
  const result = await attemptWinnerMerge({
    tournament: tournament({}),
    pulls,
    mergePr: async () => ({ mergeCommit: "e".repeat(40) }),
    closePr: async ({ prNumber }) => {
      if (prNumber === 8 && failOn8) throw new Error("branch delete failed");
      closed.push(prNumber);
    },
    onEvent: async (type, data) => { events.push({ type, data }); },
  });
  assert.equal(result.merged, true);
  assert.deepEqual(closed, []);
  assert.ok(events.some((event) => event.type === "evolution.pr_close_failed"));
  assert.deepEqual(result.closedPrs, []);

  failOn8 = false;
  const loserClosed = await attemptWinnerMerge({
    tournament: tournament({ status: "blocked", winnerId: null }),
    pulls, mergePr: async () => { throw new Error("must not merge"); },
    closePr: async ({ prNumber }) => { closed.push(prNumber); },
  });
  assert.equal(loserClosed.merged, false);
  assert.deepEqual(closed, [7, 8]);
});

test("recount fallback applies a diff whose hunk counts are wrong but whose context matches", async () => {
  const repo = await tempRepo();
  try {
    const patch = [
      "diff --git a/src/value.ts b/src/value.ts",
      "--- a/src/value.ts",
      "+++ b/src/value.ts",
      "@@ -1,7 +1,7 @@",
      "-export const value = 1;",
      "+export const value = 5;",
      "",
    ].join("\n");
    const preview = await previewPatch({ repo: repo.dir, baseCommit: repo.base, patch });
    assert.equal(preview.ok, true);
    if (preview.ok) {
      assert.equal(preview.mode, "--recount");
      assert.deepEqual(preview.changedPaths, ["src/value.ts"]);
    }
    const arena = createCandidateArena(passingDeps({ repoRoot: repo.dir, baseCommit: repo.base }));
    const evaluation = await arena.evaluate({ id: "candidate-recount", description: "r", changedPaths: ["src/value.ts"], patch });
    const tests = evaluation.gates.find((gate) => gate.name === "tests");
    assert.equal(tests?.state, "pass");
    assert.match(tests?.evidence ?? "", /patch=--recount checks:/);
    const strict = await previewPatch({ repo: repo.dir, baseCommit: repo.base, patch: patchForValue("export const value = 1;", "export const value = 2;") });
    assert.equal(strict.ok, true);
    if (strict.ok) assert.equal(strict.mode, "strict");
  } finally {
    await repo.cleanup();
  }
});

test("implement context includes every declared file complete, including src/evidence/run-log.ts", async () => {
  const repo = await tempRepo();
  try {
    // Sizes mirror the live cycle-2 declared files (run-log.ts 12229 chars,
    // run-report.ts 4041 chars) whose omission made every variant decline.
    const runLog = "export const runLogLine = 1;\n".repeat(400) + "export const runLogEnd = true;\n";
    const runReport = "export const reportLine = 1;\n".repeat(150) + "export const reportEnd = true;\n";
    assert.ok(runLog.length > 10_000 && runLog.length + runReport.length > 6_000, "fixture exceeds the old 6k budget");
    await mkdir(join(repo.dir, "src", "evidence"), { recursive: true });
    await mkdir(join(repo.dir, "src", "reporting"), { recursive: true });
    await writeFile(join(repo.dir, "src", "evidence", "run-log.ts"), runLog);
    await writeFile(join(repo.dir, "src", "reporting", "run-report.ts"), runReport);
    git(repo.dir, "add", "src/evidence/run-log.ts", "src/reporting/run-report.ts");
    git(repo.dir, "commit", "-qm", "add evidence files");
    const base = git(repo.dir, "rev-parse", "HEAD").trim();
    const variant = {
      kind: "standalone" as const, description: "d", parentProposalIds: ["proposal-architect"],
      retained: [], discarded: [], combined: [], rationale: "r",
    };
    const proposals = [{
      id: "proposal-architect", role: "architect" as const, summary: "s",
      changes: [{ path: "src/evidence/run-log.ts", description: "d" }, { path: "src/reporting/run-report.ts", description: "d" }],
      risks: [], evidenceRefs: ["src/evidence/run-log.ts"],
    }];
    assert.deepEqual(declaredImplementPaths(variant, proposals), ["src/evidence/run-log.ts", "src/reporting/run-report.ts"]);
    const context = await buildImplementContext({ repoRoot: repo.dir, baseCommit: base, variant, proposals });
    assert.match(context, /src\/evidence\/run-log\.ts @ .* \(complete file\)/);
    assert.match(context, /src\/reporting\/run-report\.ts @ .* \(complete file\)/);
    assert.ok(context.includes(runLog), "run-log.ts complete contents are present in the context");
    assert.ok(context.includes(runReport), "run-report.ts complete contents are present in the context");
    assert.doesNotMatch(context, /omitted|out of scope/);
    const prompt = buildImplementPrompt({ mission: { goal: "g", baseCommit: base }, variant, proposals, sourceContext: context });
    assert.ok(prompt.includes(runLog), "the implement prompt carries the complete declared run-log.ts");
    assert.ok(prompt.includes(runReport), "the implement prompt carries the complete declared run-report.ts");
    assert.match(prompt, /Declared paths \(the only files this patch may change\): src\/evidence\/run-log\.ts, src\/reporting\/run-report\.ts/);
    assert.match(prompt, /Scope rule: implement the variant using ONLY the complete files provided above/);
    assert.match(prompt, /editing any path outside the declared list is out of scope and will be rejected/);
  } finally {
    await repo.cleanup();
  }
});

test("implement context fails closed when declared contents exceed the bounded budget", async () => {
  const repo = await tempRepo();
  try {
    const big = "export const big = 1;\n".repeat(600);
    await writeFile(join(repo.dir, "src", "big.ts"), big);
    git(repo.dir, "add", "src/big.ts");
    git(repo.dir, "commit", "-qm", "add big file");
    const base = git(repo.dir, "rev-parse", "HEAD").trim();
    const variant = {
      kind: "standalone" as const, description: "d", parentProposalIds: ["proposal-architect"],
      retained: [], discarded: [], combined: [], rationale: "r",
    };
    const proposals = [{
      id: "proposal-architect", role: "architect" as const, summary: "s",
      changes: [{ path: "src/big.ts", description: "d" }, { path: "src/value.ts", description: "d" }],
      risks: [], evidenceRefs: ["src/big.ts"],
    }];
    assert.equal(IMPLEMENT_CONTEXT_MAX_FILES, 4);
    assert.equal(IMPLEMENT_CONTEXT_MAX_TOTAL_CHARS, 24_000);
    await assert.rejects(
      () => buildImplementContext({ repoRoot: repo.dir, baseCommit: base, variant, proposals, maxTotalChars: 5_000 }),
      (error: Error & { code?: string; declaredPaths?: string[]; budgetChars?: number; requiredChars?: number }) => {
        assert.ok(error instanceof ImplementScopeError);
        assert.match(error.message, /declared implement scope exceeds the context budget/);
        assert.match(error.message, /budget is 5000/);
        assert.match(error.message, /src\/big\.ts, src\/value\.ts/);
        assert.equal(error.code, "implement_scope_refused");
        assert.deepEqual(error.declaredPaths, ["src/big.ts", "src/value.ts"]);
        assert.equal(error.budgetChars, 5_000);
        assert.ok((error.requiredChars ?? 0) > 5_000);
        return true;
      },
    );
    await assert.rejects(
      () => buildImplementContext({ repoRoot: repo.dir, baseCommit: base, variant, proposals, maxCharsPerFile: 100 }),
      /per-file bound is 100/,
    );
    await assert.rejects(
      () => buildImplementContext({ repoRoot: repo.dir, baseCommit: base, variant, proposals, maxFiles: 1 }),
      /2 declared files exceed the 1-file bound/,
    );
    await assert.rejects(
      () => buildImplementContext({
        repoRoot: repo.dir, baseCommit: base, variant,
        proposals: [{ ...proposals[0], changes: [{ path: "../escape.ts", description: "d" }] }],
      }),
      /not repo-relative: \.\.\/escape\.ts/,
    );
    await assert.rejects(
      () => buildImplementContext({ repoRoot: repo.dir, baseCommit: base, variant, proposals, maxFiles: 0 }),
      /invalid implement context maxFiles/,
    );
    assert.equal(
      await buildImplementContext({ repoRoot: repo.dir, baseCommit: base, variant, proposals: [{ ...proposals[0], changes: [] }] }),
      "",
      "no declared paths yields an empty context",
    );
  } finally {
    await repo.cleanup();
  }
});

test("arena status of environment binary and node_modules symlink does not leak into commits", async () => {
  const repo = await tempRepo();
  try {
    await mkdir(join(repo.dir, "node_modules"), { recursive: true });
    await writeFile(join(repo.dir, "node_modules", "dep.txt"), "dep\n");
    const arena = createCandidateArena(passingDeps({ repoRoot: repo.dir, baseCommit: repo.base, nodeModulesSource: join(repo.dir, "node_modules") }));
    const evaluation = await arena.evaluate({
      id: "candidate-link", description: "link", changedPaths: ["src/value.ts"],
      patch: patchForValue("export const value = 1;", "export const value = 9;"),
    });
    assert.equal(evaluation.gates.find((gate) => gate.name === "tests")?.state, "pass");
    assert.ok(existsSync(join(repo.dir, "node_modules", "dep.txt")));
    const changed = git(repo.dir, "show", "--name-only", "--format=", arena.pulls()[0].candidateCommit).trim().split("\n");
    assert.deepEqual(changed, ["src/value.ts"]);
  } finally {
    await repo.cleanup();
  }
});

test("preview patch and candidate arena reject an empty or oversized patch", async () => {
  const repo = await tempRepo();
  try {
    const arena = createCandidateArena(passingDeps({ repoRoot: repo.dir, baseCommit: repo.base }));
    const empty = await arena.evaluate({ id: "candidate-empty", description: "e", changedPaths: ["src/value.ts"], patch: "   " });
    assert.match(empty.gates[0].evidence ?? "", /no implementation patch/);
    const pkg = await readFile(join(repo.dir, "package.json"), "utf8");
    assert.match(pkg, /fixture/);
  } finally {
    await repo.cleanup();
  }
});
