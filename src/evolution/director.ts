import type {
  Candidate,
  EvolutionConfig,
  EvolutionDecision,
  ExchangeProposal,
  GateResult,
  RoundResult,
  RubricScores,
  SynthesisPlan,
} from "./protocol.ts";
import type { FeatureRegistry } from "./lineage.ts";
import { hardGate, rankCandidates, weightedScore } from "./scoring.ts";
import { evaluateTermination } from "./stagnation.ts";
import { enforceDiversityFloor } from "./diversity.ts";
import { Population, selectWinner } from "./population.ts";
import { generateProposals } from "./exchange.ts";
import { buildSynthesisPlan } from "./synthesis.ts";
import type { RoundBudget } from "./budget.ts";
import { restoreState, serializeState } from "./state.ts";
import type { EvolutionHistoryEntry, EvolutionState } from "./state.ts";

export interface CepDirectorDeps {
  config: EvolutionConfig;
  registry: FeatureRegistry;
  evaluate: (candidate: Candidate) => Promise<{ gates: GateResult[]; scores: RubricScores }>;
  materialize: (plan: SynthesisPlan) => Promise<{ candidateId: string; featureIds: string[] }>;
  challengerFactory?: (generation: number) => Promise<Candidate>;
  rng?: () => number;
  budget?: RoundBudget;
  now?: () => string;
  /** Optional deterministic run identifier for checkpoints. */
  runId?: string;
}

export interface EvolutionResult {
  decision: EvolutionDecision;
  winner: Candidate | null;
  blocked: boolean;
  rounds: RoundResult[];
  state: EvolutionState;
}

export class CepDirector {
  private readonly deps: CepDirectorDeps;
  private readonly population = new Population();
  private readonly runId: string;
  private readonly now: () => string;
  private readonly rng: () => number;
  private generation = 0;
  private history: EvolutionHistoryEntry[] = [];
  private breakthroughUsed = false;
  private eliminatedCount = 0;
  private rounds: RoundResult[] = [];

  constructor(deps: CepDirectorDeps) {
    this.deps = deps;
    this.runId = deps.runId && deps.runId.length > 0 ? deps.runId : `run-${deps.config.rubricHash.slice(0, 12)}`;
    this.now = deps.now ?? (() => new Date().toISOString());
    this.rng = deps.rng ?? (() => Math.random());
  }

  /** Validate and add the initial population. Features must already be registered. */
  addGenesisCandidates(candidates: Candidate[]): void {
    if (!Array.isArray(candidates) || candidates.length < 2) {
      throw new Error("genesis requires at least 2 candidates");
    }
    const seen = new Set<string>();
    for (const candidate of candidates) {
      if (!candidate || typeof candidate.id !== "string" || candidate.id.length === 0) {
        throw new Error("genesis candidate id must be a non-empty string");
      }
      if (seen.has(candidate.id) || this.population.get(candidate.id)) {
        throw new Error(`duplicate candidate id: ${candidate.id}`);
      }
      if (candidate.status !== "active") {
        throw new Error(`genesis candidate ${candidate.id} must be active`);
      }
      if (!Array.isArray(candidate.featureIds) || candidate.featureIds.some((id) => typeof id !== "string")) {
        throw new Error(`genesis candidate ${candidate.id} has invalid featureIds`);
      }
      for (const featureId of candidate.featureIds) {
        if (!this.deps.registry.get(featureId)) {
          throw new Error(`unknown feature: ${featureId} on genesis candidate ${candidate.id}`);
        }
      }
      seen.add(candidate.id);
    }
    for (const candidate of candidates) this.population.add(candidate);
  }

  /** Snapshot the current run state through the state serializer for checkpoint round-trips. */
  checkpoint(): EvolutionState {
    const snapshot: EvolutionState = {
      runId: this.runId,
      generation: this.generation,
      candidates: this.population.all(),
      history: this.history.map((entry) => ({ ...entry })),
      breakthroughUsed: this.breakthroughUsed,
      eliminatedCount: this.eliminatedCount,
    };
    return restoreState(serializeState(snapshot));
  }

