import test from "node:test";
import assert from "node:assert/strict";
import { runBoundedPool, type JobOutcome, type ScheduledJob } from "../src/lab/critique-scheduler.ts";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("scheduler: bounded concurrency never exceeds the limit and runs in parallel", async () => {
  let active = 0;
  let maxActive = 0;
  const jobs: ScheduledJob<number>[] = Array.from({ length: 12 }, (_, i) => ({
    id: `j${i}`,
    run: async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await sleep(20);
      active -= 1;
      return i;
    },
  }));
  const result = await runBoundedPool(jobs, { concurrency: 4, timeoutMs: 5000 });
  assert.equal(result.fatalError, null);
  assert.equal(result.maxActive, 4, "exactly the configured concurrency ran at peak");
  assert.equal(result.outcomes.length, 12);
  assert.ok(result.outcomes.every((o) => o.status === "ok"));
  // Outcomes are in INPUT order even though completion order varied.
  assert.deepEqual(result.outcomes.map((o) => o.value), Array.from({ length: 12 }, (_, i) => i));
});

test("scheduler: deterministic outcome order under out-of-order completion", async () => {
  const jobs: ScheduledJob<string>[] = [
    { id: "slow", run: async () => { await sleep(60); return "slow"; } },
    { id: "fast", run: async () => "fast" },
    { id: "mid", run: async () => { await sleep(25); return "mid"; } },
  ];
  const completionOrder: string[] = [];
  const result = await runBoundedPool(jobs, {
    concurrency: 3,
    timeoutMs: 5000,
    onOutcome: (o) => { completionOrder.push(o.id); },
  });
  assert.deepEqual(result.outcomes.map((o) => o.id), ["slow", "fast", "mid"], "outcomes follow input order");
  assert.notDeepEqual(completionOrder, ["slow", "fast", "mid"], "completion really happened out of order");
  assert.deepEqual(result.outcomes.map((o) => o.value), ["slow", "fast", "mid"]);
});

test("scheduler: timeout aborts the job signal and classifies timeout (cooperative and non-cooperative)", async () => {
  let aborted = false;
  let sawSignal = false;
  const jobs: ScheduledJob<string>[] = [
    {
      id: "cooperative",
      run: (signal) => new Promise<string>((_resolve, reject) => {
        sawSignal = typeof signal?.addEventListener === "function";
        signal.addEventListener("abort", () => { aborted = true; reject(new Error("aborted by signal")); });
      }),
    },
    {
      id: "non-cooperative",
      // Never resolves and ignores the signal: pool must still return (bounded grace).
      run: () => new Promise<string>(() => {}),
    },
    { id: "fine", run: async () => { await sleep(5); return "ok"; } },
  ];
  const started = Date.now();
  const result = await runBoundedPool(jobs, { concurrency: 3, timeoutMs: 40, abortGraceMs: 30 });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1000, `pool returned promptly (${elapsed}ms)`);
  const cooperative = result.outcomes[0];
  const nonCooperative = result.outcomes[1];
  assert.equal(cooperative.status, "timeout");
  assert.equal(aborted, true, "timeout aborted the per-job signal");
  assert.equal(sawSignal, true, "job received an AbortSignal");
  assert.equal(cooperative.settled, true, "cooperative job promise settled after abort");
  assert.equal(nonCooperative.status, "timeout");
  assert.equal(nonCooperative.settled, false, "non-cooperative job is reported as NOT settled");
  assert.equal(result.outcomes[2].status, "ok");
});

test("scheduler: fatal error stops scheduling, aborts active jobs and waits for them to settle", async () => {
  const startedIds: string[] = [];
  const abortedIds: string[] = [];
  let settledAfterAbort = false;
  const jobs: ScheduledJob<string>[] = Array.from({ length: 10 }, (_, i) => ({
    id: `j${i}`,
    run: (signal) => new Promise<string>((resolve, reject) => {
      startedIds.push(`j${i}`);
      if (i === 1) {
        setTimeout(() => reject(new Error("broker hard stop: budget exhausted")), 10);
        return;
      }
      signal.addEventListener("abort", () => {
        abortedIds.push(`j${i}`);
        setTimeout(() => { settledAfterAbort = true; reject(new Error("cancelled")); }, 15);
      });
      if (i === 0) setTimeout(() => resolve("done"), 200);
    }),
  }));
  const result = await runBoundedPool(jobs, {
    concurrency: 3,
    timeoutMs: 5000,
    isFatal: (e) => /hard stop|budget/.test(e instanceof Error ? e.message : String(e)),
  });
  assert.ok(result.fatalError instanceof Error);
  assert.match((result.fatalError as Error).message, /budget exhausted/);
  assert.equal(result.aborted, true);
  assert.ok(startedIds.length <= 4, `only the active batch started (started: ${startedIds.join(",")})`);
  assert.ok(!startedIds.includes("j9"), "queued jobs after the fatal failure never start");
  assert.deepEqual(result.outcomes.map((o) => o.status).filter((s) => s === "skipped").length, 10 - startedIds.length);
  const abortedOutcomes = result.outcomes.filter((o) => o.status === "aborted");
  assert.ok(abortedOutcomes.length >= 1, "in-flight jobs were aborted");
  assert.ok(settledAfterAbort, "pool waited for the in-flight job to settle before returning");
  const fatalOutcome = result.outcomes.find((o) => o.fatal === true)!;
  assert.equal(fatalOutcome.status, "failed");
  assert.equal(fatalOutcome.id, "j1");
});

test("scheduler: parent signal abort cancels queued jobs and runs no new work", async () => {
  const controller = new AbortController();
  const started: string[] = [];
  const jobs: ScheduledJob<string>[] = Array.from({ length: 8 }, (_, i) => ({
    id: `p${i}`,
    run: (signal) => new Promise<string>((resolve, reject) => {
      started.push(`p${i}`);
      signal.addEventListener("abort", () => reject(new Error("aborted")));
      if (i === 0) setTimeout(() => { controller.abort(); resolve("never-matters"); }, 15);
    }),
  }));
  const result = await runBoundedPool(jobs, { concurrency: 2, timeoutMs: 5000, signal: controller.signal });
  assert.equal(result.aborted, true);
  assert.ok(started.length <= 3, `no new jobs started after abort (started: ${started.join(",")})`);
  assert.ok(result.outcomes.some((o) => o.status === "skipped"), "unscheduled jobs are marked skipped");
});

test("scheduler: onOutcome failure is treated as fatal and stops the pool", async () => {
  let runs = 0;
  const jobs: ScheduledJob<number>[] = Array.from({ length: 6 }, (_, i) => ({
    id: `o${i}`,
    run: async () => { runs += 1; await sleep(5); return i; },
  }));
  const result = await runBoundedPool(jobs, {
    concurrency: 2,
    timeoutMs: 5000,
    onOutcome: (o: JobOutcome<number>) => {
      if (o.status === "ok") throw new Error("audit sink failed: disk full");
    },
  });
  assert.ok(result.fatalError instanceof Error);
  assert.match((result.fatalError as Error).message, /audit sink failed/);
  assert.ok(runs < 6, `pool stopped scheduling after the audit failure (ran ${runs}/6)`);
});

test("scheduler: rejects invalid concurrency and timeout configuration", async () => {
  await assert.rejects(() => runBoundedPool([], { concurrency: 0, timeoutMs: 100 }), /concurrency/);
  await assert.rejects(() => runBoundedPool([], { concurrency: 65, timeoutMs: 100 }), /concurrency/);
  await assert.rejects(() => runBoundedPool([], { concurrency: 4, timeoutMs: 2.5 }), /timeoutMs/);
});
