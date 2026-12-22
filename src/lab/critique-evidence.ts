/**
 * Critique evidence validation and finding classification (PR5).
 *
 * The critique model is an advisory reviewer. Its citations are never
 * trusted: every citation is checked against current repository source with
 * Forge's evidence ledger (path/range validation, content hash, optional
 * indexed source hash + generation). Classification is computed here, never
 * taken from the model. CONFIRMED and CONTRADICTED are only reachable through
 * independent verification (tests, static analysis, another verifier).
 */
import { parseCitation, readVerifiedSource, safeRelativePath } from "../forge/evidence.ts";
import { sha256 } from "../forge/languages.ts";
import type { OmegaRole } from "./evolution-rounds.ts";

export type EvidenceClassification = "CONFIRMED" | "SUPPORTED" | "HYPOTHESIS" | "CONTRADICTED" | "UNVERIFIABLE";
export type FindingType = "design" | "performance" | "reliability" | "simplicity" | "security" | "other";
export type CitationStatus = "VERIFIED" | "STALE" | "UNKNOWN";

export interface FindingEvidence {
  citation: string;
  file: string | null;
  startLine: number | null;
  endLine: number | null;
  contentHash: string | null;
  status: CitationStatus;
  generation?: number;
  commit?: string;
  reason?: string;
}

export interface CritiqueFinding {
  /** Stable identifier derived from the normalized description. */
  id: string;
  description: string;
  sourceCritic: OmegaRole;
  source: "weakness" | "missingConsideration" | "explicit";
  type: FindingType;
  citations: string[];
  classification: EvidenceClassification;
  evidence: FindingEvidence[];
  suggestedVerification?: string[];
  /** Set by the orchestrator (which proposal the critique targeted). */
  proposalId?: string;
  independentVerification?: { outcome: "confirmed" | "contradicted" | "unverified"; evidence: string };
}

export interface IndependentVerification {
  findingId: string;
  outcome: "confirmed" | "contradicted" | "unverified";
  evidence: string;
}

export interface CitationAudit {
  citation: string;
  status: CitationStatus;
  evidence: FindingEvidence;
}

export interface VerificationIndex {
  /** SHA-256 of a file recorded in the index generation; null when unindexed. */
  fileSha256(path: string): string | null;
  generation: number;
  commit: string;
}

export interface EvidenceVerifier {
  verify(citations: string[]): Promise<CitationAudit[]>;
  index: { generation: number; commit: string } | null;
}

/**
 * Forge-backed citation verifier. Without an index it validates path, line
 * range and hashes the current slice; with an index it additionally compares
 * the working-tree file hash against the indexed file hash and reports STALE
 * when the source changed since the index generation.
 */
export function createForgeEvidenceVerifier(repoRoot: string, index?: VerificationIndex | null): EvidenceVerifier {
  const verifyOne = async (citation: string): Promise<CitationAudit> => {
    const base: FindingEvidence = {
      citation,
      file: null,
      startLine: null,
      endLine: null,
      contentHash: null,
      status: "UNKNOWN",
      ...(index ? { generation: index.generation, commit: index.commit } : {}),
    };
    const parsed = parseCitation(citation);
    if (!parsed || !safeRelativePath(parsed.file)) {
      return { citation, status: "UNKNOWN", evidence: { ...base, reason: "malformed or unsafe citation" } };
    }
    const withFile = { ...base, file: parsed.file };
    const source = await readVerifiedSource(repoRoot, parsed.file, { startLine: parsed.startLine, endLine: parsed.endLine });
    if (source.status !== "VERIFIED") {
      return {
        citation,
        status: "UNKNOWN",
        evidence: { ...withFile, startLine: parsed.startLine ?? null, endLine: parsed.endLine ?? null, reason: source.reason ?? "unverifiable citation" },
      };
    }
    const evidence: FindingEvidence = {
      ...withFile,
      startLine: source.startLine,
      endLine: source.endLine,
      contentHash: source.contentHash,
      status: "VERIFIED",
    };
    if (index) {
      const indexedSha = index.fileSha256(parsed.file);
      if (indexedSha === null) {
        return { citation, status: "UNKNOWN", evidence: { ...evidence, status: "UNKNOWN", reason: `file is not present in index generation ${index.generation}` } };
      }
      const whole = await readVerifiedSource(repoRoot, parsed.file);
      if (whole.status !== "VERIFIED") {
        return { citation, status: "UNKNOWN", evidence: { ...evidence, status: "UNKNOWN", reason: "current file unreadable for index comparison" } };
      }
      const currentSha = sha256(whole.text);
      if (currentSha !== indexedSha) {
        return {
          citation,
          status: "STALE",
          evidence: { ...evidence, status: "STALE", reason: `source changed since index generation ${index.generation} (indexed ${indexedSha.slice(0, 12)}, current ${currentSha.slice(0, 12)})` },
        };
      }
    }
    return { citation, status: "VERIFIED", evidence };
  };
  return {
    index: index ? { generation: index.generation, commit: index.commit } : null,
    verify: async (citations) => {
      const out: CitationAudit[] = [];
      for (const citation of citations) out.push(await verifyOne(citation));
      return out;
    },
  };
}

/**
 * Model claim without verified source evidence stays a hypothesis; a verified
 * citation makes it SUPPORTED (location established, defect not reproduced).
 * CONFIRMED/CONTRADICTED are never produced here.
 */
export function classifyFinding(input: { citations: string[]; audited: CitationAudit[] }): EvidenceClassification {
  if (input.citations.length === 0) return "HYPOTHESIS";
  const anyVerified = input.audited.some((a) => a.status === "VERIFIED");
  if (anyVerified) return "SUPPORTED";
  return "UNVERIFIABLE";
}

export function defaultFindingTypeForRole(role: OmegaRole): FindingType {
  switch (role) {
    case "architect": return "design";
    case "performance": return "performance";
    case "reliability": return "reliability";
    case "simplicity": return "simplicity";
    case "adversarial": return "security";
    default: return "other";
  }
}

/** Apply independent verification results. The only path to CONFIRMED/CONTRADICTED. */
export function applyIndependentVerification(findings: CritiqueFinding[], verifications: IndependentVerification[]): { applied: number; confirmed: number; contradicted: number } {
  const byId = new Map(verifications.map((v) => [v.findingId, v]));
  let applied = 0;
  let confirmed = 0;
  let contradicted = 0;
  for (const finding of findings) {
    const v = byId.get(finding.id);
    if (!v) continue;
    applied += 1;
    finding.independentVerification = { outcome: v.outcome, evidence: v.evidence };
    if (v.outcome === "confirmed") {
      finding.classification = "CONFIRMED";
      confirmed += 1;
    } else if (v.outcome === "contradicted") {
      finding.classification = "CONTRADICTED";
      contradicted += 1;
    }
  }
  return { applied, confirmed, contradicted };
}

export function countClassifications(findings: CritiqueFinding[]): Record<EvidenceClassification, number> {
  const counts: Record<EvidenceClassification, number> = { CONFIRMED: 0, SUPPORTED: 0, HYPOTHESIS: 0, CONTRADICTED: 0, UNVERIFIABLE: 0 };
  for (const finding of findings) counts[finding.classification] += 1;
  return counts;
}
