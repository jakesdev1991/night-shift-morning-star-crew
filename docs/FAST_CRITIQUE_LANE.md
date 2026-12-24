# Fast Critique Lane — local Heretic reviewer

A separate fast model for adversarial peer critique. Proposal generation and
synthesis stay on the primary reasoning model; the small model is a
subordinate reviewer, never an architect, implementer or decision authority.

Status: runtime checks (PR3), llama.cpp build, model download and a verified
loopback llama-server (recorded below) exist. **No live critique mission and
no concurrency benchmark have been run yet**; the default critique route
remains the primary reasoning alias until the benchmark (PR6) shows the local
reviewer has useful coverage and an acceptable false-positive rate.

**Routing update (2026-12-24):** the direct local backend and
`src/routing/local-openai.ts` were removed. The local model is reachable only
as the `ns-local-critique` LiteLLM proxy alias (commented out in
`deploy/litellm-config.yaml`, default off), broker-metered at explicit zero
USD like every other lane. Sections below describing the old `backend:
"local"` route are historical record, superseded by "Route configuration".

## Verified runtime record (2026-12-22)

- llama.cpp: commit 20ec61b, built with cmake Release, `GGML_NATIVE=ON`;
  binary `~/src/llama.cpp/build/bin/llama-server`.
- Model file: `/home/jake/models/Qwen3.5-0.8B-Unloop-heretic-Q5_K_M.gguf`
  bytes 592,636,480
  sha256 `e005d3157c79aef1b7e87e0534f51e14277a92dd2b1d72a1b490825f054ea582`
- Launch (port 8181 because 8080 is used by Skyvern on this machine):

      ~/src/llama.cpp/build/bin/llama-server \
        -m ~/models/Qwen3.5-0.8B-Unloop-heretic-Q5_K_M.gguf \
        -a qwen3.5-0.8b-unloop-heretic-q5_k_m \
        --host 127.0.0.1 --port 8181 -c 8192 --no-ui --reasoning off

- `runs/check-critique-runtime.ts` against that server:
  `critique runtime check: OK` — reachable, modelListed true, completion
  true, latencyMs 137, tokens 23/6, ss binding 127.0.0.1 only
  (loopbackOnly true), modelFile status verified with the sha256 above.
- Observed llama-server log: `n_slots = 4`, `n_ctx_slot = 8192` (the server
  can serve 4 concurrent slots; concurrency beyond that queues).

## Target model (verified facts)