  async run(maxRoundsOverride?: number): Promise<EvolutionResult> {
    const maxRounds = maxRoundsOverride ?? this.deps.config.maxRounds;
    if (!Number.isSafeInteger(maxRounds) || maxRounds < 0) {
      throw new Error("maxRounds must be a non-negative integer");
    }
    const config: EvolutionConfig = { ...this.deps.config, maxRounds };
    this.rounds = [];

    let round = 0;
    while (round < maxRounds) {
      if (this.deps.budget?.exhausted()) {
        return this.blockedResult("budget exhausted");
      }
      round += 1;

      // (a) Evaluate all active candidates sequentially in deterministic (sorted id) order.
      const activeBefore = this.population.active();
      const evaluated = new Map<string, { gates: GateResult[]; scores: RubricScores }>();
      for (const candidate of activeBefore) {
        const result = await this.deps.evaluate(candidate);
        evaluated.set(candidate.id, { gates: result.gates, scores: result.scores });
      }

      const rankInput = new Map<string, { gates: GateResult[]; scores: RubricScores }>();
      for (const candidate of activeBefore) {
        rankInput.set(candidate.id, evaluated.get(candidate.id) as { gates: GateResult[]; scores: RubricScores });
      }
      const ranked = rankCandidates(rankInput, config.weights);

      const gatesRecord: Record<string, GateResult[]> = {};
      const scoresRecord: Record<string, RubricScores> = {};
      const passRecord: Record<string, boolean> = {};
      const weightedRecord: Record<string, number> = {};
      for (const candidate of activeBefore) {
        const entry = evaluated.get(candidate.id) as { gates: GateResult[]; scores: RubricScores };
        gatesRecord[candidate.id] = entry.gates;
        scoresRecord[candidate.id] = entry.scores;
        passRecord[candidate.id] = hardGate(entry.gates).pass;
        weightedRecord[candidate.id] = weightedScore(entry.scores, config.weights);
      }

      this.rounds.push({
        round,
        candidateIds: activeBefore.map((candidate) => candidate.id),
        gates: gatesRecord,
        scores: scoresRecord,
        hardGatePass: passRecord,
        weightedScore: weightedRecord,
        lineageSize: this.computeLineageSize(activeBefore),
      });

      // (b) Eliminate hard-gate-failing bottom candidates while floor constraints hold.
      const worstFirst = [...ranked].reverse();
      for (const entry of worstFirst) {
        if (entry.hardGatePass) continue;
        const current = this.population.get(entry.id);
        if (!current || current.status !== "active" || current.isChallenger === true) continue;
        const activeNow = this.population.active();
        if (activeNow.length <= config.diversityFloor) continue;
        const remaining = activeNow.filter((candidate) => candidate.id !== entry.id);
        if (!enforceDiversityFloor(remaining, { floor: config.diversityFloor }).ok) continue;

        const failures = hardGate(evaluated.get(entry.id)?.gates ?? []).failures;
        this.population.eliminate(
          entry.id,
          `hard gate failed at round ${round}: ${failures.join(", ") || "unknown"}`,
        );
        this.eliminatedCount += 1;
      }

      // (c) Record history from the surviving active pool.
      const activeNow = this.population.active();
      const passersNow = activeNow.filter(
        (candidate) => evaluated.get(candidate.id)?.gates !== undefined &&
          hardGate(evaluated.get(candidate.id)?.gates ?? []).pass,
      );
      const bestWeightedScore =
        passersNow.length === 0
          ? 0
          : Math.max(
              ...passersNow.map((candidate) =>
                weightedScore((evaluated.get(candidate.id) as { gates: GateResult[]; scores: RubricScores }).scores, config.weights),
              ),
            );
      const unresolvedCriticalFailures = activeNow.filter(
        (candidate) => !hardGate(evaluated.get(candidate.id)?.gates ?? []).pass,
      ).length;
      this.history.push({
        round,
        bestWeightedScore,
        verifiedSurvivors: passersNow.length,
        unresolvedCriticalFailures,
      });

      // (d) Diversity floor enforcement.
      let diversity = enforceDiversityFloor(activeNow, { floor: config.diversityFloor });
      if (!diversity.ok) {
        if (this.deps.challengerFactory) {
          const raw = await this.deps.challengerFactory(this.generation + 1);
          if (!raw || typeof raw.id !== "string" || raw.id.length === 0) {
            throw new Error("challengerFactory returned a candidate without an id");
          }
          if (this.population.get(raw.id)) {
            throw new Error(`challenger candidate id already exists: ${raw.id}`);
          }
          if (raw.status !== "active") {
            throw new Error(`challenger candidate ${raw.id} must be active`);
          }
          const challenger: Candidate = { ...raw, isChallenger: true };
          this.population.add(challenger);
          diversity = enforceDiversityFloor(this.population.active(), {
            floor: config.diversityFloor,
          });
          void diversity;
        } else {
          return this.finalize(
            { action: "terminate", reason: "diversity floor unenforceable" },
            config,
          );
        }
      }

      // (e) Stagnation / breakthrough / max-rounds decision.
      const termination = evaluateTermination(this.history, config, this.breakthroughUsed);
      let isBreakthrough = false;
      if (termination.action === "terminate") {
        return this.finalize(termination, config);
      }
      if (termination.action === "breakthrough") {
        this.breakthroughUsed = true;
        isBreakthrough = true;
      }

      // (f) Exchange + synthesis (normal) or fresh synthesis (breakthrough).
      const topPassers = ranked
        .filter((entry) => entry.hardGatePass)
        .map((entry) => this.population.get(entry.id))
        .filter(
          (candidate): candidate is Candidate =>
            candidate !== undefined && candidate.status === "active",
        )
        .slice(0, 2);

      if (isBreakthrough) {
        if (topPassers.length > 0) {
          const nextGeneration = this.generation + 1;
          const plan = buildSynthesisPlan({
            generation: nextGeneration,
            parents: topPassers,
            proposals: [],
            registry: this.deps.registry,
            rubricHash: config.rubricHash,
            newFeatureNames: [`breakthrough-g${nextGeneration}`],
          });
          await this.materializePlan(plan, true);
        }
      } else if (topPassers.length >= 2) {
        const nextGeneration = this.generation + 1;
        const proposalScores: Record<string, number> = {};
        for (const entry of ranked) proposalScores[entry.id] = entry.weightedScore;
        const proposals: ExchangeProposal[] = generateProposals({
          generation: nextGeneration,
          candidates: topPassers,
          features: (id) => this.deps.registry.get(id),
          scores: proposalScores,
        });
        const plan = buildSynthesisPlan({
          generation: nextGeneration,
          parents: topPassers,
          proposals,
          registry: this.deps.registry,
          rubricHash: config.rubricHash,
        });
        await this.materializePlan(plan, false);
      }
      // No gate-passing pair: skip synthesis and continue to the next round.
    }

    const fallback = evaluateTermination(this.history, config, this.breakthroughUsed);
    const decision: EvolutionDecision =
      fallback.action === "continue"
        ? { action: "terminate", reason: `max rounds reached (${config.maxRounds})` }
        : fallback;
    return this.finalize(decision, config);
  }

