import { loadJsonState, saveJsonState } from "./state-store.ts";
import {
  addTraceEvent,
  releaseAction,
  reserveAction,
  settleAction,
  usdToMicros,
  verifyTraceChain,
  type BudgetTraceEvent,
  type LedgerTraceSnapshot,
} from "./ledger-trace.ts";

export interface BudgetLimits {
  maxTokens: number;
  maxUsd: number;
}

export interface Reservation {
  id: string;
  agentId: string;
  tokens: number;
  usd: number;
  createdAt: number;
}

export interface BudgetOptions extends BudgetLimits {
  /** File-backed state. Omit for in-memory (tests, supervised runs). */
  stateFile?: string;
  /** Reservations older than this are reaped on startup. Default 10 min. */
  reservationTtlMs?: number;
  /** Per-agent allocation caps. A request above its agent's cap throws. */
  perAgentMaxTokens?: number;
  perAgentMaxUsd?: number;
  now?: () => number;
}

export interface Reconciliation {
  reservationId: string;
  agentId: string;
  reservedTokens: number;
  reservedUsd: number;
  actualTokens: number;
  actualUsd: number;
  deltaTokens: number;
  deltaUsd: number;
  overage: boolean;
}

export interface BudgetSnapshot {
  committedTokens: number;
  committedUsd: number;
  reservedTokens: number;
  reservedUsd: number;
  openReservations: number;
  exhausted: boolean;
}

interface PersistedState {
  committedTokens: number;
  committedUsd: number;
  counter: number;
  reservations: Reservation[];
  perAgentCommitted: Record<string, { tokens: number; usd: number }>;
  traceVersion?: number;
  traceEvents?: BudgetTraceEvent[];
  traceCompleteHistory?: boolean;
}

const DEFAULT_TTL_MS = 10 * 60_000;

