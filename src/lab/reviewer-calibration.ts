/**
 * Reviewer calibration store and promotion gate (PR6).
 *
 * Stores durable calibration records (reviewer identity, route, context mode,
 * dataset, measured metrics, promotion decision) and decides whether measured
 * evidence justifies promoting a reviewer model to the default critique route.
 *
 * Decisions are advisory only: nothing here mutates DEFAULT_ROUTES. Promotion
 * requires LIVE measured evidence plus thresholds AND not being materially
 * worse than the baseline arm; scripted/test-double evidence is always denied.
 */
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ArmAggregateMetrics, BenchmarkRun, ReviewerArmResult } from "./critique-benchmark.ts";

export interface PromotionThresholds {
  minCases: number;
  minPrecision: number;
  minRecall: number;
  maxFalsePositiveRate: number;
  minQuorumCompletion: number;
  minSchemaValidity: number;
  /** Allowed absolute drop vs the baseline arm's precision/recall. */
  maxBaselineDrop: number;
}

export const DEFAULT_PROMOTION_THRESHOLDS: PromotionThresholds = {
  minCases: 2,
  minPrecision: 0.6,
  minRecall: 0.6,
  maxFalsePositiveRate: 0.25,
  minQuorumCompletion: 0.95,
  minSchemaValidity: 0.95,
  maxBaselineDrop: 0.05,
};

export type PromotionDecisionKind = "promote" | "hold" | "deny";

export interface PromotionInput {
  armId: string;
  evidenceKind: "live" | "scripted";
  metrics: Pick<ArmAggregateMetrics, "cases" | "precision" | "recall" | "falsePositiveRate" | "quorumCompletion" | "schemaValidity">;
  baseline?: { id: string; precision: number; recall: number } | null;
  thresholds?: PromotionThresholds;
}

export interface PromotionDecision {
  decision: PromotionDecisionKind;
  eligible: boolean;
  reasons: string[];
  thresholds: PromotionThresholds;
  baselineArmId: string | null;
}

export function evaluatePromotion(input: PromotionInput): PromotionDecision {
  const thresholds = input.thresholds ?? DEFAULT_PROMOTION_THRESHOLDS;
  const baselineArmId = input.baseline?.id ?? null;
  if (input.evidenceKind !== "live") {
    return {
      decision: "deny", eligible: false, thresholds, baselineArmId,
      reasons: [`non-live evidence (${input.evidenceKind}): scripted or deterministic results cannot justify promoting a model`],
    };
  }
  const failures: string[] = [];
  if (input.metrics.cases < thresholds.minCases) failures.push(`cases ${input.metrics.cases} < required ${thresholds.minCases}`);
  if (input.metrics.precision < thresholds.minPrecision) failures.push(`precision ${input.metrics.precision} < required ${thresholds.minPrecision}`);
  if (input.metrics.recall < thresholds.minRecall) failures.push(`recall ${input.metrics.recall} < required ${thresholds.minRecall}`);
  if (input.metrics.falsePositiveRate > thresholds.maxFalsePositiveRate) failures.push(`falsePositiveRate ${input.metrics.falsePositiveRate} > allowed ${thresholds.maxFalsePositiveRate}`);
  if (input.metrics.quorumCompletion < thresholds.minQuorumCompletion) failures.push(`quorumCompletion ${input.metrics.quorumCompletion} < required ${thresholds.minQuorumCompletion}`);
  if (input.metrics.schemaValidity < thresholds.minSchemaValidity) failures.push(`schemaValidity ${input.metrics.schemaValidity} < required ${thresholds.minSchemaValidity}`);
  if (input.baseline) {
    if (input.metrics.precision < input.baseline.precision - thresholds.maxBaselineDrop) {
      failures.push(`precision ${input.metrics.precision} is more than ${thresholds.maxBaselineDrop} below baseline ${input.baseline.id} (${input.baseline.precision})`);
    }
    if (input.metrics.recall < input.baseline.recall - thresholds.maxBaselineDrop) {
      failures.push(`recall ${input.metrics.recall} is more than ${thresholds.maxBaselineDrop} below baseline ${input.baseline.id} (${input.baseline.recall})`);
    }
  }
  if (failures.length === 0) {
    return { decision: "promote", eligible: true, reasons: ["all live-evidence thresholds met"], thresholds, baselineArmId };
  }
  return { decision: "hold", eligible: false, reasons: failures, thresholds, baselineArmId };
}

