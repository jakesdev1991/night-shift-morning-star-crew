import { verifyEvidenceRef, verifyEvidenceRefs, type VerifiedEvidence, type VerifyOptions } from "../evidence/verify.ts";

export interface EvidenceRef {
  label: string;
  artifactPath?: string;
  sha256?: string;
  note?: string;
}

export interface GateVerdict {
  name: string;
  verdict: "PASS" | "FAIL" | "UNKNOWN";
  evidence?: EvidenceRef;
}

export interface MorningReportInput {
  runStartedAt: string;
  runEndedAt: string;
  completed: string[];
  failed: string[];
  budgetTokensUsed: number;
  budgetUsdUsed: number;
  evidence?: {
    completed?: EvidenceRef[];
    failed?: EvidenceRef[];
    budget?: EvidenceRef[];
  };
  gateVerdicts?: GateVerdict[];
  /** Free-form notes rendered as a Notes section (e.g. chain verification). */
  notes?: string[];
}

function evidenceItem(ref: EvidenceRef): string {
  const details = [
    ref.artifactPath ? `\`${ref.artifactPath}\`` : "UNVERIFIED",
    ...(ref.sha256 ? [`sha256: ${ref.sha256}`] : []),
    ...(ref.note ? [ref.note] : []),
  ];
  return `- ${ref.label}: ${details.join(" — ")}`;
}

function evidenceList(refs: EvidenceRef[] | undefined): string[] {
  return refs?.length ? refs.map(evidenceItem) : ["- (nothing)"];
}

function gateEvidence(verdict: GateVerdict): string {
  if (verdict.evidence?.artifactPath) return `\`${verdict.evidence.artifactPath}\``;
  return verdict.verdict === "PASS" ? "UNVERIFIED (no artifact)" : "UNVERIFIED";
}

/** Honest handover: failures listed alongside wins, budget usage included. */
export function morningReport(input: MorningReportInput): string {
  const gates = input.gateVerdicts ?? [];
  const lines = [
    "# Morning report",
    "",
    `Run: ${input.runStartedAt} -> ${input.runEndedAt}`,
    `Budget used: ${input.budgetTokensUsed} tokens, $${input.budgetUsdUsed.toFixed(2)}`,
    "",
    "## Completed",
    ...(input.completed.length ? input.completed.map((c) => `- ${c}`) : ["- (nothing)"]),
    "",
    "## Failed / needs attention",
    ...(input.failed.length ? input.failed.map((f) => `- ${f}`) : ["- (nothing)"]),
    "",
    ...(input.notes?.length ? ["## Notes", ...input.notes.map((n) => `- ${n}`), ""] : []),
    "## Evidence",
    "",
    "### Completed",
    ...evidenceList(input.evidence?.completed),
    "",
    "### Failed",
    ...evidenceList(input.evidence?.failed),
    "",
    "### Budget",
    ...evidenceList(input.evidence?.budget),
    "",
    "### Gates",
    "| Gate | Verdict | Evidence |",
    "| --- | --- | --- |",
    ...(gates.length
      ? gates.map((g) => `| ${g.name} | ${g.verdict} | ${gateEvidence(g)} |`)
      : ["| (none) | | |"]),
    "",
  ];
  return lines.join("\n");
}

function verifiedEvidenceLabel(verified: VerifiedEvidence): string {
  if (verified.verdict === "unverified") return `UNVERIFIED (${verified.reason})`;
  if (verified.reason === "sha256 match") return `VERIFIED sha256:${(verified.sha256 ?? "").slice(0, 12)}..`;
  return `VERIFIED (${verified.reason})`;
}

function verifiedEvidenceItem(ref: EvidenceRef, verified: VerifiedEvidence): string {
  const details = [
    verifiedEvidenceLabel(verified),
    ...(ref.note ? [ref.note] : []),
  ];
  return `- ${ref.label}: ${details.join(" — ")}`;
}

async function verifiedEvidenceList(refs: EvidenceRef[] | undefined, opts?: VerifyOptions): Promise<string[]> {
  if (!refs?.length) return ["- (nothing)"];
  const verified = await verifyEvidenceRefs(refs, opts);
  return refs.map((ref, index) => verifiedEvidenceItem(ref, verified[index]));
}

async function verifiedGateEvidence(verdict: GateVerdict, opts?: VerifyOptions): Promise<string> {
  if (!verdict.evidence) return verdict.verdict === "PASS" ? "UNVERIFIED (no artifact)" : "UNVERIFIED";
  const verified = await verifyEvidenceRef(verdict.evidence, opts);
  return verifiedEvidenceLabel(verified);
}

/** Same report as morningReport, but evidence artifacts are verified before rendering. */
export async function renderMorningReportVerified(input: MorningReportInput, opts?: VerifyOptions): Promise<string> {
  const gates = input.gateVerdicts ?? [];
  const gateEvidenceCells = await Promise.all(gates.map((g) => verifiedGateEvidence(g, opts)));
  const lines = [
    "# Morning report",
    "",
    `Run: ${input.runStartedAt} -> ${input.runEndedAt}`,
    `Budget used: ${input.budgetTokensUsed} tokens, $${input.budgetUsdUsed.toFixed(2)}`,
    "",
    "## Completed",
    ...(input.completed.length ? input.completed.map((c) => `- ${c}`) : ["- (nothing)"]),
    "",
    "## Failed / needs attention",
    ...(input.failed.length ? input.failed.map((f) => `- ${f}`) : ["- (nothing)"]),
    "",
    ...(input.notes?.length ? ["## Notes", ...input.notes.map((n) => `- ${n}`), ""] : []),
    "## Evidence",
    "",
    "### Completed",
    ...(await verifiedEvidenceList(input.evidence?.completed, opts)),
    "",
    "### Failed",
    ...(await verifiedEvidenceList(input.evidence?.failed, opts)),
    "",
    "### Budget",
    ...(await verifiedEvidenceList(input.evidence?.budget, opts)),
    "",
    "### Gates",
    "| Gate | Verdict | Evidence |",
    "| --- | --- | --- |",
    ...(gates.length
      ? gates.map((g, index) => `| ${g.name} | ${g.verdict} | ${gateEvidenceCells[index]} |`)
      : ["| (none) | | |"]),
    "",
  ];
  return lines.join("\n");
}
