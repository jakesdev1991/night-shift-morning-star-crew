# Contest readiness — daily audit tracker

Deadline: **Dec 23, 2026, 1:29 PM EST**. Audited daily through the
deadline. Each row is tracked as **implemented / tested / demonstrated**
separately: a passing TypeScript build is not proof of autonomous
operation, and a successful six-hour run is not proof of crash recovery.
Each claim gets its own evidence.

## Calendar

| Date | Milestone |
| --- | --- |
| Dec 17–19 | Broker built + adversarially tested (this milestone); SonarQube Cloud bound |
| Dec 20–21 | Working end-to-end Omega + Tirion crew; fix integration failures |
| Dec 21–22 overnight | Six-hour unattended run + interruption/recovery evidence |
| Dec 22 | Morning report, demo rehearsal, retry if necessary |
| Dec 23, 1:29 PM | Submission deadline |

## Five dimensions

| Dimension | Implemented | Tested | Demonstrated | Evidence / blocker |
| --- | --- | --- | --- | --- |
| 1. Real Omega integration (reason, plan, delegate, roles, handoffs) | Omega agents, narrow tools, `createOmega`/`app.run`, brokered provider, checkpointed workflow | 4 keyless Omega tests + full suite (37 tests) | No live provider demonstration | Live run still blocked on user-supplied NVIDIA NIM key; real handoff quality and full workflow require live verification |
| 2. Real Tirion execution (build, modify, commit, test, fix) | Process launch gated; known keys scrubbed; per-call metering not implemented | Spawn-gate + env-scrub tests only | No | **Safety blocker:** do not run unattended until Tirion internal calls are proven brokered and actual usage is metered |
| 3. Hard safety boundary (rate, spend, concurrency, reservations, kill switch) | Persistent broker + hash-chained token/USD ledger trace + Lean replay adapter; not a proof of TypeScript or vendor spend | 11 broker adversarial tests + 5 trace unit tests + 2 capsule tests; Lean 4.32 checked static theorems and accepted valid / rejected over-budget runtime trace smoke (run 50186479267) | `npm run broker:demo` all PASS; deterministic dynamic Lean proof/rejection smoke observed green | Add external rollback anchor before claiming tamper-proof history; no provider invoice guarantee |
| 4. Autonomous resilience (6h run, kill, restart, no repeat, no budget reset) | Checkpoint store + TTL reaping | Checkpoint + crash-recovery tests | No | Scheduled Dec 21–22; needs live crew first |
| 5. Presentation (demo, architecture, SonarQube, history, honest report) | Docs + evidence table | CI (typecheck/test/build) | No | **Blocker:** passing SonarQube gate on `main` and publicly accessible dashboard not verified; demo Dec 22 |

## Daily audit checklist

Run each day and update the table above:

```bash
npm run typecheck
npm test
npm run build
npm run broker:demo
npm run broker:status
```

- [ ] Typecheck, tests, and build green on `main`
- [ ] Broker demo all PASS (concurrency, restart, kill switch, crash recovery)
- [ ] No regressions in implemented/tested/demonstrated columns
- [ ] SonarQube gate status checked on the submission commit
- [ ] Highest-priority blocker named for the next work session

## Status update (Dec 21, evening)

Merged to main: PR #21 (evidence spine + code intelligence), PR #22
(multi-round Omega evolution), PR #23 (Tirion candidate arena with
commit-bound gates). Main is green (149/149 tests). Candidate gate
evidence must now cite the candidate commit + diff SHA-256 or it fails
closed; stale Sonar-from-main cannot certify a candidate. Pull-the-plug
drill passes locally. Symbol-aware context is wired into
runEvolutionMission via the optional `intelligence` option; the run log
chains into the mission via `runLog`. Tirion remains NOT per-call
metered (`TIRION_PER_CALL_METERING === false`, enforced by test);
unattended Tirion remains blocked.

## Integration pass (Dec 21, late)

- Mission controller can now run the native multi-round evolution path
  (`runEvolutionMission({ native: ... })`) alongside the legacy planner
  adapter; every proposal/critique/variant/gate is appended to the
  hash-chained run log.
- `createBrokeredEvolution` wires the five roles through the brokered
  provider with strict JSON parsing; originals are preserved verbatim.
- Candidate-specific Sonar verification (`verifyCandidateSonar`) fails
  closed: no analysis for the candidate revision, or a non-OK gate, blocks
  the candidate. A green main-branch gate no longer suffices.
- Candidate test execution runs under bubblewrap (read-only root, writable
  worktree + /tmp, no network) when available; `NIGHT_SHIFT_ALLOW_UNSANDBOXED=1`
  is required to opt out.