function assertAmount(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${name} must be a finite non-negative number`);
  }
}

/**
 * Persistent budget controller: reserve before a model call, commit
 * actuals after, release on failure.
 *
 * - The hard stop is absolute: committed + reserved + new must fit, or
 *   `reserve()` throws before any provider is called.
 * - Per-agent caps are enforced independently of the global limit, so one
 *   agent cannot consume the whole crew budget in a single request.
 * - `commit()` records truthful actuals even when they exceed the
 *   reservation (reconciliation); future reserves then block. It never
 *   rewrites history to fit the estimate.
 * - State is persisted synchronously on every mutation when `stateFile`
 *   is set. A restart reloads committed spend, open reservations, and
 *   per-agent totals — spending cannot reset.
 * - Reservations left open by a crash are reaped after `reservationTtlMs`
 *   on the next startup, so an interruption cannot block the budget
 *   forever. Committed spend is never reaped.
 */
export class BudgetController {
  private committedTokens = 0;
  private committedUsd = 0;
  private readonly reservations = new Map<string, Reservation>();
  private readonly perAgentCommitted = new Map<string, { tokens: number; usd: number }>();
  private counter = 0;
  private traceEvents: BudgetTraceEvent[] = [];
  private traceCompleteHistory = true;

  private readonly limits: BudgetLimits;
  private readonly stateFile?: string;
  private readonly ttlMs: number;
  private readonly perAgentMaxTokens?: number;
  private readonly perAgentMaxUsd?: number;
  private readonly now: () => number;

  constructor(options: BudgetOptions) {
    if (options.maxTokens <= 0 || options.maxUsd <= 0) {
      throw new Error("budget limits must be positive");
    }
    if (
      options.perAgentMaxTokens !== undefined &&
      (options.perAgentMaxTokens <= 0 || options.perAgentMaxTokens > options.maxTokens)
    ) {
      throw new Error("per-agent token cap must be positive and within the global limit");
    }
    if (
      options.perAgentMaxUsd !== undefined &&
      (options.perAgentMaxUsd <= 0 || options.perAgentMaxUsd > options.maxUsd)
    ) {
      throw new Error("per-agent USD cap must be positive and within the global limit");
    }
    this.limits = { maxTokens: options.maxTokens, maxUsd: options.maxUsd };
    this.stateFile = options.stateFile;
    this.ttlMs = options.reservationTtlMs ?? DEFAULT_TTL_MS;
    this.perAgentMaxTokens = options.perAgentMaxTokens;
    this.perAgentMaxUsd = options.perAgentMaxUsd;
    this.now = options.now ?? (() => Date.now());

    if (this.stateFile) {
      this.load();
      this.reapStaleReservations();
    }
  }

  reserve(tokens: number, usd: number, agentId = "default"): Reservation {
    assertAmount("tokens", tokens);
    assertAmount("usd", usd);
    if (!agentId) throw new Error("agentId is required");

    const reserved = this.reservedTotals();
    if (this.committedTokens + reserved.tokens + tokens > this.limits.maxTokens) {
      throw new Error("budget hard stop: token limit would be exceeded");
    }
    if (this.committedUsd + reserved.usd + usd > this.limits.maxUsd) {
      throw new Error("budget hard stop: USD limit would be exceeded");
    }

    const agentReserved = this.agentReservedTotals(agentId);
    const agentCommitted = this.perAgentCommitted.get(agentId) ?? { tokens: 0, usd: 0 };
    if (
      this.perAgentMaxTokens !== undefined &&
      agentCommitted.tokens + agentReserved.tokens + tokens > this.perAgentMaxTokens
    ) {
      throw new Error(`allocation exceeded: ${agentId} token cap would be exceeded`);
    }
    if (
      this.perAgentMaxUsd !== undefined &&
      agentCommitted.usd + agentReserved.usd + usd > this.perAgentMaxUsd
    ) {
      throw new Error(`allocation exceeded: ${agentId} USD cap would be exceeded`);
    }

    const reservation: Reservation = {
      id: `r${++this.counter}`,
      agentId,
      tokens,
      usd,
      createdAt: this.now(),
    };
    const tokenAction = reserveAction(tokens);
    const usdAction = reserveAction(usdToMicros(usd));
    this.reservations.set(reservation.id, reservation);
    addTraceEvent(this.traceEvents, {
      at: new Date(this.now()).toISOString(),
      kind: "reserve",
      reservationId: reservation.id,
      agentId,
      tokens: tokenAction,
      usdMicros: usdAction,
    });
    this.persist();
    return reservation;
  }

  commit(id: string, actualTokens: number, actualUsd: number): Reconciliation {
    assertAmount("actualTokens", actualTokens);
    assertAmount("actualUsd", actualUsd);
    const reservation = this.mustGet(id);
    const tokenAction = settleAction(reservation.tokens, actualTokens);
    const usdAction = settleAction(usdToMicros(reservation.usd), usdToMicros(actualUsd));
    addTraceEvent(this.traceEvents, {
      at: new Date(this.now()).toISOString(),
      kind: "settle",
      reservationId: reservation.id,
      agentId: reservation.agentId,
      tokens: tokenAction,
      usdMicros: usdAction,
    });
    this.reservations.delete(id);
    this.committedTokens += actualTokens;
    this.committedUsd += actualUsd;
    const agent = this.perAgentCommitted.get(reservation.agentId) ?? { tokens: 0, usd: 0 };
    agent.tokens += actualTokens;
    agent.usd += actualUsd;
    this.perAgentCommitted.set(reservation.agentId, agent);
    this.persist();
    return {
      reservationId: reservation.id,
      agentId: reservation.agentId,
      reservedTokens: reservation.tokens,
      reservedUsd: reservation.usd,
      actualTokens,
      actualUsd,
      deltaTokens: actualTokens - reservation.tokens,
      deltaUsd: actualUsd - reservation.usd,
      overage: actualTokens > reservation.tokens || actualUsd > reservation.usd,
    };
  }

  release(id: string): void {
    const reservation = this.mustGet(id);
    addTraceEvent(this.traceEvents, {
      at: new Date(this.now()).toISOString(),
      kind: "release",
      reservationId: reservation.id,
      agentId: reservation.agentId,
      tokens: releaseAction(reservation.tokens),
      usdMicros: releaseAction(usdToMicros(reservation.usd)),
    });
    this.reservations.delete(id);
    this.persist();
  }

  /** Drop reservations older than the TTL. Returns how many were reaped. */
  reapStaleReservations(nowMs: number = this.now()): number {
    let reaped = 0;
    for (const [id, r] of this.reservations) {
      if (nowMs - r.createdAt > this.ttlMs) {
        addTraceEvent(this.traceEvents, {
          at: new Date(nowMs).toISOString(),
          kind: "reap",
          reservationId: r.id,
          agentId: r.agentId,
          tokens: releaseAction(r.tokens),
          usdMicros: releaseAction(usdToMicros(r.usd)),
        });
        this.reservations.delete(id);
        reaped++;
      }
    }
    if (reaped > 0) this.persist();
    return reaped;
  }

  limitsSnapshot(): BudgetLimits {
    return { ...this.limits };
  }

  traceSnapshot(): LedgerTraceSnapshot {
    const integrity = verifyTraceChain(this.traceEvents);
    if (!integrity.valid) throw new Error(`budget trace integrity failure: ${integrity.reason}`);
    return {
      events: this.traceEvents.map((event) => structuredClone(event)),
      completeHistory: this.traceCompleteHistory,
      headHash: this.traceEvents.at(-1)?.hash ?? "0".repeat(64),
    };
  }

  snapshot(): BudgetSnapshot {
    const reserved = this.reservedTotals();
    return {
      committedTokens: this.committedTokens,
      committedUsd: this.committedUsd,
      reservedTokens: reserved.tokens,
      reservedUsd: reserved.usd,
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

  private agentReservedTotals(agentId: string): { tokens: number; usd: number } {
    let tokens = 0;
    let usd = 0;
    for (const r of this.reservations.values()) {
      if (r.agentId === agentId) {
        tokens += r.tokens;
        usd += r.usd;
      }
    }
    return { tokens, usd };
  }

  private mustGet(id: string): Reservation {
    const r = this.reservations.get(id);
    if (!r) throw new Error(`unknown reservation: ${id}`);
    return r;
  }

  private load(): void {
    const state = loadJsonState<PersistedState>(this.stateFile as string);
    if (!state) return;
    if (
      !Number.isFinite(state.committedTokens) ||
      !Number.isFinite(state.committedUsd) ||
      !Number.isSafeInteger(state.counter) ||
      !Array.isArray(state.reservations) ||
      typeof state.perAgentCommitted !== "object" ||
      state.perAgentCommitted === null
    ) {
      throw new Error("broker state schema invalid, refusing to reset budget");
    }
    this.committedTokens = state.committedTokens;
    this.committedUsd = state.committedUsd;
    this.counter = state.counter;
    for (const r of state.reservations) this.reservations.set(r.id, r);
    for (const [agentId, totals] of Object.entries(state.perAgentCommitted)) {
      this.perAgentCommitted.set(agentId, totals);
    }

    if (state.traceVersion === 2) {
      if (!Array.isArray(state.traceEvents) || typeof state.traceCompleteHistory !== "boolean") {
        throw new Error("broker trace missing or invalid, refusing to reset budget");
      }
      const integrity = verifyTraceChain(state.traceEvents);
      if (!integrity.valid) throw new Error(`broker trace corrupt, refusing to reset budget: ${integrity.reason}`);
      this.traceEvents = state.traceEvents;
      this.traceCompleteHistory = state.traceCompleteHistory;
      return;
    }
    if (state.traceVersion !== undefined || state.traceEvents !== undefined) {
      throw new Error("unsupported broker trace version, refusing to reset budget");
    }

    // One-time migration of pre-ledger state. Its totals become a hashed
    // starting snapshot, but unavailable pre-migration history is not
    // falsely represented as formally replayed.
    const reserved = this.reservedTotals();
    addTraceEvent(this.traceEvents, {
      at: new Date(this.now()).toISOString(),
      kind: "legacy_snapshot",
      reservationId: "legacy-state",
      agentId: "migration",
      tokens: reserveAction(Math.ceil(this.committedTokens) + Math.ceil(reserved.tokens)),
      usdMicros: reserveAction(usdToMicros(this.committedUsd + reserved.usd)),
    });
    this.traceCompleteHistory = false;
    this.persist();
  }

  private persist(): void {
    if (!this.stateFile) return;
    const state: PersistedState = {
      committedTokens: this.committedTokens,
      committedUsd: this.committedUsd,
      counter: this.counter,
      reservations: [...this.reservations.values()],
      perAgentCommitted: Object.fromEntries(this.perAgentCommitted),
      traceVersion: 2,
      traceEvents: this.traceEvents,
      traceCompleteHistory: this.traceCompleteHistory,
    };
    saveJsonState(this.stateFile, state);
  }
}
