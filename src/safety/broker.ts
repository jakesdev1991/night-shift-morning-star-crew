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

  constructor(config: BrokerConfig) {
    this.stateFile = config.stateFile;
    this.killSwitchFile = config.killSwitchFile;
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
      maxRpm: num(env.NIGHT_SHIFT_MAX_RPM, 32),
      stateFile: env.NIGHT_SHIFT_STATE_FILE ?? "runs/broker-state.json",
      reservationTtlMs: num(env.NIGHT_SHIFT_RESERVATION_TTL_MS, 10 * 60_000),
      perAgentMaxTokens: env.NIGHT_SHIFT_PER_AGENT_TOKENS
        ? num(env.NIGHT_SHIFT_PER_AGENT_TOKENS, 0)
        : undefined,
      perAgentMaxUsd: env.NIGHT_SHIFT_PER_AGENT_USD
        ? num(env.NIGHT_SHIFT_PER_AGENT_USD, 0)
        : undefined,
      killSwitchFile: env.NIGHT_SHIFT_KILL_SWITCH_FILE ?? undefined,
    });
  }

  async run<T>(
    estimate: ModelCallEstimate,
    call: () => Promise<{ result: T; actualTokens: number; actualUsd: number }>,
    agentId = "default",
  ): Promise<T> {
    if (killSwitchEngaged(process.env, this.killSwitchFile)) {
      throw new Error("kill switch engaged: model calls stopped");
    }
    if (!this.limiter.tryAcquire()) {
      throw new Error(`rate limit: retry after ${this.limiter.retryAfterMs()}ms`);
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
      // Release only if the reservation is still open (commit may have run).
      try {
        this.budget.release(reservation.id);
      } catch {
        // Commit already removed it; the original error stands.
      }
      throw err;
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
