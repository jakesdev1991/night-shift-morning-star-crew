import test from "node:test";
import assert from "node:assert/strict";
import { percentile, pickBestOperatingPoint, summarizeBench, type BenchSummary, type CritiqueBenchSample } from "../src/lab/critique-bench.ts";

test("bench summary: percentiles, counts, quorum, latency/queue/token stats", () => {
  assert.equal(percentile([], 50), 0);
  assert.equal(percentile([10, 20, 30, 40], 50), 20);
  assert.equal(percentile([10, 20, 30, 40], 95), 40);
  assert.equal(percentile([5], 50), 5);

  const samples: CritiqueBenchSample[] = [
    { jobId: "a", status: "ok", durationMs: 100, queueMs: 10, promptTokens: 50, completionTokens: 20 },
    { jobId: "b", status: "ok", durationMs: 200, queueMs: 30, promptTokens: 60, completionTokens: 30 },
    { jobId: "c", status: "timeout", durationMs: 300, queueMs: null, promptTokens: null, completionTokens: null },
    { jobId: "d", status: "failed", durationMs: 40, queueMs: 5, promptTokens: 10, completionTokens: null, error: "HTTP 500" },
    { jobId: "e", status: "skipped", durationMs: 0, queueMs: null, promptTokens: null, completionTokens: null },
  ];
  const summary = summarizeBench(samples, { concurrency: 4, quorumTarget: 3, cycleDurationMs: 420, maxSimultaneousRequests: 4, providerCalls: 5 });
  assert.equal(summary.totalJobs, 5);
  assert.equal(summary.ok, 2);
  assert.equal(summary.failed, 1);
  assert.equal(summary.timeouts, 1);
  assert.equal(summary.skipped, 1);
  assert.equal(summary.quorumComplete, false, "2 ok < quorum target 3");
  assert.equal(summary.cycleDurationMs, 420);
  assert.equal(summary.maxSimultaneousRequests, 4);
  assert.equal(summary.latencyMs.p50, 100);
  assert.equal(summary.latencyMs.max, 300);
  assert.equal(summary.queueMs?.p50, 10);
  assert.equal(summary.queueMs?.max, 30);
  assert.deepEqual(summary.tokens, { prompt: 120, completion: 50, total: 170, callsWithUsage: 3 });

  const noQueue = summarizeBench([{ jobId: "x", status: "ok", durationMs: 5, queueMs: null, promptTokens: null, completionTokens: null }], { concurrency: 1, quorumTarget: 1, cycleDurationMs: 6, maxSimultaneousRequests: 1, providerCalls: 1 });
  assert.equal(noQueue.queueMs, null);
  assert.equal(noQueue.quorumComplete, true);
  assert.equal(noQueue.tokens.callsWithUsage, 0);
});

test("bench summary: best operating point is chosen by measured cycle duration among quorate runs", () => {
  const mk = (concurrency: number, cycleDurationMs: number, ok: number): BenchSummary => ({
    concurrency, totalJobs: 20, ok, failed: 20 - ok, timeouts: 0, aborted: 0, skipped: 0,
    quorumComplete: ok >= 20, quorumTarget: 20, cycleDurationMs, maxSimultaneousRequests: concurrency, providerCalls: 20,
    latencyMs: { p50: 10, p95: 20, max: 30, mean: 12 }, queueMs: null,
    tokens: { prompt: 0, completion: 0, total: 0, callsWithUsage: 0 },
  });
  const best = pickBestOperatingPoint([mk(1, 1000, 20), mk(4, 300, 20), mk(5, 280, 20), mk(8, 150, 12)]);
  assert.equal(best?.concurrency, 5, "fastest quorate configuration wins; incomplete run disqualified");
  assert.equal(pickBestOperatingPoint([mk(1, 1000, 5)]), null, "no quorate run -> no recommendation");
});
