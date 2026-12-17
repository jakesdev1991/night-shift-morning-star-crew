# SonarQube Cloud binding

The quality gate has authority over merges: a failed gate blocks
integration (`src/verification/merge-gate.ts`, `sonar.qualitygate.wait=true`).
This page is the binding checklist. Steps 1–3 need your SonarQube Cloud
account and GitHub settings — they cannot be done from the sandbox
(no `SONAR_TOKEN` in the environment, no secrets access). Everything else
is already prepared in the repo.

## Prepared in the repo

- `sonar-project.properties` — project key
  `jakesdev1991_night-shift-morning-star-crew`, organization `jakesdev1991`,
  sources `src`, tests `tests`, gate wait enabled.
- `.github/workflows/sonar.yml` — installs deps, typechecks, tests,
  builds, then scans with `SONAR_TOKEN` from GitHub secrets.
- `src/verification/sonar.ts` — gate check via the SonarQube API for the
  merge gate (token from env, never logged).

## Your three steps

1. **Create the project.** In SonarQube Cloud, create a project from this
   GitHub repository (or manually with the project key above and
   organization `jakesdev1991`).
2. **Generate a token.** SonarQube Cloud → My Account → Security →
   Generate Tokens. Copy it once.
3. **Add the GitHub secret.** Repo → Settings → Secrets and variables →
   Actions → New repository secret: name `SONAR_TOKEN`, value = the token.
   Never commit the token; `.env.example` lists names only.

Then push to `main` (or open a PR) and confirm the SonarQube workflow
runs and the project page shows a passing gate. Add the project link to
`README.md` and `docs/CONTEST_EVIDENCE.md` once bound.

## What the gate judges

Issues, duplication, and security hotspots on `src/`. Coverage is not
judged until a coverage step exists (see the note in
`sonar-project.properties`). A red gate fails the scan and blocks the
merge gate — no agent can vote itself past it.
