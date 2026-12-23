/**
 * Labelled critique benchmark (PR6).
 *
 * Runs each reviewer arm through the ACTUAL integrated critique pipeline:
 * PR7 Forge role-specific context packs -> PR4 bounded parallel scheduling
 * (arm concurrency/timeout) -> PR5 evidence validation, classification,
 * dedupe and disagreement detection -> synthesis evidence summary. Proposal
 * generation, synthesis and gate evaluation are fixed deterministic stubs so
 * the measured variable is the reviewer arm (the critique lane).
 *
 * Ground truth lives in benchmarks/critique/cases.json (file + keywords per
 * expected finding). Findings reported by reviewers are grouped exactly as
 * PR5 groups them (stable ids + near-duplicate merge), then matched against
 * the labelled truths: matched truth = true positive, unmatched group = false
 * positive, unmatched truth = false negative. Metrics from scripted arms are
 * harness self-tests only; evidenceKind distinguishes live model runs.
 */
import { readFile } from "node:fs/promises";
import type { Forge } from "../forge/forge.ts";
import { createForgeRoleContext, type RoleContextStats } from "../forge/role-context.ts";
import {
  OMEGA_ROLES,
  runOmegaEvolution,
  type EvolutionRoundsDeps,
  type OmegaProposal,
  type PeerCritique,
} from "./evolution-rounds.ts";
import { createForgeEvidenceVerifier, type EvidenceClassification } from "./critique-evidence.ts";
import { groupFindings, normalizeFindingText, type FindingGroup } from "./findings.ts";

export interface ProposalSpec {
  id: string;
  role: string;
  summary: string;
  changes: Array<{ path: string; description: string }>;
  evidenceRefs: string[];
}

export interface GroundTruthFinding {
  id: string;
  file: string;
  keywords: string[];
  description: string;
}

export interface LabelledCase {
  id: string;
  proposal: ProposalSpec;
  control: ProposalSpec;
  expectedVerdict: "support" | "challenge" | "reject";
  groundTruth: GroundTruthFinding[];
}

export interface LabelledDataset {
  dataset: { name: string; version: number; description?: string };
  cases: LabelledCase[];
}

export interface ReviewerArm {
  id: string;
  model: string;
  routeBackend: "local" | "direct" | "scripted";
  evidenceKind: "live" | "scripted";
  concurrency: number;
  timeoutMs: number;
  critique: EvolutionRoundsDeps["critique"];
  notes?: string[];
}

export interface ClassificationCounts {
  CONFIRMED: number;
  SUPPORTED: number;
  HYPOTHESIS: number;
  CONTRADICTED: number;
  UNVERIFIABLE: number;
}

export interface CaseArmMetrics {
  caseId: string;
  expectedVerdict: string;
  truePositives: number;
  falsePositives: number;
  falseNegatives: number;
  precision: number;
  recall: number;
  falsePositiveRate: number;
  verdictAccuracy: number;
  critiquesReceived: number;
  critiquesExpected: number;
  critiqueFailures: number;
  findings: number;
  groups: number;
  classifications: ClassificationCounts;
  rolePacks: number;
  error?: string;
}

export interface ArmAggregateMetrics {
  cases: number;
  truePositives: number;
  falsePositives: number;
  falseNegatives: number;
  precision: number;
  recall: number;
  falsePositiveRate: number;
  verdictAccuracy: number;
  quorumCompletion: number;
  schemaValidity: number;
  classifications: ClassificationCounts;
}

export interface ReviewerArmResult {
  arm: {
    id: string;
    model: string;
    routeBackend: ReviewerArm["routeBackend"];
    evidenceKind: ReviewerArm["evidenceKind"];
    concurrency: number;
    timeoutMs: number;
    contextMode: "forge-role-packs";
    notes?: string[];
  };
  cases: CaseArmMetrics[];
  aggregate: ArmAggregateMetrics;
}

export interface BenchmarkRun {
  dataset: { name: string; version: number };
  ranAt: string;
  repoRoot: string;
  repoCommit: string;
  arms: ReviewerArmResult[];
}

const emptyClassifications = (): ClassificationCounts => ({ CONFIRMED: 0, SUPPORTED: 0, HYPOTHESIS: 0, CONTRADICTED: 0, UNVERIFIABLE: 0 });

