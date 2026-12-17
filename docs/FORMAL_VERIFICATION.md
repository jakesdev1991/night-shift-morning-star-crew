# Formal verification: the next trust layer

Night Shift now builds on the budget ledger from
[`jakesdev1991/Omega_Theory_Everything`](https://github.com/jakesdev1991/Omega_Theory_Everything)
at the immutable commit recorded in `formal/UPSTREAM.md`. Its Lean 4 / Mathlib
model separates **available**, **reserved**, and **spent** capacity and proves
that successful sequences preserve total capacity and never spend or reserve
more than that capacity. `formal/NightShiftBudget.lean` specializes those
results and includes a positive and negative executable example.

The `Formal budget safety (Lean 4)` workflow checks only when broker/safety
code or formal assets change. It builds the upstream budget module with the
pinned Lean/Mathlib toolchain, then asks Lean to kernel-check Night Shift's
derived theorems. It does not build the entire physics corpus for an
unrelated TypeScript change.

## How this is different from ordinary tests

A property test samples cases. The Lean theorems quantify over every natural-
number capacity, every valid ledger state, and every finite action list that
successfully executes in the formal model. The negative example also checks
that an over-capacity reservation is rejected. These are genuine proof terms
checked by Lean's kernel, not an LLM judging its own output.

## Honest boundary

A proof about a model is not automatically a proof about the production code.
The existing TypeScript broker uses persistent JSON state, floating-point USD,
async provider calls, and post-call reconciliation. The upstream ledger is
sequential, discrete, and explicitly does not model concurrent storage,
identity, or rollback. Therefore the Lean workflow currently proves the
**accounting model**, not the TypeScript implementation, vendor invoices, or
Tirion's internal requests.

Next bridge: emit a canonical broker transition trace, define exact mapping
rules into `CBwK.LedgerAction`, replay that trace in Lean, and cross-test the
adapter against the TypeScript broker. A trace must be rejected on malformed
or over-capacity operations; the proof receipt should bind to the run capsule
by hash. Only after that bridge exists should we describe an individual run
as formally checked.

The upstream repository also provides `lean-verify`, a local Docker-isolated
Lean/SafeVerify service for comparing untrusted proof candidates to immutable
specifications and auditing axioms. Its documented resource floor is high
(20 GB container memory for some corpus audits), so the current CI uses the
pinned Lean kernel/action on the focused budget theorem rather than launching
a heavyweight verifier container on a standard runner. The verifier remains
an option for controlled local proof-candidate audits, not a mandatory step
for every broker request.
