# Contest evidence

Night Shift (WeMakeDevs), Dec 17-23, 2026. Deadline Dec 23, 1:29 PM EST.

| Requirement | Evidence | Status |
| --- | --- | --- |
| Public repo started during hackathon | This repository, commit history | Done at creation |
| Built with Tirion (main tool) | Tirion commits/diffs from first implementation onward | In progress |
| Agents run on Omega | `src/crew/` roles and handoffs, run logs | Roles implemented; live execution next milestone |
| SonarQube Cloud gate passing on main | [Dashboard](https://sonarcloud.io/dashboard?id=jakesdev1991_night-shift-morning-star-crew); [main Sonar workflow run](https://github.com/jakesdev1991/night-shift-morning-star-crew/actions/runs/50658672484) | Workflow run failed on Dec 20; cause, gate result, and public dashboard access unverified |
| Safety broker: budget, RPM, kill switch, reservations | `src/safety/`, `docs/BROKER.md`, `npm run broker:demo` | Implemented + tested + demoed Dec 17; accounting model kernel-checked separately |
| Lean formal budget model + trace replay | `formal/NightShiftBudget.lean`, `src/safety/ledger-trace.ts`, `src/verification/lean-trace.ts`, GitHub Actions run 50186479267 | Lean 4.32 kernel proof passed; valid runtime trace accepted and over-budget trace rejected; does not prove TypeScript refinement, complete history, or vendor spend |
| Portable evidence capsule | `src/evidence/capsule.ts`, `docs/EVIDENCE_CAPSULES.md`, `npm run capsule:demo` | Offline capsule creation and artifact-tamper detection tested; hashes are not signatures and do not prove event authenticity |
| 6+ hour unattended run with log | `runs/` timestamped log, Dec 21-22 overnight | Scheduled |
| Pull-the-plug recovery | Checkpoint store + broker crash-recovery test; live demo segment | Store tested; live demo scheduled Dec 21-22 |
| Demo video <= 3 minutes | Link added before submission | Dec 22 |
| Morning report | `src/reporting/` output from the overnight run | Dec 22 |
| Feedback form on Tirion + Omega | Submitted with project | Dec 22-23 |
| Other AI tools disclosed | README "AI tools used" | Done |

Daily readiness tracking lives in `docs/CONTEST_READINESS.md`. Each claim
is tracked as implemented / tested / demonstrated separately — a passing
build is not proof of autonomous operation.