export async function loadLabelledDataset(path: string): Promise<LabelledDataset> {
  const raw = JSON.parse(await readFile(path, "utf8")) as unknown;
  const parsed = raw as { dataset?: { name?: unknown; version?: unknown; description?: unknown }; cases?: unknown };
  if (!parsed || typeof parsed.dataset?.name !== "string" || typeof parsed.dataset?.version !== "number" || !Array.isArray(parsed.cases)) {
    throw new Error(`invalid labelled dataset at ${path}: expected { dataset: { name, version }, cases: [] }`);
  }
  const cases = parsed.cases.map((c, i) => {
    const cc = c as LabelledCase;
    if (typeof cc?.id !== "string" || !cc.proposal || !cc.control || !Array.isArray(cc.groundTruth) || cc.groundTruth.length === 0) {
      throw new Error(`invalid labelled case #${i} in ${path}`);
    }
    for (const truth of cc.groundTruth) {
      if (typeof truth.id !== "string" || typeof truth.file !== "string" || !Array.isArray(truth.keywords) || truth.keywords.length === 0) {
        throw new Error(`invalid ground truth ${JSON.stringify(truth)} in case ${cc.id}`);
      }
    }
    return cc;
  });
  return {
    dataset: {
      name: parsed.dataset.name,
      version: parsed.dataset.version,
      ...(typeof parsed.dataset.description === "string" ? { description: parsed.dataset.description } : {}),
    },
    cases,
  };
}

function groupFiles(group: FindingGroup): string[] {
  const files = new Set<string>();
  for (const citation of group.citations) {
    const clean = citation.split("#")[0];
    files.add(clean);
  }
  for (const evidence of group.evidence) {
    if (evidence.file) files.add(evidence.file);
  }
  return [...files];
}

/** Greedy deterministic matching of deduped finding groups to labelled truths. */
export function matchGroupsToGroundTruth(groups: FindingGroup[], groundTruth: GroundTruthFinding[]): { tp: number; fp: number; fn: number; matchedGroups: string[]; falsePositiveGroups: string[]; missedTruths: string[] } {
  const usedGroups = new Set<number>();
  const matchedTruths = new Set<string>();
  for (const truth of groundTruth) {
    const keywords = truth.keywords.map((k) => normalizeFindingText(k)).filter(Boolean);
    for (let i = 0; i < groups.length; i += 1) {
      if (usedGroups.has(i)) continue;
      const group = groups[i];
      const files = groupFiles(group);
      if (!files.includes(truth.file)) continue;
      const text = normalizeFindingText(group.description);
      const keywordHit = keywords.some((k) => text.includes(k));
      if (!keywordHit) continue;
      usedGroups.add(i);
      matchedTruths.add(truth.id);
      break;
    }
  }
  const matchedGroups = [...usedGroups].map((i) => groups[i].id);
  const falsePositiveGroups = groups.filter((_, i) => !usedGroups.has(i)).map((g) => g.id);
  const missedTruths = groundTruth.filter((t) => !matchedTruths.has(t.id)).map((t) => t.id);
  return { tp: matchedTruths.size, fp: falsePositiveGroups.length, fn: missedTruths.length, matchedGroups, falsePositiveGroups, missedTruths };
}

const ratio = (num: number, den: number, emptyValue: number): number => (den === 0 ? emptyValue : Number((num / den).toFixed(4)));

function scriptedSynthesis(proposals: OmegaProposal[]) {
  const kinds = ["standalone", "synthesized", "minimal-risk", "high-impact"] as const;
  return {
    variants: kinds.map((kind) => ({
      kind,
      description: "benchmark synthesis placeholder",
      parentProposalIds: proposals.map((p) => p.id),
      retained: [],
      discarded: [],
      combined: [],
      rationale: "deterministic benchmark synthesis (not under test)",
    })),
    originals: proposals,
  };
}

