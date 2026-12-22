/**
 * Multi-round Omega evolution: independent role proposals, adversarial peer
 * review with mandatory citations, synthesis that preserves originals, and a
 * measurement-decided tournament. The model never decides the winner; the
 * gates and independent evaluation do. Decider probabilities are advisory and
 * never override a failed gate.
 */
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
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
  /** True when the role explicitly declined to propose (nothing worth changing). */
  declined?: boolean;
  declineReason?: string;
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
  /** Repository snapshot against which file citations are resolved. Explicit; never process.cwd(). */
  repoRoot: string;
  /** Minimum successful independent critiques required for each proposal (1–4; default 3). */
  minCritiquesPerProposal?: number;
  propose: (role: OmegaRole, context: string) => Promise<Omit<OmegaProposal, "id" | "role">>;
  critique: (critic: OmegaRole, proposal: OmegaProposal, context: string) => Promise<Omit<PeerCritique, "proposalId" | "criticRole">>;
  synthesize: (proposals: OmegaProposal[], critiques: PeerCritique[], context: string) => Promise<SynthesisOutput>;
  evaluate: (candidate: LabCandidate) => Promise<CandidateEvaluation>;
  maxCandidates?: number;
  /** Optional sink for per-stage events (wired to the run log by callers). */
  onEvent?: (type: string, data: Record<string, unknown>) => void | Promise<void>;
}

export interface EvolutionRoundsResult {
  /** All role outcomes, including declines. */
  proposals: OmegaProposal[];
  /** Non-declined proposals used for critiques, synthesis and tournament. */
  activeProposals: OmegaProposal[];
  critiques: PeerCritique[];
  synthesis: SynthesisOutput;
  tournament: LabResult;
}

const CITATION_RE = /^(.+?\.(?:ts|tsx|js|md|json|yml|yaml))(?:#L(\d+)(?:-L?(\d+))?)?$/i;

/** Verify a repository-relative file citation against the checked-out source snapshot. */
function isVerifiableCitation(citation: string, repoRoot: string): boolean {
  const match = CITATION_RE.exec(citation.trim());
  if (!match) return false;
  const [, filePath, startRaw, endRaw] = match;
  if (isAbsolute(filePath) || filePath.split(/[\\/]/).includes("..")) return false;
  try {
    const root = realpathSync(repoRoot);
    const candidate = resolve(root, filePath);
    const lexicalRelative = relative(root, candidate);
    if (!lexicalRelative || lexicalRelative === ".." || lexicalRelative.startsWith(`..${sep}`) || isAbsolute(lexicalRelative)) return false;
    const target = realpathSync(candidate);
    const actualRelative = relative(root, target);
    if (actualRelative === ".." || actualRelative.startsWith(`..${sep}`) || isAbsolute(actualRelative)) return false;
    if (!statSync(target).isFile()) return false;
    if (startRaw !== undefined) {
      const lines = readFileSync(target, "utf8").split(/\r?\n/).length;
      const start = Number(startRaw);
      const end = Number(endRaw ?? startRaw);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start || end > lines) return false;
    }
    return true;
  } catch {
    return false;
  }
}
/** Broker hard-stops and kill-switch rejections must not be retried. */
const FATAL_ERROR_RE = /hard stop|budget|reservation|kill switch|preflight/i;

/**
 * A critique's claims must be backed by at least one verifiable file/test
 * citation. Extra bare-symbol citations (the peer-review brief historically
 * allowed "file, symbol, or test name") are dropped and logged, not fatal:
 * live 2026-12-22, two critiques carrying 3-10 valid file citations plus
 * bare symbols rejected the whole mission after 20/20 critiques completed.
 * A critique with claims but zero verifiable citations is still rejected.
 */
function partitionCitations(citations: string[], repoRoot: string): { kept: string[]; dropped: string[] } {
  const kept: string[] = [];
  const dropped: string[] = [];
  for (const citation of citations) {
    (isVerifiableCitation(citation, repoRoot) ? kept : dropped).push(citation);
  }
  return { kept, dropped };
}

function validateCritique(c: PeerCritique, repoRoot: string): string[] {
  const problems: string[] = [];
  const claims = c.weaknesses.length + c.missingConsiderations.length;
  const { kept } = partitionCitations(c.citations, repoRoot);
  if (claims > 0 && kept.length === 0) {
    problems.push(
      `critique of ${c.proposalId} by ${c.criticRole} makes claims without citations` +
        (c.citations.length ? ` (no verifiable file/test citation; got: ${c.citations.join(", ")})` : ""),
    );
  }
  return problems;
}