  private async materializePlan(plan: SynthesisPlan, breakthrough: boolean): Promise<void> {
    const result = await this.deps.materialize(plan);
    if (!result || typeof result.candidateId !== "string" || result.candidateId.length === 0) {
      throw new Error("materialize returned an invalid candidateId");
    }
    if (this.population.get(result.candidateId)) {
      throw new Error(`materialize returned duplicate candidate id: ${result.candidateId}`);
    }
    if (!Array.isArray(result.featureIds) || result.featureIds.some((id) => typeof id !== "string")) {
      throw new Error("materialize returned invalid featureIds");
    }

    const child: Candidate = {
      id: result.candidateId,
      generation: plan.generation,
      parentIds: breakthrough ? [] : [...plan.parentCandidateIds],
      status: "active",
      featureIds: [...new Set(result.featureIds)],
      createdAt: this.now(),
    };
    this.population.add(child);
    this.generation = Math.max(this.generation, plan.generation);
  }

  private computeLineageSize(candidates: Candidate[]): number {
    const ids = new Set<string>();
    for (const candidate of candidates) {
      for (const featureId of candidate.featureIds) {
        ids.add(featureId);
        for (const ancestor of this.deps.registry.lineageOf(featureId)) ids.add(ancestor.id);
      }
    }
    return ids.size;
  }

  private blockedResult(reason: string): EvolutionResult {
    const decision: EvolutionDecision = { action: "terminate", reason };
    return {
      decision,
      winner: null,
      blocked: true,
      rounds: [...this.rounds],
      state: this.checkpoint(),
    };
  }

  private finalize(decision: EvolutionDecision, config: EvolutionConfig): EvolutionResult {
    const lastRound = this.rounds.at(-1);
    let winner: Candidate | null = null;
    if (lastRound) {
      const selected = selectWinner(
        this.population.active(),
        lastRound.scores,
        lastRound.gates,
        config.weights,
      );
      if (selected) {
        this.population.markWinner(selected.id);
        winner = this.population.get(selected.id) ?? selected;
      }
    }
    const blocked = winner === null;
    return {
      decision,
      winner,
      blocked,
      rounds: [...this.rounds],
      state: this.checkpoint(),
    };
  }
}
