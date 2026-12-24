# Model routing: LiteLLM proxy behind the SafetyBroker (definitive router)

Jacob order 2026-12-24: **the LiteLLM proxy is the only model dispatch
path**, and every dispatch passes the SafetyBroker first. The direct NIM
backend and the direct local backend were removed, not deprecated: route
tables naming `backend: "direct"` or `backend: "local"` are rejected
fail-closed, programmatically constructed non-litellm routes are refused at
construction, and there is no direct-provider option anywhere in the
dispatch API.

| Layer | Owns | Never does |
|---|---|---|
| Omega (agents) | What work needs doing, which role does it | Spend authority |
| SafetyBroker | Whether the call may happen, budget, 40 RPM, reservations, audit | Pick the model |
| LiteLLM proxy | Which deployment serves a model alias, provider adapters | Retry, fall back, or reroute across accounts |
| Tirion | Implement-stage coding-agent work only (tool-using file edits) | Proposal, critique, or synthesis |

## Dispatch lanes

Every stage is a priced LiteLLM alias lane, wrapped in this order:
dispatch caps → per-lane circuit breaker → SafetyBroker reservation →
LiteLLM proxy → deployment.

| Stage | Default alias | Account | Output cap | Pricing (broker accounting) |
|---|---|---|---|---|
| proposal | `ns-reason-a` | A | 8192 | Super VL 120B rate |
| critique | `ns-reason-a` | A | 8192 | Super VL 120B rate |
| synthesis | `ns-reason-a` | A | 16384 | Super VL 120B rate |
| implement | synthesis route | A | 16384 | Super VL 120B rate |
| implement fallback | `ns-implement-fallback-a` | A | 16384 | Lightning 30B rate |
| local critique (opt-in) | `ns-local-critique` | default | route-set | explicit zero USD |

- **Implement fallback** is the only fallback lane: explicit route, same
  account pool as synthesis, different alias, priced, broker-metered, used
  once after an implement timeout. It is always constructed from its route,
  so a fallback can never become an unmetered substitution. If no
  `implementFallback` route is configured, a fallback request is refused.
- **Local critique** exists only as the `ns-local-critique` proxy alias
  whose upstream is the loopback llama.cpp server. It ships commented out
  in `deploy/litellm-config.yaml` (default off); enabling it is an explicit
  operator act. The route requires explicit zero pricing — an unpriced local
  lane would be unmetered, a priced one would invent billing. See
  `docs/FAST_CRITIQUE_LANE.md`.
- **Crew runs** (`crew:run`) and the **tournament decider** dispatch through
  the same proxy (`createLiteLLMCrewProvider`, `createHostedDeciderFromEnv`);
  legacy direct-provider env vars (`DECIDER_ENDPOINT`, `DECIDER_API_KEY`,
  `OMEGA_MODEL_BASE_URL`, `NVIDIA_NIM_API_KEY` in the app process) are
  retired. Provider keys live in the proxy process environment only.
- **Retrieval exception, stated plainly:** Forge embeddings/reranking
  (`src/memory/nvidia-retrieval.ts`) are brokered NVIDIA retrieval calls,
  not proposal/critique/synthesis/implement chat dispatch, and still call
  the NVIDIA retrieval endpoints directly under broker reservations. They
  are not a chat lane and cannot serve a stage.

## Tirion boundary

Tirion is a coding agent; it is bought only where tool-using file edits are
the capability needed — the **implement stage**. Proposal, critique, and
synthesis are single JSON turns on the brokered LiteLLM lanes and must never
launch Tirion.

Enforced in code, not just documented:

- `runTirion` / `runMeteredTirion` require `stage: "implement"`;
  `assertTirionStage` throws for any other stage (including a missing one)
  before prompt validation, broker checks, or process launch.
- The only production callers are the implementer-coordinator crew tool and
  the sandboxed candidate-arena executor, both passing `stage: "implement"`.
- Tirion's provider requests flow child → loopback SafetyBroker proxy →
  **LiteLLM proxy** → deployment, metered at the broker hop.
  `resolveTirionUpstream` refuses direct provider URLs; the upstream is
  `LITELLM_BASE_URL + /v1` (a loopback test upstream is the only other
  accepted value). The child receives only a per-launch broker token;
  `LITELLM_API_KEY` and provider keys are scrubbed from its environment.

## Enforced invariants (code + tests)

1. **One dispatch path, one financial authority.** Every stage provider is
   built for a litellm route and wrapped by `brokeredProvider` before use.
   The only injection seam is `litellmTransport` (test/bootstrap stand-in
   for the proxy transport); routes must still be litellm routes and
   dispatches are still broker-wrapped, capped, and circuit-broken.
