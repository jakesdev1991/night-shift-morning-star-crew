# Night Shift: Morning Star Crew

An autonomous engineering crew that works while you sleep — built for the
[WeMakeDevs Night Shift hackathon](https://www.wemakedevs.org/hackathons/nightshift)
(Dec 17–23, 2026). **Submissions close Dec 23, 2026 at 1:29 PM EST**
(11:59 PM IST).

The crew maintains this repository overnight: it reads SonarQube findings and
failing tests, hands repairs to Tirion, and nothing merges until the
SonarQube quality gate and the test suite both pass. You wake up to a
morning report, not a surprise.

> **Current implementation status (Dec 22, 2026):** the persistent broker,
> Omega role wiring, native multi-round evolution pipeline, checkpointed
> controller workflow and an offline test suite (259 tests on `main`) are in
> place. A **supervised live smoke on Dec 22** completed 5/5 role proposals,
> 20/20 peer critiques and 4/4 synthesis variants against NVIDIA NIM, with a
> verified hash-chained run log, a drained broker and an honest morning
> report (`runs/smoke-2026-12-22T14-06-02-659Z-report.md`); the tournament
> ended `blocked` because the smoke evaluator supplies no real gates, so it
> is **not** a successful end-to-end mission. **Dec 23:** the candidate arena
> is now wired into the six-hour and smoke runners — each synthesis variant
> is implemented as a unified diff, applied in an isolated worktree, checked
> by the real typecheck + test suite, reviewed by a deterministic diff
> review (scope, size, secret scan), and pushed to a draft PR so SonarCloud
> analyzes that exact candidate commit; the winner merges only when all
> three gates bind its commit and diff (`src/lab/candidate-arena.ts`,
> `src/verification/winner-merge.ts`, `runs/arena-smoke.ts`). Offline tests
> cover the path; a live arena smoke is the next required demonstration.
> The SonarQube Cloud gate is
> `OK` on `main` and on the merged hardening PRs (#41–#44, quality-gate API
> checked Dec 22). **Not yet demonstrated:** a live winning candidate with
> candidate-bound SonarQube verification, live-provider per-call metering of
> Tirion (`TIRION_PER_CALL_METERING` is still `false`, so unattended Tirion
> stays disabled), a six-hour unattended run, and the demo video. See
> [`docs/CONTEST_READINESS.md`](docs/CONTEST_READINESS.md) and
> [`docs/CONTEST_EVIDENCE.md`](docs/CONTEST_EVIDENCE.md) for the
> implemented / tested / demonstrated split.

## Judges’ three-minute tour

This tour separates reproducible offline checks from evidence still to be
collected. **No six-hour live run or submission video is claimed here.**

1. **The story:** [three-minute demo script](docs/DEMO_SCRIPT.md) (planned;
   video not yet recorded).
2. **The gate:** [SonarCloud dashboard](https://sonarcloud.io/dashboard?id=jakesdev1991_night-shift-morning-star-crew)
   and [GitHub Actions](https://github.com/jakesdev1991/night-shift-morning-star-crew/actions/workflows/sonar.yml).
   Quality gate `OK` on `main` and PRs #41–#44 (API checked Dec 22).
3. **The live evidence:** [run evidence guide](runs/README.md) and the
   Dec 22 supervised smoke ([log](runs/smoke-2026-12-22T14-06-02-659Z.jsonl),
   [morning report](runs/smoke-2026-12-22T14-06-02-659Z-report.md)). It
   proves proposal → critique → synthesis → verified log → drained broker;
   it does not prove a winning candidate.
4. **Try the safety and evidence demos:** `npm install`, then
   `npm run broker:demo` and `npm run capsule:demo`. These are offline
   demonstrations, not evidence of an unattended live run.
5. **Check the claims:** [readiness tracker](docs/CONTEST_READINESS.md) and
   [evidence table](docs/CONTEST_EVIDENCE.md). Capsule hashes detect changes
   relative to a manifest; they do not authenticate the run.

## Goals

Win **Best use of both tools** at Night Shift by proving, in public, that an
autonomous crew can be trusted overnight:

1. **Omega crew, Tirion hands, Sonar judge.** Omega agents plan, delegate,
   and review; Tirion writes and repairs the actual code; the SonarQube
   quality gate plus the test suite decide what merges. No agent votes
   itself past the gate.
2. **Enforceable limits.** Every model request passes through the safety
   broker: persistent budget with a hard stop, global rate limit,
   reservations before calls, and a kill switch. When the budget is gone,
   work stops.
3. **Six hours unattended.** The crew runs on its own for at least six
   hours overnight Dec 21-22, 2026, with a timestamped log in runs/
   showing nobody touched it.
4. **Pull-the-plug recovery.** Kill the crew mid-job, restart it, and it
   resumes from its last checkpoint without redoing finished work.
5. **An honest morning report.** What changed, what it cost, what passed,
   and what failed.
6. **Deadline.** Submitted before **Dec 23, 2026 at 1:29 PM EST**
   (11:59 PM IST), with the public repo, passing SonarQube gate, six-hour
   run log, demo video (3 minutes or less), and feedback form.

## How it works

- **Omega owns the crew.** Agents built on
  [Future AGI Omega](https://github.com/future-agi/omega) plan, delegate,
  review, and hand work to each other with explicit roles: architect,
  investigator, implementer coordinator, adversarial reviewer, and recovery
  supervisor.
- **Tirion owns implementation.** [Sonar's Tirion](https://www.wemakedevs.org/hackathons/nightshift)
  coding agent writes and repairs the actual project code, runs tools, and
  produces the diffs and commits. Tirion is the main tool this project is
  built with, from the first implementation commit onward. Its provider
  requests are routed through a loopback SafetyBroker proxy that meters each
  request (verified with the real tirion binary against a loopback upstream);
  live-provider per-call metering is not yet demonstrated, so unattended
  Tirion stays disabled.
- **The safety broker owns the limits.** Every model request passes through
  one broker that enforces a persistent token/spend budget with a hard stop,
  a global requests-per-minute rate limit, reservations before calls, and a
  kill switch. No unattended agent call happens before the broker is tested.
- **SonarQube + tests own the merge decision.** A failed quality gate or a
  red test suite blocks integration. No agent can vote itself past the gate.
- **Checkpoints own recovery.** Completed controller steps are persisted
  and skipped after restart. This is tested offline; interruption during an
  in-flight model call and the six-hour unattended pull-the-plug run are not
  yet demonstrated.
- **The morning report owns the evidence.** Timestamped run logs, budget
  usage, diffs, verification results, and an honest list of what failed.
- **Lean checks the accounting model.** We pin the budget ledger from
  [`Omega_Theory_Everything`](https://github.com/jakesdev1991/Omega_Theory_Everything)
  and kernel-check capacity-conservation theorems in a focused Lean 4 CI
  job. Budget transitions now form a hash-chained journal; CI replays both
  a bounded trace and an over-reservation trace in Lean. This proves the
  recorded trace fits the abstract ledger—not the TypeScript implementation
  or a provider invoice—and a hash chain alone cannot stop whole-file
  rollback. See [`docs/FORMAL_VERIFICATION.md`](docs/FORMAL_VERIFICATION.md).

## Experimental Evolution Lab

Explore competing **repair or evolution** candidates, incremental codebase
indexing, contextual Omega planning, advisory decider models, risk-aware gates,
and opt-in hosted-embedding memory.
See [Evolution Lab](docs/EVOLUTION_LAB.md) for usage and important isolation,
privacy, and integration limits. The building blocks are offline-tested; they
are not yet an autonomous Omega/Tirion tournament.

## Portable evidence capsules

Package a provider-neutral run record with explicit acceptance criteria,
verdict, timeline, and hashed artifacts for offline review. Try
`npm run capsule:demo`; see [capsule format and trust limits](docs/EVIDENCE_CAPSULES.md).
Capsule hashes detect artifact changes, but do not authenticate a manifest or
prove recorded events happened.

## Project rules

1. **Broker first, supervised.** Tirion's first task is building the broker
   itself, run manually supervised with a small cap. No unattended agent
   calls before the broker and budget controller pass their tests.
2. **SonarQube Cloud from day one.** This public repository is imported into
   SonarQube Cloud, the quality gate is configured before feature work, and
   `main` must produce a passing gate. A failed gate blocks merges.
3. **Bring your own keys, env only.** Model access uses your own API keys,
   supplied through environment variables (see `.env.example` for names
   only). Keys are never committed, never logged, and never printed.
   `.gitignore` and a secret-scan workflow guard every push.
4. **Metered lanes get a meter and a hard stop.** Any model lane with a
   quota or a bill runs through the broker's budget reservations and rate
   limiter. When the budget is exhausted, work stops — it does not borrow
   from another lane or silently continue.
5. **Explicit staging.** Files are staged by name. No `git add .`, no
   `git add -A`, ever — especially in a public repository.
6. **Real code, visible history.** This project starts small and grows in
   public. Development history is part of the demonstration: Tirion's
   commits, Omega's handoffs, Sonar's verdicts, and the run logs are all
   evidence, preserved as they happened.
7. **The six-hour run is a milestone, not a stretch goal.** The crew runs
   unattended for at least six hours overnight Dec 21–22, 2026, with a
   timestamped log in `runs/`. Answering an agent mid-run counts as
   touching it; the log must show nobody did.
8. **Pull-the-plug is demonstrated, not claimed.** The demo stops the crew
   mid-job and restarts it; recovery from checkpoint is shown, and judges
   may repeat the test themselves.
9. **Honest reporting.** The morning report lists what failed alongside
   what succeeded. A run that admits its failures beats one that only
   shows wins.
10. **Other AI tools are disclosed.** Tirion is the main build tool. Any
    other AI tool used during the hackathon is listed in this README.

### AI tools used

- Tirion (Sonar) — primary coding agent; writes and repairs project code.
- Omega (Future AGI) — agent framework running the crew.
- Muse (Meta) — planning, review, and repository skeleton setup assistance.
- Hermes (AI engineering orchestrator) — contest hardening with human review:
  repaired the Peer-review/citation/audit PR (#41), audited the spending
  boundary (#42), built the loopback brokered metering proxy for Tirion (#43)
  and the durable evolution checkpoint recovery (#44). All changes went
  through PR review, CI, SonarQube and the Lean kernel-check; live provider
  runs were supervised and explicitly authorized.

## Timeline (EST)

| Date | Milestone |
| --- | --- |
| Dec 17–19 | Repo created, SonarQube Cloud configured, broker built, Omega + Tirion integrated |
| Dec 20 | Working end-to-end crew; fix integration failures |
| Dec 21–22 overnight | Six-hour unattended run + interruption/recovery evidence |
| Dec 22 | Morning report, demo rehearsal, retry if necessary |
| Dec 23, 1:29 PM | Submission deadline |

## Repository layout

```
src/
  crew/          Omega agent roles, delegation, handoffs
  execution/     Tirion CLI runner, workspace and git operations
  safety/        Broker, rate limiter, budget, reservations, kill switch
  verification/  Tests, SonarQube gate, review, merge gate
  persistence/   Checkpoint store and restart recovery
  reporting/     Event log and morning report
  evidence/      Portable, offline-verifiable run capsules
tests/           Broker, budget, crew, recovery, integration
docs/            Architecture, security, contest evidence
runs/            Timestamped unattended-run logs (added during the run)
```

## Getting started

Requires Node.js 22.18 or later.

```bash
npm install
cp .env.example .env   # fill in your own keys; .env is gitignored
npm test
npm run build
```

Install the crew's tools:

```bash
npm install -g @future-agi/omega
omega setup            # connect a model provider with your own key
```

Tirion is installed from the Tirion site and runs as a CLI subprocess
(`tirion --prompt ...`) when the crew hands it a repair job.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Dependencies keep
their own licenses. Model access is bring-your-own-key; each provider's
terms govern its service, not this code.
