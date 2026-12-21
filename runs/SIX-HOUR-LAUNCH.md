# Six-hour launch — DO NOT RUN until Jacob says so

Prepared 2026-12-21 after the supervised smoke. Smoke verdict: live chain
calls the real model through the broker and the hash-chained log verifies,
but one role returned an empty changes array, the mission aborted, and the
orphaned parallel proposal calls kept spending (49 broker calls, $2.59
committed of the $5 smoke cap) until the smoke process was killed by PID.
Fix empty-proposal handling / abort propagation before the unattended run,
or accept that a cycle can burn its budget after aborting.

Launch command (from ~/night-shift-morning-star-crew on Ryzenvoid):

  NVIDIA_NIM_API_KEY=$(python3 -c "lines=open(\"/home/jake/Downloads/keys/jacobsee10_keys2.txt\").read().splitlines(); [print(lines[i+1].strip()) for i,l in enumerate(lines) if l.strip()==\"nemotron-3.5-super-vl-120b-a12b\"]") \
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
