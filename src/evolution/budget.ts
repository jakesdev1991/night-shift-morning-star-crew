export interface RoundBudgetLimits {
  maxTokens: number;
  maxUsd: number;
}

export interface RoundBudgetRemaining {
  tokens: number;
  usd: number;
}

export interface RoundBudgetCharge {
  tokens: number;
  usd: number;
}

const EPSILON = 1e-9;

function assertAmount(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${name} must be a finite non-negative number`);
  }
}

export class BudgetExhaustedError extends Error {
  readonly requestedTokens: number;
  readonly requestedUsd: number;
  readonly remainingTokens: number;
  readonly remainingUsd: number;

  constructor(
    message: string,
    details: {
      requestedTokens: number;
      requestedUsd: number;
      remainingTokens: number;
      remainingUsd: number;
    },
  ) {
    super(message);
    this.name = "BudgetExhaustedError";
    this.requestedTokens = details.requestedTokens;
    this.requestedUsd = details.requestedUsd;
    this.remainingTokens = details.remainingTokens;
    this.remainingUsd = details.remainingUsd;
  }
}

/** In-memory per-run budget gate. Exceeding either limit throws before spending. */
export class RoundBudget {
  private readonly maxTokens: number;
  private readonly maxUsd: number;
  private spentTokens = 0;
  private spentUsd = 0;

  constructor(limits: RoundBudgetLimits) {
    if (!Number.isFinite(limits.maxTokens) || limits.maxTokens < 0) {
      throw new Error("maxTokens must be a finite non-negative number");
    }
    if (!Number.isFinite(limits.maxUsd) || limits.maxUsd < 0) {
      throw new Error("maxUsd must be a finite non-negative number");
    }
    this.maxTokens = limits.maxTokens;
    this.maxUsd = limits.maxUsd;
  }

  charge(tokens: number, usd: number): void {
    assertAmount("tokens", tokens);
    assertAmount("usd", usd);

    const nextTokens = this.spentTokens + tokens;
    const nextUsd = this.spentUsd + usd;
    if (nextTokens > this.maxTokens + EPSILON || nextUsd > this.maxUsd + EPSILON) {
      const remaining = this.remaining();
      throw new BudgetExhaustedError(
        `round budget exhausted: requested ${tokens} tokens / $${usd}, remaining ${remaining.tokens} tokens / $${remaining.usd}`,
        {
          requestedTokens: tokens,
          requestedUsd: usd,
          remainingTokens: remaining.tokens,
          remainingUsd: remaining.usd,
        },
      );
    }

    this.spentTokens = nextTokens;
    this.spentUsd = nextUsd;
  }

  remaining(): RoundBudgetRemaining {
    return {
      tokens: Math.max(0, this.maxTokens - this.spentTokens),
      usd: Math.max(0, this.maxUsd - this.spentUsd),
    };
  }

  spent(): RoundBudgetCharge {
    return { tokens: this.spentTokens, usd: this.spentUsd };
  }

  limits(): RoundBudgetLimits {
    return { maxTokens: this.maxTokens, maxUsd: this.maxUsd };
  }

  exhausted(): boolean {
    return (
      this.spentTokens >= this.maxTokens - EPSILON ||
      this.spentUsd >= this.maxUsd - EPSILON
    );
  }
}
