import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MissionDirector, runDirectedMission } from "../src/mission/index.ts";

const exec = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await exec("git", args, { cwd });
  return result.stdout.trim();
}

async function initRepo(dir: string, content = "v1\n"): Promise<string> {
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(join(dir, "src", "value.ts"), content);
  await git(dir, "init", "-q");
  await git(dir, "config", "user.name", "Test User");
  await git(dir, "config", "user.email", "test@example.com");
  await git(dir, "add", "src/value.ts");
  await git(dir, "commit", "-q", "-m", "base");
  return git(dir, "rev-parse", "HEAD");
}

function diffFor(from: string, to: string): string {
  return [
    "diff --git a/src/value.ts b/src/value.ts",
    "--- a/src/value.ts",
    "+++ b/src/value.ts",
    "@@ -1 +1 @@",
    `-${from}`,
    `+${to}`,
    "",
  ].join("\n");
}

function passingEval() {
  return {
    gates: [
      { name: "tests", state: "pass" as const, evidence: "tests exit=0" },
      { name: "sonar", state: "pass" as const, evidence: "sonar OK" },
      { name: "review", state: "pass" as const, evidence: "review clean" },
    ],
    changedPaths: ["src/value.ts"],
    scores: { maintainability: 0.8, simplicity: 0.8, impact: 0.8 },
  };
}

function seed(director: MissionDirector, targets: Array<[string, number]> = [["alpha", 0.9]], maxCycles = 5): void {
  director.createMission({ id: "m1", goal: "harden value", maxCycles });
  for (const [id, value] of targets) {
    director.addTarget("m1", {
      id, title: id, evidence: [{ component: "impact", value, source: "test evidence" }],
    });
  }
}

test("scripted verified winner promotes to a real commit on the mission branch", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mission-promote-ok-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const base = await initRepo(dir);
  const director = new MissionDirector(join(dir, "mission.db"));
  t.after(() => director.close());
  seed(director);

  const result = await runDirectedMission({
    director, missionId: "m1", baseCommit: base, repoRoot: dir,
    proposer: "lab-implementer", certifier: "lab-gates",
    lab: {
      memory: { recall: async () => [] },
      plan: async () => [{
        id: "c1", description: "bump value", changedPaths: ["src/value.ts"],
        patch: diffFor("v1", "v2"),
      }],
      evaluate: async () => passingEval(),
      maxCandidates: 1,
    },
  });

  assert.equal(result.state, "completed");
  assert.equal(result.cycles.length, 1);
  const cycle = result.cycles[0];
  assert.equal(cycle.cycleRecord.status, "verified");
  const commit = cycle.promotion?.commit ?? "";
  assert.match(commit, /^[a-f0-9]{40}$/);
  assert.equal(cycle.promotion?.baseCommit, base);
  assert.equal(cycle.promotion?.missionBranch, "mission/m1");

  const ledger = director.promotions("m1");
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].commit, commit);
  assert.equal(await git(dir, "rev-parse", "refs/heads/mission/m1"), commit);
  assert.equal(await git(dir, "rev-parse", "mission/m1^"), base);
  assert.equal(await git(dir, "show", "mission/m1:src/value.ts"), "v2");
  assert.equal(director.mission("m1")?.baseCommit, commit);
  assert.equal(await readFile(join(dir, "src", "value.ts"), "utf8"), "v1\n");
});

test("missing patch artifact fails closed with no branch change", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mission-promote-missing-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const base = await initRepo(dir);
  const director = new MissionDirector(join(dir, "mission.db"));
  t.after(() => director.close());
  seed(director);

  const result = await runDirectedMission({
    director, missionId: "m1", baseCommit: base, repoRoot: dir, maxCyclesThisRun: 1,
    proposer: "lab-implementer", certifier: "lab-gates",
    lab: {
      memory: { recall: async () => [] },
      plan: async () => [{ id: "c1", description: "no patch artifact", changedPaths: ["src/value.ts"] }],
      evaluate: async () => passingEval(),
      maxCandidates: 1,
    },
  });

  assert.equal(result.cycles.length, 1);
  const cycle = result.cycles[0];
  assert.equal(cycle.cycleRecord.status, "failed");
  assert.equal(cycle.cycleRecord.failureClass, "patch-invalid");
  assert.match(cycle.cycleRecord.failureText ?? "", /patch artifact/);
  assert.equal(cycle.promotion, null);
  assert.equal(director.promotions("m1").length, 0);
  assert.equal(director.mission("m1")?.baseCommit, base);
  assert.equal(await git(dir, "branch", "--list", "mission/m1"), "");
  assert.equal(await git(dir, "rev-parse", "HEAD"), base);
});

