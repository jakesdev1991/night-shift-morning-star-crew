# Safety broker

The broker is the single gateway for Omega `ModelProvider.generate()` calls that use the registered brokered provider, and — since PR #43 — for Tirion's provider requests: `runTirion()` with a broker starts a loopback OpenAI-compatible proxy that holds the real upstream key, accepts only a per-launch bearer token from the child, and runs every request through `SafetyBroker.run()` (reservation before dispatch, usage settled from the upstream's JSON/SSE usage, missing or zero usage charges the reservation). That path is verified against a loopback upstream with the real `tirion` binary; it has **not** been demonstrated against live NVIDIA, so `TIRION_PER_CALL_METERING` stays `false` and unattended Tirion is not approved. This document separates **implemented**, **tested**, and **demonstrated** evidence; a passing build is not proof of autonomous operation.

## Enforcement order

Every call goes through `SafetyBroker.run()` (`src/safety/broker.ts`):

1. **Kill switch** — env `NIGHT_SHIFT_KILL_SWITCH=1` OR kill file exists.
   Checked on every call with no caching, so engaging it blocks a live
   broker immediately and survives a restart.
2. **Rate limit** — one global sliding-window RPM limiter for the whole
   process. Calls wait in a bounded queue (default max 32, timeout 120s);
   callers may cancel while queued. Hits are persisted, so a restart does
   not grant a fresh minute. The queue and state file are not coordinated
   across multiple processes; run one broker owner per state file.
3. **Budget reservation** — `reserve()` checks the global hard stop AND
   the per-agent allocation cap before any provider is called. The
   reservation is persisted synchronously before the call starts.
4. **Call** — the broker-wrapped Omega provider runs. Tirion is currently a separate process-level gate, not a per-request metered provider route.
5. **Commit / release** — provider-reported usage is committed where available; otherwise configured estimates are used. On failure the reservation is released. An estimate is not a vendor billing guarantee; overage is recorded truthfully but cannot undo a charge already made.

`reserve()` is synchronous, so concurrent agents in one process serialize
on it: two simultaneous reservations can never jointly exceed the
remaining budget.

## Persistence and crash recovery

- Budget state (committed tokens/USD, open reservations, per-agent
  totals, and the hash-chained formal ledger journal) lives in
  `runs/broker-state.json` (override with `NIGHT_SHIFT_STATE_FILE`). Rate
  hits live alongside it.
- `npm run broker:proof` replays token and microdollar reserve/settle events
  against the pinned Lean ledger. It requires `NIGHT_SHIFT_FORMAL_PROJECT_DIR`
  and a built Lean/Mathlib toolchain; it fails closed when unavailable or
  when a trace exceeds capacity. USD use rounds upward and capacity downward.
  Legacy state migrates to a clearly marked incomplete-history baseline.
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
supervised manual work. With a broker, it starts `startBrokeredProxy`
(`src/execution/brokered-proxy.ts`) on 127.0.0.1:0, writes a per-launch
`TIRION_HOME` whose provider profile points at that proxy, removes known
provider keys from the child environment and hands it only a random
per-launch bearer token; `TIRION_OFFLINE=1` restricts Tirion to loopback.
Each request is model-pinned, output-capped, reserved before dispatch and
settled from the upstream's reported usage (missing/zero usage charges the
reservation). Requests are serialized so reconciliation cannot cross-talk.
The sandboxed candidate executor uses the same path inside bubblewrap.

Verified against a loopback upstream with the real `tirion 0.5.0.983`
binary (tests/tirion-metering.test.ts): one metered request, 47 tokens
committed, matching Tirion's own 42/5 report. **Not yet verified against
live NVIDIA**, so `TIRION_PER_CALL_METERING === false` remains enforced by
test and unattended Tirion stays disabled. A crash between reservation and
commit still relies on broker TTL reaping; provider-account caps remain the
outer bound. A source scan only establishes that this repository has no
direct provider SDK call outside the broker wrapper.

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
| Tirion cannot bypass the broker | **Not established** — only process launch is gated and known env keys are scrubbed | Spawn-gate + env scrub tests, but no child-process metering proof | **Not demonstrated; unattended Tirion blocked** |
| Six-hour unattended run | No | No | Scheduled Dec 21–22 |
| Pull-the-plug with the live crew | Partial (checkpoint store) | Checkpoint test | Scheduled Dec 21–22 |
| SonarQube gate passing on `main` | Workflow present | CI | Needs SonarQube Cloud binding |

"Demonstrated" here means the check was executed and observed passing in
this milestone. The overnight run and live pull-the-plug remain future
evidence — they are not claimed yet.