- Repository: `DDevloper/Qwen3.5-0.8B-Unloop-heretic-GGUF`
  (https://huggingface.co/DDevloper/Qwen3.5-0.8B-Unloop-heretic-GGUF)
- Files listed by the Hugging Face API (checked 2026-12-22):
  - `Qwen3.5-0.8B-Unloop-heretic-Q5_K_M.gguf`  (initial quantization, ~565 MB)
  - `Qwen3.5-0.8B-Unloop-heretic-F16.gguf`     (higher-precision comparison)
  - `Qwen3.5-0.8B-Unloop-heretic-mmproj-F16.gguf`, `...-mmproj-Q8_0.gguf`
- **There is no Q8_0 model weight file** in this repository. The Q8_0 file is
  the multimodal projector, not the model. Do not configure a Q8_0 model.
- Publisher-reported refusal-reduction / intelligence-retention metrics are
  model-card claims, not measured security-review performance.

## Local runtime (llama.cpp)

The GGUF is not an NVIDIA NIM model. Run it through llama.cpp's
OpenAI-compatible server on loopback:

    llama-server -m ~/models/Qwen3.5-0.8B-Unloop-heretic-Q5_K_M.gguf \
      -a qwen3.5-0.8b-unloop-heretic-q5_k_m \
      --host 127.0.0.1 --port 8080 -c 8192

- Needs a llama.cpp build that supports the Qwen3.5 architecture.
- `-a` sets the served model id to the route's model pin
  (`qwen3.5-0.8b-unloop-heretic-q5_k_m`); without it llama-server reports the
  file path, which the runtime checker also accepts by basename.
- Disable thinking for the initial low-latency experiment if the runtime
  supports it; the route caps output tokens (see config).
- Keep the endpoint loopback-only; the provider refuses non-loopback hosts.

## Route configuration

Opt-in via `NIGHT_SHIFT_ROUTES`; only the critique stage changes. First
enable the alias in the proxy: run llama-server on loopback, set
`NS_LOCAL_CRITIQUE_API_KEY` in the proxy environment, and uncomment the
`ns-local-critique` entry in `deploy/litellm-config.yaml` (adjust `api_base`
to the llama-server port, 8181 on this machine).

    {
      "proposal":  { "backend": "litellm", "model": "ns-reason-a", "account": "A", "maxOutputTokens": 8192, "reason": "primary reasoning model", "pricing": { "inputUsdPerToken": 1e-7, "outputUsdPerToken": 4e-7 } },
      "synthesis": { "backend": "litellm", "model": "ns-reason-a", "account": "A", "maxOutputTokens": 16384, "reason": "primary reasoning model", "pricing": { "inputUsdPerToken": 1e-7, "outputUsdPerToken": 4e-7 } },
      "critique": {
        "backend": "litellm",
        "model": "ns-local-critique",
        "account": "default",
        "maxOutputTokens": 1024,
        "reason": "fast local adversarial critique lane via proxy alias",
        "pricing": { "inputUsdPerToken": 0, "outputUsdPerToken": 0 }
      }
    }

Enforced by `parseRoutes` (fails closed):

- `backend` must be `"litellm"` for every stage; `"direct"` and `"local"`
  backends and smuggled `local` blocks are rejected.
- `ns-local-critique` requires explicit zero pricing on every rate
  (input/output/reasoning). Local inference has no API invoice; pretending it
  costs USD would falsify the budget ledger, and an unpriced lane would be
  unmetered.
- Fallback/retry keys remain forbidden; no automatic provider or model
  fallback exists. A dead local upstream fails the critique dispatch (and
  opens that lane's circuit breaker after repeated failures); it never
  reroutes to a paid model.

## Compute accounting

Zero USD does not mean zero cost. Every local-alias call goes through
SafetyBroker (reservation before dispatch; tokens committed, USD 0) and is
recorded as a route dispatch event like every other lane. (The pre-2026-12-24
direct local provider additionally emitted an `onLocalCall` metric:)

- agentId (role), model pin, loopback baseUrl, timestamp
- durationMs (wall clock per call)
- promptTokens / completionTokens (from server usage, null when absent)
- outcome: `success` | `error` | `timeout` | `aborted`, plus error text

The request body pins `model`, clamps `max_tokens` to the route
`maxOutputTokens`, requests `response_format: { type: "json_object" }`
(configurable), sends no Authorization header, has no retry loop and refuses
tool calls or non-text message parts before any HTTP request.

## Runtime check (run before any live use)

    NIGHT_SHIFT_LOCAL_BASE_URL=http://127.0.0.1:8080/v1 \
    NIGHT_SHIFT_LOCAL_MODEL=qwen3.5-0.8b-unloop-heretic-q5_k_m \
    LOCAL_MODEL_FILE=~/models/Qwen3.5-0.8B-Unloop-heretic-Q5_K_M.gguf \
    LOCAL_MODEL_SHA256=<64-hex digest of the downloaded file> \
    node runs/check-critique-runtime.ts

Checks (exit code 0 only if all pass):

1. Endpoint reachability (`GET /v1/models`).
2. Served model identity matches the pin (exact id or basename match; a
   different quantization does not match).
3. A tiny completion (`POST /v1/chat/completions`, 32 max tokens) returns
   content and reports token usage; latency is recorded.
4. Loopback binding via `ss -ltnH` (fallback `/proc/net/tcp{,6}`); a
   wildcard `0.0.0.0`/`::` bind fails.
5. Model file presence, size, and SHA-256 matches `LOCAL_MODEL_SHA256`
   (without an expected digest the result is `unverified`, not a pass).

## PR5 — structured critique, evidence classification, dedupe/disagreement

Implemented (src/lab/critique-evidence.ts, src/lab/findings.ts,
evolution-rounds.ts, brokered-evolution.ts, mission.ts):

- Strict critique schema: verdict, weaknesses, missingConsiderations,
  citations, suggestedVerification, confidence [0,1], speculative boolean,
  explicit findings [{description, type, citations, suggestedVerification}].
  Parsed strictly, one bounded repair attempt with an explicit reminder that
  citations must be JSON arrays of strings. Model-supplied classification /
  evidence fields are never read.
- Role-specific critique rubrics per critic (architect/performance/reliability/
  simplicity/adversarial) in the critique prompt.
- Forge evidence validation for every citation: path traversal rejection,
  line-range validation, slice content hash, and (when the Forge index is
  available via the mission forge option) indexed file-sha comparison with
  generation + commit recorded. STALE or UNKNOWN citations are excluded from
  verified evidence and from critique.citations, and logged as
  evolution.citation_stale. A critique left with zero verified citations is
  rejected.
- Finding classification computed by the orchestrator only: no citations =
  HYPOTHESIS; any VERIFIED citation = SUPPORTED; citations present but none
  verified = UNVERIFIABLE. CONFIRMED / CONTRADICTED require the
  independentVerification hook (tests/static analysis verifier); the critique
  model cannot promote its own findings.
- Stable finding ids (sha256 of normalized description), dedupe merging
  identical/near-identical (Jaccard >= 0.8) findings across critics with
  strongest classification, disagreement detection (conflicting critic
  verdicts per proposal; conflicting classifications per finding group).
- Synthesis receives an explicit EVIDENCE SUMMARY (CONFIRMED, SUPPORTED,
  HYPOTHESES, UNVERIFIABLE, CONTRADICTED, unresolved verdict/finding
  disagreements, recommended verification actions, duplicate count) both as a
  typed argument and as prompt sections; the synthesis brief instructs it to
  respect classifications and preserve disagreements.
- Events: evolution.citation_stale, evolution.finding_duplicate,
  evolution.finding_disagreement, evolution.findings.summary (with
  independent verification counts and evidenceVerifierIndex); checkpoint run
  per stage.

Live re-measurement after PR5 (concurrency 4, 20 jobs, same llama-server 8181
Q5_K_M; runs/critique-concurrency-bench-pr5-live-2026-12-22.json):
ok 9/20, failed 11. The two error classes were "invalid
suggestedVerification: expected string[]" (7 jobs — the 0.8B model returned a
string instead of an array) and "dispatch cap exceeded: stage critique already
used 28/28 dispatches" (4 jobs — 20 initial + 8 repairs exhausted
DEFAULT_DISPATCH_CAPS per-stage critique cap of 28). The previous
citations-as-string failure class disappeared with the explicit contract.
The 0.8B Q5_K_M model still does not satisfy the strict full schema reliably:
quorum 20/20 not reached, no concurrency recommendation, default critique
route stays on the primary model. PR6 calibration should compare ordinary
Qwen3.5-0.8B vs Heretic and decide whether the strict supplementary fields
should remain required or become prompt-optional in the scored contract.

