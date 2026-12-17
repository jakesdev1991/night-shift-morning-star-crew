# Lean proof provenance and scope

Night Shift reuses the bounded aggregate ledger in
[`jakesdev1991/Omega_Theory_Everything`](https://github.com/jakesdev1991/Omega_Theory_Everything),
`lean_proofs/CBwK_Budget_Pacer.lean`, pinned in CI to commit
`71b13268cd9333f8acf4b6f55d9e1129a2d874b8`. The upstream licensing index
explicitly lists all `lean_proofs/` files as MIT; preserve attribution and
the MIT terms for any copied material. CI checks out that exact revision,
builds the relevant module with Lean 4.32.0 / Mathlib 4.32.0, then kernel-
checks `NightShiftBudget.lean` against it.

## What these theorems establish

The upstream formal ledger models discrete natural-number capacity through
sequential `reserve` and `settle` actions. Night Shift's derived theorems
state that a successful trace conserves `available + reserved + spent`, and
that `spent` and `reserved` cannot exceed initial capacity. Two concrete
examples check over-reservation rejection and full-capacity reservation.

## What they do not establish

This is a formal proof of the **abstract ledger model**, not a proof that
TypeScript `BudgetController` refines that model, that a JSON state file
cannot be rolled back or concurrently overwritten, or that a provider's
invoice matches estimated tokens and cost. The upstream module itself
explicitly excludes authentication, ticket ownership, concurrent storage,
and rollback protection. The current TypeScript broker records actual
reported overages after a call; it cannot reverse an external charge.

The first trace adapter now maps real broker reserve/settle/release/reap
transitions to `CBwK.LedgerAction`; CI tests one accepted bounded trace and
one over-reservation rejection. This is an executable, checked ledger trace,
not a full refinement proof of the TypeScript implementation. Broader
conformance coverage, external anchoring against whole-file rollback, and
provider-side spend caps remain necessary before making end-to-end hard-spend
claims. The formal CI is an independent proof layer—not a certification of
the whole application.
