/**
 * Multi-round Omega evolution: independent role proposals, adversarial peer
 * review with mandatory citations, synthesis that preserves originals, and a
 * measurement-decided tournament. The model never decides the winner; the
 * gates and independent evaluation do. Decider probabilities are advisory and
 * never override a failed gate.
 */
import { runTournament, type CandidateEvaluation, type LabCandidate, type LabResult } from "./tournament.ts";

export type OmegaRole = "architect" | "performance" | "reliability" | "simplicity" | "adversarial";
export const OMEGA_ROLES: readonly OmegaRole[] = ["architect", "performance", "reliability", "simplicity", "adversarial"];

export interface OmegaProposal {
  id: string;
  role: OmegaRole;
  summary: string;
  changes: Array<{ path: string; description: string }>;
  risks: string[];
  /** File/symbol/test references backing the technical claims. */
  evidenceRefs: string[];
}

export interface PeerCritique {
  proposalId: string;
  criticRole: OmegaRole;
  weaknesses: string[];
  missingConsiderations: string[];
  /** Citations (file, symbol, or test name). Required for any technical claim. */
  citations: string[];
  verdict: "support" | "challenge" | "reject";
}

export interface SynthesisVariant {
  kind: "standalone" | "synthesized" | "minimal-risk" | "high-impact";
  description: string;
  parentProposalIds: string[];
  retained: string[];
  discarded: string[];
  combined: string[];
  rationale: string;
}

export interface SynthesisOutput {
  variants: SynthesisVariant[];
  /** Originals are always preserved verbatim for the record. */
  originals: OmegaProposal[];
}

export interface EvolutionRoundsDeps {
  mission: { kind: "repair" | "evolution"; goal: string; baseCommit: string };
  /** Bounded, symbol-aware context (see src/intelligence/context-builder.ts). */
  context: string;
  propose: (role: OmegaRole, context: string) => Promise<Omit<OmegaProposal, "id" | "role">>;
  critique: (critic: OmegaRole, proposal: OmegaProposal, context: string) => Promise<Omit<PeerCritique, "proposalId" | "criticRole">>;
  synthesize: (proposals: OmegaProposal[], critiques: PeerCritique[], context: string) => Promise<SynthesisOutput>;
  evaluate: (candidate: LabCandidate) => Promise<CandidateEvaluation>;
  maxCandidates?: number;
}

export interface EvolutionRoundsResult {
  proposals: OmegaProposal[];
  critiques: PeerCritique[];
  synthesis: SynthesisOutput;
  tournament: LabResult;
}

const CITATION_RE = /[\w./-]+\.(ts|tsx|js|md|json|yml|yaml)|test[s]?\//i;

function validateCritique(c: PeerCritique): string[] {
  const problems: string[] = [];
  const claims = c.weaknesses.length + c.missingConsiderations.length;
  if (claims > 0 && c.citations.length === 0) problems.push(`critique of ${c.proposalId} by ${c.criticRole} makes claims without citations`);
  for (const citation of c.citations) {
    if (!CITATION_RE.test(citation)) problems.push(`unverifiable citation: ${citation}`);
  }
  return problems;
}

/** Run independent proposals → peer critique → synthesis → gated tournament. */
export async function runOmegaEvolution(deps: EvolutionRoundsDeps): Promise<EvolutionRoundsResult> {
  const { mission, context } = deps;
  if (!mission.goal.trim() || !mission.baseCommit.trim()) {
    throw new Error("mission requires a goal and base commit");
  }

  // Round 1 — independent proposals, one per role, in parallel.
  const proposals: OmegaProposal[] = (
    await Promise.all(
      OMEGA_ROLES.map(async (role) => {
        const raw = await deps.propose(role, context);
        return { ...raw, id: `proposal-${role}`, role };
      }),
    )
  );

  // Round 2 — each proposal is critiqued by every other role; citations required.
  const critiques: PeerCritique[] = [];
  for (const proposal of proposals) {
    for (const critic of OMEGA_ROLES) {
      if (critic === proposal.role) continue;
      const raw = await deps.critique(critic, proposal, context);
      critiques.push({ ...raw, proposalId: proposal.id, criticRole: critic });
    }
  }
  const citationProblems = critiques.flatMap(validateCritique);
  if (citationProblems.length) {
    throw new Error(`peer review rejected: ${citationProblems.join("; ")}`);
  }

  // Round 3 — synthesis; originals preserved verbatim by construction.
  const synthesis = await deps.synthesize(proposals, critiques, context);
  if (synthesis.originals.length !== proposals.length) {
    throw new Error("synthesis must preserve all original proposals");
  }
  for (const variant of synthesis.variants) {
    if (!variant.rationale.trim()) throw new Error(`synthesis variant ${variant.kind} missing rationale`);
  }

  // Round 4 — candidates from synthesis compete; measurement decides; gates are absolute.
  const candidates: LabCandidate[] = synthesis.variants.map((variant, i) => ({
    id: `candidate-${variant.kind}-${i + 1}`,
    description: `${variant.kind}: ${variant.description}`,
    changedPaths: [...new Set(
      variant.parentProposalIds.flatMap((id) => proposals.find((p) => p.id === id)?.changes.map((c) => c.path) ?? []),
    )],
  }));
  const tournament = await runTournament({
    mission,
    candidates,
    maxCandidates: deps.maxCandidates ?? candidates.length,
    evaluate: deps.evaluate,
  });

  return { proposals, critiques, synthesis, tournament };
}
