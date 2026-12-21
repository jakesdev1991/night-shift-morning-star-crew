# Six-hour launch — DO NOT RUN until Jacob says so

Prepared 2026-12-21 after the supervised smoke. Smoke verdict: live chain
calls the real model through the broker and the hash-chained log verifies,
but one role returned an empty changes array, the mission aborted, and the
orphaned parallel proposal calls kept spending (49 broker calls, $2.59
committed of the $5 smoke cap) until the smoke process was killed by PID.

Status after the reliability merge (see PR #28): empty/malformed proposals
are retried once, then quarantined per-role with allSettled semantics —
no call is left running when the mission ends; every settled call is
charged. A mission needs at least 2 of 5 roles to proceed. A finalization
barrier drains broker reservations before the report is written. The
runner also has a 3-consecutive-failure circuit breaker, exponential
backoff, a 90% budget floor, local recall of prior failures, and derives
the base commit from HEAD instead of a hardcoded value.

Remaining known limits: Tirion is not wired (by design); gates report
unknown and no candidate can be promoted; the provider cannot be forced to
abort an in-flight HTTP call, so settlement accounting relies on
broker.drain(), not on network-level cancellation.

Credentials: export the key in your own shell; never commit it, never
paste it into a file, never put it in this repository.

  export NVIDIA_NIM_API_KEY=<your key>
  OMEGA_MODEL_BASE_URL=https://integrate.api.nvidia.com/v1 \
  OMEGA_MODEL=nvidia/nemotron-3.5-super-vl-120b-a12b \
  NIGHT_SHIFT_ALLOWED_MODELS=nvidia/nemotron-3.5-super-vl-120b-a12b \
  NIGHT_SHIFT_STATE_FILE=runs/six-hour-broker-state.json \
  NIGHT_SHIFT_BUDGET_TOKENS=2000000 NIGHT_SHIFT_BUDGET_USD=20 \
  NIGHT_SHIFT_RUN_HOURS=6 \
  nohup node runs/six-hour-runner.ts > runs/six-hour-stdout.log 2>&1 &
  echo $! > runs/six-hour.pid

Omega/provider path only. No Tirion. Log: runs/six-hour-<stamp>.jsonl.
Kill switch: node src/cli.ts kill. Budget caps are broker-enforced.
Verify the report only after the drain line shows drained=true.
