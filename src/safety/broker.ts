import { BudgetController } from "./budget.ts";
import { RateLimiter } from "./rate-limiter.ts";
import { killSwitchEngaged } from "./kill-switch.ts";

export interface BrokerConfig {
  maxTokens: number;
  maxUsd: number;
  maxRpm: number;
}

export interface ModelCallEstimate {
  tokens: number;
  usd: number;
}

/**
 * The single gateway for model requests. Order of enforcement:
 * kill switch -> rate limit -> budget reservation -> call -> commit/release.
 * No unattended agent call bypasses this path.
 */
export class SafetyBroker {
  readonly budget: BudgetController;
  readonly limiter: RateLimiter;

  constructor(config: BrokerConfig) {
    this.budget = new BudgetController({ maxTokens: config.maxTokens, maxUsd: config.maxUsd });
    this.limiter = new RateLimiter(config.maxRpm);
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env): SafetyBroker {
    return new SafetyBroker({
      maxTokens: Number(env.NIGHT_SHIFT_BUDGET_TOKENS ?? 200_000),
      maxUsd: Number(env.NIGHT_SHIFT_BUDGET_USD ?? 5),
      maxRpm: Number(env.NIGHT_SHIFT_MAX_RPM ?? 32),
    });
  }

  async run<T>(
    estimate: ModelCallEstimate,
    call: () => Promise<{ result: T; actualTokens: number; actualUsd: number }>,
  ): Promise<T> {
    if (killSwitchEngaged()) throw new Error("kill switch engaged: model calls stopped");
    if (!this.limiter.tryAcquire()) {
      throw new Error(`rate limit: retry after ${this.limiter.retryAfterMs()}ms`);
    }
    const reservation = this.budget.reserve(estimate.tokens, estimate.usd);
    try {
      const { result, actualTokens, actualUsd } = await call();
      this.budget.commit(reservation.id, actualTokens, actualUsd);
      return result;
    } catch (err) {
      this.budget.release(reservation.id);
      throw err;
    }
  }
}