- RunLog now re-verifies the full chain before the first append and
  serializes concurrent appends.
- Broker default RPM is now 40, matching the intended global limit.
- Still true: Tirion per-call metering does not exist; unattended Tirion
  remains blocked. The six-hour run has not happened.

## Smoke #2 findings (Dec 21, post-#28)

Second live smoke: 1/5 roles produced a usable proposal (reliability),
two were quarantined (empty changes), two hit the budget cap in retries,
$3.92 spent, drain never called (smoke runner did not pass settle) — all
addressable in PR targeting token waste and settlement proof:

- Role output contracts now require non-empty changes or an explicit
  {decline: true} decline; declines are recorded and do not consume retries.
- Per-stage output budgets (proposal 1500 / critique 700 / synthesis 2048
  tokens); one cheap repair pass on malformed output instead of a full
  re-generation; broker hard-stops are never retried.
- Morning report now counts proposals/critiques/variants as completed
  stages, surfaces declined proposals, retries, tournament outcome, and
  verifies the log chain (integrity line in Notes).
- Smoke runner drains the broker before writing the report and uses HEAD
  as the base commit; local recall reads prior logs.
- Still true: critique and synthesis have NOT been exercised live;
  six-hour run not started; candidate implementation (Tirion) out of scope.

## Routing layer (Dec 21, late)

Optional LiteLLM routing behind the broker landed (src/routing/): Omega picks
the work, SafetyBroker decides whether and whether it is affordable, LiteLLM
may only choose which deployment serves a stage — never retries, fallbacks,
or cross-account failover (enforced by lint + route validation; see
docs/ROUTING.md). Defaults are unchanged (all stages direct NIM). No live
LiteLLM traffic has been run; accounting remains reservation-based, not
provider-invoice-true.

## Routing hardening (Dec 22)

Pre-enablement fixes landed for the LiteLLM routing layer: direct routes
must name the provider's actual model; aliases are bound to account pools
(A/B) with no cross-account routing; every route carries explicit pricing
(no fallback rate); proxy config lint is a real YAML parse that rejects
nested retry/fallback policies; per-dispatch route events are awaited and
recorded (route.dispatch/route.dispatch_success/route.dispatch_error).
Still unproven: a live LiteLLM call; no routing config should be enabled
for a live run until a supervised proxy-in-the-loop test passes.

## Highest-priority blockers (engineering-first audit)

1. **Per-call spend enforcement** — the Omega wrapper now retains the
   reservation when usage is incomplete or malformed, validates output caps,
   and falls back to token pricing for invalid reported costs (covered by
   offline tests). This improves accounting but does not establish a hard
   spend boundary: the input estimate may be low, and a provider call that
   fails after incurring charges currently releases its reservation. Omega's
   broker wrapper currently uses
   estimates when the provider does not report cost, and the broker records
   overages only after a call. Establish conservative output caps and
   provider-specific pricing/accounting; no unattended paid run until the
   hard boundary is demonstrated.
2. **Tirion isolation/metering** — current code gates process launch and
   scrubs known keys, but does not prove Tirion's internal model calls pass
   through the broker. Keep unattended Tirion disabled until a supported
   integration is proven and tested.
3. **Workflow semantics** — add deterministic-provider tests for accepted,
   missing, and conflicting handoffs; validate failure paths, timeout,
   cancellation, checkpoint corruption, and restart around in-flight steps.
4. **Live evidence, later** — only after the internal safety and workflow
   gates are complete should dashboard access, user-supplied keys, live
   model verification, Tirion availability, or overnight runs be attempted.
   Those steps remain explicitly pending and are not blockers for this
   code-hardening pass.

## Sonar check observation (updated Dec 21, 2026)

Earlier observation (Dec 20) recorded a failed Sonar workflow on main
(run 50658672484). After PR #20 merged, the latest main-branch checks
(push run 50675869009, 2026-12-20T20:27Z) report **SonarQube Cloud: success**
and SonarCloud Code Analysis: success, alongside CI and gitleaks success
(verified via `gh api .../commits/main/check-runs` on Dec 21, 2026). A green
check run is not the same as a verified quality-gate dashboard view; confirm
the SonarCloud dashboard gate conditions for the submission commit before
claiming the gate passes. Note the earlier failure was superseded by PR #20,
which was specifically a Sonar reliability fix.


## Pricing honesty note (Dec 22, 2026)

