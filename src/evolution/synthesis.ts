import { createHash } from "node:crypto";
import type {
  Candidate,
  ExchangeOperation,
  ExchangeProposal,
  SynthesisPlan,
} from "./protocol.ts";
import type { FeatureRegistry } from "./lineage.ts";

/** Minimal registry surface needed by synthesis validation. */
export type FeatureRegistryLike = Pick<FeatureRegistry, "get">;

export interface SynthesisPlanInput {
  generation: number;
  parents: Candidate[];
  proposals: ExchangeProposal[];
  registry: FeatureRegistryLike;
  rubricHash: string;
  newFeatureNames?: string[];
}

const OPERATIONS = new Set<ExchangeOperation>(["adopt", "adapt", "combine", "reject", "innovate"]);

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Build a validated synthesis plan from active parents and exchange proposals.
 * The pinned rubric hash is copied verbatim; adopted ids are deduplicated and
 * rejected features are removed from adoption.
 */
export function buildSynthesisPlan(input: SynthesisPlanInput): SynthesisPlan {
  if (!Number.isSafeInteger(input.generation) || input.generation < 0) {
    throw new Error("synthesis generation must be a non-negative integer");
  }
  if (typeof input.rubricHash !== "string" || input.rubricHash.length === 0) {
    throw new Error("pinned rubric hash is required");
  }
  if (!Array.isArray(input.parents) || input.parents.length === 0) {
    throw new Error("synthesis requires at least one parent (empty parent set)");
  }

  const parentIds = new Set<string>();
  for (const parent of input.parents) {
    if (!parent || typeof parent.id !== "string" || parent.id.length === 0) {
      throw new Error("unknown parent candidate: invalid candidate");
    }
    if (parentIds.has(parent.id)) throw new Error(`duplicate parent candidate: ${parent.id}`);
    if (parent.status !== "active") {
      throw new Error(`parent candidate ${parent.id} is not active (status ${parent.status})`);
    }
    parentIds.add(parent.id);

    if (!Array.isArray(parent.featureIds) || parent.featureIds.some((id) => typeof id !== "string")) {
      throw new Error(`parent candidate ${parent.id} has invalid featureIds`);
    }
    for (const featureId of parent.featureIds) {
      if (!input.registry.get(featureId)) {
        throw new Error(`unknown feature: ${featureId} referenced by parent ${parent.id}`);
      }
    }
  }

  if (input.proposals !== undefined && !Array.isArray(input.proposals)) {
    throw new Error("synthesis proposals must be an array");
  }

  const adopted: string[] = [];
  const adoptedSet = new Set<string>();
  const rejected: string[] = [];
  const rejectedSet = new Set<string>();

  const addAdopted = (featureId: string): void => {
    if (adoptedSet.has(featureId)) return;
    adoptedSet.add(featureId);
    adopted.push(featureId);
  };
  const addRejected = (featureId: string): void => {
    if (rejectedSet.has(featureId)) return;
    rejectedSet.add(featureId);
    rejected.push(featureId);
  };

  for (const proposal of input.proposals ?? []) {
    if (!proposal || typeof proposal !== "object") {
      throw new Error("synthesis proposal must be an object");
    }
    if (!OPERATIONS.has(proposal.operation)) {
      throw new Error(`invalid exchange operation: ${String(proposal.operation)}`);
    }
    if (!parentIds.has(proposal.fromCandidateId)) {
      throw new Error(`unknown parent candidate: ${proposal.fromCandidateId}`);
    }
    if (!parentIds.has(proposal.toCandidateId)) {
      throw new Error(`unknown parent candidate: ${proposal.toCandidateId}`);
    }
    if (
      !Array.isArray(proposal.targetFeatureIds) ||
      proposal.targetFeatureIds.some((id) => typeof id !== "string")
    ) {
      throw new Error("proposal targetFeatureIds must be an array of strings");
    }

    for (const featureId of proposal.targetFeatureIds) {
      const feature = input.registry.get(featureId);
      if (!feature) throw new Error(`unknown feature: ${featureId}`);

      if (proposal.operation === "reject" || feature.verification === "rejected") {
        addRejected(featureId);
        continue;
      }
      if (
        proposal.operation === "adopt" ||
        proposal.operation === "adapt" ||
        proposal.operation === "combine"
      ) {
        addAdopted(featureId);
      }
    }
  }

  const adoptedFeatureIds = adopted.filter((featureId) => !rejectedSet.has(featureId));

  const rawNames = input.newFeatureNames ?? [];
  if (!Array.isArray(rawNames)) throw new Error("newFeatureNames must be an array");
  const newFeatureNames: string[] = [];
  const seenNames = new Set<string>();
  for (const name of rawNames) {
    if (typeof name !== "string" || name.trim().length === 0) {
      throw new Error("newFeatureNames must contain non-empty strings");
    }
    if (seenNames.has(name)) continue;
    seenNames.add(name);
    newFeatureNames.push(name);
  }

  const parentCandidateIds = [...parentIds].sort(compareStrings);
  const rejectedFeatureIds = [...rejected];
  const digest = createHash("sha256")
    .update(
      JSON.stringify({
        generation: input.generation,
        parentCandidateIds,
        adoptedFeatureIds,
        rejectedFeatureIds,
        newFeatureNames,
        pinnedRubricHash: input.rubricHash,
      }),
    )
    .digest("hex")
    .slice(0, 16);

  const plan: SynthesisPlan = {
    id: `plan-g${input.generation}-${digest}`,
    generation: input.generation,
    parentCandidateIds,
    adoptedFeatureIds,
    rejectedFeatureIds,
    newFeatureNames,
    notes: `Synthesis plan for generation ${input.generation} from ${input.parents.length} parent(s): ${adoptedFeatureIds.length} adopted, ${rejectedFeatureIds.length} rejected, ${newFeatureNames.length} new feature(s).`,
    pinnedRubricHash: input.rubricHash,
  };

  const errors = validateSynthesisPlan(plan, input.registry);
  if (errors.length > 0) throw new Error(`invalid synthesis plan: ${errors.join("; ")}`);
  return plan;
}

