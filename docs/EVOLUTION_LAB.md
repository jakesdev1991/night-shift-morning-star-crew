# Evolution Lab — experimental building blocks

The lab supports both `repair` and `evolution` missions (features,
performance, refactoring, or maintainability). Since PRs #21-#24 and the
integration PR, it includes: a symbol-aware intelligence layer
(`src/intelligence/`), a hash-chained append-only run log (`src/evidence/run-log.ts`),
a multi-round Omega evolution engine (`src/lab/evolution-rounds.ts`, wired into
`runEvolutionMission` via the `native` option), a brokered provider binding
for the five roles (`src/lab/brokered-evolution.ts`), a Tirion candidate arena
with commit-bound verification (`src/lab/tirion-evaluator.ts`),
candidate-specific Sonar verification (`src/verification/candidate-sonar.ts`),
and a bubblewrap sandbox for candidate test execution (`src/execution/sandbox.ts`).

`runEvolutionMission` with the `native` option is the supported production
path; the single-shot planner remains as a test adapter. The candidate arena
path is wired end to end — proposals, critiques, synthesis, implementation,
isolated tests, diff review, candidate-bound Sonar via a draft PR, tournament
verdict, and a gate-checked winner merge — and is integration-tested offline
with a scripted model and a fake Sonar. It is also live-demonstrated: a
bounded arena smoke on `d2c6798` selected winner `candidate-minimal-risk-3`
on real gates (`tests:pass`, `sonar:pass`, `review:pass`) and merged its PR
#78 as `aa56e3c`; a second smoke on `56ca477` selected the same candidate
(`tests:pass`, `sonar:pass`, `review:pass`, candidate commit `4051933`) but
its automatic merge failed because PR #80 was still a draft (the `gh pr ready`
fix from PR #74 was not on that base). The "Candidate arena" section below
describes the path and the live evidence.

Tirion itself remains reservation-only metered
(`TIRION_PER_CALL_METERING === false`) and must not be run unattended. The
Tirion evaluator executes a candidate's test suite inside bubblewrap, and
`createSandboxedTirionExecutor` wraps the Tirion CLI in the same sandbox
(read-only root, tmpfs HOME, writable worktree, scrubbed environment, network
on by default because Tirion needs its provider). `createTirionEvaluator`
refuses unsandboxed injected executors unless `trustedExecutor: true` is
passed explicitly. The broker charges the full reservation on failure by
default (uncertain provider outcome); `onUncertainOutcome: "release"` opts
out and is only appropriate when the provider was provably never called.
Synthesis output is validated against the actual proposals (verbatim
originals, parent IDs must exist), and evolution stages emit run-log events
(proposals, critiques, variants, tournament, failures) as they happen.

## Competition and replay

- `runTournament` takes a mission, base commit, candidate descriptions,
  changed paths, a work limit, and an evaluation callback. It ranks eligible
  candidates by maintainability, simplicity, and impact, with deterministic ID
  tie-breaking. Tests, Sonar, and review require explicit passing evidence;
  any failed/unknown extra gate also blocks. Sensitive paths require a
  separate human-approval gate. Declared paths must match independently
  observed paths from the trusted evaluation adapter.
- `planCandidateLimit` turns token/USD estimates into a candidate limit. It is
  a planning tool, **not** a reservation or hard spend boundary. Calls to paid
  providers must still go through the safety broker.
- `trialPatch` applies a supplied patch against a specified commit in a
  temporary detached Git worktree, runs a caller-selected command, and returns
  the actual diff, changed paths, test output, and outcome. Use the observed
  paths in the evaluator. A worktree is **not a security sandbox**: a test or
  patch can access credentials, the network, Git metadata, or other files.
  Only run trusted candidates and commands, or use an independently enforced
  OS/container sandbox with appropriate restrictions. Output may contain
  secrets; review it before storing or publishing.
- `renderTournamentReplay` renders the recorded decisions and references. It
  neither reruns candidates nor authenticates artifacts. `regressionRefs` can
  point to real regression tests supplied by the evaluator; automatic test
  generation and validation are future work.

Gate evidence is an adapter-supplied reference, not automatically verified
by the director. A production adapter must bind results to the candidate's
actual commit/diff, verify evidence, and obtain genuine human approval where
required. Do not use model-generated gate assertions as proof.

## Candidate arena (real gates, Dec 23 2026)

`src/lab/candidate-arena.ts` is the production evaluator passed to
`runTournament`:

