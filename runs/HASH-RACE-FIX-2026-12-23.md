# HASH RACE FIX — RunLog cross-process append locking (2026-12-23)

Owner: Jacob. Window: 09:12–12:30 EST (hard contest deadline 13:29 EST).
Branch: `fix/runlog-cross-process-lock` off `origin/main` (base `d2c6798`, PR #71 merged).
Worktree: `/home/jake/ns-hashrace` (separate from the main checkout; live runs smoke7/smoke8, docs, demo, continuation runs untouched).

## Problem (found edge case, stated plainly)

`RunLog` (`src/evidence/run-log.ts`) serialized appends within one process (promise queue) but not across processes. Two processes appending to one JSONL path each held their own `tail`/`seq` in memory, so both could write `seq N+1` and a `prevHash` from a stale tail, producing a log that fails `verifyRunLog` (`seq X, expected Y` / `prevHash mismatch`). PR #71 (merged, main `d2c6798`) removed a redundant second verification read but added no cross-process locking.

## Fix — IMPLEMENTED

`src/evidence/run-log.ts`:

- Exclusive lock file `<logPath>.lock` created with `open(path, "wx")` (O_EXCL). Lock record: `{ pid, host, token, at }`.
- Bounded wait (default 15 000 ms, poll 10→100 ms backoff); on timeout the append rejects with `timed out after Nms waiting for run log lock <path>` — no silent corruption.
- After create, the lock content is read back and the random token verified; if a stale-lock racer reclaimed our just-created file, the writer treats it as contention and retries.
- Stale-lock handling:
  - same host, owner pid dead (`process.kill(pid, 0)` → ESRCH) → reclaimed immediately;
  - same host, owner pid alive (or EPERM) → never stolen, wait/timeout;
  - unparseable content → reclaimed only if file mtime older than `lockStaleMs` (default 30 000 ms);
  - foreign host → never stolen (liveness cannot be tested).
  - Reclaim is atomic: `rename(lock, aside)` then inode check against the stat used for the stale decision; if a fresh lock was raced in, it is hard-linked back before the aside copy is unlinked.
- Release in `finally` on every path (success, integrity failure, write error); both append and release errors are preserved, append error wins. Release only unlinks a lock whose token still matches ours.
- Under the lock, `refresh()` re-reads the file when size/mtime changed since the last verified snapshot, fully re-verifies the chain (same `verifyRunLogRaw`), and adopts the true `tail`/`seq` before building the next event. Unchanged size/mtime is a no-op (single-writer fast path, no extra read per append).
- Hash-chain format, event shape, redaction, verification and `readRunLog` are unchanged: existing logs verify exactly as before.

## Tests — TESTED

New `tests/run-log-concurrency.test.ts` + fixture `tests/fixtures/run-log-writer.mjs` (real child processes via `process.execPath`):

1. Two OS processes × 40 events each to one log: `verifyRunLog` valid, 80 events, seq exactly 1..80 unique and contiguous, 40 events from each worker (no loss), no lock file left.
2. Two in-process `RunLog` instances on one path, 15 each interleaved: valid, seq 1..30.
3. Fresh handle extends another writer's chain (seq 2, prevHash = first hash).
4. Live-pid lock: never stolen, append rejects `/timed out/`, lock content identical, log not created.
5. Foreign-host lock older than stale threshold: never stolen, times out.
6. Dead-pid lock: reclaimed, append succeeds, lock removed.
7. Unparseable lock: fresh not stolen (times out); old mtime reclaimed.
8. Failed append releases the lock: path is a directory; plus read-only file (EACCES) when not root — no `.lock` left.

Pre-fix reproduction: the same test file run against `origin/main` `d2c6798` (before the fix) fails the cross-process test with
`line 2: seq 1, expected 2; line 2: prevHash mismatch; line 4: seq 2, expected 3; ...` — confirming the race exists on main.

## Status table

| Item | State |
| --- | --- |
| Cross-process lock implemented | IMPLEMENTED |
| Lock unit + real-child-process concurrency tests | TESTED (local) |
| Full local suite / typecheck / build / coverage | TESTED (local) |
| CI + Sonar green, PR merged to main | DONE — PR #75, merge commit `cd5f09d9064e66f770189063beb4f58e6d5dc86e`, merged 2026-12-23 14:28:16Z (09:28 EST) |
| Live six-hour/smoke runs re-verified with the fix | NOT DEMONSTRATED (live runs are on distinct paths and were intentionally not interrupted) |

## Merge evidence (PR #75)

- PR: https://github.com/jakesdev1991/night-shift-morning-star-crew/pull/75
- Checks at merge: `test` pass, `sonar` pass, `SonarCloud Code Analysis` pass, `gitleaks` pass (no Lean job triggered — paths filter excludes `src/evidence/`).
- SonarCloud API (`/api/qualitygates/project_status?projectKey=jakesdev1991_night-shift-morning-star-crew&pullRequest=75`): status OK — new_reliability_rating 1, new_security_rating 1, new_maintainability_rating 1, new_coverage 89.3, new_duplicated_lines_density 0.0, new_security_hotspots_reviewed 100.0; open issues 0.
- Merged main `cd5f09d` re-verified locally: `npm run typecheck` exit 0, `npm test` 385/385 pass.
- Local gates before push: typecheck PASS, test 385/385, build PASS, test:coverage PASS (`run-log.ts` 93.33% line / 89.29% branch).

## Not verified / limits

- No live smoke or six-hour run was executed against the new lock in this session (by instruction, live runs were not interrupted and no live provider calls were made). The cross-process behavior is proven by real child processes over a shared file, not by a live mission.
- Foreign-host locks are never reclaimed by design; a crashed writer on a different host would need manual removal before `lockWaitMs` expiry (15s default) times out the append.
- The lock is a local-filesystem lock; it assumes POSIX O_EXCL semantics on a shared local filesystem (not NFS).
