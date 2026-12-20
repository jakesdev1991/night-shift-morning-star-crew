# Three-minute demo script (planned, not recorded)

Use only evidence actually available on recording day. Replace bracketed
prompts with real links and observed results; if an item is missing, say so.
Do not present the deterministic provider as a live Omega/Tirion run.

| Time | Show | Say |
| --- | --- | --- |
| 0:00–0:30 | README and architecture | “Night Shift coordinates an engineering crew with Omega, Tirion, a safety broker, and SonarQube. The goal is useful overnight work with limits and an honest morning report.” |
| 0:30–1:30 | [Actual run log and report, if available] | State the provider, commit, UTC window, interventions, completed work, cost/usage and failures. If there is no qualifying run, say so and show the offline demo as offline. |
| 1:30–2:15 | [Real interruption and recovery evidence] | Show the checkpoint before interruption and the steps after restart. Identify whether this is a live run or an offline test; do not claim exactly-once execution for in-flight work. |
| 2:15–2:45 | Broker demo and [actual Sonar gate result] | Show the kill switch or budget stop and the gate for the relevant commit. Explain the current limits of spend accounting and whether the gate actually passed. |
| 2:45–3:00 | Readiness and evidence tables | “Here is what passed, what failed, and what remains unverified.” Point to the evidence links and capsule trust limits. |

Before recording: verify links, review artifacts for secrets, rehearse under
three minutes, and preserve the original recordings. A public Sonar dashboard,
run, report, and video are not implied by this script.
