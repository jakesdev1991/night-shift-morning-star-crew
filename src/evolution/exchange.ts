import type { Candidate, ExchangeOperation, ExchangeProposal, Feature } from "./protocol.ts";

export interface ExchangeGenerationInput {
  generation: number;
  candidates: Candidate[];
  features: (id: string) => Feature | undefined;
  scores: Record<string, number>;
  maxPerPair?: number;
}

export type ExchangeRequest = ExchangeGenerationInput;

export interface ExchangeSummary {
  adopt: number;
  adapt: number;
  combine: number;
  reject: number;
  innovate: number;
}

export interface Proposer {
  propose(req: ExchangeRequest): Promise<ExchangeProposal[]>;
}

function compareIds(left: { id: string }, right: { id: string }): number {
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

function scoreOf(scores: Record<string, number>, id: string): number {
  const value = scores[id];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function uniqueIds(ids: string[]): string[] {
  return [...new Set(ids)];
}

/**
 * Deterministic heuristic proposal generation over ordered donor/recipient pairs.
 * A higher-or-equal scoring donor proposes its non-rejected features that the
 * recipient lacks; it adapts when the score gap exceeds 3, otherwise adopts.
 * Rejected features are proposed for rejection.
 */
export function generateProposals(input: ExchangeGenerationInput): ExchangeProposal[] {
  const generation = input.generation;
  const maxPerPair =
    input.maxPerPair === undefined
      ? Number.POSITIVE_INFINITY
      : Math.max(0, Math.floor(input.maxPerPair));

  const candidates = [...input.candidates].sort(compareIds);
  const proposals: ExchangeProposal[] = [];

  for (const donor of candidates) {
    const donorFeatureIds = uniqueIds(donor.featureIds);
    const donorRejected = donorFeatureIds.filter(
      (featureId) => input.features(featureId)?.verification === "rejected",
    );
    const donorScore = scoreOf(input.scores, donor.id);

    for (const recipient of candidates) {
      if (recipient.id === donor.id) continue;
      const recipientFeatures = new Set(recipient.featureIds);
      const recipientScore = scoreOf(input.scores, recipient.id);

      for (const featureId of donorRejected) {
        proposals.push({
          id: `proposal:${generation}:${donor.id}->${recipient.id}:reject:${featureId}`,
          fromCandidateId: donor.id,
          toCandidateId: recipient.id,
          operation: "reject",
          targetFeatureIds: [featureId],
          rationale: `feature ${featureId} from ${donor.id} is rejected and must not be adopted by ${recipient.id}`,
          generation,
        });
      }

      if (donorScore < recipientScore) continue;

      const eligible = donorFeatureIds
        .filter((featureId) => {
          if (recipientFeatures.has(featureId)) return false;
          const feature = input.features(featureId);
          return feature !== undefined && feature.verification !== "rejected";
        })
        .slice(0, maxPerPair);
      if (eligible.length === 0) continue;

      const gap = donorScore - recipientScore;
      const operation: ExchangeOperation = gap > 3 ? "adapt" : "adopt";
      const rationale =
        operation === "adapt"
          ? `candidate ${donor.id} scores ${donorScore} vs ${recipient.id} ${recipientScore} (gap ${gap} > 3): adapt feature(s) ${eligible.join(", ")} to local context`
          : `candidate ${donor.id} scores ${donorScore} >= ${recipient.id} ${recipientScore}: adopt feature(s) ${eligible.join(", ")} that ${recipient.id} lacks`;

      proposals.push({
        id: `proposal:${generation}:${donor.id}->${recipient.id}:${operation}:${eligible.join(",")}`,
        fromCandidateId: donor.id,
        toCandidateId: recipient.id,
        operation,
        targetFeatureIds: eligible,
        rationale,
        generation,
      });
    }
  }

  proposals.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  return proposals;
}

export function summarizeExchange(proposals: ExchangeProposal[]): ExchangeSummary {
  const summary: ExchangeSummary = { adopt: 0, adapt: 0, combine: 0, reject: 0, innovate: 0 };
  for (const proposal of proposals) summary[proposal.operation] += 1;
  return summary;
}

export const heuristicGenerateProposals: Proposer = {
  async propose(req: ExchangeRequest): Promise<ExchangeProposal[]> {
    return generateProposals(req);
  },
};
