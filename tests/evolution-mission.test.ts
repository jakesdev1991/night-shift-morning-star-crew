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