2. **Fail-closed startup.** Production construction of the evolution engine,
   the crew provider, the decider, `doctor`, and the runner preflight
   (`requireRunEnv`) all run `requireLiteLLMEnv`/`litellmEnvIssues`:
   `LITELLM_BASE_URL` set and valid, `LITELLM_API_KEY` set, proxy config
   present (`LITELLM_CONFIG_PATH` or `deploy/litellm-config.yaml`) and
   lint-clean. Missing any of them refuses startup; there is no direct
   fallback to fall back to.
3. **No invisible retries.** `lintLitellmProxyConfig` rejects proxy configs
   with `num_retries > 0`, any `fallbacks`/`default_fallbacks`/
   `fallbacks_by_model`/`retry_policy`, or `allowed_fails > 0`, at any
   nesting depth. Route tables reject smuggled retry/fallback keys.
   `deploy/litellm-config.yaml` ships clean.
4. **Account isolation.** Aliases are registered to account pools
   (`ns-reason-a`/`ns-implement-fallback-a` → A, `ns-reason-b`/
   `ns-implement-fallback-b` → B, `ns-local-critique` → default).
   Registered aliases may only appear with their pool; unregistered aliases
   may only use `default`. Crossing pools is a human config edit, never an
   automatic failover.
5. **Pricing is mandatory per lane.** A route without explicit `pricing`
   resolves to `NIM_MODEL_PRICING` or construction throws, before any
   provider is built. The broker never falls back to a default rate, so
   there is no unmetered lane.
6. **Circuit breaker per lane.** After 3 consecutive dispatch failures on a
   lane (account + alias), the lane opens for 60s: dispatches are refused
   before caps, broker reservation, or proxy call, and recorded as dispatch
   error events. After cooldown, one half-open trial is allowed; success
   closes the lane, failure re-opens it. The breaker never reroutes — the
   fallback lane has its own breaker and stays available when the primary
   lane is open. Tuning: `circuitBreaker: { failureThreshold, cooldownMs }`.
7. **Routing is evidence.** Construction emits a route decision per lane
   (proposal, critique, synthesis, implement, implement fallback), and
   `onDispatch` fires (awaited) around every provider call with stage,
   backend, model, account, and outcome. Dispatch is refused when the
   callback throws, so an unrecorded call never reaches the proxy.
8. **No silent quality downgrade.** An economy alias may only take a stage
   because the route table says so (`reason` is mandatory). A failed
   structured response goes through the repair pass at the same tier.

## Launching the proxy

The shipped config is `deploy/litellm-config.yaml`. The proxy process needs
the provider keys; the app process needs only the proxy address and key.

```bash
# Proxy process environment (values never committed):
export LITELLM_API_KEY=...          # proxy master key
export NVIDIA_NIM_API_KEY_A=...     # account A deployment key
export NVIDIA_NIM_API_KEY_B=...     # account B deployment key
litellm --config deploy/litellm-config.yaml --host 127.0.0.1 --port 4000

# App / runner environment:
export LITELLM_BASE_URL=http://127.0.0.1:4000
export LITELLM_API_KEY=...          # same master key, or a scoped virtual key
# Optional: LITELLM_CONFIG_PATH=/path/to/litellm-config.yaml
npm run doctor                      # fails closed if any of the above is missing
```

Route overrides go in `NIGHT_SHIFT_ROUTES` JSON, e.g. moving every stage to
pool B:

```json
{
  "proposal":  {"backend":"litellm","model":"ns-reason-b","account":"B","maxOutputTokens":8192,"reason":"pool B proposals","pricing":{"inputUsdPerToken":1e-7,"outputUsdPerToken":4e-7}},
  "critique":  {"backend":"litellm","model":"ns-reason-b","account":"B","maxOutputTokens":8192,"reason":"pool B critiques","pricing":{"inputUsdPerToken":1e-7,"outputUsdPerToken":4e-7}},
  "synthesis": {"backend":"litellm","model":"ns-reason-b","account":"B","maxOutputTokens":16384,"reason":"pool B synthesis","pricing":{"inputUsdPerToken":1e-7,"outputUsdPerToken":4e-7}},
  "implementFallback": {"backend":"litellm","model":"ns-implement-fallback-b","account":"B","maxOutputTokens":16384,"reason":"same-pool fallback","pricing":{"inputUsdPerToken":2.5e-8,"outputUsdPerToken":1e-7}}
}
```

## What this does NOT do yet

- No per-request latency/token telemetry from the proxy is reconciled
  against broker reservations. Broker accounting remains reservation-based;
  the $ figure from the broker is not provider-invoice truth.
- No automatic cost-based routing. Route changes are human edits to
  `NIGHT_SHIFT_ROUTES`.
- The circuit breaker is in-process only; a restart resets it. The broker
  ledger remains the durable spend record.
- Live proxy dispatch is verified only where a smoke run is recorded in the
  run log; config lint, preflight, and construction paths are unit-tested.
  Do not claim a live LiteLLM call happened without that evidence.
