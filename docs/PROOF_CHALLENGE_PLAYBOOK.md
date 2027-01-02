# Proof-challenge playbook (recursion.fast class)

How Night Shift approaches a Lean-certified proving challenge: a prover that is
scored on wall time and proof size, where validity is decided by an external
evaluator. The code lives in `src/challenge/`; operator commands are
`challenge:check`, `challenge:record`, and `challenge:frontier`.

## 1. What is being optimized

Scored per track, lower is better:

- `final-proof-size`: `S = P_total × |π_final|`, where `P_total` is the wall time of one timed run.
- `max-proof-size`: `S = P_total × max_i |π_i|`, where every proof in the stream must verify.

Both tracks share the same validity rules. Every output, including the final
proof, is capped at 1 MiB. Each checked proof's verifier must take at most
64 ms at the median of 3 fresh runs. The Lean certificate must check. A valid
candidate is retained even when it does not beat the headline product, because
each point on the time/size trade-off is kept independently.

Public leaderboard snapshots show the trade-off is real: the top entry lists
prover wall time of about 5.2 s and a final proof of about 50.5 KiB, while
entries with 114 KB proofs also appear on the frontier ([2](https://www.yukon.org/recursion.fast)).
A submission on the Pareto front can win on one axis without winning on the product.

## 2. Contract first, never from memory

1. Pin the challenge's rulebook (AGENTS.md), harness, and toolchain versions before writing any code. The code encodes the numbers in `src/challenge/contract.ts`; re-check them against the rulebook. I could not fetch the full AGENTS.md during this pass, so treat the encoded values as provisional until it is read.
2. Pin toolchains exactly: Lean 4.36.0 and Rust 1.99.0 per the public description ([1](https://github.com/recmo/recursion.fast)). A different Lean version will not reproduce the certificate.
3. Build the local harness from the upstream scripts before optimizing anything. A prover that has never passed the local gates has no measurable baseline.

## 3. Decompose the work

The cost sits in a few places, and each one gets its own measurement:

- **Keccak throughput.** Each step hashes about 2^17 fresh blocks, roughly 2^18 permutations. This is the floor on `P_total`. Measure permutations per second on the target machine, then compare against that floor.
- **Folding and recursion.** Each step folds into the previous proof. Per-step proof size compounds into the final proof, so sibling encoding and opening batches matter more than the last microsecond of the hash.
- **Verifier.** Must stay under 64 ms median. Track it on every candidate, not only at the end.
- **Certificate.** The Lean soundness/completeness theorem is a hard gate. Optimizations that change the verifier's Lean definition invalidate the certificate unless the Lean proof is updated and re-checked.
- **Determinism.** The timed run and the secure replay must be byte-identical. Any use of timing, thread scheduling, or unordered iteration in output generation fails the replay.

## 4. The loop the framework runs

1. Create a mission branch per idea, so each candidate stays isolated.
2. `nightshift challenge:check <entry> --track <track> --verifier <argv> --lean-cmd <argv> --out report.json`. Every gate must pass locally before a run is spent on it. `NOT-RUN` is never a pass.
3. Record the timed result: `nightshift challenge:record --id <id> --prove-seconds <s> --proof-bytes <n> --verify-ms <median>`. The candidate is recorded as **provisional**.
4. Only the official evaluator's result sets validity. After it returns, record the candidate again with `--official-valid`. Until then it does not enter the frontier.
5. `nightshift challenge:frontier --track <track>` shows the retained trade-offs. Optimize against the frontier, not only the product.

## 5. What the framework does and does not do

The framework does: enforce the contract, validate entries before any timed run,
time the verifier honestly, compare replays byte for byte, keep a Pareto ledger,
and keep model spend under the broker's token and dollar caps.

The framework does not:
- claim validity from local gates. Local checks are pre-flight only.
- run the official certificate check or the secure replay. Those need the evaluator's machine and its replay-only oracle.
- submit on anyone's behalf. Submission and any public posting are the user's decision.
- hold provider keys. Live model runs stay blocked until keys are supplied; `nightshift doctor` reports this.

## 6. Open items

- Read the full rulebook and harness, then replace the provisional constants in `contract.ts` with verified ones.
- Install the pinned Lean 4.36.0 toolchain locally to run the certificate pre-check. It is not installed in this sandbox.
- Decide whether the repo's existing Forge indexing should ingest the challenge's Lean modules. Not done.
- Wire a mission template that runs one candidate through the loop above. Not done; the CLI steps are the current interface.
