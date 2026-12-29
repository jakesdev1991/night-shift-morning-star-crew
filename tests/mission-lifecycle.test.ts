import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MissionDirector, runDirectedMission, type DirectedLabOptions } from "../src/mission/index.ts";
import { RunLog, verifyRunLog } from "../src/evidence/run-log.ts";

const exec = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await exec("git", args, { cwd });
  return result.stdout.trim();
}

async function initRepo(dir: string): Promise<string> {
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(join(dir, "src", "b.ts"), "export const b = 1;\n");
  await git(dir, "init", "-q");
  await git(dir, "config", "user.name", "Test User");
  await git(dir, "config", "user.email", "test@example.com");
  await git(dir, "add", "src/b.ts");
  await git(dir, "commit", "-q", "-m", "base");
  return git(dir, "rev-parse", "HEAD");
}

function bumpPatch(from: number, to: number): string {
  return [
    "diff --git a/src/b.ts b/src/b.ts",
    "--- a/src/b.ts",
    "+++ b/src/b.ts",
    "@@ -1 +1 @@",
    `-export const b = ${from};`,
    `+export const b = ${to};`,
    "",
  ].join("\n");
}

function passingEval() {
  return {
    gates: [
      { name: "tests", state: "pass" as const, evidence: "commit:abc diff:def base:abc tests exit=0" },
      { name: "sonar", state: "pass" as const, evidence: "commit:abc diff:def base:abc sonar OK" },
      { name: "review", state: "pass" as const, evidence: "commit:abc diff:def base:abc review clean" },
    ],
    changedPaths: ["src/b.ts"],
    scores: { maintainability: 0.8, simplicity: 0.8, impact: 0.8 },
  };
}

function failingEval() {
  return {
    gates: [
      { name: "tests", state: "fail" as const, evidence: "tests failed: regression in broker" },
      { name: "sonar", state: "pass" as const, evidence: "sonar OK" },
      { name: "review", state: "pass" as const, evidence: "review clean" },
    ],
    changedPaths: ["src/b.ts"],
    scores: { maintainability: 0.8, simplicity: 0.8, impact: 0.8 },
  };
}

function seeded(director: MissionDirector, id = "m1"): void {
  director.createMission({ id, goal: "harden the crew", maxCycles: 5 });
  director.addTarget(id, { id: "alpha", title: "Alpha", evidence: [{ component: "impact", value: 0.9, source: "forge impact report" }] });
  director.addTarget(id, { id: "beta", title: "Beta", evidence: [{ component: "impact", value: 0.4, source: "forge impact report" }] });
}

test("directed mission runs real Evolution Lab cycles and records verified promotions", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mission-lifecycle-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const logPath = join(dir, "run.jsonl");
  const runLog = new RunLog(logPath, "lifecycle-test");
  const director = new MissionDirector(join(dir, "mission.db"));
  t.after(() => director.close());
  seeded(director);
  const repo = join(dir, "repo");
  const base = await initRepo(repo);
  const seenGoals: string[] = [];
  let calls = 0;
  const lab: DirectedLabOptions = {
    memory: { recall: async () => [] },
    plan: async (mission) => {
      seenGoals.push(mission.goal);
      calls += 1;
      return [{
        id: `c${calls}`, description: "tighten validation", changedPaths: ["src/b.ts"],
        patch: bumpPatch(calls, calls + 1),
      }];
    },
    evaluate: async () => passingEval(),
    maxCandidates: 1,
    runLog,
  };

  const result = await runDirectedMission({
    director, missionId: "m1", baseCommit: base, repoRoot: repo, lab,
    proposer: "lab-implementer", certifier: "lab-gates", runLog,
  });

  assert.equal(result.state, "completed");
  assert.equal(result.interrupted, false);
  assert.deepEqual(result.cycles.map((cycle) => cycle.targetId), ["alpha", "beta"]);
  assert.ok(seenGoals[0].includes("alpha"), "real lab mission goal carries the ranked target");
  assert.ok(seenGoals[1].includes("beta"));
  assert.equal(director.cycles("m1").length, 2);
  assert.deepEqual(director.promotions("m1").map((promotion) => promotion.patchId), ["candidate:c1", "candidate:c2"]);
  for (const [index, cycle] of result.cycles.entries()) {
    assert.equal(cycle.cycleRecord.status, "verified");
    assert.equal(cycle.promotion?.proposer, "lab-implementer");
    assert.equal(cycle.promotion?.certifier, "lab-gates");
    assert.match(cycle.promotion?.commit ?? "", /^[a-f0-9]{40}$/);
    assert.match(cycle.cycleRecord.evidence ?? "", new RegExp(`tournament:selected winner:c${index + 1}`));
    assert.ok(cycle.lab, "the real lab MissionRun is returned for the cycle");
    assert.equal(cycle.lab?.tournament.status, "selected");
  }
  const commits = result.cycles.map((cycle) => cycle.promotion?.commit ?? "");
  assert.equal(await git(repo, "rev-parse", "mission/m1"), commits[1]);
  assert.equal(await git(repo, "rev-parse", "mission/m1^"), commits[0]);
  const raw = await readFile(logPath, "utf8");
  assert.match(raw, /mission\.start/, "real lab lifecycle logging ran");
  assert.match(raw, /mission\.tournament/);
  assert.match(raw, /mission\.director\.cycle/);
  assert.equal((await verifyRunLog(logPath)).valid, true);
});

