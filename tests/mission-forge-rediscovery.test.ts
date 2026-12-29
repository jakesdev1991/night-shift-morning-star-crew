import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  MissionDirector,
  forgeSymbolTargetId,
  runDirectedMission,
} from "../src/mission/index.ts";
import { Forge, CodebaseStore } from "../src/forge/index.ts";
import { RunLog } from "../src/evidence/run-log.ts";

const exec = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await exec("git", args, { cwd });
  return result.stdout.trim();
}

async function initRepo(dir: string, files: Record<string, string>): Promise<string> {
  for (const [path, content] of Object.entries(files)) {
    const full = join(dir, path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content);
  }
  await git(dir, "init", "-q");
  await git(dir, "config", "user.name", "Test User");
  await git(dir, "config", "user.email", "test@example.com");
  await git(dir, "add", ...Object.keys(files));
  await git(dir, "commit", "-q", "-m", "base");
  return git(dir, "rev-parse", "HEAD");
}

function passingEval(changedPaths: string[]) {
  return {
    gates: [
      { name: "tests", state: "pass" as const, evidence: "tests exit=0" },
      { name: "sonar", state: "pass" as const, evidence: "sonar OK" },
      { name: "review", state: "pass" as const, evidence: "review clean" },
    ],
    changedPaths,
    scores: { maintainability: 0.8, simplicity: 0.8, impact: 0.8 },
  };
}

function failingEval(changedPaths: string[]) {
  return {
    gates: [
      { name: "tests", state: "fail" as const, evidence: "tests failed: regression" },
      { name: "sonar", state: "pass" as const, evidence: "sonar OK" },
      { name: "review", state: "pass" as const, evidence: "review clean" },
    ],
    changedPaths,
    scores: { maintainability: 0.8, simplicity: 0.8, impact: 0.8 },
  };
}

function addFeaturePatch(): string {
  return [
    "diff --git a/src/feature.ts b/src/feature.ts",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/src/feature.ts",
    "@@ -0,0 +1,3 @@",
    "+export function newCapability(): number {",
    "+  return 42;",
    "+}",
    "",
  ].join("\n");
}

function modifyFeaturePatch(): string {
  return [
    "diff --git a/src/feature.ts b/src/feature.ts",
    "--- a/src/feature.ts",
    "+++ b/src/feature.ts",
    "@@ -1,3 +1,3 @@",
    " export function newCapability(): number {",
    "-  return 42;",
    "+  return 43;",
    " }",
    "",
  ].join("\n");
}

function addSimpleFilePatch(path: string, symbol: string, value: number): string {
  return [
    `diff --git a/${path} b/${path}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${path}`,
    "@@ -0,0 +1,3 @@",
    `+export function ${symbol}(): number {`,
    `+  return ${value};`,
    "+}",
    "",
  ].join("\n");
}

function seed(director: MissionDirector, targets: Array<[string, number]>, maxCycles = 5): void {
  director.createMission({ id: "m1", goal: "harden value", maxCycles });
  for (const [id, value] of targets) {
    director.addTarget("m1", {
      id, title: id, evidence: [{ component: "impact", value, source: "test evidence" }],
    });
  }
}

