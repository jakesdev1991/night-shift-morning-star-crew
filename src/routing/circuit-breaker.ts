/**
 * Bounded circuit breaker for LiteLLM dispatch lanes.
 *
 * One breaker per route lane (account + alias). After `failureThreshold`
 * consecutive dispatch failures the lane opens for `cooldownMs`: further
 * dispatches are refused before any broker reservation or proxy call, so a
 * dead upstream cannot burn reservations, rate-limit budget, or wall clock
 * on every role in a cycle. After the cooldown the next dispatch is a
 * half-open trial: success closes the lane, failure re-opens it for another
 * cooldown. The breaker never reroutes to another alias or account — the
 * explicit implementFallback route is the only fallback, and it has its own
 * breaker. State is in-process only; a restart resets it (the broker ledger
 * is the durable spend record, not this).
 */

export interface CircuitBreakerOptions {
  /** Consecutive failures that open the lane. Default 3. */
  failureThreshold?: number;
  /** How long an open lane refuses dispatch, in ms. Default 60_000. */
  cooldownMs?: number;
  /** Clock seam for tests. */
  now?: () => number;
}

export interface CircuitBreakerState {
  lane: string;
  consecutiveFailures: number;
  openUntil: number | null;
}

export class CircuitOpenError extends Error {
  readonly lane: string;
  readonly retryAfterMs: number;
  constructor(lane: string, retryAfterMs: number) {
    super(
      `circuit breaker open for lane ${lane}: refusing dispatch for another ${retryAfterMs}ms ` +
      `(no broker reservation made, no proxy call attempted, no reroute)`,
    );
    this.name = "CircuitOpenError";
    this.lane = lane;
    this.retryAfterMs = retryAfterMs;
  }
}

export class LaneCircuitBreaker {
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private readonly lanes = new Map<string, { failures: number; openUntil: number | null }>();

  constructor(options: CircuitBreakerOptions = {}) {
    const threshold = options.failureThreshold ?? 3;
    const cooldown = options.cooldownMs ?? 60_000;
    if (!Number.isSafeInteger(threshold) || threshold < 1 || threshold > 100) {
      throw new Error(`circuit breaker failureThreshold must be a safe integer in [1, 100], got ${threshold}`);
    }
    if (!Number.isSafeInteger(cooldown) || cooldown < 0 || cooldown > 3_600_000) {
      throw new Error(`circuit breaker cooldownMs must be a safe integer in [0, 3600000], got ${cooldown}`);
    }
    this.failureThreshold = threshold;
    this.cooldownMs = cooldown;
    this.now = options.now ?? Date.now;
  }

  /** Throw CircuitOpenError when the lane is open; otherwise allow the dispatch. */
  assertClosed(lane: string): void {
    const state = this.lanes.get(lane);
    if (!state || state.openUntil === null) return;
    const remaining = state.openUntil - this.now();
    if (remaining > 0) throw new CircuitOpenError(lane, remaining);
    // Cooldown elapsed: half-open trial. Keep the failure count so one more
    // failure re-opens immediately; a success resets it.
    state.openUntil = null;
  }

  recordSuccess(lane: string): void {
    this.lanes.delete(lane);
  }

  recordFailure(lane: string): void {
    const state = this.lanes.get(lane) ?? { failures: 0, openUntil: null };
    state.failures += 1;
    if (state.failures >= this.failureThreshold) {
      state.openUntil = this.now() + this.cooldownMs;
    }
    this.lanes.set(lane, state);
  }

  state(lane: string): CircuitBreakerState {
    const s = this.lanes.get(lane);
    return { lane, consecutiveFailures: s?.failures ?? 0, openUntil: s?.openUntil ?? null };
  }
}
