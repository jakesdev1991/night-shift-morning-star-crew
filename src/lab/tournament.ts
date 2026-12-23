/** A bounded competition for repairs or broader codebase evolution.
 * Adapters execute the actual changes and independent checks; the director
 * never lets a score override a missing or failed gate.
 */
export type MissionKind = "repair" | "evolution";
export type GateState = "pass" | "fail" | "unknown";
export interface LabCandidate {
  id: string;
  description: string;
  changedPaths: string[];
  /** Unified diff produced by the implementation stage; applied and verified by the arena. */
  patch?: string;
  /** Non-empty when the implementation stage could not produce an applicable patch. */
  implementationError?: string;
}
export interface LabGate { name: string; state: GateState; evidence?: string }
export interface CandidateEvaluation {
  gates: LabGate[];
  /** Paths independently observed by the evaluation adapter. */
  changedPaths: string[];
  /** Optional scores from independent evaluation, each between 0 and 1. */
  scores: { maintainability: number; simplicity: number; impact: number };
  diffRef?: string;
  regressionRefs?: string[];
}
export interface LabResult {
  version: 1;
  mission: { kind: MissionKind; goal: string; baseCommit: string };
  candidates: Array<{ candidate: LabCandidate; evaluation: CandidateEvaluation | null; decision: string; score: number | null; risk: RiskAssessment }>;
  winnerId: string | null;
  status: "selected" | "blocked" | "partial";
}
export interface RiskAssessment { level: "standard" | "review"; reasons: string[] }
const REQUIRED_GATES = ["tests", "sonar", "review"] as const;