test("promotion re-indexes Forge at the promoted commit and discovers a target that only exists in the new code", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mission-rediscover-ok-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const base = await initRepo(dir, { "src/value.ts": "export const value = 1;\n" });
  const director = new MissionDirector(join(dir, "mission.db"));
  t.after(() => director.close());
  seed(director, [["alpha", 0.9]]);
  const forge = Forge.open(dir);
  t.after(() => forge.close());

  const expectedTargetId = forgeSymbolTargetId("src/feature.ts", "function", "newCapability");
  assert.ok(!director.targets("m1").some((target) => target.id === expectedTargetId), "target does not exist before promotion");

  let calls = 0;
  const seenBases: string[] = [];
  const result = await runDirectedMission({
    director, missionId: "m1", baseCommit: base, repoRoot: dir,
    proposer: "lab-implementer", certifier: "lab-gates", forge,
    lab: {
      memory: { recall: async () => [] },
      plan: async (mission) => {
        seenBases.push(mission.baseCommit);
        calls += 1;
        if (calls === 1) {
          return [{ id: "c1", description: "add new capability", changedPaths: ["src/feature.ts"], patch: addFeaturePatch() }];
        }
        return [{ id: "c2", description: "extend new capability", changedPaths: ["src/feature.ts"], patch: modifyFeaturePatch() }];
      },
      evaluate: async (candidate) => passingEval(candidate.changedPaths ?? ["src/feature.ts"]),
      maxCandidates: 1,
    },
  });

  assert.ok(director.targets("m1").some((target) => target.id === expectedTargetId), "target exists after promotion");
  assert.equal(result.state, "completed");
  assert.deepEqual(result.cycles.map((cycle) => cycle.targetId), ["alpha", expectedTargetId]);

  const promotions = director.promotions("m1");
  assert.equal(promotions.length, 2);
  const [firstCommit, secondCommit] = promotions.map((promotion) => promotion.commit ?? "");
  assert.match(firstCommit, /^[a-f0-9]{40}$/);
  assert.match(secondCommit, /^[a-f0-9]{40}$/);
  assert.deepEqual(seenBases, [base, firstCommit]);

  const firstRefresh = result.cycles[0].forgeRefresh;
  assert.ok(firstRefresh && firstRefresh.ok);
  assert.equal(firstRefresh.commit, firstCommit);
  const secondRefresh = result.cycles[1].forgeRefresh;
  assert.ok(secondRefresh && secondRefresh.ok);
  assert.equal(secondRefresh.commit, secondCommit);

  const targets = director.targets("m1");
  const discovered = targets.find((target) => target.id === expectedTargetId);
  assert.ok(discovered, "new symbol target was discovered");
  assert.equal(discovered.status, "done");
  assert.ok(discovered.evidence.some((component) => component.source.includes("forge:index")));
  assert.ok(discovered.evidence.some((component) => component.source.includes(`commit=${firstCommit}`)));
  assert.equal(targets.find((target) => target.id === "alpha")?.status, "done");

  const current = forge.store.current();
  assert.equal(current?.commit, secondCommit, "Forge index is tied to the promoted commit");
  assert.ok(forge.store.searchSymbols("newCapability", 5).length > 0, "fresh index contains the new symbol");
  const refreshes = director.forgeRefreshes("m1");
  assert.equal(refreshes.length, 2);
  assert.ok(refreshes.every((entry) => entry.status === "ok" && entry.expectedCommit === entry.indexCommit));
});