## PR7 — role-specific Forge context and progressive expansion

Implemented (src/forge/role-context.ts, evolution-rounds.ts, mission.ts):

- createForgeRoleContext builds a bounded, provenance-carrying evidence pack
  for every stage/role:
  - propose: role-biased retrieval over goal + role focus keywords
    (ROLE_CONTEXT_FOCUS per role) via Forge investigate.retrieveContext.
  - critique: candidate source slices from the reviewed proposal's changed
    paths/evidenceRefs (validated with safeRelativePath; unsafe paths skipped),
    shared interfaces/symbols from the indexed symbol table, callers and
    affected tests from analyzeImpact (indexed imports; dynamic dispatch
    labelled unknown), plus role-biased retrieval seeded by the proposal.
  - synthesize: all active proposals' changed paths, a PROPOSALS IN SCOPE
    list, interfaces/callers/tests and cross-cutting retrieval.
- Provenance per pack: stage/role/activeProposalCount/mode/budget/index
  generation+commit, per-file sha256 of the included slice, status
  VERIFIED / STALE (indexed file sha differs from current source, with both
  short shas) / UNINDEXED / CURRENT (no index) / index=none. Excerpts are
  labelled untrusted data, not instructions. UNKNOWNS / ERRORS records
  missing index, budget cut-offs and unreadable candidates; nothing is
  invented.
