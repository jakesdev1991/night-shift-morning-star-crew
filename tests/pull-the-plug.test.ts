import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const FIXTURE = fileURLToPath(new URL("./fixtures/crew-child.mjs", import.meta.url));
const TIMEOUT_MS = 20_000;

interface CrewRun {
  child: ChildProcessWithoutNullStreams;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  stdout: () => string;
  stderr: () => string;
}

function startCrew(checkpointDir: string, workLog: string): CrewRun {
  const child = spawn(process.execPath, [FIXTURE, checkpointDir, workLog], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on("exit", (code, signal) => resolve({ code, signal }));
  });
  return { child, exited, stdout: () => stdout, stderr: () => stderr };
}

async function waitFor(
  description: string,
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${description}`);
}

async function readLines(path: string): Promise<string[]> {
  try {
    const raw = await readFile(path, "utf8");
    return raw
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

test(
  "SIGKILL mid-run then restart resumes from checkpoint without re-running finished steps",
  { timeout: TIMEOUT_MS },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "night-shift-plug-"));
    const checkpointDir = join(dir, "checkpoints");
    const checkpointPath = join(checkpointDir, "checkpoint.json");
    const workLog = join(dir, "work.log");
    const runs: CrewRun[] = [];

    t.after(async () => {
      for (const run of runs) {
        if (run.child.exitCode === null && run.child.signalCode === null) {
          run.child.kill("SIGKILL");
        }
      }
      await rm(dir, { recursive: true, force: true });
    });

    try {
      // (a) First run: wait until armed, wait for >= 2 completed steps, pull the plug.
      const first = startCrew(checkpointDir, workLog);
      runs.push(first);
      await waitFor("first child READY", () => first.stdout().includes("READY"));
      await waitFor(
        "work log to record at least 2 steps",
        async () => (await readLines(workLog)).length >= 2,
      );
      first.child.kill("SIGKILL");

      // (b) The child must actually die from the signal, not exit cleanly.
      const firstExit = await first.exited;
      assert.equal(firstExit.signal, "SIGKILL", `expected SIGKILL, got code=${firstExit.code} signal=${firstExit.signal}`);
      assert.equal(firstExit.code, null);

      const linesAfterKill = await readLines(workLog);
      assert.ok(linesAfterKill.length >= 2, `expected >= 2 logged steps, got ${linesAfterKill.join(",")}`);
      assert.ok(linesAfterKill.length < 6, "child finished before the kill; test did not interrupt it");

      // (c) Second run with the same checkpoint dir and work log.
      const second = startCrew(checkpointDir, workLog);
      runs.push(second);

      // (d) It resumes from the checkpoint and announces where it picked up.
      await waitFor("second child READY", () => second.stdout().includes("READY"));
      const resumedMatch = /RESUMED from (step-\d+)/.exec(second.stdout());
      assert.ok(resumedMatch, `expected RESUMED line, got stdout: ${JSON.stringify(second.stdout())}`);
      const resumedFrom = resumedMatch[1];
      const resumedStep = Number(resumedFrom.slice("step-".length));
      assert.equal(
        resumedFrom,
        linesAfterKill.at(-1),
        "child should resume after the last step recorded before the kill",
      );
      assert.ok(resumedStep >= 2 && resumedStep < 6);

      // (e) Let the second run finish all 6 steps.
      const secondExit = await second.exited;
      assert.equal(secondExit.signal, null, `second child killed: ${second.stderr()}`);
      assert.equal(secondExit.code, 0, `second child failed: ${second.stderr()}`);

      const finalLines = await readLines(workLog);
      const expected = ["step-1", "step-2", "step-3", "step-4", "step-5", "step-6"];
      assert.deepEqual(finalLines, expected);
      assert.equal(finalLines.at(-1), "step-6");
      assert.equal(
        new Set(finalLines).size,
        finalLines.length,
        `steps were re-executed: ${finalLines.join(",")}`,
      );

      // (f) Checkpoint exists at the expected location and parses.
      assert.ok(existsSync(checkpointPath), "checkpoint.json should exist after the second run");
      const parsed = JSON.parse(await readFile(checkpointPath, "utf8")) as {
        step: string;
        state: { completedSteps: string[] };
        savedAt: string;
      };
      assert.equal(parsed.step, "step-6");
      assert.deepEqual(parsed.state.completedSteps, expected);
      assert.ok(!Number.isNaN(Date.parse(parsed.savedAt)), "savedAt should be an ISO timestamp");
    } finally {
      for (const run of runs) {
        if (run.child.exitCode === null && run.child.signalCode === null) {
          run.child.kill("SIGKILL");
          await run.exited;
        }
      }
    }
  },
);
