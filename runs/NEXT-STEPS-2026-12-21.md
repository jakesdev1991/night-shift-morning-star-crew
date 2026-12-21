# Next steps to submission — deadline Wed Dec 23, 2026, 1:29 PM EST

State as of Mon Dec 21 evening: main green (Sonar gate passing, 173/173
tests at PR #28), live provider path proven through the broker, two
supervised smoke/cycle evidence sets committed in `runs/`. Not yet done:
a full cycle through critique/synthesis, the six-hour unattended log, the
demo, and the feedback form.

## Remaining path, in order

1. **Cut token burn per cycle** (owner: Hermes or Muse, Jacob assigns).
   Limit empty-proposal retries, cut per-role reasoning budget, and make the
   proposal prompt demand non-empty `changes` so roles succeed first try.
   Target: a cycle that reaches critique without burning ~200k tokens.
   Branch + PR; merge on Jacob's word.
2. **Supervised re-smoke reaching critique and synthesis** (owner: Muse or
   Hermes, after step 1 merges). One live cycle, watched end to end, drain
   confirmed (`mission.settled` in the log), evidence committed to `runs/`.
3. **Six-hour unattended run** (blocked on Jacob's word to start).
   Target start tonight Mon Dec 21 by 9 PM EST, ending ~3 AM, so Tuesday
   night remains as the retry if it fails. Omega path only; unattended
   Tirion stays blocked (reservation-only metering). Timestamped
   hash-chained log committed under `runs/` with the morning report.
4. **Demo, 3 minutes or less** (owner: Hermes builds it, Jacob approves the
   final cut). Must show Tirion building, Omega agents working, and restart
   pickup. Real captured evidence only, ideally clips from the six-hour run;
   reserve one small real slice to do through Tirion on camera. Wednesday
   morning, after the run.
5. **Feedback form** (owner: Jacob). Short form on Tirion and Omega; fifth
   required submission item.
6. **Final verification** (owner: Muse). Sonar quality gate passing on
   main, public repo with README and license, log in `runs/`, demo link,
   feedback form — checked against the official list before 1:29 PM EST
   Wednesday. Scheduled audits run Dec 22/23 8 AM and Dec 23 11 AM EST.

## Blocked on Jacob
- Assignment of the token-burn fix (Hermes vs Muse).
- Merge approval for the fix PR.
- The word to start the six-hour run.
- Demo final-cut approval and the feedback form.
