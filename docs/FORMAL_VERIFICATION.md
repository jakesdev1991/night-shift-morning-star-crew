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
pinned Lean/Mathlib toolchain, kernel-checks Night Shift's derived theorems,
then runs `formal:smoke`: a real bounded TypeScript broker trace must replay
successfully in Lean, and an over-reservation trace must fail the Lean proof
obligation. The first end-to-end trace replay job passed on this branch in
[run 50186479267](https://github.com/jakesdev1991/night-shift-morning-star-crew/actions/runs/50186479267).
It does not build the entire physics corpus for an unrelated TypeScript
change.

At runtime, `npm run broker:proof` replays the persisted hash-chained ledger
from `NIGHT_SHIFT_STATE_FILE` using the installed upstream Lean project. It
prints a proof receipt with the trace head hash, generated Lean source hash,
protocol version, event count, toolchain version, and whether pre-migration
history is complete. It refuses to report success when
Lean is missing, the trace hash chain is invalid, or the Lean replay fails.
The event journal is persisted atomically with budget state; an in-file edit
is hash-detected. A hash chain is tamper-evident, not rollback-proof: an
attacker able to replace the entire state and all subsequent hashes can still
rewrite it unless an external checkpoint anchors the head hash.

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

The initial trace bridge is implemented: each persisted reserve/settle/release/reap event carries integer token units and conservatively rounded microdollars; a SHA-256 chain detects in-file edits; `formal:smoke` checks both a real bounded broker trace and an over-reservation failure in Lean. The adapter rounds usage up and capacities down. It still needs broader crash/migration/concurrency conformance tests, per-run capsule integration, and an external anchor against whole-file rollback. Until those are complete, a Lean receipt means only that the recorded trace fits the abstract ledger model—not that the trace is complete history or that vendor billing was bounded.

The upstream repository also provides `lean-verify`, a local Docker-isolated
Lean/SafeVerify service for comparing untrusted proof candidates to immutable
specifications and auditing axioms. Its documented resource floor is high
(20 GB container memory for some corpus audits), so the current CI uses the
pinned Lean kernel/action on the focused budget theorem rather than launching
a heavyweight verifier container on a standard runner. The verifier remains
an option for controlled local proof-candidate audits, not a mandatory step
for every broker request.
