import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafetyBroker } from "../src/safety/broker.ts";
import { RunLog, verifyRunLog } from "../src/evidence/run-log.ts";
import { createBrokeredEvolution } from "../src/lab/brokered-evolution.ts";
import { buildImplementContext } from "../src/lab/candidate-implementer.ts";
import { createCandidateArena } from "../src/lab/candidate-arena.ts";
import { verifyCandidatePrSonar } from "../src/verification/candidate-sonar.ts";
import { attemptWinnerMerge } from "../src/verification/winner-merge.ts";
import { runEvolutionMission } from "../src/lab/mission.ts";
import { parseRoutes } from "../src/routing/model-routing.ts";
import { fourVariants } from "./fixtures.ts";

/**
 * DETERMINISTIC SCRIPTED REGRESSION — NOT LIVE MODEL EVIDENCE.
 *
 * This test exercises the complete production code path with a scripted
 * provider: implement attempt 1 fails on a real git apply check, attempt 2
 * receives the real failure, parses a unified diff, applies it in an isolated
 * worktree, runs real typecheck + tests, binds a candidate-specific Sonar
 * verdict to the exact commit and diff hash, selects the eligible winner, and
 * merges that candidate commit with a real git merge. Every step is appended
 * to a hash-chained RunLog that is verified at the end.
 */

const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8" });
const gitAsync = async (cwd: string, ...args: string[]): Promise<string> => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const run = promisify(execFile);
  const result = await run("git", args, { cwd });
  return result.stdout;
};

async function projectFixture(): Promise<{ dir: string; base: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "arena-fullpath-"));
  git(dir, "init", "-q");
  git(dir, "config", "user.email", "test@example.invalid");
  git(dir, "config", "user.name", "Test");
  await mkdir(join(dir, "src"), { recursive: true });
  await mkdir(join(dir, "tests"), { recursive: true });
  await writeFile(join(dir, "src", "b.js"), "export const b = 1;\n");
  await writeFile(
    join(dir, "tests", "b.test.mjs"),
    [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { b } from "../src/b.js";',
      'test("b equals two", () => { assert.equal(b, 2); });',
      "",
    ].join("\n"),
  );
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({
      name: "fullpath-fixture",
      private: true,
      type: "module",
      scripts: {
        typecheck: "node --check src/b.js && node --check tests/b.test.mjs",
        test: "node --test tests/b.test.mjs",
      },
    }, null, 2) + "\n",
  );
  git(dir, "add", "src/b.js", "tests/b.test.mjs", "package.json");
  git(dir, "commit", "-qm", "base");
  return { dir, base: git(dir, "rev-parse", "HEAD").trim(), cleanup: () => rm(dir, { recursive: true, force: true }) };
}

const badAnchorPatch = (): string =>
  [
    "diff --git a/src/b.js b/src/b.js",
    "--- a/src/b.js",
    "+++ b/src/b.js",
    "@@ -1 +1 @@",
    "-export const b = 99;",
    "+export const b = 2;",
    "",
  ].join("\n");

const goodPatch = (): string =>
  [
    "diff --git a/src/b.js b/src/b.js",
    "--- a/src/b.js",
    "+++ b/src/b.js",
    "@@ -1 +1 @@",
    "-export const b = 1;",
    "+export const b = 2;",
    "",
  ].join("\n");

const refusal = JSON.stringify({ patch: "", summary: "out of scope for this variant" });

