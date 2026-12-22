/**
 * Reviewer calibration benchmark runner (PR6).
 *
 * Runs labelled critique cases from benchmarks/critique/cases.json through the
 * integrated critique lane (PR4 scheduling + PR5 evidence classification +
 * PR7 Forge role context) against local loopback reviewer arms, then stores a
 * calibration record per arm and prints promotion decisions.
 *
 * Usage:
 *   NIGHT_SHIFT_CALIBRATION_ARMS='[{"id":"heretic-q5km-c4","kind":"local",
 *     "model":"qwen3.5-0.8b-unloop-heretic-q5_k_m","baseUrl":"http://127.0.0.1:8181/v1",
 *     "concurrency":4,"maxOutputTokens":1024,"timeoutMs":60000}]' \
 *   node runs/reviewer-calibration-benchmark.ts
 *
 * Options (env):
 *   NIGHT_SHIFT_CALIBRATION_DATASET   default benchmarks/critique/cases.json
 *   NIGHT_SHIFT_CALIBRATION_REPO      default benchmarks/critique/repo
 *   NIGHT_SHIFT_CALIBRATION_DIR       default runs/calibration
 *   NIGHT_SHIFT_CALIBRATION_BASELINE_ID  arm id compared against (optional)
 *
 * Promotion decisions are advisory: DEFAULT_ROUTES is never modified here and
 * scripted/non-local evidence kinds are refused. Never downloads or launches a
 * model.
 */
import { Forge, CodebaseStore, collectRepositoryFiles } from "../src/forge/index.ts";
import { loadLabelledDataset, runReviewerBenchmark, type ReviewerArm } from "../src/lab/critique-benchmark.ts";
import { buildCritiqueResponseFormat, critiqueSchemaCitationCount } from "../src/lab/critique-schema.ts";
import { buildCalibrationRecord, CalibrationStore, makeRunId } from "../src/lab/reviewer-calibration.ts";
import { DEFAULT_ROUTES, type RoutePolicy, type RouteSet } from "../src/routing/model-routing.ts";
import { SafetyBroker } from "../src/safety/broker.ts";
import { createBrokeredEvolution } from "../src/lab/brokered-evolution.ts";

interface ArmConfig {
  id: string;
  kind: string;
  model: string;
  baseUrl: string;
  maxOutputTokens?: number;
  timeoutMs?: number;
  concurrency?: number;
  notes?: string[];
}

const rawArms = process.env.NIGHT_SHIFT_CALIBRATION_ARMS;
if (!rawArms) throw new Error("NIGHT_SHIFT_CALIBRATION_ARMS is required (JSON array of local reviewer arms)");
const armConfigs = JSON.parse(rawArms) as ArmConfig[];
if (!Array.isArray(armConfigs) || armConfigs.length === 0) throw new Error("NIGHT_SHIFT_CALIBRATION_ARMS must be a non-empty JSON array");
const datasetPath = process.env.NIGHT_SHIFT_CALIBRATION_DATASET ?? "benchmarks/critique/cases.json";
const repoRoot = process.env.NIGHT_SHIFT_CALIBRATION_REPO ?? "benchmarks/critique/repo";
const storeDir = process.env.NIGHT_SHIFT_CALIBRATION_DIR ?? "runs/calibration";
const baselineId = process.env.NIGHT_SHIFT_CALIBRATION_BASELINE_ID ?? null;

