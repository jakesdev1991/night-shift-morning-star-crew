# Contest evidence

Night Shift (WeMakeDevs), Dec 17-23, 2026. Deadline Dec 23, 1:29 PM EST.
Last updated: **Dec 22, 2026 (evening UTC)**.

Each claim is classified **implemented / tested / demonstrated**. A passing
build is not proof of autonomous operation, and offline tests are not a
live-run demonstration. Daily detail lives in
[`docs/CONTEST_READINESS.md`](CONTEST_READINESS.md).

| Requirement | Evidence | Status |
| --- | --- | --- |
| Public repo started during hackathon | This repository, commit history | Done at creation |
| Built with Tirion (main tool) | Tirion commits/diffs from first implementation onward; `docs/tirion-live-test.md` | In progress; supervised Tirion repair runs remain gated on live-provider per-call metering |
| Agents run on Omega | `src/crew/` roles and handoffs; supervised live smoke 2026-12-22T14:06Z: 5/5 role proposals, 20/20 peer critiques, 4/4 synthesis variants ([log](smoke-2026-12-22T14-06-02-659Z.jsonl), [morning report](smoke-2026-12-22T14-06-02-659Z-report.md)) | Demonstrated (proposal → critique → synthesis); tournament ended `blocked` because the smoke evaluator supplies `unknown` gates by design — not a successful end-to-end mission |
| SonarQube Cloud gate | [Dashboard](https://sonarcloud.io/dashboard?id=jakesdev1991_night-shift-morning-star-crew). Quality-gate API returns `OK` for `main` and for PRs #41, #42, #43, #44 (`/api/qualitygates/project_status`, checked Dec 22 2026) | Tested + verified via API on those commits; re-check on the final submission commit |
| Safety broker: budget, RPM, kill switch, reservations | `src/safety/`, `docs/BROKER.md`, `npm run broker:demo`, `tests/broker-adversarial.test.ts` | Implemented + tested (incl. byte upper-bound reservation, zero-usage fallback, per-call `onSettle` audit records in PR #42) |
| Lean formal budget model + trace replay | `formal/NightShiftBudget.lean`, `src/safety/ledger-trace.ts`, `src/verification/lean-trace.ts`; CI "Lean kernel-check of budget invariants" passes on PRs #42 and #43 | Kernel proof passed; proves the abstract ledger, not the TypeScript refinement or vendor spend |
| Tirion per-call metering | `src/execution/brokered-proxy.ts` (loopback OpenAI-compatible gateway through `SafetyBroker`), `runMeteredTirion`, `tests/tirion-metering.test.ts` | Implemented + tested against a loopback upstream with the real `tirion 0.5.0.983` binary (1 metered request, 47 tokens, matches Tirion's own 42/5 report). **Not demonstrated against live NVIDIA** — `TIRION_PER_CALL_METERING === false`; unattended Tirion stays disabled |
| Portable evidence capsule | `src/evidence/capsule.ts`, `docs/EVIDENCE_CAPSULES.md`, `npm run capsule:demo` | Offline creation and tamper detection tested; hashes are not signatures |
| Interruption / recovery | `tests/pull-the-plug.test.ts` (SIGKILL + restart), `tests/evolution-checkpoint.test.ts` (kill mid-critique/synthesis, corrupt checkpoint fallback, foreign checkpoint ignored, mission resume), `tests/tirion-evaluator.test.ts` (arena resume) | Implemented + tested offline with deterministic fault injection; **not demonstrated in a live provider run** |
| 6+ hour unattended run with log | — | **Not done.** No qualifying run exists; unattended paid execution is gated on the live Tirion metering demonstration |
| Demo video <= 3 minutes | Link added before submission | Not recorded yet |
| Morning report | `src/reporting/run-report.ts`; reports for every committed smoke in this directory | Implemented + tested; produced from real smoke logs (see 14:06Z report, which concedes `tournament: no winner`) |
| Feedback form on Tirion + Omega | Submitted with project | Dec 22-23 |
| Other AI tools disclosed | README "AI tools used" | Done |

## What the 14:06Z smoke does and does not prove

Proves: the repaired evolution pipeline ran end to end through proposals,
critiques and synthesis against live NVIDIA NIM; the hash-chained run log
verified (95 events); the broker drained to zero open reservations; the
morning report was generated from that log and states the failure honestly.

Does not prove: a winning candidate (the smoke evaluator returns `unknown`
gates, so the tournament is correctly `blocked`), candidate implementation
by Tirion, or candidate-bound SonarQube verification. Those belong to the
candidate arena and require a supervised live run with real gates.

## Merged hardening stack (Dec 22, 2026 · main `67224f7`)

All four PRs below are merged into `main`; `main` now runs **259/259** tests
with typecheck, build, coverage, SonarQube Cloud gate (`OK` via the public
quality-gate API) and the Lean kernel-check green.

| PR | Branch | What it fixed | Local tests | CI |
| --- | --- | --- | --- | --- |
| [#41](https://github.com/jakesdev1991/night-shift-morning-star-crew/pull/41) | `fix/audit-quorum-citation-integrity` | Repairs 9 failing tests: explicit `repoRoot`, repo-backed citation validation (incl. proposal evidence, symlink/line-range), mandatory durable audit sink, fail-closed reports | 234/234 | green (test, sonar, SonarCloud gate, gitleaks) |
| [#42](https://github.com/jakesdev1991/night-shift-morning-star-crew/pull/42) | `fix/safety-accounting` | Byte upper-bound input reservation, zero-usage fallback, `onSettle` per-call audit record, runner settlement events | 230/230 | green (+ Lean kernel-check) |
| [#43](https://github.com/jakesdev1991/night-shift-morning-star-crew/pull/43) | `fix/tirion-metered-proxy` | Loopback SafetyBroker proxy metering Tirion's HTTP requests per call; sandboxed executor on the same path | 230/230 | green (+ Lean kernel-check) |
| [#44](https://github.com/jakesdev1991/night-shift-morning-star-crew/pull/44) | `fix/evolution-checkpoint` | Durable per-stage evolution checkpoints + fatal critique stop | 242/242 | green |

`main` before the stack (`abd18f6`) had 213 passing tests.
