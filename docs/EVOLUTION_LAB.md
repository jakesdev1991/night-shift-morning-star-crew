# Evolution Lab — experimental building blocks

The lab supports both `repair` and `evolution` missions (features,
performance, refactoring, or maintainability). It is **not yet an autonomous
Omega/Tirion integration**: candidates, evaluations, regression tests, and
gate evidence must be supplied by trusted adapters. It does not merge code.
No live provider or Tirion run was performed to build this feature.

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
to either model is made by CI; the wiring is covered by mock-provider tests. This generic adapter accepts a
configured HTTPS endpoint and does not enforce the contest model-routing
policy; the operator must confirm that an embedding provider is permitted.
No live provider integration is claimed. The broker currently
releases reservations on errors that may still have incurred provider costs;
provider-side spend controls remain necessary. Index updates are not atomic
across multiple processes and there is no automatic retention or deletion
policy. Use separate stores for different embedding models.