1. The implementation stage (`src/lab/candidate-implementer.ts`) converts each
   synthesis variant into a unified diff using the base-commit sources. The
   call is one direct provider turn (low reasoning effort, no Omega agent
   loop — a continuation turn after a truncated answer billed a second
   dispatch that then stalled for 8 minutes live). The implementation prompt
   carries COMPLETE base-commit contents for EVERY path the variant declares
   (the union of its parent proposals' change paths) — never a file sliced
   mid-function and never a declared file dropped as "out of scope" — within
   a bounded budget (`IMPLEMENT_CONTEXT_MAX_FILES` 4 files,
   `IMPLEMENT_CONTEXT_MAX_TOTAL_CHARS` 24000 chars). Declared contents that
   exceed the budget fail closed BEFORE any model dispatch with an
   `ImplementScopeError` and a recorded `evolution.implement_scope_failed`
   event (`declaredPaths`, `budgetChars`, `requiredChars`, reason); no partial
   context is ever sent (live cycle 2 on 2026-12-23 declined all four
   variants because the declared `src/evidence/run-log.ts` was omitted as
   "out of scope"). A declared path absent from the base commit is labelled
   as such in the prompt (new-file case). A diff that edits a path outside
   the variant's declared list is rejected (`out_of_scope`) without a second
   billed call. The runners raise `OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS` to 600000
   unless already set: with the 240s default a live implementation call
   stalled before its first streamed byte. Patches are applied strict first,
   then `--recount`, then `--recount --ignore-whitespace`, and the mode used
   is recorded in the tests gate evidence; the diff is dry-run applied
   with `previewPatch`; a variant whose patch does not apply becomes a
   candidate with `changedPaths: []` and an `implementationError` (one repair
   attempt is allowed).
2. `createCandidateArena` creates an isolated git worktree at the base commit
   on a `arena/<base>/<candidate>` branch, applies the patch, derives the
   changed paths from `git apply --numstat`, commits, and runs the real
   `npm run typecheck` + `npm test` in that worktree.
3. The `review` gate is a deterministic scan of the applied diff
   (`src/verification/diff-review.ts`): diff non-empty, bounded
   repo-relative scope (no sensitive paths, ≤20 files), no secret-like
   added lines. Secret values are never emitted.
4. The `sonar` gate pushes the candidate commit to a draft PR, then polls
   SonarCloud: `project_pull_requests/list` must show the PR with
   `commit.sha` equal to the candidate commit, and
   `qualitygates/project_status?projectKey=..&pullRequest=<n>` must report
   `OK` (`verifyCandidatePrSonar`). (`project_analyses/search` does not return
   PR analyses — it silently ignores `pullRequest`/`revision` and lists main
   analyses only, proven live on PR #67.) No matching PR analysis within the
   timeout is a real failure verdict with the reason, never `unknown`.
5. Every gate evidence string starts with `commit:<sha> diff:<sha256>
   base:<sha>`, so `attemptWinnerMerge` can refuse a merge unless all three
   required gates are `pass` and bind the exact candidate commit and diff
   hash. The winner's draft PR is marked ready (`gh pr ready`) after the head
   commit is re-checked, then merged with `gh pr merge`; losing candidate PRs
   are closed with the reason; nothing merges directly to main.

Live status (Dec 23 2026): the path is wired end to end, integration-tested
offline with a scripted model and a fake Sonar, and now live-demonstrated on
real gates. A bounded arena smoke on `d2c6798` selected winner
`candidate-minimal-risk-3` (candidate commit `f1918a3`, `tests:pass`,
`sonar:pass`, `review:pass`) and merged PR #78 as `aa56e3c`. A later smoke on
`56ca477` selected the same candidate (candidate commit
`4051933439d3160872dccaca2ca7e5f36d82bd3a`, `tests:pass`, `sonar:pass`,
`review:pass`, candidate-bound Sonar gate `OK` on PR #80), but its automatic
merge failed: `gh pr merge` reported "Pull Request is still a draft". The
`gh pr ready` step (PR #74) was not on that base commit, so smoke8
demonstrates live winner selection on real gates, not an unattended merge.

Sonar analysis is produced by GitHub Actions on the PR (`sonar.yml`); the
arena verifies the analysis exists for the candidate revision rather than
trusting the model or the local test run. The runner caps candidate PRs per
arena (`maxSonarCandidates`, default 2) so a cycle cannot flood the repository
with draft PRs; a candidate that passes tests but hits the cap gets a `sonar`
gate failure that states the cap reason.

## Semantic memory (hosted embeddings + local vector storage)

`HostedEmbeddings` accepts an explicitly configured HTTPS endpoint implementing
an OpenAI-style embeddings API, a model, API key, vector dimensions, a
`SafetyBroker`, and a conservative token/USD reservation. `EvolutionMemory`
combines it with `LocalVectorStore` for opt-in `remember` and `recall` of
reviewed repair **and evolution** records. The store persists JSON vectors,
text, and metadata; cosine search is local and exact. It is a small
single-writer store, not a multi-process vector database.

```ts
import { SafetyBroker, HostedEmbeddings, LocalVectorStore, EvolutionMemory } from "./src/index.ts";

// Create runs/ first. Set these variables locally; never commit a key.
const broker = SafetyBroker.fromEnv();
const embeddings = new HostedEmbeddings({
  endpoint: process.env.EMBEDDING_ENDPOINT!, // full HTTPS /embeddings URL
  model: process.env.EMBEDDING_MODEL!,
  apiKey: process.env.EMBEDDING_API_KEY!,
  dimensions: Number(process.env.EMBEDDING_DIMENSIONS),
  reservation: { tokens: 1000, usd: 0.05 }, // replace with conservative provider-specific values
  broker,
});
const store = await LocalVectorStore.open("runs/evolution.vectors.json", process.env.EMBEDDING_MODEL!, Number(process.env.EMBEDDING_DIMENSIONS));
const memory = new EvolutionMemory(embeddings, store);
await memory.remember({ id: "example", text: "Reviewed summary of a change", metadata: { kind: "evolution" } });
const related = await memory.recall("similar improvements");
```

**Privacy and cost:** calls transmit text to the configured service. Do not
send secrets or private code without authorization; review both indexed text
and queries. Storage is local and not encrypted by this component; files
matching `runs/*.vectors.json` are ignored by Git, but other paths are not.
Provider-specific model availability, dimensions, authentication, request
schema, and pricing must be verified by the operator. This generic adapter
has only been tested with a mock provider.

### NVIDIA Nemotron 3.5 retrieval pair (the lucifermcp 8B models)

`createNvidiaEmbeddings` / `createNvidiaReranker` wire the same hosted pair
lucifermcp runs: `nvidia/nemotron-3.5-embed-8b` (4096-dim, `input_type`
passage/query) and `nvidia/nemotron-3.5-rerank-8b` (cross-encoder logits).
Keys come only from `NVIDIA_EMBED_API_KEY` / `NVIDIA_RERANK_API_KEY`
environment variables or GitHub Actions repository secrets of the same
names; values are never committed or logged. These are retrieval models,
not chat models, so they do not join the contest-approved Omega chat list.
Pass the reranker as `EvolutionMemory`'s third argument to rerank a wider
cosine candidate pool before cutting to the requested limit. No live call
to either model is made by CI; the wiring is covered by mock-provider tests.
This generic adapter accepts a configured HTTPS endpoint and does not enforce
the contest model-routing policy; the operator must confirm that an embedding
provider is permitted. No live call through these embedding or rerank
adapters has been demonstrated; they have only been exercised against mock
providers. The broker currently
releases reservations on errors that may still have incurred provider costs;
provider-side spend controls remain necessary. Index updates are not atomic
across multiple processes and there is no automatic retention or deletion
policy. Use separate stores for different embedding models.

## Evolution intelligence and advisory deciders

The lab now provides opt-in building blocks for a contextual mission:

1. `indexCodebase` embeds an **explicit list of reviewed tracked files** from
   a Git commit. It records commit, path, line range, and content digest;
   chunks are line-based, not syntax-aware. Unchanged chunks reuse vectors;
   deleted/removed paths disappear on replacement. The namespace changes only
   after all embedding calls succeed. Provide the **complete desired allowlist
   every time**: files omitted from it will be removed from that namespace.
   A missing path is treated as a deletion; symlinks and non-regular Git
   entries are not indexed. The store is single-writer and does not encrypt
   indexed source. Do not use the same namespace for unrelated memories.
2. `rememberReviewedOutcome` records an operator-reviewed repair, feature,
   rejected candidate, regression, or decision with a commit and evidence refs.
   Review and references are caller assertions, not verified attestations.
3. `runEvolutionMission` retrieves memory for the mission and passes it to a
   planner, then evaluates candidates in the tournament. `createOmegaLabPlanner`
   connects the brokered Omega architect to planning; the JSON it produces is
   an untrusted proposal and changed paths must match observed evaluation.
   `createPatchEvaluator` can try supplied patches and record real local test
   outcomes; trusted callbacks must persist artifacts and provide independently
   verified Sonar/review/approval results for the **same base and diff**.
4. `HostedDecider` optionally compares **eligible** candidates using an
   OpenAI-compatible chat-completions endpoint. `DeciderCouncil` combines up
   to five configured deciders with deterministic plurality. A decider cannot
   override gates, approve sensitive changes, execute patches, or merge. A
   malformed response, unavailable provider, or ineligible choice stops the
   mission rather than silently promoting another candidate. The original
   tournament ranking and the decider recommendation remain separate.
5. `renderEvolutionDashboard` emits a self-contained, escaped HTML view of
   supplied mission results and retrieved provenance. It is a report, not a
   live dashboard, family-tree graph, attestation, or rerun.

The generic decider can be configured with `DECIDER_ENDPOINT` (full HTTPS
chat-completions URL), `DECIDER_MODEL`, and `DECIDER_API_KEY` through
`createHostedDeciderFromEnv`, plus an explicit broker, reservation, and
output cap. Construct separate `HostedDecider` instances for a council.
The provider must support the request/response format; these adapters have
only been tested with mocks. GitHub repository secrets are available only to
explicitly configured, trusted Actions jobs—not automatically to local code.
Never expose secrets to untrusted pull-request code or include them in
artifacts. Do not use provider accounts outside contest rules: the generic
adapter does not enforce the Omega chat-model allowlist.

Every embedding, reranking, planner, or decider request may transmit content
to its provider; use only approved content and providers. The budget broker's
estimates and error-release behavior do not guarantee a vendor spending cap.
Retrieved content and model output may contain prompt injection: neither is
trusted as instructions or gate evidence. The current patch runner is a Git
worktree, not an OS sandbox, and production isolation plus verified
candidate-bound gate evidence are still required. There is no automatic
Tirion execution or generated-regression validation in this pipeline.
