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
import {
  buildImplementPrompt, declaredImplementPaths, ImplementScopeError, type ImplementationDraft,
} from "./candidate-implementer.ts";
import { previewPatch } from "./worktree.ts";
import { parseUnifiedDiff, implementEvidence, parseImplementOutput } from "./implement-output.ts";
import { sha256 } from "./candidate-attestation.ts";
import { isStreamingFallbackEligible, type StreamingOutcomeCategory } from "../routing/streaming-implement.ts";
import { TransactionalCheckpointStore } from "../persistence/transactional.ts";
import { runBoundedPool, type ScheduledJob } from "./critique-scheduler.ts";
import {
  createForgeEvidenceVerifier, classifyFinding, defaultFindingTypeForRole, applyIndependentVerification, countClassifications,
  type CitationAudit, type CritiqueFinding, type EvidenceVerifier, type FindingEvidence, type FindingType, type IndependentVerification,
} from "./critique-evidence.ts";
import {
  findingId, groupFindings, detectDisagreements, buildSynthesisSummary, type SynthesisEvidenceSummary,
} from "./findings.ts";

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
  /** PR5 structured fields (optional; orchestrator fills/validates findings and evidence). */
  suggestedVerification?: string[];
  confidence?: number;
  speculative?: boolean;
  findings?: CritiqueFinding[];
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

export interface RoleContextArgs {
  stage: "propose" | "critique" | "synthesize";
  role: OmegaRole;
  goal: string;
  activeProposalCount: number;
  proposal?: OmegaProposal;
  proposals?: OmegaProposal[];
  critiques?: PeerCritique[];
  signal?: AbortSignal;
}

export interface EvolutionRoundsDeps {
  mission: { kind: "repair" | "evolution"; goal: string; baseCommit: string };
  /** Bounded, symbol-aware context (see src/intelligence/context-builder.ts). */
  context: string;
  /** Repository snapshot against which file citations are resolved. Explicit; never process.cwd(). */
  repoRoot: string;
  /** Minimum successful independent critiques required for each proposal (1–4; default 3). */
  minCritiquesPerProposal?: number;
  /** Bounded critique job concurrency (default 4). Proposals stay sequential. */
  critiqueConcurrency?: number;
  /**
   * Per-critique-job timeout in ms (default 300000). Must outlast the
   * provider's own first-byte timeout (240s): a 120s job timer aborted slow
   * but healthy reasoning critiques live (median success 79s, max 109s), and
   * each aborted call still charges its full ~20k-token reservation.
   */
  critiqueTimeoutMs?: number;
  /** Parent abort signal; cancels queued and running critique jobs. */
  signal?: AbortSignal;
  /**
   * Optional per-role context provider (interface only in PR4; the
   * role-specific Forge implementation lands in PR7). When absent every role
   * receives the shared `context` exactly as before.
   */
  contextFor?: (stage: "propose" | "critique", role: OmegaRole, proposal?: OmegaProposal) => Promise<string>;
  /**
   * Role-specific context builder for ALL stages (propose, critique,
   * synthesize). Takes precedence over contextFor and the shared context.
   * Mission wires the Forge-backed builder (src/forge/role-context.ts);
   * progressive expansion uses activeProposalCount.
   */
  roleContext?: (args: RoleContextArgs) => Promise<string>;
  /**
   * Independent citation verifier (Forge evidence ledger). Defaults to Forge's
   * file/range/content-hash verifier over repoRoot when absent.
   */
  evidenceVerifier?: EvidenceVerifier;
  /**
   * Independent verification of classified findings (tests, static analysis,
   * another verifier). The ONLY path by which a finding can become CONFIRMED
   * or CONTRADICTED; the critique model can never promote its own finding.
   */
  independentVerification?: (findings: CritiqueFinding[]) => Promise<IndependentVerification[]>;
  propose: (role: OmegaRole, context: string) => Promise<Omit<OmegaProposal, "id" | "role">>;
  critique: (critic: OmegaRole, proposal: OmegaProposal, context: string, options?: { signal?: AbortSignal }) => Promise<Omit<PeerCritique, "proposalId" | "criticRole">>;
  synthesize: (proposals: OmegaProposal[], critiques: PeerCritique[], context: string, summary?: SynthesisEvidenceSummary) => Promise<SynthesisOutput>;
  /**
   * Implementation stage: converts an accepted variant into a unified diff.
   * When supplied, candidates carry a real patch (dry-run verified against the
   * base commit) instead of a description-only declaration.
   */
  implement?: (prompt: string, variant: SynthesisVariant, options?: { attempt: number; fallback: boolean }) => Promise<ImplementationDraft>;
  /** Base-commit source context for the implementation prompt. */
  hasImplementFallback?: boolean;
  implementContextFor?: (variant: SynthesisVariant, proposals: OmegaProposal[]) => Promise<string>;
  evaluate: (candidate: LabCandidate) => Promise<CandidateEvaluation>;
  maxCandidates?: number;
  /**
   * Directory for durable per-stage checkpoints (transactional, self-hashed,
   * versioned). When set, completed role outcomes, critiques and synthesis are
   * persisted after each unit so a killed run resumes without redoing them.
   */
  checkpointDir?: string;
  /** Optional sink for per-stage events (wired to the run log by callers). */
  onEvent?: (type: string, data: Record<string, unknown>) => void | Promise<void>;
}

