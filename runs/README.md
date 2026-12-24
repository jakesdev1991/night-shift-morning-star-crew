# Run evidence guide

This directory is an evidence **plan**, not evidence that an unattended run
has happened. Publish artifacts only after a real run and a secret review.
The existing `.gitignore` excludes `runs/*.log` and broker state files; do not
assume a local log will appear in Git or force-add state containing secrets.
Choose a reviewed publication location and link it from the evidence table.

## Suggested evidence pack

For each actual run, record the UTC start and end times, commit SHA, operator,
provider and model (or explicitly label a deterministic/offline provider),
configuration limits without credentials, and whether anyone intervened.
Include links to the original artifacts, not reconstructed or invented events:

- Timestamped event log and handoffs, with clear start/end and gaps. Verify
  that the configured logger actually captures each event; it does not by
  itself prove nobody intervened or that the log is complete.
- Budget configuration and observed usage/reconciliation, including missing
  usage, errors, and any overages. A usage curve is optional and must be
  derived from real recorded measurements, not fabricated samples.
- Checkpoint and restart evidence, including which steps were completed
  before interruption and what ran after restart. Distinguish an offline
  pull-the-plug test from a live provider demonstration.
- Actual test and SonarQube gate results tied to the relevant commit, plus
  the generated morning report and links to resulting diffs or commits.
- A capsule manifest and its artifacts if produced; see
  [capsule format and limits](../docs/EVIDENCE_CAPSULES.md). A matching hash
  verifies consistency with the manifest, not who created it or that the
  recorded events occurred.

Record failures, missing data and interventions alongside successes. Six
hours elapsed alone does not establish unattended operation. Never publish
API keys, private prompts, personal information, or unreviewed logs. Current
safety blockers in the [readiness tracker](../docs/CONTEST_READINESS.md)
apply before any unattended paid or Tirion run; this guide does not authorize
or implement one.

## Published artifacts (reviewed, secret-scan clean)

| File | Run (UTC) | What it shows |
| --- | --- | --- |
| `smoke-2026-12-21T21-29-55-246Z.{jsonl,-report.md}` | Dec 21 21:29 | Early supervised smoke |
| `smoke-2026-12-21T22-50-10-720Z.{jsonl,-report.md}` | Dec 21 22:50 | Early supervised smoke |
| `smoke-2026-12-22T11-30-35-872Z.{jsonl,-report.md}` | Dec 22 11:30 | 5/5 proposals, 20/20 critiques, synthesis failed on a dispatch cap (fixed in #37) |
| `smoke-2026-12-22T12-34-27-257Z.{jsonl,-report.md}` | Dec 22 12:34 | Citation gate rejection (fixed in #39/#41) |
| `smoke-2026-12-22T14-06-02-659Z.{jsonl,-report.md}` | Dec 22 14:06–15:09 | **Best smoke:** 5 proposals, 20 critiques, 4 synthesis variants; tournament `blocked` (smoke gates are `unknown` by design); 346,823 tokens / $6.91 accounted at pre-correction rates (actual approx $0.09 at sourced rates); drained true / 0 open reservations; log VALID, 95 events |

The 14:06Z run is a supervised smoke on the working tree of the #41
hardening branch, not on final `main`. Runtime broker-state files
(`*.json`, `*.rate.json`) and runner `.out`/`.pid` files are intentionally
not committed. A successful end-to-end mission (winner selected, candidate
tests and candidate-bound SonarQube evidence) has **not** been produced yet.
