# Post-submission fixes — 2026-12-23 evening

Entry submitted 1:13 PM EST, solo Jacob See with Hermes, before the 1:29 PM
deadline. Overnight run unattended; morning continuation supervised. Cycle 10
ended tournament-blocked after three implement timeouts and one decline.

Fixes applied after submission, on Jacob's order:
- Implement timeout now earns exactly one fallback attempt on an explicit
  same-account-pool, priced, broker-metered fallback route
  (nvidia/nemotron-3.5-lightning-30b-a3b by default), bounded at three
  dispatches per variant, diagnostics preserved in implement_attempt events.
- Relaunch env omission fixed fail-closed: run env file (~/ns6.env) is loaded
  and required keys verified before any arena cycle starts.
- Pre-correction $6.91 smoke cost labeled as such (actual approx $0.09).
- Tirion per-call usage gap remains: the CLI does not expose verified
  per-request usage, so Tirion accounting is a reserved estimate, labeled as
  such, never presented as metered actuals. No fake metering added.
- Multi-file declared-path implement context is covered by tests; live
  two-file smoke evidence is recorded in the PR if run.
