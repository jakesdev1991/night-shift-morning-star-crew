import { BudgetController, type Reconciliation } from "./budget.ts";
import { RateLimiter } from "./rate-limiter.ts";
import { killSwitchEngaged } from "./kill-switch.ts";

export interface BrokerConfig {
  maxTokens: number;
  maxUsd: number;
  maxRpm: number;
  /** File-backed state so restart cannot reset spend/RPM. Omit = in-memory. */
  stateFile?: string;
  reservationTtlMs?: number;
  perAgentMaxTokens?: number;
  perAgentMaxUsd?: number;
  killSwitchFile?: string;
  now?: () => number;
  maxRateQueueLength?: number;
  rateQueueTimeoutMs?: number;
  preflight?: () => Promise<boolean>;
  /**
   * Policy when a call fails after reservation: "charge" (default) counts the
   * full reservation as spent (provider may have consumed it); "release"
   * returns it. Use "release" only when the call provably never reached the
   * provider.
   */
  onUncertainOutcome?: "charge" | "release";
}

export interface ModelCallEstimate {
  tokens: number;
  usd: number;
}

export interface BrokerStatus {
  killEngaged: boolean;
  committedTokens: number;
  committedUsd: number;
  reservedTokens: number;
  reservedUsd: number;
  openReservations: number;
  exhausted: boolean;
  stateFile: string | null;
}

/**
 * The single gateway for model requests. Order of enforcement:
 * kill switch -> rate limit -> budget reservation -> call -> commit/release.
 * No unattended agent call bypasses this path.
 *
 * `reserve()` is synchronous, so concurrent agents in one process
 * serialize on it: two simultaneous reservations can never jointly exceed
 * the remaining budget. Across restarts, state is reloaded from disk and
 * stale reservations from a crash are reaped by TTL.
 */
export class SafetyBroker {
  readonly budget: BudgetController;
  readonly limiter: RateLimiter;
  private readonly killSwitchFile?: string;
  private readonly stateFile?: string;
  private readonly maxRateQueueLength: number;
  private readonly rateQueueTimeoutMs: number;
  private readonly preflight?: () => Promise<boolean>;
  private readonly onUncertainOutcome: "charge" | "release";

  constructor(config: BrokerConfig) {
    this.stateFile = config.stateFile;
    this.killSwitchFile = config.killSwitchFile;
    this.maxRateQueueLength = config.maxRateQueueLength ?? 32;
    this.rateQueueTimeoutMs = config.rateQueueTimeoutMs ?? 120_000;
    this.preflight = config.preflight;
    this.onUncertainOutcome = config.onUncertainOutcome ?? "charge";
    this.budget = new BudgetController({
      maxTokens: config.maxTokens,
      maxUsd: config.maxUsd,
      stateFile: config.stateFile,
      reservationTtlMs: config.reservationTtlMs,
      perAgentMaxTokens: config.perAgentMaxTokens,
      perAgentMaxUsd: config.perAgentMaxUsd,
      now: config.now,
    });
    this.limiter = new RateLimiter(
      config.maxRpm,
      config.now ?? (() => Date.now()),
      config.stateFile ? `${config.stateFile}.rate.json` : undefined,
    );
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env): SafetyBroker {
    const num = (raw: string | undefined, fallback: number): number => {
      const n = Number(raw ?? fallback);
      return Number.isFinite(n) && n > 0 ? n : fallback;
    };
    return new SafetyBroker({
      maxTokens: num(env.NIGHT_SHIFT_BUDGET_TOKENS, 200_000),
      maxUsd: num(env.NIGHT_SHIFT_BUDGET_USD, 5),
      maxRpm: num(env.NIGHT_SHIFT_MAX_RPM, 40),
      stateFile: env.NIGHT_SHIFT_STATE_FILE ?? "runs/broker-state.json",
      reservationTtlMs: num(env.NIGHT_SHIFT_RESERVATION_TTL_MS, 10 * 60_000),
      perAgentMaxTokens: env.NIGHT_SHIFT_PER_AGENT_TOKENS
        ? num(env.NIGHT_SHIFT_PER_AGENT_TOKENS, 0)
        : undefined,
      perAgentMaxUsd: env.NIGHT_SHIFT_PER_AGENT_USD
        ? num(env.NIGHT_SHIFT_PER_AGENT_USD, 0)
        : undefined,
      killSwitchFile: env.NIGHT_SHIFT_KILL_SWITCH_FILE ?? undefined,
      maxRateQueueLength: num(env.NIGHT_SHIFT_RATE_QUEUE_LENGTH, 32),
      rateQueueTimeoutMs: num(env.NIGHT_SHIFT_RATE_QUEUE_TIMEOUT_MS, 120_000),
    });
  }

