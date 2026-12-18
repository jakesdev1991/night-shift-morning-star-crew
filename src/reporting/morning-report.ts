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
