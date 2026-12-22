import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunLog, verifyRunLog, readRunLog } from "../src/evidence/run-log.ts";
import { morningReportFromRunLog } from "../src/reporting/run-report.ts";

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "run-log-test-"));
}

test("append-only log writes hash-chained, verifiable events", async () => {
  const dir = await tempDir();
  const log = new RunLog(join(dir, "run.jsonl"), "run-1");
  await log.append("start", { detail: "boot" });
  await log.append("step.done", { summary: "broker check passed" });
  await log.append("step.failed", { summary: "sonar gate red" });

  const events = await readRunLog(join(dir, "run.jsonl"));
  assert.equal(events.length, 3);
  assert.equal(events[0].seq, 1);
  assert.equal(events[0].prevHash, "0".repeat(64));
  assert.equal(events[1].prevHash, events[0].hash);

  const verification = await verifyRunLog(join(dir, "run.jsonl"));
  assert.equal(verification.valid, true);
  assert.equal(verification.events, 3);
});

test("tampering with the log is detected", async () => {
  const dir = await tempDir();
  const path = join(dir, "run.jsonl");
  const log = new RunLog(path, "run-2");
  await log.append("a", {});
  await log.append("b", {});
  const lines = (await readFile(path, "utf8")).split("\n");
  const ev = JSON.parse(lines[0]);
  ev.data = { forged: true };
  lines[0] = JSON.stringify(ev);
  await writeFile(path, lines.join("\n"));
  const verification = await verifyRunLog(path);
  assert.equal(verification.valid, false);
  assert.ok(verification.errors.length > 0);
});

test("redaction applies to event payloads", async () => {
  const dir = await tempDir();
  const path = join(dir, "run.jsonl");
  const log = new RunLog(path, "run-3");
  await log.append("auth", { token: "nvapi-secretvalue123456" });
  const raw = await readFile(path, "utf8");
  assert.ok(!raw.includes("nvapi-secretvalue123456"));
  assert.ok(raw.includes("[REDACTED]"));
});

test("morning report generated from run log lists failures honestly", async () => {
  const dir = await tempDir();
  const path = join(dir, "run.jsonl");
  const log = new RunLog(path, "run-4");
  await log.append("mission.start", { summary: "overnight triage" });
  await log.append("step.done", { summary: "fixed lint rule" });
  await log.append("step.failed", { summary: "sonar gate red" });
  const report = await morningReportFromRunLog(path, { budgetTokensUsed: 100, budgetUsdUsed: 0.01 });
  assert.match(report, /# Morning report/);
  assert.match(report, /fixed lint rule/);
  assert.match(report, /sonar gate red/);
  assert.match(report, /100 tokens/);
});

test("empty log produces a report that flags missing evidence", async () => {
  const dir = await tempDir();
  const path = join(dir, "empty.jsonl");
  await writeFile(path, "");
  const report = await morningReportFromRunLog(path, { budgetTokensUsed: 0, budgetUsdUsed: 0 });
  assert.match(report, /nothing was recorded/);
});


test("morning report does not trust completed events from a tampered hash chain", async () => {
  const dir = await tempDir();
  const path = join(dir, "tampered.jsonl");
  const log = new RunLog(path, "run-tampered");
  await log.append("mission.start", { summary: "test mission" });
  await log.append("step.done", { summary: "claim of success" });
  const lines = (await readFile(path, "utf8")).trimEnd().split("\n");
  const event = JSON.parse(lines[1]);
  event.data = { summary: "forged success" };
  lines[1] = JSON.stringify(event);
  await writeFile(path, lines.join("\n") + "\n");
  const report = await morningReportFromRunLog(path, { budgetTokensUsed: 10, budgetUsdUsed: 0.01 });
  assert.match(report, /run log integrity failure/);
  assert.doesNotMatch(report, /forged success/);
  assert.doesNotMatch(report, /claim of success/);
});

async function twoEventLog(name: string): Promise<{ path: string; lines: string[] }> {
  const dir = await tempDir();
  const path = join(dir, name);
  const log = new RunLog(path, "run-integrity");
  await log.append("mission.start", { summary: "test mission" });
  await log.append("step.done", { summary: "claimed success" });
  await log.append("mission.tournament", { status: "selected", winner: "c1", decisions: ["c1:eligible"] });
  const lines = (await readFile(path, "utf8")).trimEnd().split("\n");
  return { path, lines };
}

test("morning report fails closed on deleted events", async () => {
  const { path, lines } = await twoEventLog("deleted.jsonl");
  await writeFile(path, `${lines[0]}\n${lines[2]}\n`);
  const report = await morningReportFromRunLog(path, { budgetTokensUsed: 0, budgetUsdUsed: 0 });
  assert.match(report, /run log integrity failure/);
  assert.match(report, /seq 3, expected 2/);
  assert.doesNotMatch(report, /winning|winner selected/);
});

test("morning report fails closed on reordered events", async () => {
  const { path, lines } = await twoEventLog("reordered.jsonl");
  await writeFile(path, `${lines[0]}\n${lines[2]}\n${lines[1]}\n`);
  const report = await morningReportFromRunLog(path, { budgetTokensUsed: 0, budgetUsdUsed: 0 });
  assert.match(report, /run log integrity failure/);
  assert.match(report, /prevHash mismatch/);
  assert.doesNotMatch(report, /claimed success/);
});

test("morning report fails closed on an invalid hash", async () => {
  const { path, lines } = await twoEventLog("badhash.jsonl");
  const event = JSON.parse(lines[1]);
  event.hash = "f".repeat(64);
  lines[1] = JSON.stringify(event);
  await writeFile(path, `${lines.join("\n")}\n`);
  const report = await morningReportFromRunLog(path, { budgetTokensUsed: 0, budgetUsdUsed: 0 });
  assert.match(report, /run log integrity failure/);
  assert.match(report, /hash mismatch/);
  assert.doesNotMatch(report, /claimed success/);
});

test("morning report fails closed on an unparseable line", async () => {
  const { path, lines } = await twoEventLog("malformed.jsonl");
  await writeFile(path, `${lines[0]}\n{not json\n${lines[1]}\n`);
  const report = await morningReportFromRunLog(path, { budgetTokensUsed: 0, budgetUsdUsed: 0 });
  assert.match(report, /run log integrity failure/);
  assert.match(report, /unparseable JSON/);
  assert.doesNotMatch(report, /claimed success/);
});

test("morning report fails closed when the log is missing", async () => {
  const dir = await tempDir();
  const report = await morningReportFromRunLog(join(dir, "absent.jsonl"), { budgetTokensUsed: 0, budgetUsdUsed: 0 });
  assert.match(report, /run log integrity failure/);
  assert.match(report, /unreadable or missing/);
  assert.match(report, /\(nothing\)/);
});
