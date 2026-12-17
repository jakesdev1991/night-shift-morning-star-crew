# Architecture

Omega and Tirion are the engineering system, not integrations attached to
one. This repository holds the crew definition, the safety broker, the
verification gate, persistence, and reporting around them.

## Components

- **Crew (Omega)** — `src/crew/`. Five roles with explicit handoffs:
  architect plans, investigator reproduces, implementer coordinator hands
  repairs to Tirion, adversarial reviewer tries to break the change,
  recovery supervisor owns checkpoint/resume. Role definitions and
  handoff rules are implemented; live Omega agent execution is the next
  milestone (see `docs/CONTEST_READINESS.md`).
- **Execution (Tirion)** — `src/execution/`. Tirion runs as a real CLI
  subprocess in a workspace, only through the safety broker, with a
  scrubbed environment. Its diffs are captured, never trusted blindly.
- **Safety broker** — `src/safety/`. One gateway for every model request:
  persistent budget reservations with a hard stop, per-agent allocation
  caps, a persisted global RPM rate limiter, TTL reaping of
  crash-orphaned reservations, and a persistent kill switch. See
  `docs/BROKER.md`. Built and adversarially tested before any unattended
  call.
- **Verification** — `src/verification/`. Test suite plus SonarQube quality
  gate decide merge eligibility. Failed gate, no merge, no exceptions.
- **Persistence** — `src/persistence/`. Atomic JSON checkpoints after every
  step; restart resumes from the last completed step (pull-the-plug).
- **Reporting** — `src/reporting/`. Append-only timestamped event log and
  the morning report generated from it.

## Data flow

SonarQube findings / failing tests -> investigator reproduces -> architect
plans the fix -> coordinator hands the job to Tirion (through the broker's
budget) -> Tirion produces a diff -> tests + SonarQube gate verify ->
adversarial reviewer checks -> merge or morning-report the failure.
Every step checkpoints and logs.