/** Return validation errors; an empty array means the plan is valid. */
export function validateSynthesisPlan(
  plan: SynthesisPlan,
  registry: FeatureRegistryLike,
): string[] {
  const errors: string[] = [];
  if (!plan || typeof plan !== "object") return ["synthesis plan must be an object"];
  const raw = plan as unknown as Record<string, unknown>;

  if (typeof raw.id !== "string" || raw.id.length === 0) {
    errors.push("plan id must be a non-empty string");
  }
  if (!Number.isSafeInteger(raw.generation) || (raw.generation as number) < 0) {
    errors.push("plan generation must be a non-negative integer");
  }
  if (typeof raw.pinnedRubricHash !== "string" || raw.pinnedRubricHash.length === 0) {
    errors.push("plan pinnedRubricHash must be a non-empty string");
  }
  if (typeof raw.notes !== "string") errors.push("plan notes must be a string");

  const parentIds = raw.parentCandidateIds;
  if (!Array.isArray(parentIds)) {
    errors.push("parentCandidateIds must be an array");
  } else {
    if (parentIds.length === 0) errors.push("synthesis plan has an empty parent set");
    const seen = new Set<string>();
    for (const parentId of parentIds) {
      if (typeof parentId !== "string" || parentId.length === 0) {
        errors.push("parentCandidateIds must contain non-empty strings");
        continue;
      }
      if (seen.has(parentId)) errors.push(`duplicate parent candidate: ${parentId}`);
      seen.add(parentId);
    }
  }

  const checkFeatureList = (name: string): Set<string> => {
    const ids = raw[name];
    const set = new Set<string>();
    if (!Array.isArray(ids)) {
      errors.push(`${name} must be an array`);
      return set;
    }
    for (const featureId of ids) {
      if (typeof featureId !== "string" || featureId.length === 0) {
        errors.push(`${name} must contain non-empty strings`);
        continue;
      }
      if (set.has(featureId)) errors.push(`${name} contains duplicate feature id: ${featureId}`);
      set.add(featureId);
      if (!registry.get(featureId)) errors.push(`unknown feature: ${featureId}`);
    }
    return set;
  };

  const adopted = checkFeatureList("adoptedFeatureIds");
  const rejected = checkFeatureList("rejectedFeatureIds");

  for (const featureId of adopted) {
    if (rejected.has(featureId)) {
      errors.push(`feature ${featureId} cannot be both adopted and rejected`);
    }
    const feature = registry.get(featureId);
    if (feature && feature.verification === "rejected") {
      errors.push(`adopted feature ${featureId} is marked rejected in registry`);
    }
  }

  const names = raw.newFeatureNames;
  if (!Array.isArray(names)) {
    errors.push("newFeatureNames must be an array");
  } else {
    const seenNames = new Set<string>();
    for (const name of names) {
      if (typeof name !== "string" || name.trim().length === 0) {
        errors.push("newFeatureNames must contain non-empty strings");
        continue;
      }
      if (seenNames.has(name)) errors.push(`duplicate new feature name: ${name}`);
      seenNames.add(name);
    }
  }

  return errors;
}