- Progressive expansion: activeProposalCount === 1 switches the pack to
  expanded mode (defaults 9,000 -> 24,000 chars, configurable): full candidate
  file contents (bounded per file, 6,000 chars), inline caller/test excerpts,
  larger shared context. Multiple proposals stay scoped (first 70 lines,
  2,200 chars per file, no caller excerpts). Note: the current evolution
  engine refuses to continue below 2 active proposals, so expanded mode is
  exercised at the builder level and would activate automatically if a later
  round leaves a single proposal.
- Bounded LRU-style pack cache keyed by stage/role/goal/proposal/active count;
  cache hits are reported in stats.
- Evolution deps gain roleContext(args) taking precedence over contextFor
  (propose/critique) and shared context; propose receives activeProposalCount
  = 5 (declared roles), critique and synthesize receive the real active count.
  Synthesis receives its role pack as context plus the PR5 evidence summary.
- Mission wires the Forge role pack builder when options.forge is present and
  no caller contextFor is supplied. Every pack emits an
  evolution.context.pack run-log event (stage, role, mode, chars, budget,
  files, index, retrieval methods/failures, errors, cacheHit, durationMs);
  mission.critique.lane contextMode is "forge-role-packs" / "caller-provided"
  / "shared".

Tests: tests/role-context.test.ts (8) — propose packs per role + provenance +
cache; critique pack slices/symbols/callers/tests/safety/bounds; progressive
expansion (full file + related excerpts + larger budget); stale/unindexed
provenance; no-index honest unknowns; synthesize pack across two proposals +
expanded single proposal; evolution integration (roleContext precedence over
contextFor, active count propagation, evidence summary preserved, single
proposal refusal preserved); mission wiring (26 packs logged across 5 propose
+ 20 critique + 1 synthesize, contextMode forge-role-packs, caller contextFor
disables packs).

## PR6 — reviewer calibration and labelled benchmark

Implemented:

- `benchmarks/critique/cases.json` + `benchmarks/critique/repo/` (src/budget.ts,
  src/scheduler.ts, src/cache.ts): labelled dataset v1 with 2 cases. Each case
  has a target proposal (seeded flaw), an innocuous control proposal, an
  expected verdict, and ground-truth findings (file + keywords).
- `src/lab/critique-benchmark.ts`: runs each reviewer arm through the actual
  integrated critique lane per case — PR7 Forge role context packs, PR4
  bounded parallel scheduling at the arm's concurrency/timeout, PR5 evidence
  verification + classification + dedupe + disagreement + synthesis summary —
  with deterministic proposal/synthesis/gate stubs so the measured variable
  is the reviewer arm. Findings are grouped with PR5's `groupFindings`, then
  greedily matched to labelled truths: matched truth = TP, unmatched group =
  FP, unmatched truth = FN. Metrics: precision, recall, falsePositiveRate
  (FP/(TP+FP)), verdictAccuracy, quorumCompletion (received/expected
  critiques), schemaValidity (successful/(successful+failed events)),
  classification counts, rolePacks built. Scripted arms are harness
  self-tests (`evidenceKind: "scripted"`), not model evidence.
