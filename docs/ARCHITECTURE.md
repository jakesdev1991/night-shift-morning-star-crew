# Architecture

The repository contains the safety broker, Omega crew, Tirion launch
boundary, verification gates, persistence, and reporting. Current status is
tracked separately from the intended operating model; see
`docs/CONTEST_READINESS.md` and `docs/CONTEST_EVIDENCE.md`.

## Components

- **Crew (Omega)** — `src/crew/`. Five real Omega agent definitions with
  narrow tools. The controller sequences approved roles and validates
  transitions; models cannot route around that policy. The workflow
  checkpoints each completed role and rejects checkpoints for a different
  job/workspace. Omega calls are broker-wrapped. Offline wiring tests pass;
  live model behavior has not yet been demonstrated.
- **Execution (Tirion)** — `src/execution/`. Tirion launch is gated by a
  broker reservation and known provider environment variables are scrubbed.
  Per-request Tirion model metering is not established, so unattended
  Tirion execution is blocked pending a supported integration.
- **Safety broker** — `src/safety/`. Persistent budget reservations,
  per-agent caps, global RPM limiter, TTL reaping, and a kill switch.
  Reconciliation records provider-reported actuals where available and
  flags estimate overages. Estimates are not guarantees of vendor charges.
- **Verification** — `src/verification/`. Unit tests, SonarQube API gate,
  and merge gate. A Sonar scan workflow exists; Cloud binding and a passing
  project gate are not yet demonstrated.
- **Persistence** — `src/persistence/`. Atomic JSON checkpoints and event
  logs. Workflow-step restart is tested; interruption during an in-flight
  model call can repeat that role and is not exactly-once execution.
- **Reporting** — `src/reporting/`. Append-only timestamped event log and
  morning report generator.

## Governed repair flow

SonarQube finding / failing test -> investigator reproduction -> bounded
architect plan -> controller-approved implementer step -> (when Tirion is
approved and available) repair attempt -> diff capture -> adversarial tests
and Sonar gate -> recovery summary.

Each completed role is checkpointed. The controller—not the model—chooses
the next role. Missing live credentials, unbound Sonar, unavailable Tirion,
failed tests, or a failed gate must stop the workflow and be reported as a
blocker, never converted into a success claim.
