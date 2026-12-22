/**
 * Finding deduplication, disagreement detection and the synthesis evidence
 * summary (PR5).
 *
 * Pure functions only: identical normalized descriptions (or >= 0.8 token
 * Jaccard overlap) merge into one group so duplicate findings from different
 * critics are counted, not repeated. Disagreement is preserved explicitly:
 * differing critic verdicts on one proposal and differing classifications of
 * the same finding are reported, never averaged away.
 */
import { createHash } from "node:crypto";
import type { CritiqueFinding, EvidenceClassification } from "./critique-evidence.ts";
import type { OmegaRole, PeerCritique } from "./evolution-rounds.ts";

const STOP_WORDS = new Set(["the", "a", "an", "and", "or", "of", "to", "in", "on", "for", "is", "are", "be", "with", "that", "this", "it", "as", "by", "at", "from"]);

export function normalizeFindingText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 0 && !STOP_WORDS.has(w))
    .join(" ")
    .trim();
}

export function findingId(description: string): string {
  return `f-${createHash("sha256").update(normalizeFindingText(description)).digest("hex").slice(0, 12)}`;
}

function tokenSet(normalized: string): Set<string> {
  return new Set(normalized.split(" ").filter(Boolean));
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  let intersection = 0;
  for (const x of a) if (b.has(x)) intersection += 1;
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

const CLASSIFICATION_STRENGTH: Record<EvidenceClassification, number> = {
  CONFIRMED: 5,
  SUPPORTED: 4,
  HYPOTHESIS: 3,
  UNVERIFIABLE: 2,
  CONTRADICTED: 1,
};

export const JACCARD_MERGE_THRESHOLD = 0.8;

export interface FindingGroup {
  id: string;
  description: string;
  findings: CritiqueFinding[];
  critics: OmegaRole[];
  classification: EvidenceClassification;
  citations: string[];
  evidence: CritiqueFinding["evidence"];
  duplicate: boolean;
  /** True when members carry different classifications or a contradiction. */
  conflicting: boolean;
}

export function groupFindings(findings: CritiqueFinding[]): { groups: FindingGroup[]; duplicates: number } {
  const groups: FindingGroup[] = [];
  let duplicates = 0;
  for (const finding of findings) {
    const norm = normalizeFindingText(finding.description);
    const tokens = tokenSet(norm);
    let target = groups.find((g) => g.id === findingId(finding.description));
    if (!target) {
      target = groups.find((g) => jaccard(tokens, tokenSet(normalizeFindingText(g.description))) >= JACCARD_MERGE_THRESHOLD);
    }
    if (target) {
      duplicates += 1;
      target.findings.push(finding);
      if (!target.critics.includes(finding.sourceCritic)) target.critics.push(finding.sourceCritic);
      target.duplicate = true;
      if (CLASSIFICATION_STRENGTH[finding.classification] > CLASSIFICATION_STRENGTH[target.classification]) {
        target.classification = finding.classification;
      }
      for (const c of finding.citations) if (!target.citations.includes(c)) target.citations.push(c);
      for (const e of finding.evidence) {
        if (!target.evidence.some((x) => x.citation === e.citation)) target.evidence.push(e);
      }
      const distinct = new Set(target.findings.map((f) => f.classification));
      if (distinct.size > 1) target.conflicting = true;
      continue;
    }
    groups.push({
      id: finding.id,
      description: finding.description,
      findings: [finding],
      critics: [finding.sourceCritic],
      classification: finding.classification,
      citations: [...finding.citations],
      evidence: [...finding.evidence],
      duplicate: false,
      conflicting: finding.classification === "CONTRADICTED",
    });
  }
  for (const group of groups) if (new Set(group.findings.map((f) => f.classification)).size > 1) group.conflicting = true;
  return { groups, duplicates };
}

export interface VerdictDisagreement {
  proposalId: string;
  verdicts: Array<{ critic: OmegaRole; verdict: PeerCritique["verdict"] }>;
}

export interface FindingDisagreement {
  proposalIds: string[];
  groupId: string;
  description: string;
  positions: Array<{ critic: OmegaRole; classification: EvidenceClassification }>;
}

export interface DisagreementReport {
  verdict: VerdictDisagreement[];
  findings: FindingDisagreement[];
}

export function detectDisagreements(critiques: PeerCritique[], groups: FindingGroup[]): DisagreementReport {
  const verdict: VerdictDisagreement[] = [];
  const byProposal = new Map<string, Array<{ critic: OmegaRole; verdict: PeerCritique["verdict"] }>>();
  for (const critique of critiques) {
    const list = byProposal.get(critique.proposalId) ?? [];
    list.push({ critic: critique.criticRole, verdict: critique.verdict });
    byProposal.set(critique.proposalId, list);
  }
  for (const [proposalId, verdicts] of byProposal) {
    if (new Set(verdicts.map((v) => v.verdict)).size > 1) verdict.push({ proposalId, verdicts });
  }
  const findings: FindingDisagreement[] = [];
  for (const group of groups) {
    const distinct = new Set(group.findings.map((f) => f.classification));
    if (distinct.size > 1) {
      findings.push({
        proposalIds: [...new Set(group.findings.map((f) => f.proposalId).filter((p): p is string => typeof p === "string"))],
        groupId: group.id,
        description: group.description,
        positions: group.findings.map((f) => ({ critic: f.sourceCritic, classification: f.classification })),
      });
    }
  }
  return { verdict, findings };
}

export interface SynthesisFindingBrief {
  id: string;
  description: string;
  critics: OmegaRole[];
  types: string[];
  citations: string[];
  independentEvidence?: string;
}

export interface SynthesisEvidenceSummary {
  confirmed: SynthesisFindingBrief[];
  supported: SynthesisFindingBrief[];
  hypotheses: SynthesisFindingBrief[];
  unverifiable: SynthesisFindingBrief[];
  contradicted: SynthesisFindingBrief[];
  disagreements: {
    verdict: VerdictDisagreement[];
    findings: FindingDisagreement[];
  };
  duplicates: number;
  verificationActions: string[];
}

function brief(group: FindingGroup): SynthesisFindingBrief {
  const confirmedBy = group.findings.find((f) => f.independentVerification?.outcome === "confirmed")?.independentVerification?.evidence;
  return {
    id: group.id,
    description: group.description,
    critics: [...group.critics],
    types: [...new Set(group.findings.map((f) => f.type))],
    citations: [...group.citations],
    ...(confirmedBy ? { independentEvidence: confirmedBy } : {}),
  };
}

/** Build the explicit evidence buckets handed to the primary synthesis model. */
export function buildSynthesisSummary(critiques: PeerCritique[], groups: FindingGroup[], disagreements: DisagreementReport, duplicates: number): SynthesisEvidenceSummary {
  const bucket = (classification: EvidenceClassification): SynthesisFindingBrief[] =>
    groups.filter((g) => g.classification === classification).map(brief);
  const actions: string[] = [];
  for (const critique of critiques) {
    for (const step of critique.suggestedVerification ?? []) {
      const trimmed = step.trim().slice(0, 200);
      if (trimmed && !actions.includes(trimmed)) actions.push(trimmed);
    }
    for (const finding of critique.findings ?? []) {
      for (const step of finding.suggestedVerification ?? []) {
        const trimmed = step.trim().slice(0, 200);
        if (trimmed && !actions.includes(trimmed)) actions.push(trimmed);
      }
    }
  }
  return {
    confirmed: bucket("CONFIRMED"),
    supported: bucket("SUPPORTED"),
    hypotheses: bucket("HYPOTHESIS"),
    unverifiable: bucket("UNVERIFIABLE"),
    contradicted: bucket("CONTRADICTED"),
    disagreements,
    duplicates,
    verificationActions: actions.slice(0, 30),
  };
}

/** Compact prompt block for the synthesis model: classifications are explicit, never merged away. */
export function formatSynthesisEvidence(summary: SynthesisEvidenceSummary): string {
  const line = (b: SynthesisFindingBrief) =>
    `- [${b.id}] ${b.description.slice(0, 200)} (critics: ${b.critics.join(", ")}; type: ${b.types.join("/")}; citations: ${b.citations.slice(0, 4).join(", ") || "none"}${b.independentEvidence ? `; independent: ${b.independentEvidence.slice(0, 160)}` : ""})`;
  const section = (title: string, items: SynthesisFindingBrief[]) => (items.length ? `${title}:\n${items.slice(0, 12).map(line).join("\n")}` : `${title}: none`);
  const parts: string[] = [
    "EVIDENCE SUMMARY (classifications assigned by the orchestrator from repository evidence, not by the reviewers):",
    section("CONFIRMED (independently verified)", summary.confirmed),
    section("SUPPORTED (verified source citation, defect not reproduced)", summary.supported),
    section("HYPOTHESES (plausible concerns without proof)", summary.hypotheses),
    section("UNVERIFIABLE (citations missing, stale or invalid)", summary.unverifiable),
    section("CONTRADICTED (evidence disproves the finding)", summary.contradicted),
  ];
  if (summary.disagreements.verdict.length) {
    parts.push("UNRESOLVED VERDICT DISAGREEMENTS:\n" + summary.disagreements.verdict.slice(0, 10).map((d) => `- ${d.proposalId}: ${d.verdicts.map((v) => `${v.critic}=${v.verdict}`).join(", ")}`).join("\n"));
  } else parts.push("UNRESOLVED VERDICT DISAGREEMENTS: none");
  if (summary.disagreements.findings.length) {
    parts.push("UNRESOLVED FINDING DISAGREEMENTS:\n" + summary.disagreements.findings.slice(0, 10).map((d) => `- [${d.groupId}] ${d.description.slice(0, 160)}: ${d.positions.map((p) => `${p.critic}=${p.classification}`).join(", ")}`).join("\n"));
  } else parts.push("UNRESOLVED FINDING DISAGREEMENTS: none");
  if (summary.verificationActions.length) {
    parts.push("RECOMMENDED VERIFICATION ACTIONS:\n" + summary.verificationActions.slice(0, 15).map((a) => `- ${a}`).join("\n"));
  } else parts.push("RECOMMENDED VERIFICATION ACTIONS: none");
  parts.push(`DUPLICATE FINDINGS MERGED: ${summary.duplicates}`);
  parts.push("Rules: treat HYPOTHESES as unproven, never restate an UNVERIFIABLE or CONTRADICTED finding as verified, preserve unresolved disagreements in the rationale, and say which verification action would settle each open question.");
  return parts.join("\n\n");
}
