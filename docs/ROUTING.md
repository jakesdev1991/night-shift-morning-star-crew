# Model routing: Omega vs SafetyBroker vs LiteLLM

Three layers, three jobs. Do not let them blur.

| Layer | Owns | Never does |
|---|---|---|
| Omega (agents) | What work needs doing, which role does it | Spend authority |
| SafetyBroker | Whether the call may happen, budget, 40 RPM, reservations, audit | Pick the model |
| LiteLLM proxy | Which deployment serves a model alias, provider adapters | Retry, fall back, or reroute across accounts |

## Enforced invariants (code + tests)

1. **One financial authority.** LiteLLM has no budget semantics here. Every
   stage provider — direct NIM or LiteLLM — is wrapped by `brokeredProvider`
   before use. There is no code path to a provider that skips the broker.
2. **No invisible retries.** `lintLitellmProxyConfig` rejects proxy configs
   with `num_retries > 0`, any `fallbacks`/`default_fallbacks`, or
   `allowed_fails > 0`. Route tables reject smuggled `num_retries`/
   `fallbacks`/`allowed_fails` keys. `deploy/litellm-config.yaml` ships clean.
3. **Account isolation.** Routes name an account pool (`A`, `B`, `default`).
   Crossing pools requires an explicit config edit, never an automatic
   failover. The two NVIDIA accounts are separate pools in the shipped config.
4. **No silent quality downgrade.** An economy model may only take a stage
   because the route table says so (`reason` is mandatory). A failed
   structured response goes through the repair pass at the same tier, never
   a different tier.
5. **Routing is evidence.** Every stage emits a `route.decision` event
   (backend, model, account, maxOutputTokens) into the run log when
   `onRouteDecision` is wired (the smoke runner wires it).

## Wiring

- Default routes: all three stages direct to
  `nvidia/nemotron-3.5-super-vl-120b-a12b` (proposal 8192 / critique 8192 /
  synthesis 16384 output tokens; 16384 is the route ceiling after synthesis
  hit `length` with zero visible content at 8192 live 2026-12-23).
- Override via `NIGHT_SHIFT_ROUTES` JSON, e.g. route proposals to the
  LiteLLM pool:

```json
{
  "proposal":  {"backend":"litellm","model":"ns-reason-a","account":"A","maxOutputTokens":1500,"reason":"cheap pool for proposals"},
  "critique":  {"backend":"litellm","model":"ns-reason-a","account":"A","maxOutputTokens":700,"reason":"cheap pool for critiques"},
  "synthesis": {"backend":"direct","model":"nvidia/nemotron-3.5-super-vl-120b-a12b","account":"default","maxOutputTokens":2048,"reason":"best model for synthesis"}
}
```

- LiteLLM proxy: copy `deploy/litellm-config.yaml`, set `NVIDIA_NIM_API_KEY_A`
  and `NVIDIA_NIM_API_KEY_B` in the proxy's environment, set `LITELLM_API_KEY`
  for the proxy master key, point `LITELLM_BASE_URL` at the proxy
  (default `http://127.0.0.1:4000`), and put a scoped proxy key in
  `LITELLM_API_KEY` for this repo.
- `parseRoutes` fails closed on any structural problem; `createLiteLLMProvider`
  refuses a base URL with embedded credentials and non-http(s) schemes, and
  refuses a missing API key.
- The broker does not know the proxy's internal deployments. It books
  against the route alias at the route's `maxOutputTokens` cap; the proxy
  must be configured so a single request maps to exactly one upstream call.

## Additional invariants (PR #32)

- **Direct-route model pinning**: the direct provider's configured model must
  equal every direct route's `model` (checked at construction via `directModel`
  or `OMEGA_MODEL`). A route table that names one model while the provider
  serves another is rejected.
- **Alias/account registry**: `ns-reason-a` → account A, `ns-reason-b` →
  account B (extendable via `parseRoutes(json, { accountRegistry })`).
  Registered aliases may only appear with their registered account; unregistered
  aliases may only use account `default`. No silent cross-account routing.
- **Pricing is mandatory per route**: a route without explicit `pricing`
  resolves to NIM_MODEL_PRICING or the constructor throws. The broker never
  falls back to a default rate.
- **Structured proxy lint**: `lintLitellmProxyConfig` parses YAML (not regex)
  and recursively rejects `num_retries > 0`, any `fallbacks`/`default_fallbacks`/
  `fallbacks_by_model`/`retry_policy` with content, and `allowed_fails > 0`,
  at any nesting depth.
- **Per-dispatch evidence**: `onDispatch` fires (and is awaited) around every
  provider call — attempt/success/error with seq, stage, backend, model,
  account, maxOutputTokens. Dispatch is refused when the callback throws,
  so an unrecorded call never reaches a provider.

## What this does NOT do yet

- No per-request latency/token telemetry from the proxy is reconciled
  against broker reservations. Broker accounting remains reservation-based;
  the $ figure from the broker is not provider-invoice truth.
- No automatic cost-based routing. Route changes are human edits to
  `NIGHT_SHIFT_ROUTES`.
- LiteLLM has not been run live in this environment. Config lint and
  construction paths are unit-tested only.