/** Durable progress for one implementation attempt (per variant kind). */
export interface ImplementationCheckpoint {
  kind: string;
  changedPaths: string[];
  summary: string;
  patch?: string;
  error?: string;
}

/** Durable progress for one evolution run. Never trusted without validation on resume. */
export interface EvolutionCheckpointState {
  version: 1;
  mission: { kind: string; goal: string; baseCommit: string };
  proposals: OmegaProposal[];
  roleFailures: string[];
  critiques: PeerCritique[];
  synthesis?: SynthesisOutput;
  /** Verified implementation patches per variant kind; reused only with the same synthesis. */
  implementations?: ImplementationCheckpoint[];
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
  const checkpoints = deps.checkpointDir ? new TransactionalCheckpointStore<EvolutionCheckpointState>(deps.checkpointDir) : null;
  const state: EvolutionCheckpointState = {
    version: 1,
    mission: { kind: mission.kind, goal: mission.goal, baseCommit: mission.baseCommit },
    proposals: [],
    roleFailures: [],
    critiques: [],
  };
  const persist = async (step: string) => {
    if (checkpoints) await checkpoints.save(step, state);
  };

  try {
  if (checkpoints) {
    // Transactional store: a corrupt latest checkpoint falls back to the
    // highest-seq versioned file whose embedded hash still verifies.
    const loaded = await checkpoints.load();
    const prior = loaded ? loaded.checkpoint.state : null;
    if (loaded && prior && prior.version === 1 &&
        prior.mission?.kind === state.mission.kind &&
        prior.mission?.goal === state.mission.goal &&
        prior.mission?.baseCommit === state.mission.baseCommit &&
        Array.isArray(prior.proposals) && Array.isArray(prior.critiques) && Array.isArray(prior.roleFailures)) {
      state.proposals = [...prior.proposals];
      state.roleFailures = [...prior.roleFailures];
      state.critiques = [...prior.critiques];
      state.synthesis = prior.synthesis;
      state.implementations = Array.isArray(prior.implementations)
        ? prior.implementations.filter((entry): entry is ImplementationCheckpoint =>
          Boolean(entry) && typeof entry.kind === "string" && Array.isArray(entry.changedPaths))
        : undefined;
      await emit("evolution.resume", {
        source: loaded.checkpoint.step,
        proposals: state.proposals.map((p) => p.id),
        roleFailures: state.roleFailures,
        critiques: state.critiques.map((c) => `${c.proposalId}:${c.criticRole}`),
        hasSynthesis: Boolean(state.synthesis),
        implementations: (state.implementations ?? []).map((entry) => entry.kind),
      });
    } else if (loaded) {
      await emit("evolution.checkpoint_ignored", { reason: "checkpoint does not belong to this mission", step: loaded.checkpoint.step });
    }
  }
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
        // Role-specific context when a builder/provider is supplied; otherwise
        // the shared mission context is used exactly as before. PR7: roleContext
        // (all stages) takes precedence over contextFor (propose/critique only).
        const roleContext = deps.roleContext
          ? await deps.roleContext({ stage: "propose", role, goal: deps.mission.goal, activeProposalCount: OMEGA_ROLES.length, signal: deps.signal })
          : deps.contextFor
            ? await deps.contextFor("propose", role)
            : context;
        const raw = await deps.propose(role, roleContext);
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
  for (const role of OMEGA_ROLES) {
    const id = `proposal-${role}`;
    // A resumed run skips roles whose outcome is already durable.
    if (state.proposals.some((p) => p.id === id) || state.roleFailures.some((f) => f.startsWith(`${role}: `))) continue;
    let proposal: OmegaProposal;
    try {
      proposal = await proposeWithRetry(role);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const fatal = FATAL_ERROR_RE.test(message) || (typeof error === "object" && error !== null && (error as { fatal?: boolean }).fatal === true);
      if (fatal) throw error;
      state.roleFailures.push(`${role}: ${message}`);
      await persist(`proposal-failed-${role}`);
      await emit("evolution.proposal_failed", { role, error: message });
      continue;
    }
    state.proposals.push(proposal);
    await persist(`proposal-${role}`);
    if (proposal.declined) {
      await emit("evolution.proposal_declined", { id: proposal.id, role, reason: proposal.declineReason ?? "no reason given" });
    } else {
      await emit("evolution.proposal", { id: proposal.id, role, changes: proposal.changes.map((c) => c.path) });
    }
  }
  const proposals = state.proposals;
  const roleFailures = state.roleFailures;
  const active = proposals.filter((p) => !p.declined);
  if (active.length < 2) {
    throw new Error(`insufficient proposals to continue: ${active.length}/5 roles produced a change proposal (${roleFailures.join("; ") || "all roles declined or failed"})`);
  }

  // Round 2 — each proposal is critiqued by every other role; citations required.
  // Critique jobs are independent and run through a bounded parallel pool
  // (proposals stay sequential). Results are collected in a map keyed by
  // proposal+critic and the array is rebuilt in deterministic order
  // (active proposals order × OMEGA_ROLES order) after every completion, so a
  // resumed run, duplicate prevention and final ordering never depend on
  // completion timing. Checkpoint writes and audit events are serialized
  // through one chain.
  const critiqueConcurrency = deps.critiqueConcurrency ?? 4;
  if (!Number.isSafeInteger(critiqueConcurrency) || critiqueConcurrency < 1 || critiqueConcurrency > 16) {
    throw new Error("critiqueConcurrency must be an integer in [1, 16]");
  }
  const critiqueTimeoutMs = deps.critiqueTimeoutMs ?? 300_000;
  if (!Number.isSafeInteger(critiqueTimeoutMs) || critiqueTimeoutMs < 10 || critiqueTimeoutMs > 600_000) {
    throw new Error("critiqueTimeoutMs must be an integer in [10, 600000]");
  }
  let critiques = state.critiques;
  const proposalRank = new Map(active.map((p, i) => [p.id, i]));
  const roleRank = new Map(OMEGA_ROLES.map((r, i) => [r, i]));
  const completedCritiques = new Map<string, PeerCritique>();
  for (const existing of critiques) completedCritiques.set(`${existing.proposalId}:${existing.criticRole}`, existing);
  const applyOrderedCritiques = () => {
    const sorted = [...completedCritiques.values()].sort((a, b) => {
      const pr = (proposalRank.get(a.proposalId) ?? 999) - (proposalRank.get(b.proposalId) ?? 999);
      if (pr !== 0) return pr;
      return (roleRank.get(a.criticRole) ?? 999) - (roleRank.get(b.criticRole) ?? 999);
    });
    state.critiques = sorted;
    critiques = sorted;
  };
  applyOrderedCritiques();

  let auditChain: Promise<void> = Promise.resolve();
  let auditFailure: unknown = null;
  const enqueueAudit = (fn: () => Promise<void>): Promise<void> => {
    const step = auditChain.then(async () => {
      if (auditFailure !== null) throw auditFailure;
      await fn();
    });
    auditChain = step.catch((error) => {
      if (auditFailure === null) auditFailure = error;
    });
    return step;
  };

  interface CritiqueJobValue {
    proposalId: string;
    critic: OmegaRole;
    critique: PeerCritique;
    kept: string[];
    dropped: string[];
  }
  const jobs: Array<ScheduledJob<CritiqueJobValue>> = [];
  for (const proposal of active) {
    for (const critic of OMEGA_ROLES) {
      if (critic === proposal.role) continue;
      const key = `${proposal.id}:${critic}`;
      // A resumed run skips critiques already durable in the checkpoint.
      if (completedCritiques.has(key)) continue;
      jobs.push({
        id: key,
        run: async (signal) => {
          const critiqueContext = deps.roleContext
            ? await deps.roleContext({ stage: "critique", role: critic, goal: deps.mission.goal, activeProposalCount: active.length, proposal, signal })
            : deps.contextFor
              ? await deps.contextFor("critique", critic, proposal)
              : context;
          const raw = await deps.critique(critic, proposal, critiqueContext, { signal });
          const critique: PeerCritique = { ...raw, proposalId: proposal.id, criticRole: critic };
          const { kept, dropped } = partitionCitations(critique.citations, repoRoot);
          return { proposalId: proposal.id, critic, critique, kept, dropped };
        },
      });
    }
  }

  if (jobs.length > 0) {
    const isFatal = (error: unknown): boolean => {
      const message = error instanceof Error ? error.message : String(error);
      return FATAL_ERROR_RE.test(message) || (typeof error === "object" && error !== null && (error as { fatal?: boolean }).fatal === true);
    };
    const pool = await runBoundedPool(jobs, {
      concurrency: critiqueConcurrency,
      timeoutMs: critiqueTimeoutMs,
      signal: deps.signal,
      isFatal,
      onOutcome: async (outcome) => {
        if (outcome.status === "ok" && outcome.value) {
          const value = outcome.value;
          await enqueueAudit(async () => {
            completedCritiques.set(`${value.proposalId}:${value.critic}`, value.critique);
            applyOrderedCritiques();
            await persist(`critique-${value.proposalId}-${value.critic}`);
            await emit("evolution.critique", {
              proposalId: value.proposalId,
              critic: value.critic,
              verdict: value.critique.verdict,
              citations: value.kept,
              durationMs: outcome.durationMs,
            });
            if (value.dropped.length) {
              await emit("evolution.citation_dropped", { proposalId: value.proposalId, critic: value.critic, dropped: value.dropped });
            }
          });
          return;
        }
        // Failures are recorded as unavailable, never turned into critiques
        // and never counted toward quorum. Skipped jobs ran no provider call.
        const key = outcome.id;
        const split = key.indexOf(":");
        const proposalId = split > 0 ? key.slice(0, split) : key;
        const critic = (split > 0 ? key.slice(split + 1) : "unknown") as OmegaRole;
        await enqueueAudit(async () => {
          if (outcome.status === "skipped") {
            await emit("evolution.critique_skipped", { proposalId, critic, reason: outcome.error ?? "not scheduled" });
            return;
          }
          await emit("evolution.critique_failed", {
            proposalId,
            critic,
            error: outcome.error ?? outcome.status,
            outcome: outcome.status,
            durationMs: outcome.durationMs,
          });
          if (outcome.status === "timeout") {
            await emit("evolution.critique_timeout", { proposalId, critic, timeoutMs: critiqueTimeoutMs, durationMs: outcome.durationMs });
          }
        });
      },
    });
    await auditChain;
    if (auditFailure !== null) throw auditFailure;
    if (pool.fatalError !== null) {
      await emit("evolution.critique_fatal", { error: pool.fatalError instanceof Error ? pool.fatalError.message : String(pool.fatalError) });
      throw pool.fatalError;
    }
    if (pool.aborted && deps.signal?.aborted) {
      throw new Error("evolution aborted: critique stage cancelled by signal");
    }
  }
  // Quorum drop-and-continue: a proposal that misses critic quorum (or
  // whose critiques fail citation validation) drops out with an audited
  // event instead of aborting the whole cycle; survivors advance.
  const survivingActive: typeof active = [];
  const droppedForQuorum: string[] = [];
  for (const proposal of active) {
    const proposalCritiques = critiques.filter((c) => c.proposalId === proposal.id);
    const invalidCitations = (await Promise.all(proposalCritiques.map((c) => validateCritique(c, repoRoot)))).flat();
    if (proposalCritiques.length < minCritiquesPerProposal || invalidCitations.length > 0) {
      const reason = proposalCritiques.length < minCritiquesPerProposal
        ? `received only ${proposalCritiques.length}/4 successful critiques (minimum ${minCritiquesPerProposal})`
        : invalidCitations.join("; ");
      droppedForQuorum.push(`${proposal.id}: ${reason}`);
      await emit("evolution.proposal_quorum_failed", { proposalId: proposal.id, reason });
      continue;
    }
    survivingActive.push(proposal);
  }
  if (survivingActive.length < 1) {
    throw new Error(`peer review rejected all proposals: ${droppedForQuorum.join("; ")}`);
  }
  const survivingIds = new Set(survivingActive.map((p) => p.id));
  critiques = critiques.filter((c) => survivingIds.has(c.proposalId));

  // PR5 — evidence validation + finding classification. The critique model is
  // advisory: model citations are audited against repository source, stale or
  // invalid citations are excluded from verified evidence and logged, and
  // classification is computed here. CONFIRMED/CONTRADICTED require the
  // independentVerification hook; descriptive fields are advisory.
  const verifier = deps.evidenceVerifier ?? createForgeEvidenceVerifier(repoRoot);
  const staleEvents: Array<{ proposalId: string; critic: OmegaRole; citation: string; status: string; reason?: string }> = [];
  const allFindings: CritiqueFinding[] = [];
  for (const critique of critiques) {
    const rawFindings: Array<{ description: string; source: CritiqueFinding["source"]; type: FindingType; citations: string[]; suggestedVerification?: string[] }> = [];
    const existingFindings = critique.findings ?? [];
    // A restored critique may already contain findings derived from its
    // weaknesses/missing considerations (classification checkpoint). Reusing
    // them keeps resume idempotent instead of re-deriving duplicates.
    const derived = new Set(
      existingFindings
        .filter((finding) => finding.source === "weakness" || finding.source === "missingConsideration")
        .map((finding) => `${finding.source}:${findingId(finding.description)}`),
    );
    for (const finding of existingFindings) {
      rawFindings.push({
        description: finding.description,
        source: finding.source ?? "explicit",
        type: finding.type ?? "other",
        citations: [...finding.citations],
        suggestedVerification: finding.suggestedVerification,
      });
    }
    for (const weakness of critique.weaknesses) {
      if (derived.has(`weakness:${findingId(weakness)}`)) continue;
      rawFindings.push({ description: weakness, source: "weakness", type: defaultFindingTypeForRole(critique.criticRole), citations: [...critique.citations] });
    }
    for (const missing of critique.missingConsiderations) {
      if (derived.has(`missingConsideration:${findingId(missing)}`)) continue;
      rawFindings.push({ description: missing, source: "missingConsideration", type: defaultFindingTypeForRole(critique.criticRole), citations: [...critique.citations] });
    }
    const distinctCitations = [...new Set([...critique.citations, ...rawFindings.flatMap((f) => f.citations)])];
    const audits = await verifier.verify(distinctCitations);
    const auditByCitation = new Map(audits.map((a) => [a.citation, a]));
    const classified: CritiqueFinding[] = rawFindings.map((raw) => {
      const audited = raw.citations.map((c) => auditByCitation.get(c)).filter((a): a is CitationAudit => a !== undefined);
      const evidence: FindingEvidence[] = audited.map((a) => a.evidence);
      return {
        id: findingId(raw.description),
        description: raw.description,
        sourceCritic: critique.criticRole,
        source: raw.source,
        type: raw.type,
        citations: [...raw.citations],
        classification: classifyFinding({ citations: raw.citations, audited }),
        evidence,
        ...(raw.suggestedVerification?.length ? { suggestedVerification: raw.suggestedVerification } : {}),
        proposalId: critique.proposalId,
      };
    });
    critique.findings = classified;
    allFindings.push(...classified);
    // Synthesis sees only citations the evidence verifier confirmed against
    // current source (bare symbols dropped as before; stale/unknown dropped).
    const legacyKept = new Set(partitionCitations(critique.citations, repoRoot).kept);
    const kept: string[] = [];
    for (const citation of critique.citations) {
      const audit = auditByCitation.get(citation);
      if (audit && audit.status === "VERIFIED" && legacyKept.has(citation)) {
        kept.push(citation);
      } else if (audit && audit.status !== "VERIFIED") {
        staleEvents.push({ proposalId: critique.proposalId, critic: critique.criticRole, citation, status: audit.status, reason: audit.evidence.reason });
      }
    }
    critique.citations = kept;
  }
  const citationProblems: string[] = [];
  for (const critique of critiques) {
    for (const problem of validateCritique(critique, repoRoot)) {
      if (!citationProblems.includes(problem)) citationProblems.push(problem);
    }
  }
  if (citationProblems.length) {
    throw new Error(`peer review rejected: ${citationProblems.join("; ")}`);
  }

  // Independent verification is the only path to CONFIRMED / CONTRADICTED.
  let independentApplied = 0;
  let independentConfirmed = 0;
  let independentContradicted = 0;
  if (deps.independentVerification) {
    const results = await deps.independentVerification(allFindings);
    const applied = applyIndependentVerification(allFindings, results);
    independentApplied = applied.applied;
    independentConfirmed = applied.confirmed;
    independentContradicted = applied.contradicted;
  }

  // Dedup, disagreement detection and the explicit synthesis evidence summary.
  const grouped = groupFindings(allFindings);
  const disagreements = detectDisagreements(critiques, grouped.groups);
  const evidenceSummary = buildSynthesisSummary(critiques, grouped.groups, disagreements, grouped.duplicates);
  const classificationCounts = countClassifications(allFindings);
  for (const stale of staleEvents) await emit("evolution.citation_stale", stale);
  for (const group of grouped.groups.filter((g) => g.duplicate)) {
    await emit("evolution.finding_duplicate", { id: group.id, description: group.description.slice(0, 200), critics: group.critics, classification: group.classification });
  }
  for (const d of disagreements.verdict) {
    await emit("evolution.finding_disagreement", { kind: "verdict", proposalId: d.proposalId, verdicts: d.verdicts });
  }
  for (const d of disagreements.findings) {
    await emit("evolution.finding_disagreement", { kind: "classification", groupId: d.groupId, description: d.description.slice(0, 200), positions: d.positions });
  }
  await emit("evolution.findings.summary", {
    critiques: critiques.length,
    findings: allFindings.length,
    groups: grouped.groups.length,
    duplicates: grouped.duplicates,
    classifications: classificationCounts,
    verdictDisagreements: disagreements.verdict.length,
    findingDisagreements: disagreements.findings.length,
    independentVerification: { applied: independentApplied, confirmed: independentConfirmed, contradicted: independentContradicted },
    evidenceVerifierIndex: verifier.index,
  });
  await persist("findings-classification");

  // Round 3 — synthesis; originals preserved verbatim by construction. A
  // completed synthesis is reused on resume when it still matches the
  // active proposals; otherwise it is safely regenerated.
  let synthesis: SynthesisOutput;
  let reused = false;
  const priorSynthesis = state.synthesis;
  if (priorSynthesis !== undefined && JSON.stringify(priorSynthesis.originals) === JSON.stringify(survivingActive)) {
    synthesis = priorSynthesis;
    reused = true;
  } else {
    // PR7: synthesis receives its own repository evidence pack (all active
    // proposals' changed paths, interfaces, callers/tests) when a roleContext
    // builder is wired; otherwise the shared context as before.
    const synthesisContext = deps.roleContext
      ? await deps.roleContext({
        stage: "synthesize", role: "architect", goal: deps.mission.goal, activeProposalCount: survivingActive.length,
        proposals: survivingActive, critiques, signal: deps.signal,
      })
      : context;
    synthesis = await deps.synthesize(survivingActive, critiques, synthesisContext, evidenceSummary);
    if (JSON.stringify(synthesis.originals) !== JSON.stringify(survivingActive)) {
      throw new Error("synthesis must preserve the original proposals verbatim");
    }
  }
  // Provenance: all four distinct strategy variants must be present, and
  // every parent must be a real active proposal.
  const proposalIds = new Set(survivingActive.map((p) => p.id));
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
  }
  if (reused) {
    await emit("evolution.synthesis_reused", { variants: variantKinds });
  } else {
    state.synthesis = synthesis;
    await persist("synthesis");
    for (const variant of synthesis.variants) {
      await emit("evolution.variant", { kind: variant.kind, parents: variant.parentProposalIds });
    }
  }