export interface CalibrationCaseBrief {
  caseId: string;
  truePositives: number;
  falsePositives: number;
  falseNegatives: number;
  precision: number;
  recall: number;
  verdictAccuracy: number;
  critiquesReceived: number;
  critiqueFailures: number;
  error?: string;
}

export interface ReviewerCalibrationRecord {
  schemaVersion: 1;
  runId: string;
  createdAt: string;
  dataset: { name: string; version: number };
  repoCommit: string;
  reviewer: ReviewerArmResult["arm"];
  metrics: ArmAggregateMetrics;
  baselineArmId: string | null;
  promotion: PromotionDecision;
  cases: CalibrationCaseBrief[];
}

const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

export function makeRunId(armId: string, at: Date = new Date()): string {
  const safeArm = armId.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 40) || "arm";
  return `${safeArm}-${at.toISOString().replace(/[:.]/g, "-")}`;
}

export function buildCalibrationRecord(run: BenchmarkRun, arm: ReviewerArmResult, options: { runId?: string; baselineArm?: ReviewerArmResult | null; thresholds?: PromotionThresholds } = {}): ReviewerCalibrationRecord {
  const baselineArm = options.baselineArm ?? null;
  if (baselineArm && baselineArm.arm.id === arm.arm.id) throw new Error("baseline arm must be a different arm than the reviewer being calibrated");
  const promotion = evaluatePromotion({
    armId: arm.arm.id,
    evidenceKind: arm.arm.evidenceKind,
    metrics: arm.aggregate,
    baseline: baselineArm ? { id: baselineArm.arm.id, precision: baselineArm.aggregate.precision, recall: baselineArm.aggregate.recall } : null,
    ...(options.thresholds ? { thresholds: options.thresholds } : {}),
  });
  return {
    schemaVersion: 1,
    runId: options.runId ?? makeRunId(arm.arm.id),
    createdAt: run.ranAt,
    dataset: run.dataset,
    repoCommit: run.repoCommit,
    reviewer: arm.arm,
    metrics: arm.aggregate,
    baselineArmId: baselineArm?.arm.id ?? null,
    promotion,
    cases: arm.cases.map((c) => ({
      caseId: c.caseId, truePositives: c.truePositives, falsePositives: c.falsePositives, falseNegatives: c.falseNegatives,
      precision: c.precision, recall: c.recall, verdictAccuracy: c.verdictAccuracy,
      critiquesReceived: c.critiquesReceived, critiqueFailures: c.critiqueFailures,
      ...(c.error ? { error: c.error } : {}),
    })),
  };
}

async function atomicWriteJson(path: string, value: unknown): Promise<void> {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2));
  await rename(tmp, path);
}

function assertRunId(runId: string): void {
  if (!RUN_ID_RE.test(runId)) throw new Error(`invalid calibration runId: ${JSON.stringify(runId)}`);
}

export class CalibrationStore {
  readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
  }

  async save(record: ReviewerCalibrationRecord): Promise<string> {
    if (record.schemaVersion !== 1) throw new Error(`unsupported calibration record schemaVersion: ${String(record.schemaVersion)}`);
    assertRunId(record.runId);
    await mkdir(this.dir, { recursive: true });
    const target = join(this.dir, `${record.runId}.json`);
    await atomicWriteJson(target, record);
    await atomicWriteJson(join(this.dir, "latest.json"), record);
    return target;
  }

  async latest(): Promise<ReviewerCalibrationRecord | null> {
    try {
      return JSON.parse(await readFile(join(this.dir, "latest.json"), "utf8")) as ReviewerCalibrationRecord;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async get(runId: string): Promise<ReviewerCalibrationRecord | null> {
    assertRunId(runId);
    try {
      return JSON.parse(await readFile(join(this.dir, `${runId}.json`), "utf8")) as ReviewerCalibrationRecord;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async list(): Promise<ReviewerCalibrationRecord[]> {
    let entries: string[];
    try {
      entries = await readdir(this.dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const records: ReviewerCalibrationRecord[] = [];
    for (const name of entries.filter((n) => n.endsWith(".json") && n !== "latest.json").sort((a, b) => a.localeCompare(b))) {
      records.push(JSON.parse(await readFile(join(this.dir, name), "utf8")) as ReviewerCalibrationRecord);
    }
    return records;
  }
}
