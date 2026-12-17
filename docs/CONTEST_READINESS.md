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
| 1. Real Omega integration (reason, plan, delegate, roles, handoffs) | Roles + handoff rules only | Handoff unit tests | No | **Blocker:** live `runAgent` execution + brokered model calls (next milestone) |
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

## Highest-priority blockers (Dec 17)

1. **SonarQube Cloud binding** — import the repo, set `SONAR_TOKEN`,
   confirm a passing gate on `main`. Nothing merges past a failed gate,
   so this unblocks the verification story.
2. **Live Omega execution** — wire `src/crew/omega.ts` to
   `@future-agi/omega-core` `runAgent` with brokered model calls, so
   Omega actually reasons, plans, and delegates instead of returning a
   role list.
3. **Tirion CLI + first brokered repair job** — install Tirion, run one
   real bounded repair through `runTirion({ broker })`, capture the diff,
   verify with tests + gate. This is the "Tirion proves it works" step.
