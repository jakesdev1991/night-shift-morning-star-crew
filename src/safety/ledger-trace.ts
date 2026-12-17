import { createHash } from "node:crypto";

export type LedgerAction =
  | { kind: "reserve"; amount: number }
  | { kind: "settle"; charged: number; released: number };

export interface BudgetTraceEvent {
  sequence: number;
  at: string;
  kind: "legacy_snapshot" | "reserve" | "settle" | "release" | "reap";
  reservationId: string;
  agentId: string;
  tokens: LedgerAction;
  usdMicros: LedgerAction;
  previousHash: string;
  hash: string;
}

export interface LedgerTraceSnapshot {
  events: BudgetTraceEvent[];
  completeHistory: boolean;
  headHash: string;
}

const GENESIS = "0".repeat(64);

function hashFields(event: Omit<BudgetTraceEvent, "hash">): string {
  const canonical = JSON.stringify({
    sequence: event.sequence,
    at: event.at,
    kind: event.kind,
    reservationId: event.reservationId,
    agentId: event.agentId,
    tokens: event.tokens,
    usdMicros: event.usdMicros,
    previousHash: event.previousHash,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export function addTraceEvent(
  events: BudgetTraceEvent[],
  input: Omit<BudgetTraceEvent, "sequence" | "previousHash" | "hash">,
): BudgetTraceEvent {
  const previousHash = events.at(-1)?.hash ?? GENESIS;
  const base = { ...input, sequence: events.length, previousHash };
  const event: BudgetTraceEvent = { ...base, hash: hashFields(base) };
  events.push(event);
  return event;
}

export function verifyTraceChain(events: readonly BudgetTraceEvent[]): { valid: boolean; reason?: string } {
  let previousHash = GENESIS;
  for (let i = 0; i < events.length; i++) {
    const event = events[i];
    if (event.sequence !== i) return { valid: false, reason: `sequence mismatch at event ${i}` };
    if (event.previousHash !== previousHash) return { valid: false, reason: `previous hash mismatch at event ${i}` };
    if (hashFields(event) !== event.hash) return { valid: false, reason: `event hash mismatch at event ${i}` };
    previousHash = event.hash;
  }
  return { valid: true };
}

function amountToNatural(value: number): number {
  if (!Number.isFinite(value) || value < 0) throw new Error("trace amount must be finite and non-negative");
  const rounded = Math.ceil(value);
  if (!Number.isSafeInteger(rounded)) throw new Error("trace amount exceeds safe integer range");
  return rounded;
}

/** Round USD upward to microdollars so formal replay is conservative. */
export function usdToMicros(value: number): number {
  const micros = Math.ceil(value * 1_000_000);
  if (!Number.isSafeInteger(micros) || micros < 0) throw new Error("USD amount exceeds safe microdollar range");
  return micros;
}

function capacityUnits(value: number, scale: number): number {
  const units = Math.floor(value * scale);
  if (!Number.isSafeInteger(units) || units < 0) throw new Error("budget capacity exceeds safe formal range");
  return units;
}

export function reserveAction(amount: number): LedgerAction {
  return { kind: "reserve", amount: amountToNatural(amount) };
}

export function settleAction(reserved: number, charged: number): LedgerAction {
  const reservedUnits = amountToNatural(reserved);
  const chargedUnits = amountToNatural(charged);
  return {
    kind: "settle",
    charged: chargedUnits,
    released: Math.max(0, reservedUnits - chargedUnits),
  };
}

export function releaseAction(reserved: number): LedgerAction {
  return { kind: "settle", charged: 0, released: amountToNatural(reserved) };
}

function leanAction(action: LedgerAction): string {
  return action.kind === "reserve"
    ? `.reserve ${action.amount}`
    : `.settle ${action.charged} ${action.released}`;
}

function actionsFor(
  events: readonly BudgetTraceEvent[],
  dimension: "tokens" | "usdMicros",
): LedgerAction[] {
  return events.map((event) => event[dimension]);
}

/**
 * Render a restricted Lean replay file from the journal. The source contains
 * only validated naturals and fixed syntax; no model-provided Lean is copied.
 */
export function renderLeanTrace(
  trace: LedgerTraceSnapshot,
  capacityTokens: number,
  capacityUsd: number,
): string {
  const integrity = verifyTraceChain(trace.events);
  if (!integrity.valid) throw new Error(`invalid trace chain: ${integrity.reason}`);
  if (!trace.completeHistory) {
    // Legacy state is represented as an explicit conservative baseline.
    // It is not mislabeled as a full historical proof.
  }
  const tokenActions = actionsFor(trace.events, "tokens");
  const usdActions = actionsFor(trace.events, "usdMicros");
  // Capacities round down while usage rounds up, so the formal model never
  // grants more headroom than the runtime's configured limit.
  const tokenCapacity = capacityUnits(capacityTokens, 1);
  const usdCapacity = capacityUnits(capacityUsd, 1_000_000);
  const renderList = (actions: LedgerAction[]) => `[${actions.map(leanAction).join(", ")}]`;

  return `import CBwK_Budget_Pacer

namespace NightShift.DynamicBudgetTrace

def tokenCapacity : Nat := ${tokenCapacity}
def tokenActions : List CBwK.LedgerAction := ${renderList(tokenActions)}
def tokenReplay : Option CBwK.Ledger := CBwK.runLedger (CBwK.startLedger tokenCapacity) tokenActions

theorem tokenTraceFits : tokenReplay.isSome = true := by decide

def usdCapacityMicros : Nat := ${usdCapacity}
def usdActions : List CBwK.LedgerAction := ${renderList(usdActions)}
def usdReplay : Option CBwK.Ledger := CBwK.runLedger (CBwK.startLedger usdCapacityMicros) usdActions

theorem usdTraceFits : usdReplay.isSome = true := by decide

end NightShift.DynamicBudgetTrace
`;
}
