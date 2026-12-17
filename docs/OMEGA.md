# Live Omega crew

The crew is now defined with real Omega `agent()` objects and executed
through `runAgent` / `createOmega` from `@future-agi/omega-core`.
Every active model provider is wrapped in `brokeredProvider`; the agents
are given only the wrapper's provider id. The crew does not use Omega's
`vendor:model` environment-based inference, because that would allow a
provider call outside the safety broker.

## Roles and tools

| Role | Responsibility | Tools | Handoff targets |
| --- | --- | --- | --- |
| architect | Bounded plan + acceptance checks | — | investigator, implementer-coordinator |
| investigator | Reproduce failure first | `run_tests` | architect |
| implementer-coordinator | Tirion delegation boundary + diff capture | `capture_diff` | adversarial-reviewer |
| adversarial-reviewer | Attempt to break fix; verify tests/gate | `run_tests` | recovery-supervisor |
| recovery-supervisor | Checkpoint and resume | — | architect |

Tools are deliberately narrow. Tirion's actual execution is still
separately gated by `runTirion({ broker })`; this Omega wiring does not
silently pretend that Tirion is installed or that a repair was performed.
The current implementer role can capture a diff, but cannot directly run
arbitrary shell commands.

## Local, keyless proof

`createEchoProvider()` supports deterministic/offline wiring tests. It is
not evidence of live reasoning. `npm test` includes an Omega execution
test that proves an Omega provider call reaches the broker and that the
kill switch blocks it. This is **implemented and tested**, not a live
provider demonstration.

## Live run

Set these environment variables locally (never commit them):

```sh
OMEGA_MODEL_PROVIDER_ID=gateway
OMEGA_MODEL=your-model-id
OMEGA_MODEL_BASE_URL=https://your-openai-compatible-endpoint/v1
OMEGA_MODEL_API_KEY=your-key
```

Then run one supervised role:

```sh
npm run crew:run -- architect "Plan a bounded fix for <finding>"
```

The live call is metered through the persistent broker state
(`runs/broker-state.json` by default). Configure a small
`NIGHT_SHIFT_BUDGET_USD`, `NIGHT_SHIFT_BUDGET_TOKENS`, and per-agent
caps before the first live call. Usage reported by the provider is
committed; if usage is absent, the adapter uses a conservative token
fallback. Cost is provider-reported when available, otherwise estimated
at $1 per million tokens. This fallback is an estimate, not a vendor
invoice; set conservative caps and check the vendor dashboard.

## Workflow and recovery

`runCrewWorkflow()` sequences the five role turns, validates each
transition against `CREW_ROLES`, and optionally persists step outputs in
`CheckpointStore` and timestamped events in `EventLog`. A restart loads
finished steps and continues from the last result instead of re-running
completed roles. This is **implemented**; full live workflow and
pull-the-plug recovery are **not yet demonstrated**.