- `src/lab/reviewer-calibration.ts`: `CalibrationStore` (atomic JSON records
  `<runId>.json` + `latest.json`, list/get, runId path-traversal validation,
  schemaVersion check) and `evaluatePromotion`/`buildCalibrationRecord`:
  scripted evidence always DENIED; live evidence is PROMOTED only when
  cases ≥ 2, precision ≥ 0.6, recall ≥ 0.6, FPR ≤ 0.25, quorum ≥ 0.95,
  schema validity ≥ 0.95, and precision/recall are not more than 0.05 below
  the baseline arm; otherwise HOLD with explicit reasons. Decisions are
  advisory — DEFAULT_ROUTES is never mutated by the store or benchmark.
- `runs/reviewer-calibration-benchmark.ts`: CLI loading the dataset, indexing
  the fixture repo in-memory with Forge, building local loopback reviewer
  arms from `NIGHT_SHIFT_CALIBRATION_ARMS` (only `kind: "local"`; paid direct
  arms require a separate explicit opt-in), running the benchmark, saving a
  calibration record per arm, and printing metrics + promotion decisions.

Tests: `tests/critique-benchmark.test.ts` (4) — dataset validation; oracle /
noisy / silent / flaky scripted arms through the integrated pipeline (exact
TP/FP/FN, classification counts, role packs supplied, concurrency metadata,
partial critique failures -> quorum 0.875 / schema validity 0.875); keyword
normalization + file requirement + cross-critic dedupe; calibration store
round-trip/validation and promotion gate matrix (scripted deny, live
promote, low precision/FPR hold, baseline drop hold, low quorum/schema hold,
case-count hold, lenient thresholds promote, baseline-must-differ).

Live calibration run (2026-12-22, local Heretic Q5_K_M on llama-server 8181,
concurrency 2, maxOutputTokens 1536, `runs/calibration/heretic-q5km-c1-*.json`):

- Result: quorum 0, schemaValidity 0, precision 0, recall 0, TP/FP/FN 0/0/3.
  Both cases failed quorum at the critique stage: only 1-2 of 4 critics per
  proposal produced schema-valid critiques; the rest failed schema repair or
  made claims with unverifiable citations (hallucinated
  tests/budget-reservation.test.ts, src/evidence/run-log.ts, and an
  out-of-range src/cache.ts:2-4 slice).
- Promotion decision: HOLD (precision/recall/quorum/schema below thresholds).
  Default critique route remains the primary model. With only one live arm
  and a 2-case dataset the benchmark is an initial calibration point, not
  sufficient evidence for promotion; larger labelled sets and a stronger
  local reviewer (or constrained decoding) are needed before re-running.

## PR6b — strict JSON-schema enforcement, critic-failure quarantine, Qwen3.5-2B-Heretic on Radeon 890M

Implemented on top of PR6 (this branch):

- `src/lab/critique-schema.ts` — flat strict JSON schema (no `$ref/$defs`)
  matching the parseCritique contract: verdict enum support|challenge|reject,
  required weaknesses/missingConsiderations/citations/suggestedVerification/
  confidence [0,1]/speculative/findings, finding type enum
  design|performance|reliability|simplicity|security|other,
  additionalProperties:false at both levels. `buildCritiqueResponseFormat({
  allowedCitations })` injects a sorted, sanitized enum of
  repository-relative file paths into critique-level and finding-level
  citation items, so llama.cpp GBNF constrained decoding cannot emit a
  citation outside the case repository. Empty/unsafe-only lists fall back to
  plain string citations.
- `src/routing/local-openai.ts` — `LocalProviderOptions.responseFormat`
  override sent verbatim as `response_format` (default `{type:"json_object"}`
  when jsonMode, omitted when jsonMode false).
