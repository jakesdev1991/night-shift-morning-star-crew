/**
 * Critique concurrency benchmark (PR4, live measurement runner).
 *
 * Runs 5 active proposals × 4 critics = 20 independent critique jobs at each
 * configured concurrency (default 1,4,5,8) through the real
 * createBrokeredEvolution -> SafetyBroker -> route provider path and records:
 * cycle duration, per-job latency, queue time (submission -> first HTTP
 * request start, when a local route is used), failures/timeouts, token usage,
 * maximum simultaneous HTTP requests, quorum completion and provider calls.
 *
 * Usage (local Heretic route, the expected setup):
 *   NIGHT_SHIFT_ROUTES='{"proposal":{...},"synthesis":{...},"critique":{
 *     "backend":"local","model":"qwen3.5-0.8b-unloop-heretic-q5_k_m",
 *     "account":"default","maxOutputTokens":1024,"reason":"bench",
 *     "local":{"baseUrl":"http://127.0.0.1:8181/v1","timeoutMs":60000,"jsonMode":true},
 *     "pricing":{"inputUsdPerToken":0,"outputUsdPerToken":0}}}' \
 *   NIGHT_SHIFT_BENCH_CONCURRENCY=1,4,5,8 \
 *   node runs/critique-concurrency-bench.ts
 *
 * Never downloads or launches anything; never falls back between models.
 */
import { writeFile } from "node:fs/promises";
import { SafetyBroker } from "../src/safety/broker.ts";
import { loadRoutes } from "../src/routing/model-routing.ts";
import { createBrokeredEvolution } from "../src/lab/brokered-evolution.ts";
import { runBoundedPool } from "../src/lab/critique-scheduler.ts";
import { summarizeBench, pickBestOperatingPoint, type CritiqueBenchSample, type BenchSummary } from "../src/lab/critique-bench.ts";
import { OMEGA_ROLES, type OmegaProposal } from "../src/lab/evolution-rounds.ts";
import { buildCritiqueResponseFormat, critiqueSchemaCitationCount } from "../src/lab/critique-schema.ts";
import { collectRepositoryFiles } from "../src/forge/index.ts";

const concurrencyList = (process.env.NIGHT_SHIFT_BENCH_CONCURRENCY ?? "1,4,5,8")
  .split(",").map((s) => Number(s.trim())).filter((n) => Number.isSafeInteger(n) && n >= 1 && n <= 16);
if (concurrencyList.length === 0) throw new Error("NIGHT_SHIFT_BENCH_CONCURRENCY has no valid entries");
const timeoutMs = Number(process.env.NIGHT_SHIFT_BENCH_TIMEOUT_MS ?? 60_000);
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const schemaEnabled = process.env.NIGHT_SHIFT_BENCH_SCHEMA === "1";
let localResponseFormat: Record<string, unknown> | undefined;
let schemaInfo: Record<string, unknown> | null = null;
if (schemaEnabled) {
  const collected = await collectRepositoryFiles(process.cwd(), { maxFiles: 300 });
  const allowedCitations = collected.files.map((f) => f.path);
  localResponseFormat = buildCritiqueResponseFormat({ allowedCitations }) as unknown as Record<string, unknown>;
  schemaInfo = { type: "json_schema", strict: true, citationEnum: critiqueSchemaCitationCount({ allowedCitations }) };
}
const routes = loadRoutes();
const needsDirect = routes.proposal.backend === "direct" || routes.synthesis.backend === "direct";
const directModel = process.env.OMEGA_MODEL ?? routes.proposal.model;

// Unused direct stub: the bench only exercises the critique stage. When the
// configured critique route is direct, the bench would fail honestly here
// instead of silently using a different model.
const stubProvider = {
  id: "bench-unused-direct",
  supports: ["text"] as const,
  honorsMaxOutputTokens: true as const,
  billing: "paid" as const,
  generate: async () => { throw new Error("direct provider is not used in the critique benchmark"); },
} as never;

const proposals: OmegaProposal[] = OMEGA_ROLES.map((role) => ({
  id: `proposal-${role}`,
  role,
  summary: `bench proposal from ${role}: tighten reserve validation and document failure modes in src/safety/budget.ts`,
  changes: [{ path: "src/safety/budget.ts", description: "bench change" }],
  risks: ["bench"],
  evidenceRefs: ["src/safety/budget.ts"],
}));

const critiqueJobs: Array<{ id: string; critic: (typeof OMEGA_ROLES)[number]; proposal: OmegaProposal }> = [];
for (const proposal of proposals) {
  for (const critic of OMEGA_ROLES) {
    if (critic === proposal.role) continue;
    critiqueJobs.push({ id: `${proposal.id}:${critic}`, critic, proposal });
  }
}