test("DETERMINISTIC SCRIPTED REGRESSION (NOT LIVE EVIDENCE): repair -> worktree -> checks -> sonar -> winner merge -> verified hash chain", async () => {
  const repo = await projectFixture();
  const stateDir = await mkdtemp(join(tmpdir(), "arena-fullpath-state-"));
  try {
    const runLogPath = join(stateDir, "fullpath.jsonl");
    const runLog = new RunLog(runLogPath, "deterministic-fullpath-regression");
    await runLog.append("regression.start", {
      label: "DETERMINISTIC SCRIPTED REGRESSION — NOT LIVE MODEL EVIDENCE",
      baseCommit: repo.base,
      scriptedModel: true,
    });
    const broker = new SafetyBroker({
      maxTokens: 1_000_000,
      maxUsd: 100,
      maxRpm: 100,
      stateFile: join(stateDir, "broker.json"),
      killSwitchFile: join(stateDir, "kill"),
      onSettle: async (record) => {
        await runLog.append("route.settled", record as unknown as Record<string, unknown>);
      },
    });
    const routes = parseRoutes(JSON.stringify({
      proposal: { backend: "direct", model: "echo", account: "default", maxOutputTokens: 1500, reason: "scripted regression double", pricing: { inputUsdPerToken: 1e-9, outputUsdPerToken: 1e-9 } },
      critique: { backend: "direct", model: "echo", account: "default", maxOutputTokens: 700, reason: "scripted regression double", pricing: { inputUsdPerToken: 1e-9, outputUsdPerToken: 1e-9 } },
      synthesis: { backend: "direct", model: "echo", account: "default", maxOutputTokens: 2048, reason: "scripted regression double", pricing: { inputUsdPerToken: 1e-9, outputUsdPerToken: 1e-9 } },
    }));

    const seenImplementPrompts: Array<{ kind: string; prompt: string }> = [];
    const evolution = createBrokeredEvolution({
      broker,
      provider: {
        id: "echo",
        supports: ["text"],
        honorsMaxOutputTokens: true,
        generate: async (req: Record<string, unknown>) => {
          const messages = req.messages as Array<{ role?: string; content?: string }> | undefined;
          const prompt = String(messages?.[1]?.content ?? "");
          const kind = String((req.metadata as { variantKind?: string } | undefined)?.variantKind ?? "unknown");
          const call = seenImplementPrompts.filter((entry) => entry.kind === kind).length + 1;
          seenImplementPrompts.push({ kind, prompt });
          if (kind !== "standalone") return { content: refusal, usage: { totalTokens: 10 } };
          const patch = call === 1 ? badAnchorPatch() : goodPatch();
          return {
            content: JSON.stringify({ patch, summary: call === 1 ? "bad anchor" : "bump b to 2" }),
            raw: { choices: [{ finish_reason: "stop" }], model: "scripted-echo" },
            usage: { totalTokens: 10 },
          };
        },
      } as never,
      cwd: repo.dir,
      directModel: "echo",
      routes,
      onDispatch: async (dispatch) => {
        await runLog.append(dispatch.outcome === "attempt" ? "route.dispatch" : `route.dispatch_${dispatch.outcome}`, dispatch as unknown as Record<string, unknown>);
      },
      onImplementCall: async (diagnostic) => {
        await runLog.append("evolution.implement_response", diagnostic as unknown as Record<string, unknown>);
      },
    });

    const prs: Array<{ prNumber: number; candidateCommit: string }> = [];
    let prSequence = 0;
    const arena = createCandidateArena({
      repoRoot: repo.dir,
      baseCommit: repo.base,
      worktreeRoot: join(stateDir, "candidate-worktrees"),
      keepWorktrees: true,
      pushAndOpenPr: async ({ branch, commit }) => {
        prSequence += 1;
        prs.push({ prNumber: prSequence, candidateCommit: commit });
        // The local branch exists in the temp repo (keepWorktrees); push is simulated.
        assert.ok(git(repo.dir, "rev-parse", "--verify", branch).trim() === commit, "candidate branch points at the candidate commit");
        return { prNumber: prSequence, prUrl: `local://fixture/pr/${prSequence}` };
      },
      verifySonar: async ({ baseCommit, candidateCommit, diffSha256, changedPaths, prNumber }) => {
        const fetchImpl = (async (url: string) => {
          if (url.includes("project_pull_requests/list")) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                pullRequests: [{
                  key: String(prNumber),
                  commit: { sha: candidateCommit },
                  status: { qualityGateStatus: "OK" },
                  analysisDate: "2026-12-23T00:00:00+0000",
                }],
              }),
            };
          }
          return { ok: true, status: 200, json: async () => ({ projectStatus: { status: "OK" } }) };
        }) as unknown as typeof fetch;
        return verifyCandidatePrSonar({
          projectKey: "fixture",
          pullRequest: prNumber,
          attestation: { baseCommit, candidateCommit, diffSha256, changedPaths },
          fetchImpl,
          pollMs: 1,
          timeoutMs: 500,
        });
      },
      onEvent: async (type, data) => {
        await runLog.append(type, data);
      },
    });

    const mission = await runEvolutionMission({
      mission: { kind: "evolution", goal: "bump b to 2 in src/b.js", baseCommit: repo.base },
      memory: { recall: async () => [] },
      plan: async () => { throw new Error("planner path must not run in native mode"); },
      evaluate: arena.evaluate,
      maxCandidates: 4,
      repoRoot: repo.dir,
      runLog,
      native: {
        propose: async (role) => ({
          summary: `${role} proposal: bump b to 2`,
          changes: [{ path: "src/b.js", description: "change b from 1 to 2" }],
          risks: [],
          evidenceRefs: ["src/b.js"],
        }),
        critique: async () => ({
          weaknesses: ["one-line change is untested on base"],
          missingConsiderations: [],
          citations: ["src/b.js"],
          verdict: "challenge" as const,
        }),
        synthesize: async (proposals) => ({
          variants: fourVariants(proposals).map((variant) => ({
            ...variant,
            description: variant.kind === "standalone" ? "bump b to 2" : `${variant.kind} bump b to 2`,
          })),
          originals: proposals,
        }),
        implement: evolution.implement,
        implementContextFor: (variant, proposals) => buildImplementContext({
          repoRoot: repo.dir,
          baseCommit: repo.base,
          variant,
          proposals,
          maxFiles: 1,
        }),
      },
      settle: () => broker.drain(30_000),
    });

    // 1. Retry loop: bad anchor failed on real git apply; attempt 2 saw the actual failure and succeeded.
    const standalonePrompts = seenImplementPrompts.filter((entry) => entry.kind === "standalone");
    assert.equal(standalonePrompts.length, 2, "standalone variant used both bounded attempts");
    assert.match(standalonePrompts[1].prompt, /patch does not apply: error: patch failed: src\/b\.js/);
    assert.ok(standalonePrompts[1].prompt.includes("-export const b = 99;"), "the failed diff is echoed to repair");
    const failedAttempt = mission.evolution?.tournament.candidates.length;
    assert.ok(failedAttempt === 4, "all four variants entered the tournament");

    // 2. Tournament selected the only gate-passing candidate.
    assert.equal(mission.tournament.status, "selected");
    assert.equal(mission.tournament.winnerId, "candidate-standalone-1");
    const winner = mission.tournament.candidates.find((entry) => entry.candidate.id === mission.tournament.winnerId);
    assert.ok(winner);
    assert.equal(winner.decision, "eligible");
    const gates = winner.evaluation?.gates ?? [];
    assert.deepEqual(gates.map((gate) => `${gate.name}:${gate.state}`).sort(), ["review:pass", "sonar:pass", "tests:pass"]);
    assert.match(gates.find((gate) => gate.name === "tests")?.evidence ?? "", /typecheck exit=0; test exit=0/);

    // 3. Winner merge executes against the real candidate commit and produces a verifiable merge commit.
    let mergedCommit: string | null = null;
    const merge = await attemptWinnerMerge({
      tournament: mission.tournament,
      pulls: arena.pulls(),
      mergePr: async ({ prNumber, expectedCommit }) => {
        assert.equal(prNumber, 1);
        assert.equal(prs[0].candidateCommit, expectedCommit);
        await gitAsync(repo.dir, "-c", "user.name=Night Shift Regression", "-c", "user.email=regression@example.invalid",
          "merge", "--no-ff", "-m", `merge candidate ${expectedCommit.slice(0, 12)}`, expectedCommit);
        mergedCommit = (await gitAsync(repo.dir, "rev-parse", "HEAD")).trim();
        return { mergeCommit: mergedCommit };
      },
      closePr: async () => {},
      onEvent: async (type, data) => {
        await runLog.append(type, data);
      },
    });
    assert.equal(merge.merged, true);
    assert.ok(mergedCommit);
    assert.match(mergedCommit, /^[a-f0-9]{40}$/);
    const parents = (await gitAsync(repo.dir, "rev-list", "--parents", "-n", "1", mergedCommit)).trim().split(" ");
    assert.ok(parents.includes(prs[0].candidateCommit), "merge commit parent is the verified candidate commit");
    assert.equal((await gitAsync(repo.dir, "show", `${mergedCommit}:src/b.js`)).trim(), "export const b = 2;");
    assert.equal(git(repo.dir, "status", "--porcelain").trim(), "", "temp repo is clean after merge");

    // 4. Hash-chained evidence log verifies and contains the full journey.
    await runLog.append("regression.complete", {
      label: "DETERMINISTIC SCRIPTED REGRESSION — NOT LIVE MODEL EVIDENCE",
      winnerId: mission.tournament.winnerId,
      candidateCommit: prs[0].candidateCommit,
      mergeCommit: mergedCommit,
    });
    const verification = await verifyRunLog(runLogPath);
    assert.equal(verification.valid, true, verification.errors.join("; "));
    const rawLines = (await import("node:fs/promises")).readFile(runLogPath, "utf8");
    const events = (await rawLines).trim().split("\n").map((line) => JSON.parse(line) as { type: string; data: Record<string, unknown> });
    assert.ok(events.some((event) => event.type === "evolution.implement_attempt" && event.data.attempt === 1 && event.data.ok === false && event.data.errorCategory === "invalid_patch"));
    assert.ok(events.some((event) => event.type === "evolution.implement_attempt" && event.data.attempt === 2 && event.data.ok === true));
    assert.ok(events.some((event) => event.type === "evolution.candidate_evaluated" && event.data.candidateId === "candidate-standalone-1"));
    assert.ok(events.some((event) => event.type === "evolution.merge_decision" && event.data.merged === true));
    assert.ok(events.some((event) => event.type === "mission.settled"));
  } finally {
    await repo.cleanup();
    await rm(stateDir, { recursive: true, force: true });
  }
});