test("blocked lab tournaments become failed cycles and repeated failures switch targets", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mission-lifecycle-fail-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const director = new MissionDirector(join(dir, "mission.db"));
  t.after(() => director.close());
  seeded(director);

  const result = await runDirectedMission({
    director, missionId: "m1", baseCommit: "abc123", proposer: "lab-implementer", certifier: "lab-gates",
    maxCyclesThisRun: 3,
    lab: {
      memory: { recall: async () => [] },
      plan: async () => [{ id: "c1", description: "tighten validation", changedPaths: ["src/b.ts"] }],
      evaluate: async () => failingEval(),
      maxCandidates: 1,
    },
  });

  assert.equal(result.cycles.length, 3);
  assert.equal(director.promotions("m1").length, 0);
  assert.ok(result.cycles.every((cycle) => cycle.cycleRecord.status === "failed"));
  assert.equal(result.cycles[2].decision.kind, "switch");
  assert.equal(result.cycles[2].decision.targetId, "beta");
  assert.match(result.cycles[2].decision.explanation, /switching to beta/);
});

test("abort interrupts the durable mission and a later call resumes from the ledger", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mission-lifecycle-abort-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const director = new MissionDirector(join(dir, "mission.db"));
  t.after(() => director.close());
  seeded(director);
  const repo = join(dir, "repo");
  const base = await initRepo(repo);
  const controller = new AbortController();
  const baseLab = {
    memory: { recall: async () => [] },
    evaluate: async () => passingEval(),
    maxCandidates: 1,
  };

  const interrupted = await runDirectedMission({
    director, missionId: "m1", baseCommit: base, repoRoot: repo, proposer: "lab-implementer", certifier: "lab-gates",
    lab: {
      ...baseLab,
      signal: controller.signal,
      plan: async () => {
        controller.abort();
        const error = new Error("aborted");
        error.name = "AbortError";
        throw error;
      },
    },
  });

  assert.equal(interrupted.interrupted, true);
  assert.equal(interrupted.state, "interrupted");
  assert.equal(interrupted.cycles.length, 0);
  assert.equal(director.mission("m1")?.cyclesRun, 0);

  let calls = 0;
  const resumed = await runDirectedMission({
    director, missionId: "m1", baseCommit: base, repoRoot: repo, proposer: "lab-implementer", certifier: "lab-gates",
    lab: {
      ...baseLab,
      plan: async () => {
        calls += 1;
        return [{
          id: `c${calls}`, description: "tighten validation", changedPaths: ["src/b.ts"],
          patch: bumpPatch(calls, calls + 1),
        }];
      },
    },
  });
  assert.equal(resumed.state, "completed");
  assert.equal(director.promotions("m1").length, 2);
  assert.equal(await git(repo, "rev-parse", "mission/m1"), director.promotions("m1")[1].commit);
});

test("self-certification is rejected and ledgered even when the lab selects a winner", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mission-lifecycle-self-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const director = new MissionDirector(join(dir, "mission.db"));
  t.after(() => director.close());
  director.createMission({ id: "m1", goal: "harden the crew", maxCycles: 5 });
  director.addTarget("m1", { id: "alpha", title: "Alpha", evidence: [{ component: "impact", value: 1, source: "forge" }] });

  const result = await runDirectedMission({
    director, missionId: "m1", baseCommit: "abc123", proposer: "model-a", certifier: "model-a",
    maxCyclesThisRun: 1,
    lab: {
      memory: { recall: async () => [] },
      plan: async () => [{ id: "c1", description: "tighten validation", changedPaths: ["src/b.ts"] }],
      evaluate: async () => passingEval(),
      maxCandidates: 1,
    },
  });

  assert.equal(result.cycles.length, 1);
  assert.equal(result.cycles[0].cycleRecord.status, "failed");
  assert.equal(result.cycles[0].promotion, null);
  assert.equal(director.promotions("m1").length, 0);
  assert.match(result.cycles[0].decision.explanation, /self-certification/);
});

test("the lifecycle forwards native Evolution Lab options to the real runner", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mission-lifecycle-native-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const director = new MissionDirector(join(dir, "mission.db"));
  t.after(() => director.close());
  seeded(director);
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(join(dir, "src", "b.ts"), "export const b = 1;\n");
  const logPath = join(dir, "run.jsonl");
  const runLog = new RunLog(logPath, "lifecycle-native");

  const result = await runDirectedMission({
    director, missionId: "m1", baseCommit: "abc123", proposer: "omega-native", certifier: "lab-gates",
    maxCyclesThisRun: 1,
    lab: {
      memory: { recall: async () => [] },
      plan: async () => { throw new Error("planner path must not run in native mode"); },
      evaluate: async () => passingEval(),
      maxCandidates: 1,
      repoRoot: dir,
      runLog,
      native: {
        propose: async (role: string) => ({
          summary: `${role} proposal`, changes: [{ path: "src/b.ts", description: "d" }],
          risks: [], evidenceRefs: ["src/b.ts"],
        }),
        critique: async () => ({ weaknesses: ["w"], missingConsiderations: [], citations: ["src/b.ts"], verdict: "challenge" as const }),
        synthesize: async () => { throw new Error("synthesis refused"); },
      } as never,
    } as DirectedLabOptions,
  });

  assert.equal(result.cycles.length, 1);
  assert.equal(result.cycles[0].cycleRecord.status, "failed");
  assert.match(result.cycles[0].cycleRecord.failureText ?? "", /synthesis refused/);
  const raw = await readFile(logPath, "utf8");
  assert.match(raw, /evolution\.proposal/, "native evolution stages ran inside the directed cycle");
  assert.equal((await verifyRunLog(logPath)).valid, true);
});