const dataset = await loadLabelledDataset(datasetPath);
const forge = Forge.open(repoRoot, { store: CodebaseStore.openInMemory() });
try {
  await forge.index({ commit: "calibration-v1" });
  // Strict JSON-schema enforcement with dynamic repository-file enum: the
  // local model physically cannot emit a citation outside the case repo.
  const collected = await collectRepositoryFiles(repoRoot, { maxFiles: 500 });
  const allowedCitations = collected.files.map((f) => f.path);
  const responseFormat = buildCritiqueResponseFormat({ allowedCitations });
  const schemaInfo = {
    type: "json_schema" as const, strict: true as const,
    citationEnum: critiqueSchemaCitationCount({ allowedCitations }),
  };
  const stubProvider = {
    id: "calibration-unused-direct", supports: ["text"], honorsMaxOutputTokens: true, billing: "paid",
    generate: async () => { throw new Error("direct provider is not called by local calibration arms"); },
  } as never;

  const arms: ReviewerArm[] = armConfigs.map((cfg) => {
    if (cfg.kind !== "local") throw new Error(`arm ${cfg.id}: unsupported kind ${JSON.stringify(cfg.kind)} (only "local" loopback arms are supported; paid direct arms require an explicit separate opt-in)`);
    if (typeof cfg.id !== "string" || typeof cfg.model !== "string" || typeof cfg.baseUrl !== "string") throw new Error(`arm ${String(cfg.id)}: id, model and baseUrl are required`);
    const timeoutMs = cfg.timeoutMs ?? 60_000;
    const maxOutputTokens = cfg.maxOutputTokens ?? 1024;
    const critique: RoutePolicy = {
      backend: "local", model: cfg.model, account: "default", maxOutputTokens,
      reason: `calibration arm ${cfg.id}`,
      local: { baseUrl: cfg.baseUrl, timeoutMs, jsonMode: true },
      pricing: { inputUsdPerToken: 0, outputUsdPerToken: 0 },
    };
    const routes: RouteSet = { proposal: DEFAULT_ROUTES.proposal, critique, synthesis: DEFAULT_ROUTES.synthesis };
    const broker = new SafetyBroker({ maxTokens: 50_000_000, maxUsd: 100, maxRpm: 600 });
    const evolution = createBrokeredEvolution({
      broker, provider: stubProvider, cwd: repoRoot, routes, directModel: DEFAULT_ROUTES.proposal.model,
      localResponseFormat: responseFormat as unknown as Record<string, unknown>,
    });
    return {
      id: cfg.id,
      model: cfg.model,
      routeBackend: "local",
      evidenceKind: "live",
      concurrency: cfg.concurrency ?? 1,
      timeoutMs,
      critique: (critic, proposal, context, options) => evolution.critique(critic, proposal, context, options),
      ...(cfg.notes ? { notes: cfg.notes } : {}),
    };
  });

  const run = await runReviewerBenchmark({
    dataset: dataset.dataset, cases: dataset.cases, repoRoot, forge, arms, commit: "calibration-v1",
  });
  const store = new CalibrationStore(storeDir);
  const summary: Array<Record<string, unknown>> = [];
  for (const arm of run.arms) {
    const baselineArm = baselineId ? run.arms.find((a) => a.arm.id === baselineId) ?? null : null;
    if (baselineId && !baselineArm) throw new Error(`baseline arm not found: ${baselineId}`);
    const record = buildCalibrationRecord(run, arm, { runId: makeRunId(arm.arm.id), baselineArm });
    const file = await store.save(record);
    summary.push({
      armId: arm.arm.id, model: arm.arm.model, concurrency: arm.arm.concurrency, evidenceKind: arm.arm.evidenceKind,
      file,
      responseFormat: schemaInfo,
      metrics: {
        precision: arm.aggregate.precision, recall: arm.aggregate.recall, falsePositiveRate: arm.aggregate.falsePositiveRate,
        verdictAccuracy: arm.aggregate.verdictAccuracy, quorumCompletion: arm.aggregate.quorumCompletion,
        schemaValidity: arm.aggregate.schemaValidity, truePositives: arm.aggregate.truePositives,
        falsePositives: arm.aggregate.falsePositives, falseNegatives: arm.aggregate.falseNegatives,
        classifications: arm.aggregate.classifications,
      },
      promotion: record.promotion,
      errors: arm.cases.filter((c) => c.error).map((c) => ({ caseId: c.caseId, error: c.error })),
    });
  }
  console.log(JSON.stringify({
    dataset: run.dataset, repoCommit: run.repoCommit, arms: summary,
    note: "Promotion decisions are advisory; DEFAULT_ROUTES is not modified by this benchmark.",
  }, null, 2));
} finally {
  forge.close();
}