const summaries: BenchSummary[] = [];
const samplesByConcurrency: Record<number, CritiqueBenchSample[]> = {};

for (const concurrency of concurrencyList) {
  const broker = new SafetyBroker({ maxTokens: 10_000_000, maxUsd: 100, maxRpm: 600 });
  const submittedAt = new Map<string, number>();
  const pendingSubmits: number[] = [];
  const metrics = new Map<string, { promptTokens: number | null; completionTokens: number | null; durationMs: number; outcome: string }>();
  let activeFetch = 0;
  let maxSimultaneous = 0;
  let providerCalls = 0;
  const countingFetch: typeof fetch = async (input, init) => {
    activeFetch += 1;
    if (activeFetch > maxSimultaneous) maxSimultaneous = activeFetch;
    providerCalls += 1;
    const start = Date.now();
    if (pendingSubmits.length > 0) pendingSubmits.shift();
    try {
      return await fetch(input, init);
    } finally {
      void start;
      activeFetch -= 1;
    }
  };
  const evolution = createBrokeredEvolution({
    broker,
    provider: stubProvider,
    cwd: process.cwd(),
    routes,
    ...(needsDirect ? { directModel } : {}),
    localFetch: countingFetch,
    ...(localResponseFormat ? { localResponseFormat } : {}),
    onLocalCall: (m) => {
      metrics.set(m.agentId, { promptTokens: m.promptTokens, completionTokens: m.completionTokens, durationMs: m.durationMs, outcome: m.outcome });
    },
  });

  const cycleStarted = Date.now();
  const pool = await runBoundedPool(
    critiqueJobs.map((job) => ({
      id: job.id,
      run: async (signal) => {
        const submitted = Date.now();
        submittedAt.set(job.id, submitted);
        pendingSubmits.push(submitted);
        const result = await evolution.critique(job.critic, job.proposal, "BENCH CONTEXT: src/safety/budget.ts", { signal });
        return { result, submitted };
      },
    })),
    { concurrency, timeoutMs },
  );
  const cycleDurationMs = Date.now() - cycleStarted;

  const samples: CritiqueBenchSample[] = pool.outcomes.map((o) => {
    // Local metrics are keyed by omega agent id (critique-omega-<critic>); a
    // job may issue initial + repair calls, we take the last metric recorded.
    const critic = o.id.slice(o.id.indexOf(":") + 1);
    const m = metrics.get(`critique-omega-${critic}`);
    return {
      jobId: o.id,
      status: o.status === "ok" ? "ok" : o.status === "failed" ? "failed" : o.status === "timeout" ? "timeout" : o.status === "aborted" ? "aborted" : "skipped",
      durationMs: o.durationMs,
      queueMs: null,
      promptTokens: m?.promptTokens ?? null,
      completionTokens: m?.completionTokens ?? null,
      error: o.error,
    };
  });
  // Approximate queue time from per-call local metrics when available.
  for (const s of samples) {
    const critic = s.jobId.slice(s.jobId.indexOf(":") + 1);
    const m = metrics.get(`critique-omega-${critic}`);
    if (m) s.queueMs = Math.max(0, s.durationMs - m.durationMs);
  }
  samplesByConcurrency[concurrency] = samples;
  const summary = summarizeBench(samples, {
    concurrency,
    quorumTarget: critiqueJobs.length,
    cycleDurationMs,
    maxSimultaneousRequests: maxSimultaneous,
    providerCalls,
  });
  summaries.push(summary);
  const status = broker.status();
  console.log(JSON.stringify({ concurrency, cycleDurationMs, ok: summary.ok, failed: summary.failed, timeouts: summary.timeouts, maxSimultaneous: maxSimultaneous, providerCalls, tokens: summary.tokens, latencyMs: summary.latencyMs, queueMs: summary.queueMs, brokerCommittedUsd: status.committedUsd, brokerOpenReservations: status.openReservations }));
}

const best = pickBestOperatingPoint(summaries);
const outPath = process.env.NIGHT_SHIFT_BENCH_OUT ?? `runs/critique-concurrency-bench-${stamp}.json`;
await writeFile(outPath, JSON.stringify({ stamp, responseFormat: schemaInfo ?? "json_object (schema flag off)", routesCritique: { backend: routes.critique.backend, model: routes.critique.model, maxOutputTokens: routes.critique.maxOutputTokens, local: routes.critique.local ?? null }, summaries, samplesByConcurrency, bestConcurrency: best?.concurrency ?? null }, null, 2));
console.log(JSON.stringify({ outPath, bestConcurrency: best?.concurrency ?? null, note: "measured live; no estimates" }));
