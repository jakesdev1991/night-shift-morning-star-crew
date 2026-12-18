import type { Candidate, Feature } from "./protocol.ts";

export interface FeatureInput {
  name: string;
  originCandidateId: string;
  originGeneration: number;
  diffRef?: string;
  parentFeatureIds?: string[];
  verification?: Feature["verification"];
  rationale?: string;
}

const GIT_SHA = /^[0-9a-f]{7,64}$/i;

interface SerializedRegistry {
  version: 1;
  nextId: number;
  features: Feature[];
}

/**
 * Append-only registry of features and their ancestry. Feature ids are
 * assigned by the registry so checkpoints can be restored deterministically.
 */
export class FeatureRegistry {
  private features = new Map<string, Feature>();
  private nextId = 1;

  register(input: FeatureInput): Feature {
    const verification = input.verification ?? "unverified";
    if (verification !== "verified" && verification !== "unverified" && verification !== "rejected") {
      throw new Error(`invalid feature verification: ${String(verification)}`);
    }
    const diffRef = input.diffRef ?? "";
    validateDiffRef(diffRef, verification);

    const feature: Feature = {
      id: `feat-${this.nextId}`,
      name: input.name,
      originCandidateId: input.originCandidateId,
      originGeneration: input.originGeneration,
      diffRef,
      parentFeatureIds: [...(input.parentFeatureIds ?? [])],
      verification,
    };
    if (input.rationale !== undefined) feature.rationale = input.rationale;

    this.nextId += 1;
    this.features.set(feature.id, feature);
    return feature;
  }

  recordDiff(featureId: string, diffRef: string): Feature {
    const feature = this.features.get(featureId);
    if (!feature) throw new Error(`unknown feature: ${featureId}`);
    validateDiffRef(diffRef, feature.verification);
    feature.diffRef = diffRef;
    return feature;
  }

  get(id: string): Feature | undefined {
    return this.features.get(id);
  }

  parentsOf(id: string): Feature[] {
    const feature = this.features.get(id);
    if (!feature) return [];
    return feature.parentFeatureIds
      .map((parentId) => this.features.get(parentId))
      .filter((parent): parent is Feature => parent !== undefined);
  }

  childrenOf(id: string): Feature[] {
    return [...this.features.values()].filter((feature) => feature.parentFeatureIds.includes(id));
  }

  /**
   * Return the full ancestor chain, root first, excluding the feature itself.
   * A seen set makes traversal safe even if a malformed graph contains a cycle.
   */
  lineageOf(featureId: string): Feature[] {
    const chain: Feature[] = [];
    const seen = new Set<string>();

    const visit = (id: string): void => {
      if (seen.has(id)) return;
      seen.add(id);
      const feature = this.features.get(id);
      if (!feature) return;
      for (const parentId of feature.parentFeatureIds) visit(parentId);
      chain.push(feature);
    };

    const feature = this.features.get(featureId);
    if (!feature) return chain;
    for (const parentId of feature.parentFeatureIds) visit(parentId);
    return chain;
  }

  /** Features from a candidate that have verified diffs and may be reused. */
  reuseOnlyVerified(candidate: Candidate): Feature[] {
    return candidate.featureIds
      .map((featureId) => this.features.get(featureId))
      .filter((feature): feature is Feature => feature !== undefined && feature.verification === "verified");
  }

  serialize(): string {
    const payload: SerializedRegistry = {
      version: 1,
      nextId: this.nextId,
      features: [...this.features.values()],
    };
    return JSON.stringify(payload);
  }

  static restore(json: string | unknown): FeatureRegistry {
    const registry = new FeatureRegistry();
    registry.restore(json);
    return registry;
  }

  /** Restore in place and return this registry for chaining. */
  restore(json: string | unknown): this {
    const parsed: unknown = typeof json === "string" ? JSON.parse(json) : json;
    const { features, nextId } = parsePayload(parsed);
    const restored = new Map<string, Feature>();

    for (const raw of features) {
      const feature = normalizeFeature(raw);
      if (restored.has(feature.id)) throw new Error(`duplicate feature id: ${feature.id}`);
      restored.set(feature.id, feature);
    }

    detectCycles(restored);

    for (const feature of restored.values()) {
      validateDiffRef(feature.diffRef, feature.verification);
    }

    const inferredNextId =
      [...restored.keys()].reduce((highest, id) => {
        const match = /^feat-(\d+)$/.exec(id);
        return match ? Math.max(highest, Number(match[1]) + 1) : highest;
      }, 1);
    const requestedNextId = typeof nextId === "number" && Number.isFinite(nextId) ? Math.floor(nextId) : 1;

    this.features.clear();
    for (const [id, feature] of restored) this.features.set(id, feature);
    this.nextId = Math.max(1, inferredNextId, requestedNextId);
    return this;
  }
}

function validateDiffRef(diffRef: string, verification: Feature["verification"]): void {
  if (diffRef.length === 0) {
    if (verification === "verified") {
      throw new Error("verified features require a git-sha-like diffRef (7-64 hex characters)");
    }
    return;
  }
  if (!GIT_SHA.test(diffRef)) {
    throw new Error(`diffRef must be a git-sha-like reference (7-64 hex characters): ${diffRef}`);
  }
}

function parsePayload(parsed: unknown): { features: unknown[]; nextId?: number } {
  if (Array.isArray(parsed)) return { features: parsed };
  if (parsed && typeof parsed === "object") {
    const record = parsed as { features?: unknown; nextId?: unknown; counter?: unknown };
    if (Array.isArray(record.features)) {
      const nextId =
        typeof record.nextId === "number"
          ? record.nextId
          : typeof record.counter === "number"
            ? record.counter + 1
            : undefined;
      return { features: record.features, nextId };
    }
  }
  throw new Error("invalid serialized feature registry: expected a feature array or { features: [] }");
}

function normalizeFeature(raw: unknown): Feature {
  if (!raw || typeof raw !== "object") throw new Error("invalid feature in serialized registry");
  const record = raw as Record<string, unknown>;
  const id = record.id;
  if (typeof id !== "string" || id.length === 0) throw new Error("feature id must be a non-empty string");

  const verification =
    record.verification === "verified" || record.verification === "rejected" ? record.verification : "unverified";
  const parentFeatureIds = Array.isArray(record.parentFeatureIds)
    ? record.parentFeatureIds.filter((parentId): parentId is string => typeof parentId === "string")
    : [];

  const feature: Feature = {
    id,
    name: typeof record.name === "string" ? record.name : id,
    originCandidateId: typeof record.originCandidateId === "string" ? record.originCandidateId : "",
    originGeneration: typeof record.originGeneration === "number" ? record.originGeneration : 0,
    diffRef: typeof record.diffRef === "string" ? record.diffRef : "",
    parentFeatureIds,
    verification,
  };
  if (typeof record.rationale === "string") feature.rationale = record.rationale;
  return feature;
}

function detectCycles(features: Map<string, Feature>): void {
  const visiting = new Set<string>();
  const visited = new Set<string>();

  const visit = (id: string): void => {
    if (visited.has(id)) return;
    if (visiting.has(id)) throw new Error(`feature lineage cycle detected at ${id}`);
    const feature = features.get(id);
    if (!feature) return;
    visiting.add(id);
    for (const parentId of feature.parentFeatureIds) visit(parentId);
    visiting.delete(id);
    visited.add(id);
  };

  for (const id of features.keys()) visit(id);
}
