# Security

- Bring your own keys. Keys come from environment variables only
  (`.env.example` lists names, never values) and are never committed,
  logged, or printed. `.gitignore` covers `.env`, key files, and credential
  files; a gitleaks workflow scans every push and pull request.
- Omega model calls made through the crew's registered provider pass through
  the persistent broker: reservation, RPM, kill switch, call, reconciliation.
  The wrapper requires a declared provider output-token cap and constrains
  output. Fallback token/cost estimates remain estimates; use provider-side
  account limits too. See `docs/BROKER.md` for the evidence and caveats.
- Tirion's mutating tool requires explicit human approval. `runTirion()`
  gates process launch, removes known provider keys and environment names
  resembling API keys/tokens/secrets/passwords/credentials/auth. That does
  not establish per-request Tirion spend metering; unattended Tirion is
  blocked until a supported integration is proven.
- A test scans `src/` for obvious direct provider SDK calls outside the
  broker wrapper. This source scan is not evidence about child processes.
- Broker state fails closed: corrupt state throws instead of resetting
  the budget. Crash-orphaned reservations are reaped by TTL; committed
  spend is never reaped.
- Agent-produced diffs are untrusted until tests and the SonarQube quality
  gate pass. No agent merges its own work past a failed gate.
- Run logs redact credential-looking strings before writing. Do not place
  secrets in prompts or workspace files.
- Report vulnerabilities via a GitHub issue without including secrets.
