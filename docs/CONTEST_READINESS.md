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
| 1. Real Omega integration (reason, plan, delegate, roles, handoffs) | Omega agents, narrow tools, `createOmega`/`app.run`, brokered provider, checkpointed workflow | 4 keyless Omega tests + full suite (28 tests) | No live provider demonstration | Live run still blocked on user-supplied provider key; real handoff quality and full workflow require live verification |
| 2. Real Tirion execution (build, modify, commit, test, fix) | Brokered subprocess runner + env scrub | Spawn-gate + scrub tests | No | **Blocker:** Tirion CLI installed + first real repair job through the broker |
| 3. Hard safety boundary (rate, spend, concurrency, reservations, kill switch) | Yes — persistent broker | 11 adversarial tests, 24 total passing | `npm run broker:demo` all PASS Dec 17 | Done for this milestone; re-verify after crew wiring |
| 4. Autonomous resilience (6h run, kill, restart, no repeat, no budget reset) | Checkpoint store + TTL reaping | Checkpoint + crash-recovery tests | No | Scheduled Dec 21–22; needs live crew first |
| 5. Presentation (demo, architecture, SonarQube, history, honest report) | Docs + evidence table | CI (typecheck/test/build) | No | **Blocker:** SonarQube Cloud binding + passing gate on `main`; demo Dec 22 |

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
- [ ] SonarQube gate status checked (once bound)
- [ ] Highest-priority blocker named for the next work session

## Highest-priority blockers (Dec 17 audit)

1. **SonarQube Cloud binding** — repo config and CI scan are prepared;
   still needs Cloud project import, `SONAR_TOKEN` GitHub secret, and a
   passing gate on `main`. See `docs/SONARQUBE.md`. This cannot be
   completed from this sandbox because repository secret access returned
   403 and no Sonar token is present.
2. **Live Omega verification** — the agents and brokered `runAgent`
   integration are implemented and keyless-tested. Set
   `OMEGA_MODEL_API_KEY`, `OMEGA_MODEL_BASE_URL`, and `OMEGA_MODEL` (see
   `docs/OMEGA.md`), then run a supervised call with a small budget.
3. **Tirion CLI + first brokered repair job** — install Tirion, run one
   real bounded repair through `runTirion({ broker })`, capture the diff,
   verify with tests + gate. This remains blocked: `tirion` is not
   installed in the sandbox.
4. **End-to-end handoff/recovery demonstration** — run a live multi-role
   job, interrupt it mid-step, restart from checkpoint, and verify no
   completed role repeats and the broker budget does not reset.