- `src/lab/brokered-evolution.ts` — `localResponseFormat` option passed to the
  local provider, so every critique call on the local backend carries the
  strict schema.
- `runs/reviewer-calibration-benchmark.ts` — builds the schema enum from the
  case repo files (`collectRepositoryFiles`) and applies it to all local arms.
  `runs/critique-concurrency-bench.ts` — `NIGHT_SHIFT_BENCH_SCHEMA=1` enables
  the same schema built from repository files.
- `src/lab/critique-benchmark.ts` — single-critic failure quarantine: the
  benchmark runs cases with `minCritiquesPerProposal: 1` so one or two failed
  critics no longer zero out case-level metrics; `quorumCompletion`
  (received/expected), `schemaValidity` and `critiqueFailures` are still
  measured and the promotion gate still requires quorum >= 0.95. Production
  missions keep the 3/4 quorum gate unchanged. New test: 2 failed critics per
  case -> 6/8 received, quorumCompletion 0.75, schemaValidity 0.75, recall
  still 1.0 (metrics computed from surviving critics).

Server + model (measured):

- llama.cpp rebuilt at commit 20ec61b with `-DGGML_VULKAN=ON` (CPU build
  retained separately): `~/src/llama.cpp/build-vulkan/bin/llama-server`.
- Model: `Abiray/Qwen3.5-2B-heretic-GGUF` file
  `Qwen3.5-2B-heretic-Q6_K.gguf`
  (1,556,390,272 bytes,
  sha256 `ab648f353629cf028600f06eada05a867658666f52b490fa8a15bda67f424557`).
- Device: `Vulkan0: AMD Radeon 890M Graphics (RADV GFX1150) (17923 MiB)`.
  The server process holds `/dev/dri/renderD128` open; a 400-token probe
  generated at ~37 tok/s (prompt ~142 tok/s).
- Launch (port 8181 because 8080 is Skyvern on this host):

      ~/src/llama.cpp/build-vulkan/bin/llama-server \
        -m /home/jake/models/Qwen3.5-2B-heretic-Q6_K.gguf \
        -a qwen3.5-2b-heretic-q6_k --no-mmproj \
        --host 127.0.0.1 --port 8181 --device Vulkan0 \
        -ngl 99 -fa on -np 4 -c 32768 -kvu --cache-reuse 256 -cb \
        --temp 0.15 --top-p 0.9 --min-p 0.05 --repeat-penalty 1.05 \
        --no-ui --reasoning off

  Server log: `kv_unified = 'true'`, `n_slots = 4`,
  `n_ctx_slot = 32768`, prompt sharing between slots enabled.
  `--cache-reuse 256` is explicitly reported as "not supported by this
  context, it will be disabled" by this llama.cpp context (honest note — the
  unified KV cache + slot prompt sharing are active instead).
- Runtime check: OK (modelListed, completion, loopback-only ss binding,
  modelFile sha256 verified).

Live calibration result (record
`runs/calibration/heretic-2b-q6k-c4-gpu-2026-12-22T23-07-44-549Z.json`,
concurrency 4, maxOutputTokens 1536, strict schema with 3-file citation enum):

- quorumCompletion 1.0 (8/8 critiques per case), schemaValidity 1.0,
  critiqueFailures 0, errors [], verdictAccuracy 1.0, recall 1.0
  (TP 3, FN 0), **precision 0.0385, falsePositiveRate 0.9615 (75 false
  positives)**.
- Promotion decision: HOLD (precision 0.0385 < 0.6, FPR 0.9615 > 0.25).
  Schema enforcement eliminated the schema/citation error class and the
  quarantine preserved full case metrics, but the 2B model over-reports
  dozens of irrelevant findings per critique. Because the enum forces every
  citation to a real repository file, those findings classify as SUPPORTED
  at the evidence layer — the benchmark's labelled false-positive count is
  what exposes them. Default critique route stays on the primary model.
