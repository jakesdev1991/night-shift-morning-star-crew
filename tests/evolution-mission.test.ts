import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runEvolutionMission } from "../src/lab/mission.ts";
import { buildCodeIntelligence } from "../src/intelligence/index-manager.ts";
import { RunLog, verifyRunLog } from "../src/evidence/run-log.ts";
import { TIRION_PER_CALL_METERING } from "../src/execution/tirion.ts";

const passingEval = async () => ({
  gates: [
    { name: "tests", state: "pass" as const, evidence: "ok" },
    { name: "sonar", state: "pass" as const, evidence: "ok" },
    { name: "review", state: "pass" as const, evidence: "ok" },
  ],
  changedPaths: ["src/b.ts"],
  scores: { maintainability: 0.8, simplicity: 0.8, impact: 0.8 },
});

const plan = async () => [{ id: "c1", description: "fix helper", changedPaths: ["src/b.ts"] }];

test("symbol-aware context is prepended when intelligence is provided", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mission-intel-"));
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(join(dir, "src/b.ts"), "export function helper(n) {\n  return n * 2;\n}\n");
  const intelligence = await buildCodeIntelligence(dir);
  const result = await runEvolutionMission({
    mission: { kind: "evolution", goal: "optimize helper performance", baseCommit: "abc" },
    memory: { recall: async () => [] },
    plan,
    evaluate: passingEval,
    maxCandidates: 1,
    intelligence,
    repoRoot: dir,
  });
  assert.equal(result.context[0].record.id, "intelligence:symbol-context");
  assert.match(result.context[0].record.text, /helper/);
  assert.equal(result.tournament.status, "selected");
});

test("run log captures mission milestones and verifies", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mission-log-"));
  const logPath = join(dir, "run.jsonl");
  const runLog = new RunLog(logPath, "run-test");
  await runEvolutionMission({
    mission: { kind: "evolution", goal: "noop mission", baseCommit: "abc" },
    memory: { recall: async () => [] },
    plan,
    evaluate: passingEval,
    maxCandidates: 1,
    runLog,
  });
  const verification = await verifyRunLog(logPath);
  assert.equal(verification.valid, true);
  const raw = await readFile(logPath, "utf8");
  assert.match(raw, /mission\.start/);
  assert.match(raw, /mission\.planned/);
  assert.match(raw, /mission\.tournament/);
});

test("tirion per-call metering is explicitly not claimed", () => {
  assert.equal(TIRION_PER_CALL_METERING, false);
});

test("native mission refuses to run without a durable run log or explicit repoRoot", async () => {
  let modelCalls = 0;
  const nativeStub = {
    propose: async () => { modelCalls += 1; return { decline: true, summary: "no", changes: [], risks: [], evidenceRefs: [], declined: true, declineReason: "x" }; },
    critique: async () => ({ weaknesses: [], missingConsiderations: [], citations: [], verdict: "support" as const }),
    synthesize: async () => ({ variants: [], originals: [] }),
  };
  const mission = { kind: "evolution" as const, goal: "noop", baseCommit: "abc" };
  await assert.rejects(
    runEvolutionMission({ mission, memory: { recall: async () => [] }, plan, evaluate: passingEval, maxCandidates: 1, repoRoot: process.cwd(), native: nativeStub as never }),
    /requires a durable run log/,
  );
  const dir = await mkdtemp(join(tmpdir(), "mission-audit-"));
  const runLog = new RunLog(join(dir, "run.jsonl"), "mission-audit");
  await assert.rejects(
    runEvolutionMission({ mission, memory: { recall: async () => [] }, plan, evaluate: passingEval, maxCandidates: 1, runLog, native: nativeStub as never }),
    /requires an explicit repoRoot/,
  );
  assert.equal(modelCalls, 0, "audit and repoRoot are validated before any model call");
  const { verifyRunLog } = await import("../src/evidence/run-log.ts");
  const verification = await verifyRunLog(join(dir, "run.jsonl"));
  assert.equal(verification.events, 0, "nothing is logged for a refused mission");
  assert.equal(verification.valid, false, "no log file is created when the mission is refused");
});

test("failed native mission still leaves a verifiable audit chain", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mission-fail-"));
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(join(dir, "src", "b.ts"), "export const b = 1;\n");
  const logPath = join(dir, "run.jsonl");
  const runLog = new RunLog(logPath, "mission-fail");
  const nativeStub = {
    propose: async (role: string) => ({
      summary: `${role} proposal`, changes: [{ path: "src/b.ts", description: "d" }],
      risks: [], evidenceRefs: ["src/b.ts"],
    }),
    critique: async () => ({ weaknesses: ["w"], missingConsiderations: [], citations: ["src/b.ts"], verdict: "challenge" as const }),
    synthesize: async () => { throw new Error("synthesis refused"); },
  };
  await assert.rejects(
    runEvolutionMission({
      mission: { kind: "evolution", goal: "noop", baseCommit: "abc" },
      memory: { recall: async () => [] },
      plan,
      evaluate: passingEval,
      maxCandidates: 4,
      repoRoot: dir,
      runLog,
      native: nativeStub as never,
    }),
    /synthesis refused/,
  );
  const verification = await verifyRunLog(logPath);
  assert.equal(verification.valid, true);
  const raw = await readFile(logPath, "utf8");
  assert.match(raw, /mission\.start/);
  assert.match(raw, /evolution\.proposal/);
  assert.match(raw, /evolution\.failed/);
});
