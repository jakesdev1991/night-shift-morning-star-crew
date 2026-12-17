export interface MorningReportInput {
  runStartedAt: string;
  runEndedAt: string;
  completed: string[];
  failed: string[];
  budgetTokensUsed: number;
  budgetUsdUsed: number;
}

/** Honest handover: failures listed alongside wins, budget usage included. */
export function morningReport(input: MorningReportInput): string {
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
  ];
  return lines.join("\n");
}