- First 2B run (before explicit `--device Vulkan0`, record
  `heretic-2b-q6k-c4-2026-12-22T23-01-44-697Z.json`): quorum 1.0, schema 1.0,
  verdictAccuracy 0.875, precision 0.04 (72 FP) — same conclusion.

20-critique concurrency benchmark with schema (`NIGHT_SHIFT_BENCH_SCHEMA=1`,
concurrency 4, repo citation enum 190 files; record
`runs/critique-concurrency-bench-2b-schema-2026-12-22.json`):

- 20/20 ok, 0 failed, 0 timeouts, **20 provider calls (zero repairs)**,
  max simultaneous HTTP 4, cycle 134,219 ms (p50 25.4 s, p95 28.9 s per
  critique), completion tokens 11,660 (avg ~583/critique), broker USD 0,
  open reservations 0. Schema enforcement made the lane zero-error; the
  remaining cost is verbosity (~580 completion tokens per critique), so a
  tighter output contract or smaller output cap would cut cycle time.

## Live concurrency benchmark (PR4, 2026-12-22, measured)

Runner: `runs/critique-concurrency-bench.ts` against the local Heretic server
(127.0.0.1:8181, llama.cpp 20ec61b, Q5_K_M, route maxOutputTokens 1024,
timeoutMs 60000) with 20 independent critique jobs per concurrency level.
Raw samples: `runs/critique-concurrency-bench-live-2026-12-22.json`.

| Concurrency | Cycle ms | ok/20 | failed | timeouts | max simultaneous HTTP | provider calls | p50 latency ms | p95 latency ms | prompt/comp tokens | broker USD | open reservations |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 52,717 | 7 | 13 | 0 | 1 | 28 | 3,116 | 4,816 | 7,952 / 2,088 | 0 | 0 |
| 4 | 34,409 | 4 | 16 | 0 | 4 | 28 | 7,756 | 10,722 | 6,856 / 2,700 | 0 | 0 |
| 5 | 31,958 | 5 | 15 | 0 | 5 | 28 | 9,592 | 13,640 | 7,124 / 2,128 | 0 | 0 |
| 8 | 39,902 | 7 | 13 | 0 | 8 | 28 | 17,561 | 23,451 | 7,668 / 1,972 | 0 | 0 |

Observations (measured, not estimates):

- Concurrency 5 had the shortest cycle; concurrency 8 was slower than 4 and 5
  (llama-server reports 4 slots, so extra requests queue). Latency p50/p95
  rises with concurrency as expected.
- Zero scheduler timeouts and zero broker failures in every configuration;
  broker committed USD 0 (zero-priced local route), tokens committed, 0 open
  reservations after every run.
- 28 provider calls for 20 jobs = 20 initial critiques + 8 bounded repair
  attempts. All 13-16 failures per run are **model JSON-contract violations**,
  not transport or scheduling failures: the Q5_K_M 0.8B model frequently
  returns `"citations": "s..."` (a string) instead of `string[]`
  (reproduced directly against the server: 2 of 4 raw probes returned a
  string), which the strict critique parser correctly rejects. No
  configuration reached the 20/20 quorum, so `pickBestOperatingPoint`
  returned no recommendation.
- Implication for PR5/PR6: the critique contract needs constrained schema
  generation and/or schema-shape repair guidance before Heretic can meet
  quorum; the default critique route stays on the primary model.

## Out of scope here (later PRs)

- PR5: structured critique schema, evidence validation and finding
  classification (CONFIRMED/SUPPORTED/HYPOTHESIS/CONTRADICTED/UNVERIFIABLE).
- PR6: reviewer calibration store and labelled benchmark comparing primary
  alone vs primary+ordinary Qwen3.5-0.8B vs primary+Heretic vs parallel
  Heretic; promotion of Heretic to default only if measured evidence justifies
  it.
- PR7: role-specific Forge context wired through the PR4 `contextFor`
  interface (proposal, critique and synthesis).