/** Policy is deliberately conservative: human approval is not implied by scoring. */
export function assessChangeRisk(paths: string[]): RiskAssessment {
  const reasons: string[] = [];
  if (!paths.length) reasons.push("no changed paths provided");
  if (paths.length > 20) reasons.push("more than 20 files changed");
  for (const path of paths) {
    const normalized = path.replaceAll("\\", "/").toLowerCase();
    if (!normalized || normalized.startsWith("/") || normalized.split("/").includes("..")) {
      reasons.push(`invalid path: ${path}`);
    } else if (/(^|\/)(\.github|security|safety|auth|migrations?)(\/|$)/.test(normalized) ||
      /(^|\/)(package(-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|dockerfile|\.env.*)$/.test(normalized)) {
      reasons.push(`sensitive path: ${path}`);
    }
  }
  return { level: reasons.length ? "review" : "standard", reasons };
}

function scoreEvaluation(evaluation: CandidateEvaluation): number {
  const scores = Object.values(evaluation.scores);
  if (scores.length !== 3 || scores.some((v) => !Number.isFinite(v) || v < 0 || v > 1)) {
    throw new Error("candidate scores must be finite numbers between 0 and 1");
  }
  return (evaluation.scores.maintainability + evaluation.scores.simplicity + evaluation.scores.impact) / 3;
}

/**
 * Evaluation runs sequentially and is capped before dispatch. maxCandidates
 * is a work limit, not a spend guarantee: adapters must use SafetyBroker.
 * Human approval is a separate mandatory gate for sensitive paths.
 */
export async function runTournament(options: {
  mission: LabResult["mission"];
  candidates: LabCandidate[];
  maxCandidates: number;
  evaluate: (candidate: LabCandidate) => Promise<CandidateEvaluation>;
}): Promise<LabResult> {
  if (!options.mission.goal.trim() || !options.mission.baseCommit.trim() || !["repair", "evolution"].includes(options.mission.kind)) {
    throw new Error("mission requires a kind, goal, and base commit");
  }
  if (!Number.isSafeInteger(options.maxCandidates) || options.maxCandidates < 0) throw new Error("invalid candidate limit");
  const seen = new Set<string>();
  for (const candidate of options.candidates) {
    if (!candidate.id.trim() || seen.has(candidate.id)) throw new Error("candidate ids must be unique and non-empty");
    seen.add(candidate.id);
  }
  const results: LabResult["candidates"] = [];
  for (const [index, candidate] of options.candidates.entries()) {
    const risk = assessChangeRisk(candidate.changedPaths);
    if (index >= options.maxCandidates) {
      results.push({ candidate, risk, evaluation: null, decision: "candidate limit reached", score: null });
      continue;
    }
    try {
      const evaluation = await options.evaluate(candidate);
      const score = scoreEvaluation(evaluation);
      if (!Array.isArray(evaluation.changedPaths) ||
          JSON.stringify([...candidate.changedPaths].sort()) !== JSON.stringify([...evaluation.changedPaths].sort())) {
        results.push({ candidate, risk, evaluation, score, decision: "blocked: observed changed paths differ" });
        continue;
      }
      const required: string[] = [...REQUIRED_GATES, ...(risk.level === "review" ? ["human-approval"] : [])];
      // Duplicate gates are ambiguous and therefore fail closed.
      const failures = required.filter((name) => {
        const matches = evaluation.gates.filter((gate) => gate.name === name);
        return matches.length !== 1 || matches[0].state !== "pass" || !matches[0].evidence?.trim();
      });
      if (evaluation.gates.some((gate) => gate.state !== "pass")) failures.push("additional gate failed or unknown");
      results.push({ candidate, risk, evaluation, score, decision: failures.length ? `blocked: ${failures.join(", ")}` : "eligible" });
    } catch (error) {
      // Avoid placing provider errors or secrets into portable run records.
      void error;
      results.push({ candidate, risk, evaluation: null, score: null, decision: "evaluation failed", });
    }
  }
  const eligible = results.filter((result) => result.decision === "eligible")
    .sort((a, b) => (b.score! - a.score!) || a.candidate.id.localeCompare(b.candidate.id));
  const incomplete = results.some((result) => result.evaluation === null);
  return { version: 1, mission: options.mission, candidates: results, winnerId: eligible[0]?.candidate.id ?? null,
    status: incomplete ? "partial" : eligible.length ? "selected" : "blocked" };
}

/** Render a reviewable record. This is a replay of recorded decisions, not a rerun or proof of authenticity. */
export function renderTournamentReplay(result: LabResult): string {
  const lines = [`# ${result.mission.kind} tournament`, `Goal: ${result.mission.goal}`, `Base: ${result.mission.baseCommit}`,
    `Status: ${result.status}`, `Winner: ${result.winnerId ?? "none"}`, ""];
  for (const entry of result.candidates) {
    lines.push(`## ${entry.candidate.id}: ${entry.candidate.description}`, `Decision: ${entry.decision}`,
      `Risk: ${entry.risk.level}${entry.risk.reasons.length ? ` (${entry.risk.reasons.join("; ")})` : ""}`,
      `Score: ${entry.score ?? "not evaluated"}`);
    for (const gate of entry.evaluation?.gates ?? []) lines.push(`- ${gate.name}: ${gate.state} — ${gate.evidence ?? "no evidence"}`);
    for (const ref of entry.evaluation?.regressionRefs ?? []) lines.push(`- regression: ${ref}`);
    if (entry.evaluation?.diffRef) lines.push(`- diff: ${entry.evaluation.diffRef}`);
    lines.push("");
  }
  return lines.join("\n");
}

/** Plan a maximum number of attempts from estimates, without consuming funds.
 * Each paid operation must still reserve separately with the safety broker.
 */
export function planCandidateLimit(options: {
  requested: number;
  remainingTokens: number;
  remainingUsd: number;
  estimatedTokensPerCandidate: number;
  estimatedUsdPerCandidate: number;
}): number {
  const { requested, remainingTokens, remainingUsd, estimatedTokensPerCandidate, estimatedUsdPerCandidate } = options;
  if (!Number.isSafeInteger(requested) || requested < 0 || !Number.isFinite(remainingTokens) || remainingTokens < 0 ||
      !Number.isFinite(remainingUsd) || remainingUsd < 0 || !Number.isFinite(estimatedTokensPerCandidate) || estimatedTokensPerCandidate <= 0 ||
      !Number.isFinite(estimatedUsdPerCandidate) || estimatedUsdPerCandidate <= 0) throw new Error("invalid candidate budget");
  return Math.min(requested, Math.floor(remainingTokens / estimatedTokensPerCandidate), Math.floor(remainingUsd / estimatedUsdPerCandidate));
}