async function runCaseForArm(input: {
  arm: ReviewerArm;
  labelledCase: LabelledCase;
  repoRoot: string;
  forge: Pick<Forge, "investigate" | "store">;
  commit: string;
}): Promise<CaseArmMetrics> {
  const { arm, labelledCase, repoRoot, forge, commit } = input;
  const target: OmegaProposal = { ...labelledCase.proposal, role: labelledCase.proposal.role as OmegaProposal["role"], risks: [] };
  const control: OmegaProposal = { ...labelledCase.control, role: labelledCase.control.role as OmegaProposal["role"], risks: [] };
  if (target.role === control.role) throw new Error(`case ${labelledCase.id}: target and control proposals must use different roles`);
  // runOmegaEvolution assigns proposal ids deterministically from the role
  // (proposal-<role>); capture those ids rather than the dataset ids.
  const targetProposalId = `proposal-${target.role}`;
  const expectedCritiques = 2 * (OMEGA_ROLES.length - 1); // 2 proposals x 4 critics
  const packStats: RoleContextStats[] = [];
  let critiqueFailures = 0;
  const roleContext = createForgeRoleContext({
    forge, root: repoRoot, baseContext: `calibration case ${labelledCase.id}`, onPack: (s) => { packStats.push(s); },
  });
  const generation = forge.store.current();
  const evidenceVerifier = createForgeEvidenceVerifier(repoRoot, generation ? {
    fileSha256: (path: string) => forge.store.fileInfo(path)?.sha256 ?? null,
    generation: generation.generation,
    commit: generation.commit,
  } : null);
  const changedPaths = [...new Set([...target.changes.map((c) => c.path), ...control.changes.map((c) => c.path)])];
  const deps: EvolutionRoundsDeps = {
    mission: { kind: "evolution", goal: `calibration case ${labelledCase.id}`, baseCommit: commit },
    context: `shared calibration context for ${labelledCase.id}`,
    repoRoot,
    roleContext,
    evidenceVerifier,
    propose: async (role) => {
      if (role === target.role) return { summary: target.summary, changes: target.changes, risks: [], evidenceRefs: target.evidenceRefs };
      if (role === control.role) return { summary: control.summary, changes: control.changes, risks: [], evidenceRefs: control.evidenceRefs };
      return { declined: true, declineReason: "not part of this labelled case" } as never;
    },
    critique: async (critic, proposal, context, options) => arm.critique(critic, proposal, context, options),
    synthesize: async (proposals) => scriptedSynthesis(proposals),
    evaluate: async () => ({
      gates: [
        { name: "tests", state: "pass", evidence: "benchmark stub gate" },
        { name: "sonar", state: "pass", evidence: "benchmark stub gate" },
        { name: "review", state: "pass", evidence: "benchmark stub gate" },
      ],
      changedPaths,
      scores: { maintainability: 0.8, simplicity: 0.8, impact: 0.8 },
    }),
    maxCandidates: 4,
    critiqueConcurrency: arm.concurrency,
    critiqueTimeoutMs: arm.timeoutMs,
    // Benchmark mode: quarantine individual critic failures. The production
    // quorum gate (min 3/4) stays enforced in missions; here a single or
    // double critic failure must not zero the whole case's metrics. Received
    // vs expected critiques and critiqueFailures are still measured, and the
    // promotion gate requires quorumCompletion >= 0.95.
    minCritiquesPerProposal: 1,
    onEvent: (type) => {
      if (type === "evolution.critique_failed" || type === "evolution.critique_timeout" || type === "evolution.critique_skipped") critiqueFailures += 1;
    },
  };

  const base: CaseArmMetrics = {
    caseId: labelledCase.id, expectedVerdict: labelledCase.expectedVerdict,
    truePositives: 0, falsePositives: 0, falseNegatives: labelledCase.groundTruth.length,
    precision: 0, recall: 0, falsePositiveRate: 0, verdictAccuracy: 0,
    critiquesReceived: 0, critiquesExpected: expectedCritiques, critiqueFailures: 0,
    findings: 0, groups: 0, classifications: emptyClassifications(), rolePacks: 0,
  };
  try {
    const result = await runOmegaEvolution(deps);
    const targetCritiques: PeerCritique[] = result.critiques.filter((c) => c.proposalId === targetProposalId);
    const findings = targetCritiques.flatMap((c) => c.findings ?? []);
    const groups = groupFindings(findings).groups;
    const match = matchGroupsToGroundTruth(groups, labelledCase.groundTruth);
    const classifications = emptyClassifications();
    for (const finding of findings) {
      const cls = finding.classification as EvidenceClassification;
      classifications[cls] += 1;
    }
    const verdictHits = targetCritiques.filter((c) => c.verdict === labelledCase.expectedVerdict).length;
    return {
      ...base,
      truePositives: match.tp,
      falsePositives: match.fp,
      falseNegatives: match.fn,
      precision: ratio(match.tp, match.tp + match.fp, match.fn === 0 ? 1 : 0),
      recall: ratio(match.tp, match.tp + match.fn, 1),
      falsePositiveRate: ratio(match.fp, match.tp + match.fp, 0),
      verdictAccuracy: ratio(verdictHits, targetCritiques.length, 0),
      critiquesReceived: result.critiques.length,
      critiqueFailures,
      findings: findings.length,
      groups: groups.length,
      classifications,
      rolePacks: packStats.length,
    };
  } catch (error) {
    return {
      ...base,
      critiqueFailures: critiqueFailures > 0 ? critiqueFailures : expectedCritiques,
      rolePacks: packStats.length,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function runReviewerBenchmark(input: {
  dataset: { name: string; version: number };
  cases: LabelledCase[];
  repoRoot: string;
  forge: Pick<Forge, "investigate" | "store">;
  arms: ReviewerArm[];
  commit?: string;
}): Promise<BenchmarkRun> {
  if (input.cases.length === 0) throw new Error("labelled benchmark requires at least one case");
  if (input.arms.length === 0) throw new Error("labelled benchmark requires at least one reviewer arm");
  for (const arm of input.arms) {
    if (!Number.isSafeInteger(arm.concurrency) || arm.concurrency < 1 || arm.concurrency > 16) throw new Error(`arm ${arm.id}: invalid concurrency ${arm.concurrency}`);
  }
  const commit = input.commit ?? input.forge.store.current()?.commit ?? "unindexed";
  const arms: ReviewerArmResult[] = [];
  for (const arm of input.arms) {
    const caseMetrics: CaseArmMetrics[] = [];
    for (const labelledCase of input.cases) {
      caseMetrics.push(await runCaseForArm({ arm, labelledCase, repoRoot: input.repoRoot, forge: input.forge, commit }));
    }
    const tp = caseMetrics.reduce((a, c) => a + c.truePositives, 0);
    const fp = caseMetrics.reduce((a, c) => a + c.falsePositives, 0);
    const fn = caseMetrics.reduce((a, c) => a + c.falseNegatives, 0);
    const received = caseMetrics.reduce((a, c) => a + c.critiquesReceived, 0);
    const expected = caseMetrics.reduce((a, c) => a + c.critiquesExpected, 0);
    const failures = caseMetrics.reduce((a, c) => a + c.critiqueFailures, 0);
    const verdictWeighted = caseMetrics.reduce((a, c) => a + c.verdictAccuracy * Math.max(1, c.critiquesReceived), 0);
    const verdictDenom = caseMetrics.reduce((a, c) => a + Math.max(1, c.critiquesReceived), 0);
    const classifications = emptyClassifications();
    for (const c of caseMetrics) for (const k of Object.keys(classifications) as EvidenceClassification[]) classifications[k] += c.classifications[k];
    arms.push({
      arm: {
        id: arm.id, model: arm.model, routeBackend: arm.routeBackend, evidenceKind: arm.evidenceKind,
        concurrency: arm.concurrency, timeoutMs: arm.timeoutMs, contextMode: "forge-role-packs",
        ...(arm.notes ? { notes: arm.notes } : {}),
      },
      cases: caseMetrics,
      aggregate: {
        cases: caseMetrics.length,
        truePositives: tp, falsePositives: fp, falseNegatives: fn,
        precision: ratio(tp, tp + fp, fn === 0 ? 1 : 0),
        recall: ratio(tp, tp + fn, 1),
        falsePositiveRate: ratio(fp, tp + fp, 0),
        verdictAccuracy: ratio(verdictWeighted, verdictDenom, 0),
        quorumCompletion: ratio(received, expected, 0),
        schemaValidity: ratio(received, received + failures, 0),
        classifications,
      },
    });
  }
  return {
    dataset: { name: input.dataset.name, version: input.dataset.version },
    ranAt: new Date().toISOString(),
    repoRoot: input.repoRoot,
    repoCommit: commit,
    arms,
  };
}
