export interface BudgetLimits {
  maxTokens: number;
  maxUsd: number;
}

export interface Reservation {
  id: string;
  tokens: number;
  usd: number;
}

/**
 * Persistent-shape budget controller: reserve before a model call,
 * commit actuals after, release on failure. The hard stop is absolute:
 * once committed + reserved would exceed a limit, new reservations throw.
 */
export class BudgetController {
  private committedTokens = 0;
  private committedUsd = 0;
  private readonly reservations = new Map<string, Reservation>();
  private counter = 0;

  private readonly limits: BudgetLimits;

  constructor(limits: BudgetLimits) {
    this.limits = limits;
    if (limits.maxTokens <= 0 || limits.maxUsd <= 0) {
      throw new Error("budget limits must be positive");
    }
  }

  reserve(tokens: number, usd: number): Reservation {
    if (tokens < 0 || usd < 0) throw new Error("reservation cannot be negative");
    const reserved = this.reservedTotals();
    if (this.committedTokens + reserved.tokens + tokens > this.limits.maxTokens) {
      throw new Error("budget hard stop: token limit would be exceeded");
    }
    if (this.committedUsd + reserved.usd + usd > this.limits.maxUsd) {
      throw new Error("budget hard stop: USD limit would be exceeded");
    }
    const reservation: Reservation = { id: `r${++this.counter}`, tokens, usd };
    this.reservations.set(reservation.id, reservation);
    return reservation;
  }

  commit(id: string, actualTokens: number, actualUsd: number): void {
    const reservation = this.mustGet(id);
    this.reservations.delete(id);
    // Actuals may exceed the reservation estimate, but never the hard limit
    // by more than that single call: record truthfully, block future calls.
    this.committedTokens += actualTokens;
    this.committedUsd += actualUsd;
    void reservation;
  }

  release(id: string): void {
    this.mustGet(id);
    this.reservations.delete(id);
  }

  snapshot(): { committedTokens: number; committedUsd: number; openReservations: number; exhausted: boolean } {
    const reserved = this.reservedTotals();
    return {
      committedTokens: this.committedTokens,
      committedUsd: this.committedUsd,
      openReservations: this.reservations.size,
      exhausted:
        this.committedTokens + reserved.tokens >= this.limits.maxTokens ||
        this.committedUsd + reserved.usd >= this.limits.maxUsd,
    };
  }

  private reservedTotals(): { tokens: number; usd: number } {
    let tokens = 0;
    let usd = 0;
    for (const r of this.reservations.values()) {
      tokens += r.tokens;
      usd += r.usd;
    }
    return { tokens, usd };
  }

  private mustGet(id: string): Reservation {
    const r = this.reservations.get(id);
    if (!r) throw new Error(`unknown reservation: ${id}`);
    return r;
  }
}
