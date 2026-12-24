# Implementation output integrity

Streaming transport is demonstrated; output contract was the wall (four
reasoning-exhausted empty responses, two invalid JSON escapes, two corrupt
patches in one cycle).

## Budgets
Reasoning allowance 4,096 tokens, deliverable reserve 8,192 tokens, total
request cap 12,288 for a 16,384 route. `reasoning_effort: low` and budget
metadata ride the LiteLLM request; reasoning and deliverable usage are
recorded separately. Empty content is `EMPTY_IMPLEMENTATION`, never success.

## Contract
Provider-enforced structured output through LiteLLM/Nemotron is unverified,
so the contract is strict plain text: `SUMMARY:` line then a unified diff,
or `DECLINE: <reason>`. No JSON, fences, or prose.

## Validation pipeline
Non-empty check, format check, unified-diff parse with hunk-count validation,
declared-path scope, `git apply --check` in an isolated worktree preview,
then candidate gates. Corrupt patches preserve original/normalized/repaired
hashes and diagnostics in `evolution.implement_evidence`; one bounded repair
with exact diagnostics, revalidated from the start, then the candidate stops.
A failed candidate cannot become winner (tournament gates unchanged).

Tirion binary execution remains a separate, unproven obligation.
