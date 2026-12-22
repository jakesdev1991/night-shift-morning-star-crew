/**
 * Pure aggregation for the critique concurrency benchmark (PR4).
 * The runner (runs/critique-concurrency-bench.ts) records one sample per
 * critique job plus cycle-level numbers; this module turns samples into
 * measured summary statistics. No estimates, no model calls here.
 */
export interface CritiqueBenchSample {
  jobId: string;
  status: "ok" | "failed" | "timeout" | "aborted" | "skipped";
  durationMs: number;
  queueMs: number | null;
  promptTokens: number | null;
  completionTokens: number | null;
  error?: string;
}

export interface BenchMeta {
  concurrency: number;
  quorumTarget: number;
  cycleDurationMs: number;
  maxSimultaneousRequests: number;
  providerCalls: number;
}

export interface StatBlock {
  p50: number;
  p95: number;
  max: number;
  mean: number;
}

export interface BenchSummary {
  concurrency: number;
  totalJobs: number;
  ok: number;
  failed: number;
  timeouts: number;
  aborted: number;
  skipped: number;
  quorumComplete: boolean;
  quorumTarget: number;
  cycleDurationMs: number;
  maxSimultaneousRequests: number;
  providerCalls: number;
  latencyMs: StatBlock;
  queueMs: StatBlock | null;
  tokens: { prompt: number; completion: number; total: number; callsWithUsage: number };
}

/** Nearest-rank percentile (deterministic, no interpolation surprises). */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  if (p <= 0) return sorted[0];
  if (p >= 100) return sorted[sorted.length - 1];
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
}

function statBlock(values: number[]): StatBlock {
  if (values.length === 0) return { p50: 0, p95: 0, max: 0, mean: 0 };
  const sum = values.reduce((a, b) => a + b, 0);
  return {
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    max: Math.max(...values),
    mean: Number((sum / values.length).toFixed(3)),
  };
}

export function summarizeBench(samples: CritiqueBenchSample[], meta: BenchMeta): BenchSummary {
  const ok = samples.filter((s) => s.status === "ok").length;
  const failed = samples.filter((s) => s.status === "failed").length;
  const timeouts = samples.filter((s) => s.status === "timeout").length;
  const aborted = samples.filter((s) => s.status === "aborted").length;
  const skipped = samples.filter((s) => s.status === "skipped").length;
  const queueValues = samples.map((s) => s.queueMs).filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0);
  let prompt = 0;
  let completion = 0;
  let callsWithUsage = 0;
  for (const s of samples) {
    if (typeof s.promptTokens === "number") prompt += s.promptTokens;
    if (typeof s.completionTokens === "number") completion += s.completionTokens;
    if (typeof s.promptTokens === "number" || typeof s.completionTokens === "number") callsWithUsage += 1;
  }
  return {
    concurrency: meta.concurrency,
    totalJobs: samples.length,
    ok,
    failed,
    timeouts,
    aborted,
    skipped,
    quorumComplete: ok >= meta.quorumTarget,
    quorumTarget: meta.quorumTarget,
    cycleDurationMs: meta.cycleDurationMs,
    maxSimultaneousRequests: meta.maxSimultaneousRequests,
    providerCalls: meta.providerCalls,
    latencyMs: statBlock(samples.map((s) => s.durationMs)),
    queueMs: queueValues.length > 0 ? statBlock(queueValues) : null,
    tokens: { prompt, completion, total: prompt + completion, callsWithUsage },
  };
}

/** Choose the best measured operating point: highest throughput among configs meeting quorum. */
export function pickBestOperatingPoint(summaries: BenchSummary[]): BenchSummary | null {
  const eligible = summaries.filter((s) => s.quorumComplete && s.totalJobs > 0);
  if (eligible.length === 0) return null;
  return eligible.slice(1).reduce((best, s) => {
    if (s.cycleDurationMs < best.cycleDurationMs) return s;
    if (s.cycleDurationMs === best.cycleDurationMs && s.latencyMs.p95 < best.latencyMs.p95) return s;
    return best;
  }, eligible[0]);
}
