# Security

- Bring your own keys. Keys come from environment variables only
  (`.env.example` lists names, never values) and are never committed,
  logged, or printed. `.gitignore` covers `.env`, key files, and credential
  files; a gitleaks workflow scans every push and pull request.
- The safety broker is the only path to a model provider. It enforces a
  persistent budget with reservations and a hard stop, per-agent
  allocation caps, a global RPM limit, and a persistent kill switch
  (`NIGHT_SHIFT_KILL_SWITCH=1` or the kill file `runs/kill-switch` stops
  all model calls immediately). See `docs/BROKER.md` for the full design
  and evidence table.
- Tirion spawns only through the broker and receives a scrubbed
  environment: provider keys never reach the subprocess directly. A test
  scans `src/` for direct provider imports outside the broker.
- Broker state fails closed: corrupt state throws instead of resetting
  the budget. Crash-orphaned reservations are reaped by TTL; committed
  spend is never reaped.
- Agent-produced diffs are untrusted until tests and the SonarQube quality
  gate pass. No agent merges its own work past a failed gate.
- Run logs redact anything that looks like a credential before writing.
- Report vulnerabilities via a GitHub issue without including secrets.