  // Round 4 — candidates from synthesis compete; measurement decides; gates are absolute.
  const declaredPaths = (variant: SynthesisVariant): string[] => declaredImplementPaths(variant, proposals);
  const candidates: LabCandidate[] = [];
  if (!deps.implement) {
    for (const [i, variant] of synthesis.variants.entries()) {
      candidates.push({
        id: `candidate-${variant.kind}-${i + 1}`,
        description: `${variant.kind}: ${variant.description}`,
        changedPaths: declaredPaths(variant),
      });
    }
  } else {
    // Implementation stage: each variant becomes a real unified diff that is
    // dry-run verified against the base commit before it can be a candidate.
    // Prior implementations are reused only when the synthesis itself was
    // reused on resume (same originals, same base commit).
    const priorImplementations = new Map<string, ImplementationCheckpoint>();
    if (reused) {
      for (const entry of state.implementations ?? []) priorImplementations.set(entry.kind, entry);
    }
    const implementations: ImplementationCheckpoint[] = [];
    for (const [i, variant] of synthesis.variants.entries()) {
      const id = `candidate-${variant.kind}-${i + 1}`;
      const description = `${variant.kind}: ${variant.description}`;
      const cached = priorImplementations.get(variant.kind);
      if (cached && (cached.patch || cached.error)) {
        implementations.push(cached);
        if (cached.patch) candidates.push({ id, description, changedPaths: cached.changedPaths, patch: cached.patch });
        else candidates.push({ id, description, changedPaths: [], implementationError: cached.error ?? "implementation failed" });
        await emit("evolution.implementation_reused", { id, kind: variant.kind, changedPaths: cached.changedPaths });
        continue;
      }
      const variantDeclaredPaths = declaredPaths(variant);
      let implContext: string;
      try {
        implContext = deps.implementContextFor ? await deps.implementContextFor(variant, survivingActive) : context;
      } catch (error) {
        if (!(error instanceof ImplementScopeError)) throw error;
        // Fail closed BEFORE dispatch: the variant's declared files cannot be
        // provided complete within the context budget, so no partial prompt is
        // sent to the model (live cycle 2 declined every variant for exactly
        // this mismatch). The refusal and its reason are recorded.
        const reason = `implement scope refused before dispatch: ${error.message}`;
        candidates.push({ id, description, changedPaths: [], implementationError: reason });
        implementations.push({ kind: variant.kind, changedPaths: [], summary: "", error: reason });
        await emit("evolution.implement_scope_failed", {
          id, kind: variant.kind, declaredPaths: error.declaredPaths, budgetChars: error.budgetChars,
          requiredChars: error.requiredChars, reason: error.message.slice(0, 300),
        });
        await emit("evolution.implement_failed", { id, kind: variant.kind, reason: reason.slice(0, 300) });
        state.implementations = implementations;
        await persist(`implementation-${variant.kind}`);
        continue;
      }
      let patch: string | undefined;
      let changedPaths: string[] = [];
      let summary = "";
      let failure: string | undefined;
      let failureExcerpt: string | undefined;
      let failureCategory: string | undefined;
      let refused = false;
      let noRetry = false;
      let fallbackUsed = false;
      let useFallback = false;
      let lastErrorFallbackEligible = false;
      let promptChars = 0;
      for (let attempt = 1; attempt <= 3 && !patch && !refused && !noRetry; attempt += 1) {
        lastErrorFallbackEligible = false;
        try {
          const prompt = buildImplementPrompt({
            mission,
            variant,
            proposals: survivingActive,
            sourceContext: implContext,
            repair: attempt > 1 ? failure : undefined,
            repairExcerpt: attempt > 1 ? failureExcerpt : undefined,
          });
          promptChars = prompt.length;
          const draft = await deps.implement(prompt, variant, { attempt, fallback: useFallback });
          if (!draft.patch.trim()) {
            // Explicit model refusal with a stated reason: retrying the same
            // complete sources would just bill another call.
            refused = true;
            failure = `model declined to implement: ${draft.summary.trim() || "no reason given"}`;
            failureCategory = "refusal";
          } else {
            const scopeCheck = parseImplementOutput("SUMMARY: " + (draft.summary || "candidate") + "\n" + draft.patch, { declaredPaths: variantDeclaredPaths });
            // Canonical normalized patch end-to-end: hunk recount in
            // parseImplementOutput must reach preview/candidate, not be
            // discarded for the raw draft (external analysis 2026-12-24).
            const canonicalPatch = scopeCheck.category === "VALID" ? scopeCheck.patch : draft.patch;
            const diffCheck = parseUnifiedDiff(canonicalPatch);
            await emit("evolution.implement_evidence", { id, kind: variant.kind, attempt,
              ...implementEvidence({ original: draft.patch, parsed: scopeCheck, repairAttempted: attempt > 1 }) });
            const preview = diffCheck.diagnostics.length || scopeCheck.category === "OUT_OF_SCOPE"
              ? { ok: false as const, reason: (diffCheck.diagnostics.concat(scopeCheck.diagnostics).join("; ") || "malformed diff"), changedPaths: [] as string[] }
              : await previewPatch({ repo: repoRoot, baseCommit: mission.baseCommit, patch: canonicalPatch });
            if (preview.ok) {
              const undeclaredPaths = preview.changedPaths.filter((path) => !variantDeclaredPaths.includes(path));
              if (undeclaredPaths.length > 0) {
                // Declared-paths rule, enforced independently of the model:
                // a diff editing a path the variant did not declare is
                // rejected outright, never accepted as an out-of-scope edit.
                failure = `rejected out-of-scope edit: patch edits undeclared path(s) ${undeclaredPaths.join(", ")} `
                  + `(declared: ${variantDeclaredPaths.join(", ") || "none"})`;
                failureCategory = "out_of_scope";
                failureExcerpt = draft.patch;
                noRetry = true;
              } else {
                patch = canonicalPatch;
                changedPaths = preview.changedPaths;
                summary = draft.summary;
                failureCategory = undefined;
              }
            } else if (scopeCheck.category === "OUT_OF_SCOPE") {
              failure = "rejected out-of-scope edit: " + scopeCheck.diagnostics.join("; ");
              failureCategory = "out_of_scope";
              failureExcerpt = draft.patch;
              noRetry = true;
            } else {
              failure = `patch does not apply: ${preview.reason}`;
              failureCategory = "invalid_patch";
              // The model's own diff is the offending output: show it back so
              // the repair can fix the exact context anchor.
              failureExcerpt = draft.patch;
            }
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const fatal = FATAL_ERROR_RE.test(message) || (typeof error === "object" && error !== null && (error as { fatal?: boolean }).fatal === true);
          if (fatal) {
            await emit("evolution.implement_attempt", {
              id, kind: variant.kind, attempt, ok: false, promptChars, contextChars: implContext.length,
              error: message.slice(0, 300), errorCategory: "broker_hard_stop", retryable: false,
            });
            throw error instanceof Error ? error : new Error(message);
          }
          failure = message;
          // Brokered implement calls attach the raw model output as
          // `excerpt`; carry it into the single repair prompt.
          const excerpt = typeof error === "object" && error !== null ? (error as { excerpt?: unknown }).excerpt : undefined;
          failureExcerpt = typeof excerpt === "string" && excerpt.trim() ? excerpt : undefined;
          const category = typeof error === "object" && error !== null ? (error as { category?: unknown }).category : undefined;
          failureCategory = typeof category === "string" && category
            ? category
            : /aborted due to timeout|timed?\s?out|idle limit|stream stalled|no first byte/i.test(message)
              ? "timeout"
              : "implementation_error";
          const retryable = typeof error === "object" && error !== null ? (error as { retryable?: unknown }).retryable : undefined;
          // Brokered implement failures carry their own fallback verdict
          // (EMPTY_IMPLEMENTATION / truncated set fallbackEligible=true in
          // brokered-evolution). Honour it: the category string alone is not
          // a streaming outcome, so checking only the streaming set left
          // empty implementations retrying the same reasoning lane that had
          // just burned its whole cap (live 2026-12-24, standalone variant
          // failed twice empty on ns-reason-a, fallback never engaged).
          lastErrorFallbackEligible =
            typeof error === "object" && error !== null &&
            (error as { fallbackEligible?: unknown }).fallbackEligible === true;
          // Terminal streaming outcomes earn exactly one fallback attempt
          // on a different model (same pool, broker-metered):
          // provider_error, idle/connect/TTFT timeouts, truncated, and
          // output_cap, plus the legacy injected-transport "timeout".
          // partial_disconnect (upstream state unknown) and cancelled
          // (caller asked to stop) are never silently restarted, and
          // content failures (invalid JSON/schema/patch) keep the repair
          // attempt on the same lane instead. Bounded: at most 3 dispatches.
          const fallbackEligible =
            lastErrorFallbackEligible ||
            failureCategory === "timeout" ||
            isStreamingFallbackEligible(failureCategory as StreamingOutcomeCategory);
          if (fallbackEligible && !fallbackUsed) {
            fallbackUsed = true;
            useFallback = true;
          } else if (retryable === false || fallbackEligible || attempt >= 2) {
            noRetry = true;
          }
        }
        await emit("evolution.implement_attempt", {
          id, kind: variant.kind, attempt, ok: Boolean(patch), promptChars, contextChars: implContext.length,
          fallback: useFallback && attempt > 1,
          ...(patch ? {} : {
            error: (failure ?? "no patch").slice(0, 300),
            excerptChars: failureExcerpt?.length ?? 0,
            ...(failureCategory ? { errorCategory: failureCategory } : {}),
            ...(noRetry ? { retryable: false } : {}),
          }),
        });
        // Content-accuracy failures (patch context mismatch) repair on the
        // fallback model: same-lane repair repeated the exact context error
        // live 2026-12-24, fallback model produced the applicable patch.
        if (attempt === 1 && failureCategory === "invalid_patch" && !fallbackUsed && deps.hasImplementFallback) {
          fallbackUsed = true;
          useFallback = true;
        }
        if (
          attempt >= 2 &&
          !lastErrorFallbackEligible &&
          failureCategory !== "timeout" &&
          !isStreamingFallbackEligible(failureCategory as StreamingOutcomeCategory)
        ) noRetry = true;
        if (attempt >= 3) noRetry = true;
      }
      if (patch) {
        candidates.push({ id, description, changedPaths, patch });
        implementations.push({ kind: variant.kind, changedPaths, summary, patch });
        await emit("evolution.implemented", { id, kind: variant.kind, changedPaths, diffSha256: sha256(patch), summary: summary.slice(0, 200) });
      } else {
        const reason = failure ?? "no applicable patch produced";
        candidates.push({ id, description, changedPaths: [], implementationError: reason });
        implementations.push({ kind: variant.kind, changedPaths: [], summary: "", error: reason });
        await emit("evolution.implement_failed", { id, kind: variant.kind, reason: reason.slice(0, 300) });
      }
      state.implementations = implementations;
      await persist(`implementation-${variant.kind}`);
    }
    state.implementations = implementations;
  }
  const tournament = await runTournament({
    mission,
    candidates,
    maxCandidates: deps.maxCandidates ?? candidates.length,
    evaluate: deps.evaluate,
  });

  await emit("evolution.tournament", { status: tournament.status, winner: tournament.winnerId, decisions: tournament.candidates.map((c) => `${c.candidate.id}:${c.decision}`) });
  return { proposals, activeProposals: survivingActive, critiques, synthesis, tournament };
  } catch (error) {
    await emit("evolution.failed", { error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}
