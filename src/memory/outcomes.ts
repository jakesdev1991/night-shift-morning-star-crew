import type { EvolutionMemory } from "./evolution-memory.ts";

export type OutcomeKind = "repair" | "feature" | "rejected-candidate" | "regression" | "decision";
/** Explicit opt-in: the caller must have reviewed the summary and evidence. */
export async function rememberReviewedOutcome(memory: Pick<EvolutionMemory, "remember">, input: {
  id: string; kind: OutcomeKind; summary: string; commit: string; evidenceRefs: string[]; reviewed: boolean;
}, signal?: AbortSignal): Promise<void> {
  if (!input.reviewed || !input.id.trim() || !input.summary.trim() || !/^[a-f0-9]{40,64}$/.test(input.commit) ||
      !["repair", "feature", "rejected-candidate", "regression", "decision"].includes(input.kind) ||
      !input.evidenceRefs.length || input.evidenceRefs.some((ref) => !ref.trim())) {
    throw new Error("reviewed outcome requires a commit and evidence references");
  }
  await memory.remember({ id: `outcome:${input.id}`, text: input.summary,
    metadata: { kind: input.kind, commit: input.commit, evidenceRefs: JSON.stringify(input.evidenceRefs), reviewed: "operator-asserted" } }, signal);
}
