# Security

- Bring your own keys. Keys come from environment variables only
  (`.env.example` lists names, never values) and are never committed,
  logged, or printed. `.gitignore` covers `.env`, key files, and credential
  files; a gitleaks workflow scans every push and pull request.
- The safety broker is the only path to a model provider. It enforces a
  persistent budget with reservations and a hard stop, a global RPM limit,
  and a kill switch (`NIGHT_SHIFT_KILL_SWITCH=1` stops all model calls).
- Agent-produced diffs are untrusted until tests and the SonarQube quality
  gate pass. No agent merges its own work past a failed gate.
- Run logs redact anything that looks like a credential before writing.
- Report vulnerabilities via a GitHub issue without including secrets.
