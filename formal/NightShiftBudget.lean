import CBwK_Budget_Pacer

/-!
# Night Shift budget invariants

This file specializes the upstream Omega Theory bounded ledger to the
claims Night Shift needs to check. It is a small derived bridge, not a
formal proof of the TypeScript implementation or of vendor billing.
-/

namespace NightShift.FormalBudget

/-- Any successful finite reserve/settle trace preserves the ledger's
    original capacity across available, reserved, and spent funds. -/
theorem trace_conserves_capacity
    (capacity : Nat)
    (actions : List CBwK.LedgerAction)
    (out : CBwK.Ledger)
    (h : CBwK.runLedger (CBwK.startLedger capacity) actions = some out) :
    out.available + out.reserved + out.spent = capacity := by
  exact CBwK.ledger_trace_conservation capacity actions out h

/-- A successful trace cannot spend more than the original capacity. -/
theorem trace_spend_bounded
    (capacity : Nat)
    (actions : List CBwK.LedgerAction)
    (out : CBwK.Ledger)
    (h : CBwK.runLedger (CBwK.startLedger capacity) actions = some out) :
    out.spent ≤ capacity := by
  have conservation := trace_conserves_capacity capacity actions out h
  omega

/-- A successful trace cannot reserve more than the original capacity. -/
theorem trace_reserve_bounded
    (capacity : Nat)
    (actions : List CBwK.LedgerAction)
    (out : CBwK.Ledger)
    (h : CBwK.runLedger (CBwK.startLedger capacity) actions = some out) :
    out.reserved ≤ capacity := by
  have conservation := trace_conserves_capacity capacity actions out h
  omega

/-- A trace that attempts to reserve more than available capacity is rejected. -/
example :
    (CBwK.runLedger (CBwK.startLedger 10) [.reserve 11]).isNone := by
  decide

/-- Valid sequential reservations conserve capacity; exhausting it is allowed. -/
example :
    (CBwK.runLedger (CBwK.startLedger 10) [.reserve 6, .reserve 4]).isSome := by
  decide

end NightShift.FormalBudget