test("a mismatched-commit Forge index fails closed and runs no next cycle", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mission-rediscover-mismatch-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const base = await initRepo(dir, { "src/value.ts": "export const value = 1;\n" });
  const logPath = join(dir, "run.jsonl");
  const runLog = new RunLog(logPath, "unit3-mismatch");
  const director = new MissionDirector(join(dir, "mission.db"));
  t.after(() => director.close());
  seed(director, [["alpha", 0.9], ["beta", 0.4]]);

  const realStore = CodebaseStore.open(join(dir, ".forge", "codebase.db"));
  t.after(() => realStore.close());
  const staleStore = new Proxy(realStore, {
    get(target, prop) {
      if (prop === "current") return () => ({ generation: 1, commit: base });
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as unknown as CodebaseStore;
  const forge = Forge.open(dir, { store: staleStore });

  let calls = 0;
  const result = await runDirectedMission({
    director, missionId: "m1", baseCommit: base, repoRoot: dir,
    proposer: "lab-implementer", certifier: "lab-gates", forge, runLog,
    lab: {
      memory: { recall: async () => [] },
      plan: async () => {
        calls += 1;
        return [{ id: "c1", description: "add new capability", changedPaths: ["src/feature.ts"], patch: addFeaturePatch() }];
      },
      evaluate: async () => passingEval(["src/feature.ts"]),
      maxCandidates: 1,
    },
  });

  assert.equal(calls, 1, "no next cycle ran after the index mismatch");
  assert.equal(result.cycles.length, 1);
  assert.equal(result.cycles[0].cycleRecord.status, "verified");
  assert.equal(result.cycles[0].forgeRefresh?.ok, false);
  assert.equal(result.state, "failed");
  assert.equal(director.promotions("m1").length, 1);

  const refreshes = director.forgeRefreshes("m1");
  assert.equal(refreshes.length, 1);
  assert.equal(refreshes[0].status, "failed");
  assert.match(refreshes[0].reason ?? "", /expected promoted commit/);
  assert.equal(refreshes[0].indexCommit, base);

  const promotedCommit = director.promotions("m1")[0].commit;
  assert.ok(!director.targets("m1").some((target) => target.id.startsWith("forge:")));
  assert.equal(director.targets("m1").find((target) => target.id === "beta")?.status, "candidate");
  const raw = await readFile(logPath, "utf8");
  assert.match(raw, /mission\.director\.forge_refresh_failed/);
  assert.ok(raw.includes(promotedCommit ?? ""), "run log names the promoted commit");
});

test("discovery does not duplicate completed or existing targets across two promotions", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mission-rediscover-dedup-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const base = await initRepo(dir, {
    "src/a.ts": "export const a = 1;\n",
    "src/b.ts": "export const b = 1;\n",
  });
  const director = new MissionDirector(join(dir, "mission.db"));
  t.after(() => director.close());
  seed(director, [["alpha", 0.95], ["beta", 0.9]], 2);
  const existingId = forgeSymbolTargetId("src/feature.ts", "function", "gamma");
  director.addTarget("m1", {
    id: existingId, title: "Existing gamma target",
    evidence: [{ component: "impact", value: 0.2, source: "seeded existing identity" }],
  });
  const forge = Forge.open(dir);
  t.after(() => forge.close());

  let calls = 0;
  const result = await runDirectedMission({
    director, missionId: "m1", baseCommit: base, repoRoot: dir,
    proposer: "lab-implementer", certifier: "lab-gates", forge,
    lab: {
      memory: { recall: async () => [] },
      plan: async () => {
        calls += 1;
        if (calls === 1) {
          return [{ id: "c1", description: "add gamma", changedPaths: ["src/feature.ts"], patch: addSimpleFilePatch("src/feature.ts", "gamma", 1) }];
        }
        return [{ id: "c2", description: "add delta", changedPaths: ["src/extra.ts"], patch: addSimpleFilePatch("src/extra.ts", "delta", 2) }];
      },
      evaluate: async (candidate) => passingEval(candidate.changedPaths ?? ["src/feature.ts"]),
      maxCandidates: 1,
    },
  });

  assert.equal(result.state, "completed");
  assert.deepEqual(result.cycles.map((cycle) => cycle.targetId), ["alpha", "beta"]);
  const promotions = director.promotions("m1");
  assert.equal(promotions.length, 2);
  const [firstCommit, secondCommit] = promotions.map((promotion) => promotion.commit ?? "");
  const deltaId = forgeSymbolTargetId("src/extra.ts", "function", "delta");

  const targets = director.targets("m1");
  const ids = targets.map((target) => target.id);
  assert.equal(new Set(ids).size, ids.length, "no duplicate target identities");
  assert.deepEqual([...ids].sort(), ["alpha", "beta", existingId, deltaId].sort());
  assert.equal(targets.find((target) => target.id === "alpha")?.status, "done");
  assert.equal(targets.find((target) => target.id === "beta")?.status, "done");
  assert.equal(targets.find((target) => target.id === existingId)?.status, "candidate");
  assert.equal(targets.find((target) => target.id === deltaId)?.status, "candidate");

  const gamma = targets.find((target) => target.id === existingId)!;
  assert.equal(gamma.title, "New function gamma in src/feature.ts");
  assert.ok(gamma.evidence.some((component) => component.source.includes(`commit=${firstCommit}`)));
  assert.equal(gamma.evidence[0].value, 0.7);
  const delta = targets.find((target) => target.id === deltaId)!;
  assert.ok(delta.evidence.some((component) => component.source.includes(`commit=${secondCommit}`)));

  const changes = director.targetChanges("m1");
  assert.equal(changes.length, 1, "the existing target was updated, not duplicated");
  assert.equal(changes[0].targetId, existingId);
  assert.equal(changes[0].oldTitle, "Existing gamma target");
  assert.equal(changes[0].newTitle, "New function gamma in src/feature.ts");
  assert.equal(changes[0].commit, firstCommit);
  assert.match(changes[0].reason, /forge:index/);
});

test("a failed cycle triggers no Forge re-index and adds no targets", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mission-rediscover-fail-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const base = await initRepo(dir, { "src/value.ts": "export const value = 1;\n" });
  const initialForge = Forge.open(dir);
  const initialIndex = await initialForge.index({ commit: base, embed: false });
  initialForge.close();

  const director = new MissionDirector(join(dir, "mission.db"));
  t.after(() => director.close());
  seed(director, [["alpha", 0.9]]);
  const beforeTargets = director.targets("m1");

  const result = await runDirectedMission({
    director, missionId: "m1", baseCommit: base, repoRoot: dir,
    proposer: "lab-implementer", certifier: "lab-gates", maxCyclesThisRun: 1,
    lab: {
      memory: { recall: async () => [] },
      plan: async () => [{
        id: "c1", description: "add new capability", changedPaths: ["src/feature.ts"], patch: addFeaturePatch(),
      }],
      evaluate: async () => failingEval(["src/feature.ts"]),
      maxCandidates: 1,
    },
  });

  assert.equal(result.cycles.length, 1);
  assert.equal(result.cycles[0].cycleRecord.status, "failed");
  assert.equal(result.cycles[0].forgeRefresh, null);
  assert.equal(director.promotions("m1").length, 0);
  assert.equal(director.forgeRefreshes("m1").length, 0);
  assert.deepEqual(director.targets("m1"), beforeTargets);
  assert.equal(director.targetChanges("m1").length, 0);

  const store = CodebaseStore.open(join(dir, ".forge", "codebase.db"));
  t.after(() => store.close());
  const current = store.current();
  assert.equal(current?.generation, initialIndex.generation);
  assert.equal(current?.commit, base);
});
