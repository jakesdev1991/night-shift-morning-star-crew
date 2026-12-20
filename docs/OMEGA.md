# Omega crew integration

The five roles are real Omega `agent()` definitions, run by
`@future-agi/omega-core` through `createOmega`/`app.run`. The app registers
only a broker-wrapped provider; the crew never relies on Omega's
`vendor:model` auto-inference path, which could bypass our broker.

## Roles, tools, and permissions

| Role | Responsibility | Tools | Allowed transitions |
| --- | --- | --- | --- |
| investigator | Reproduce failure first | `run_tests` | architect |
| architect | Bounded plan and acceptance checks | — | investigator, implementer-coordinator |
| implementer-coordinator | Run a bounded Tirion prompt through `runTirion({ broker })`, then inspect the diff | `run_tirion`, `capture_diff` | adversarial-reviewer |
| adversarial-reviewer | Challenge the change and run tests | `run_tests` | recovery-supervisor |
| recovery-supervisor | Summarize checkpoint, remaining work, and budget | — | architect (next job) |

`run_tests` returns bounded diagnostics instead of hiding failures.
`capture_diff` truncates output to 12,000 characters. `run_tirion` is
broker-gated and receives a scrubbed environment. If Tirion is unavailable,
its tool call fails; the agent is instructed not to claim a repair occurred.
This does **not** make Tirion's internal model calls independently metered:
the runner currently gates a Tirion process invocation, but accurate
per-request accounting requires a supported broker/proxy integration. Until
that is proven, Tirion is not approved for unattended use. See
`docs/BROKER.md` and `docs/CONTEST_READINESS.md`.

## Controller policy versus model handoff

A workflow is explicitly controller-sequenced:

`investigator -> architect -> implementer-coordinator -> adversarial-reviewer -> recovery-supervisor`

The controller chooses each approved next role, validates that transition
against `CREW_ROLES`, and checkpoints after each completed role. The model
may request a handoff; a request conflicting with controller policy stops
the workflow. The model does not get authority to route itself around the
approved job plan. A missing model handoff does not silently grant new
permissions: the controller's declared sequence remains the policy.

Checkpoints are bound to the job and workspace fingerprint; a different job
or inconsistent checkpoint fails closed rather than resuming unrelated work.
Completed roles are skipped on restart. This covers workflow-level resume,
not mid-model-call exactly-once semantics: if the process dies before the
role checkpoint is atomically saved, that role can run again.

## Offline proof and live status

`createEchoProvider()` is for deterministic wiring tests only. `npm test`
proves Omega provider execution reaches the broker, the kill switch blocks
calls, and a completed checkpoint resumes without repeating roles. This is
**implemented and tested**; it is not evidence of live model reasoning or
Tirion repair. No live provider run has been demonstrated.

A live supervised run is restricted to NVIDIA NIM at
`https://integrate.api.nvidia.com/v1`. Supply `NVIDIA_NIM_API_KEY`,
`OMEGA_MODEL`, and an exact comma-separated `NIGHT_SHIFT_ALLOWED_MODELS`
allowlist in the local environment (never committed). The contest policy
contains disabled OpenAI, Anthropic, Gemini-compatible, and OpenRouter
profiles for future extension, but only NVIDIA NIM is implemented and enabled.
Unlisted model IDs are rejected before provider construction. Do not enable
or use alternate providers during the contest run; any external AI tools used
for development must be disclosed in the README as required by contest rules.
Command:

```sh
npm run crew:run -- architect "Plan a bounded fix for <finding>"
```

The broker wrapper requires the provider to declare `honorsMaxOutputTokens`; otherwise it refuses calls. Each request gets a capped output length (default 1,024 tokens), and the broker reserves a conservative input estimate plus that output cap at a default $20/M-token estimate. Provider-reported cost/tokens take precedence at reconciliation. These estimates do not account for every vendor pricing tier and are not vendor billing guarantees; set provider-side hard spend limits too. Until route-specific cost behavior is verified, live execution remains supervised only.

## Remaining validation

- Prove provider output-token caps and pricing estimates against each supported route.
- Add supported per-call Tirion metering or keep unattended Tirion disabled.
- Exercise model-selected handoffs with a controllable provider test double.
- Demonstrate the complete workflow with a live route, then kill/restart it
  and capture evidence before claiming autonomous resilience.

## Local wiring (names only)

- Crew run reads NVIDIA_NIM_API_KEY; Omega CLI and the Tirion profile in
  tirion-settings.toml read the same key as NVIDIA_API_KEY. Values live
  only in the local .env (mode 0600, gitignored) or ~/.omega/nvidia.key
  (mode 0600); never commit a value.
- Model is pinned to nvidia/nemotron-3.5-super-vl-120b-a12b via OMEGA_MODEL (the 550B function is degraded provider-side)
  plus the exact NIGHT_SHIFT_ALLOWED_MODELS allowlist.
- Meter/hard stop: NIGHT_SHIFT_BUDGET_TOKENS, NIGHT_SHIFT_BUDGET_USD,
  NIGHT_SHIFT_MAX_RPM, persistent broker state, and the kill switch gate
  every crew model call before dispatch.