/** Run independent proposals → peer critique → synthesis → gated tournament. */
export async function runOmegaEvolution(deps: EvolutionRoundsDeps): Promise<EvolutionRoundsResult> {
  const { mission, context, onEvent } = deps;
  if (!mission.goal.trim() || !mission.baseCommit.trim()) {
    throw new Error("mission requires a goal and base commit");
  }
  if (typeof onEvent !== "function") {
    throw new Error("mandatory audit event sink is required; refusing unaudited evolution");
  }
  const repoRoot = deps.repoRoot;
  if (typeof repoRoot !== "string" || !repoRoot.trim()) {
    throw new Error("repoRoot is required: citations are verified against an explicit repository root");
  }
  const emit = async (type: string, data: Record<string, unknown>) => {
    // The run log is mandatory audit evidence, not best-effort telemetry.
    // If the sink fails, stop before the mission can claim success. Sink
    // failures are marked fatal so retry logic never swallows them.
    try {
      await onEvent(type, data);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const wrapped = new Error(`audit sink failed: ${message}`) as Error & { fatal?: boolean };
      wrapped.fatal = true;
      throw wrapped;
    }
  };
  const minCritiquesPerProposal = deps.minCritiquesPerProposal ?? 3;
  if (!Number.isSafeInteger(minCritiquesPerProposal) || minCritiquesPerProposal < 1 || minCritiquesPerProposal > OMEGA_ROLES.length - 1) {
    throw new Error("minCritiquesPerProposal must be an integer in [1, 4]");
  }

  try {
  // Round 1 — independent proposals, one per role, SEQUENTIALLY. Five
  // parallel long-reasoning calls stall the provider (first-byte timeouts
  // on every role, proven live 2026-12-22) and the retries then decline;
  // one role at a time answers cleanly. A role that fails validation is
  // retried once; a role that fails twice is recorded and excluded. A
  // fatal broker error stops the round without starting remaining roles.
  const proposeWithRetry = async (role: (typeof OMEGA_ROLES)[number]): Promise<OmegaProposal> => {
    let lastError: unknown;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const raw = await deps.propose(role, context);
        const proposal = { ...raw, id: `proposal-${role}`, role };
        if (!proposal.declined) {
          // A proposal makes technical claims about repository files; at
          // least one evidence reference must resolve to a real file in the
          // snapshot. Bare-symbol refs are dropped and logged, never kept.
          const { kept, dropped } = partitionCitations(proposal.evidenceRefs, repoRoot);
          if (kept.length === 0) {
            throw new Error(
              `proposal ${proposal.id} makes technical claims without verifiable evidence refs` +
                (proposal.evidenceRefs.length ? ` (none resolve to repository file paths; got: ${proposal.evidenceRefs.join(", ")})` : " (no evidenceRefs)"),
            );
          }
          if (dropped.length) await emit("evolution.evidence_dropped", { id: proposal.id, role, dropped });
          proposal.evidenceRefs = kept;
        }
        if (attempt > 1) await emit("evolution.proposal_retry_succeeded", { role, attempt });
        return proposal;
      } catch (error) {
        lastError = error;
        const message = error instanceof Error ? error.message : String(error);
        const fatal = FATAL_ERROR_RE.test(message) || (typeof error === "object" && error !== null && (error as { fatal?: boolean }).fatal === true);
        if (fatal) {
          await emit("evolution.proposal_fatal", { role, error: message });
          throw error instanceof Error ? error : new Error(message);
        }
        await emit("evolution.proposal_retry", { role, attempt, error: message });
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  };
  const settled: Array<PromiseSettledResult<OmegaProposal>> = [];
  for (const role of OMEGA_ROLES) {
    try {
      settled.push({ status: "fulfilled", value: await proposeWithRetry(role) });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const fatal = FATAL_ERROR_RE.test(message) || (typeof error === "object" && error !== null && (error as { fatal?: boolean }).fatal === true);
      if (fatal) throw error;
      settled.push({ status: "rejected", reason: error });
    }
  }
  const proposals: OmegaProposal[] = [];
  const roleFailures: string[] = [];
  for (const [index, outcome] of settled.entries()) {
    const role = OMEGA_ROLES[index];
    if (outcome.status === "fulfilled") {
      proposals.push(outcome.value);
      await emit("evolution.proposal", { id: outcome.value.id, role, changes: outcome.value.changes.map((c) => c.path) });
    } else {
      const message = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
      roleFailures.push(`${role}: ${message}`);
      await emit("evolution.proposal_failed", { role, error: message });
    }
  }
  const active = proposals.filter((p) => !p.declined);
  for (const p of proposals.filter((p) => p.declined)) {
    await emit("evolution.proposal_declined", { id: p.id, role: p.role, reason: p.declineReason ?? "no reason given" });
  }
  if (active.length < 2) {
    throw new Error(`insufficient proposals to continue: ${active.length}/5 roles produced a change proposal (${roleFailures.join("; ") || "all roles declined or failed"})`);
  }

  // Round 2 — each proposal is critiqued by every other role; citations required.
  const critiques: PeerCritique[] = [];
  // Critiques tolerate individual failure: a lost critic degrades review
  // coverage, not the whole mission. Failures are logged, never silent.
  for (const proposal of active) {
    for (const critic of OMEGA_ROLES) {
      if (critic === proposal.role) continue;
      try {
        const raw = await deps.critique(critic, proposal, context);
        const critique: PeerCritique = { ...raw, proposalId: proposal.id, criticRole: critic };
        const { kept, dropped } = partitionCitations(critique.citations, repoRoot);
        critiques.push(critique);
        await emit("evolution.critique", { proposalId: proposal.id, critic, verdict: raw.verdict, citations: kept });
        if (dropped.length) {
          await emit("evolution.citation_dropped", { proposalId: proposal.id, critic, dropped });
        }
      } catch (error) {
        await emit("evolution.critique_failed", { proposalId: proposal.id, critic, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  const coverageProblems = active.flatMap((proposal) => {
    const count = critiques.filter((critique) => critique.proposalId === proposal.id).length;
    return count < minCritiquesPerProposal
      ? [`proposal ${proposal.id} received only ${count}/4 successful critiques; minimum is ${minCritiquesPerProposal}`]
      : [];
  });
  const citationProblems = (await Promise.all(critiques.map((critique) => validateCritique(critique, repoRoot)))).flat();
  const peerReviewProblems = [...coverageProblems, ...citationProblems];
  if (peerReviewProblems.length) {
    throw new Error(`peer review rejected: ${peerReviewProblems.join("; ")}`);
  }
  // Validation passed on the originals; synthesis sees only repository-backed citations.
  for (const critique of critiques) critique.citations = partitionCitations(critique.citations, repoRoot).kept;

  // Round 3 — synthesis; originals preserved verbatim by construction.
  const synthesis = await deps.synthesize(active, critiques, context);
  // Provenance: originals must round-trip unchanged, all four distinct
  // strategy variants must be present, and every parent must be real.
  if (JSON.stringify(synthesis.originals) !== JSON.stringify(active)) {
    throw new Error("synthesis must preserve the original proposals verbatim");
  }
  const proposalIds = new Set(active.map((p) => p.id));
  const requiredVariantKinds = ["standalone", "synthesized", "minimal-risk", "high-impact"];
  const variantKinds = synthesis.variants.map((variant) => variant.kind);
  if (variantKinds.length !== requiredVariantKinds.length ||
      new Set(variantKinds).size !== requiredVariantKinds.length ||
      requiredVariantKinds.some((kind) => !variantKinds.includes(kind as SynthesisVariant["kind"]))) {
    throw new Error("synthesis must return exactly one of each required variant: standalone, synthesized, minimal-risk, high-impact");
  }
  for (const variant of synthesis.variants) {
    if (!variant.rationale.trim()) throw new Error(`synthesis variant ${variant.kind} missing rationale`);
    if (variant.parentProposalIds.length === 0) throw new Error(`synthesis variant ${variant.kind} has no parent proposals`);
    for (const parent of variant.parentProposalIds) {
      if (!proposalIds.has(parent)) throw new Error(`synthesis variant ${variant.kind} references unknown proposal ${parent}`);
    }
    await emit("evolution.variant", { kind: variant.kind, parents: variant.parentProposalIds });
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

  await emit("evolution.tournament", { status: tournament.status, winner: tournament.winnerId, decisions: tournament.candidates.map((c) => `${c.candidate.id}:${c.decision}`) });
  return { proposals, activeProposals: active, critiques, synthesis, tournament };
  } catch (error) {
    await emit("evolution.failed", { error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}
