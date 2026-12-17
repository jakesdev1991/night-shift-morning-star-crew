# Safety broker

The broker is the single gateway for every model request. No unattended
agent call happens before it, and no agent can bypass it. This document
describes what is **implemented**, what is **tested**, and what still
needs to be **demonstrated** — a passing build is not proof of autonomous
operation, and each claim below names its own evidence.

## Enforcement order

Every call goes through `SafetyBroker.run()` (`src/safety/broker.ts`):

1. **Kill switch** — env `NIGHT_SHIFT_KILL_SWITCH=1` OR kill file exists.
   Checked on every call with no caching, so engaging it blocks a live
   broker immediately and survives a restart.
2. **Rate limit** — one global sliding-window RPM limiter for the whole
   crew. Hits are persisted, so a restart does not grant a fresh minute.
3. **Budget reservation** — `reserve()` checks the global hard stop AND
   the per-agent allocation cap before any provider is called. The
   reservation is persisted synchronously before the call starts.
4. **Call** — the provider (or Tirion subprocess) runs.
5. **Commit / release** — actual usage is committed and reconciled
   against the reservation; on failure the reservation is released.

`reserve()` is synchronous, so concurrent agents in one process serialize
on it: two simultaneous reservations can never jointly exceed the
remaining budget.

## Persistence and crash recovery

- Budget state (committed tokens/USD, open reservations, per-agent
  totals) lives in `runs/broker-state.json` (override with
  `NIGHT_SHIFT_STATE_FILE`). Rate hits live alongside it.
- Every mutation is written atomically (temp file + rename) before the
  call returns. A crash after `reserve()` cannot lose the reservation.
- Corrupt state **fails closed**: an unreadable file throws instead of
  resetting the budget to zero.
- Reservations left open by a crash are reaped after
  `NIGHT_SHIFT_RESERVATION_TTL_MS` (default 10 min) on the next startup.
  Committed spend is never reaped.
- Checkpoints (`src/persistence/`) persist completed steps separately, so
  a restart resumes without redoing finished work.

## Reconciliation

`commit()` records truthful actuals even when they exceed the estimate.
The returned `Reconciliation` reports reserved vs actual and flags
overage; `broker.lastReconciliation` exposes the most recent one. Future
reserves then block on the true total — history is never rewritten to
fit an estimate. Invalid actuals (negative, NaN, infinite) throw and
cannot leak or corrupt the reservation.

## Tirion boundary

`runTirion()` (`src/execution/tirion.ts`) requires a `SafetyBroker`
unless the operator sets `NIGHT_SHIFT_ALLOW_UNBROKERED_TIRION=1` for
supervised manual work. The Tirion subprocess always receives a scrubbed
environment: provider keys and `SONAR_TOKEN` are removed
(`PROVIDER_ENV_KEYS`, `scrubEnv()`), so Tirion cannot call a provider
outside the reservation that gated its spawn. A test scans `src/` for
direct provider imports outside the broker.

## Operator commands

```bash
npm run broker:status    # committed / reserved / kill state as JSON
npm run broker:kill      # engage the kill switch (file)
npm run broker:unkill    # disengage
npm run broker:recover   # reap stale reservations
npm run broker:demo      # adversarial scenarios, PASS/FAIL per check
```

## Evidence status

| Claim | Implemented | Tested | Demonstrated |
| --- | --- | --- | --- |
| Concurrent reserves never exceed budget | Yes | `tests/broker-adversarial.test.ts` + `broker:demo` | Demo run Dec 17 (this milestone) |
| Per-agent allocation enforced | Yes | Adversarial test | Demo run Dec 17 |
| Actuals reconciled vs reservations | Yes | Adversarial test | Demo run Dec 17 |
| Restart cannot reset spend/RPM/work | Yes | Adversarial test (budget + RPM + checkpoint) | Demo run Dec 17 |
| Crash orphans reaped by TTL | Yes | Adversarial test + `broker:demo` | Demo run Dec 17 |
| Kill switch blocks immediately | Yes | Adversarial test + `broker:demo` | Demo run Dec 17 |
| Tirion cannot bypass the broker | Yes | Adversarial test (spawn gate + env scrub + source scan) | Manual review Dec 17 |
| Six-hour unattended run | No | No | Scheduled Dec 21–22 |
| Pull-the-plug with the live crew | Partial (checkpoint store) | Checkpoint test | Scheduled Dec 21–22 |
| SonarQube gate passing on `main` | Workflow present | CI | Needs SonarQube Cloud binding |

"Demonstrated" here means the check was executed and observed passing in
this milestone. The overnight run and live pull-the-plug remain future
evidence — they are not claimed yet.