  async run<T>(
    estimate: ModelCallEstimate,
    call: () => Promise<{ result: T; actualTokens: number; actualUsd: number }>,
    agentId = "default",
    options: { signal?: AbortSignal; uncertainOutcome?: "charge" | "release" } = {},
  ): Promise<T> {
    if (killSwitchEngaged(process.env, this.killSwitchFile)) {
      throw new Error("kill switch engaged: model calls stopped");
    }
    if (this.preflight && !(await this.preflight())) {
      throw new Error("preflight failed: model call refused");
    }
    const onUncertainOutcome = options.uncertainOutcome ?? this.onUncertainOutcome;
    await this.limiter.acquire({
      maxQueueLength: this.maxRateQueueLength,
      timeoutMs: this.rateQueueTimeoutMs,
      signal: options.signal,
    });
    if (killSwitchEngaged(process.env, this.killSwitchFile)) {
      throw new Error("kill switch engaged while queued: model call stopped");
    }
    const reservation = this.budget.reserve(estimate.tokens, estimate.usd, agentId);
    try {
      const { result, actualTokens, actualUsd } = await call();
      try {
        this.lastReconciliation = this.budget.commit(reservation.id, actualTokens, actualUsd);
      } catch (commitErr) {
        // Invalid actuals must not leak the reservation.
        try {
          this.budget.release(reservation.id);
        } catch {
          // Already gone (e.g. reaped) — surface the original error.
        }
        throw commitErr;
      }
      return result;
    } catch (err) {
      // Uncertain outcome: the provider may have consumed resources before
      // failing. Default policy charges the reservation in full rather than
      // releasing it; callers that know no request was attempted may opt out.
      if (onUncertainOutcome === "charge") {
        try {
          this.budget.commit(reservation.id, estimate.tokens, estimate.usd);
        } catch {
          // Commit may already have run, or the reservation was reaped;
          // either way the original error stands.
        }
      } else {
        try {
          this.budget.release(reservation.id);
        } catch {
          // Commit already removed it; the original error stands.
        }
      }
      throw err;
    }
  }

  /**
   * Wait until no reservations remain open or the timeout elapses. Use as a
   * finalization barrier before declaring a run complete or writing a
   * report: provider calls settle asynchronously, and a report written
   * before settlement under-accounts spend.
   */
  async drain(timeoutMs = 30_000): Promise<{ drained: boolean; openReservations: number }> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const open = this.budget.snapshot().openReservations;
      if (open === 0) return { drained: true, openReservations: 0 };
      if (Date.now() >= deadline) return { drained: false, openReservations: open };
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  /** Reap crash-orphaned reservations. Returns how many were reaped. */
  recover(): number {
    return this.budget.reapStaleReservations();
  }

  status(): BrokerStatus {
    const snap = this.budget.snapshot();
    return {
      killEngaged: killSwitchEngaged(process.env, this.killSwitchFile),
      committedTokens: snap.committedTokens,
      committedUsd: snap.committedUsd,
      reservedTokens: snap.reservedTokens,
      reservedUsd: snap.reservedUsd,
      openReservations: snap.openReservations,
      exhausted: snap.exhausted,
      stateFile: this.stateFile ?? null,
    };
  }

  /** Last reconciliation, for callers that need to audit actuals vs estimates. */
  lastReconciliation: Reconciliation | null = null;
}