Broker accounting uses sourced market rates, not inflated bounds:
Nemotron 3.5 Super VL 120B at $0.10/M input and $0.40/M output,
Lightning 30B at $0.025/$0.10, Nano 30B at $0.06/$0.24, Ultra 550B
at $0.60/$2.40 (Hugging Face Inference Providers listings checked
Dec 21, 2026; NVIDIA NIM itself is free for the developer program).
Qwen4-35B and Laguna XS use a labeled comparable 30B-class estimate.
A ~395k-token supervised smoke therefore accounts at roughly ten
cents. Earlier logs before this correction used rates roughly
75-100x too high and overstate cost; token counts in those logs are
unaffected.

## Dec 22, 2026 — hardening stack merged (main `67224f7`)

Merged: PR #41 (evolution evidence/quorum/citation hardening + 9-test
repair), PR #42 (byte upper-bound reservation, zero-usage fallback,
per-call `onSettle` audit record), PR #43 (loopback SafetyBroker proxy
metering Tirion per call), PR #44 (durable evolution checkpoints + fatal
critique stop). `main`: 259/259 tests, typecheck, build, coverage,
SonarQube Cloud gate `OK` (API), Lean kernel-check green.

Classification after the merge:

| Capability | Implemented | Tested | Demonstrated |
| --- | --- | --- | --- |
| Omega proposals → critiques → 4 synthesis variants | Yes | Yes (234/242 on branches; 259 on main) | Supervised live smoke 2026-12-22T14:06Z: 5 proposals, 20 critiques, 4 variants, 346,823 tokens / $6.91 accounted at pre-correction rates (actual approx $0.09 at sourced rates), log VALID (95 events), broker drained to 0 |
| Tournament selects a winner on real gates | Yes — candidate arena wires implementation → isolated worktree → typecheck+tests → diff review → candidate-bound Sonar via draft PR → merge decision (`runs/arena-cycle.ts`) | Yes (offline: `tests/candidate-arena.test.ts`, `tests/candidate-rounds.test.ts`) | **Yes** — bounded arena smoke 2026-12-23 on `d2c6798` selected winner `candidate-minimal-risk-3` on real gates (`tests:pass`, `sonar:pass`, `review:pass`) and merged PR #78 as `aa56e3c`; a second smoke on `56ca477` selected the same candidate on real gates but its auto-merge failed on draft PR #80 (before PR #74) |
| Tirion per-call metering | Loopback brokered proxy (default path for `runTirion` with a broker; sandboxed executor too) | Yes — real `tirion 0.5.0.983` subprocess against a loopback upstream, 1 request / 47 tokens, agrees with Tirion's own 42/5 report | **No** live-provider demonstration; `TIRION_PER_CALL_METERING === false`, unattended Tirion disabled |
| Spending boundary | Byte upper-bound reservation, output cap clamp, zero/missing usage charges reservation, kill switch before reservation, `onSettle` reconciliation records | Adversarial tests | Not a vendor-invoice guarantee; provider-account spend caps remain operator-configured |
| Crash recovery | Transactional checkpoints for crew workflow and evolution stages; broker TTL reaping | Fault-injection tests (kill mid-critique/synthesis, corrupt checkpoint fallback, SIGKILL pull-the-plug) | Offline only; no live interruption/restart run yet |
| Candidate arena (Tirion + tests + candidate-bound Sonar) | Yes — `src/lab/candidate-arena.ts`, `src/verification/winner-merge.ts`, `src/verification/github-pr.ts`; implementation stage in `src/lab/candidate-implementer.ts`; runners use it via `runs/arena-cycle.ts` | Offline tests (`tests/candidate-arena.test.ts`, `tests/candidate-rounds.test.ts`) cover patch apply, isolated worktree, real checks, diff review, PR/Sonar polling, merge refusal and merge | **Yes** — live arena smokes on 2026-12-23 with real gates: `d2c6798` merged PR #78 as `aa56e3c`; `56ca477` selected winner `candidate-minimal-risk-3` (PR #80 Sonar `OK`) but its merge failed while PR #80 was a draft |

### Current blockers (in order)

1. **Winner merge on a base with PR #74** — live winner selection on real
   gates is demonstrated (smoke8 on `56ca477`: winner `candidate-minimal-risk-3`,
   `tests:pass`, `sonar:pass`, `review:pass`, PR #80), and a gate-checked
   winner merge is demonstrated on `d2c6798` (PR #78 merged as `aa56e3c`).
   Smoke8's own merge failed because its PR was still a draft (PR #74
   postdates that base); PR #80 is still open as a draft.
2. **Live-provider Tirion per-call metering** — loopback path verified;
   one supervised live Tirion run through the proxy is required before
   `TIRION_PER_CALL_METERING` can flip and before any unattended Tirion.
3. **Six-hour unattended run** — blocked on 2 and budget authorization.
4. **Provider-account spend caps** — operator-configured, not code-enforced.
5. **Demo video (≤3 min)** and feedback form — not yet recorded/submitted.