test("patch against the wrong base fails closed with no branch change", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mission-promote-wrong-base-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const base1 = await initRepo(dir, "v1\n");
  await writeFile(join(dir, "src", "value.ts"), "v2\n");
  await git(dir, "add", "src/value.ts");
  await git(dir, "commit", "-q", "-m", "advance main");
  const base2 = await git(dir, "rev-parse", "HEAD");
  assert.notEqual(base1, base2);
  const director = new MissionDirector(join(dir, "mission.db"));
  t.after(() => director.close());
  seed(director);

  const result = await runDirectedMission({
    director, missionId: "m1", baseCommit: base1, repoRoot: dir,
    proposer: "lab-implementer", certifier: "lab-gates",
    lab: {
      memory: { recall: async () => [] },
      plan: async () => [{
        id: "c1", description: "patch built on later base", changedPaths: ["src/value.ts"],
        patch: diffFor("v2", "v3"),
      }],
      evaluate: async () => passingEval(),
      maxCandidates: 1,
    },
  });

  const cycle = result.cycles[0];
  assert.equal(cycle.cycleRecord.status, "failed");
  assert.equal(cycle.cycleRecord.failureClass, "patch-invalid");
  assert.match(cycle.cycleRecord.failureText ?? "", /promotion refused/);
  assert.match(cycle.cycleRecord.failureText ?? "", /does not apply|not resolvable/);
  assert.equal(cycle.promotion, null);
  assert.equal(director.promotions("m1").length, 0);
  assert.equal(director.mission("m1")?.baseCommit, base1);
  assert.equal(await git(dir, "branch", "--list", "mission/m1"), "");
  assert.equal(await git(dir, "rev-parse", "HEAD"), base2);
});

test("second cycle runs against the advanced baseCommit", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mission-promote-advance-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const base = await initRepo(dir, "v1\n");
  const director = new MissionDirector(join(dir, "mission.db"));
  t.after(() => director.close());
  seed(director, [["alpha", 0.9], ["beta", 0.4]], 5);
  const seenBases: string[] = [];

  const result = await runDirectedMission({
    director, missionId: "m1", baseCommit: base, repoRoot: dir,
    proposer: "lab-implementer", certifier: "lab-gates",
    lab: {
      memory: { recall: async () => [] },
      plan: async (mission) => {
        seenBases.push(mission.baseCommit);
        const step = seenBases.length;
        return [{
          id: `c${step}`, description: `bump to v${step + 1}`, changedPaths: ["src/value.ts"],
          patch: step === 1 ? diffFor("v1", "v2") : diffFor("v2", "v3"),
        }];
      },
      evaluate: async () => passingEval(),
      maxCandidates: 1,
    },
  });

  assert.equal(result.state, "completed");
  assert.deepEqual(result.cycles.map((cycle) => cycle.targetId), ["alpha", "beta"]);
  const promotions = director.promotions("m1");
  assert.equal(promotions.length, 2);
  const [firstCommit, secondCommit] = promotions.map((promotion) => promotion.commit ?? "");
  assert.match(firstCommit, /^[a-f0-9]{40}$/);
  assert.match(secondCommit, /^[a-f0-9]{40}$/);
  assert.deepEqual(seenBases, [base, firstCommit]);
  assert.equal(promotions[0].baseCommit, base);
  assert.equal(promotions[1].baseCommit, firstCommit);
  assert.equal(await git(dir, "rev-parse", "mission/m1"), secondCommit);
  assert.equal(await git(dir, "rev-parse", "mission/m1^"), firstCommit);
  assert.equal(await git(dir, "rev-parse", "mission/m1~2"), base);
  assert.equal(await git(dir, "show", "mission/m1:src/value.ts"), "v3");
  assert.equal(director.mission("m1")?.baseCommit, secondCommit);
});
