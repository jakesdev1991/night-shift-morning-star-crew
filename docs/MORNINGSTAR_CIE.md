# Morningstar CIE — native code intelligence and evidence engine

Night Shift's own repository cognition subsystem (`src/forge/`). It is a
first-class module, not a service, MCP connection or plugin: Night Shift has
no runtime dependency on LuciferMCP. LuciferMCP's proven patterns (AST
symbol indexing, bounded source reads, hybrid retrieval, hash-checked
editing, isolated execution) are the reference design; this is an
independent TypeScript implementation using Node built-ins only
(`node:sqlite` for storage, the TypeScript compiler API for TS/JS AST).

**The checked-out repository is the source of truth.** The index, dependency
graph and retrieved snippets are navigation aids; every observation carries a
content hash and is re-checked against current source before it is presented
as verified.

## What exists in this stage

| Capability | Module | Status |
| --- | --- | --- |
| Repository Atlas (files, languages, kinds, modules, manifests, entry points, tests, docs) | `src/forge/atlas.ts` | Implemented + tested |
| Multi-language symbol extraction | `src/forge/languages.ts` | TS/JS via TypeScript AST (`parser: "typescript-ast"`, confidence 1); Python, Rust, Go, C/C++, Java, C# via conservative line-structure extraction (`parser: "heuristic"`, confidence 0.45–0.7); JSON/YAML/TOML/Markdown via `line-structure` | Implemented + tested |
| Persistent code index (SQLite WAL + FTS5, atomic generation publish, per-file content hashes, incremental by hash/commit, one prior generation kept) | `src/forge/store.ts`, `src/forge/indexer.ts` | Implemented + tested |
| Hybrid retrieval: symbol lookup + FTS5 bm25 + RRF fusion + optional vectors + optional reranker (works lexically with no model access) | `src/forge/retrieve.ts`, `src/forge/store.ts` | Implemented + tested |
| Evidence Ledger (VERIFIED / PARTIAL / INFERRED / UNKNOWN / STALE / CONTRADICTED; citation parsing; claim audit; path/symlink containment) | `src/forge/evidence.ts` | Implemented + tested |
| Context Composer (task → verified slices with provenance headers, dependency relations, explicit unknowns, bounded budget) | `src/forge/context.ts` | Implemented + tested |
| THE FORGE facade: discover / investigate / construct (hash-checked edit, create) / validate (tests) | `src/forge/forge.ts` | Implemented + tested |
| Crew/mission integration | `src/lab/mission.ts` (`forge` option prepends a `forge:context` record and logs `mission.context.forge`), `runs/smoke-runner.ts` (builds the index before the mission) | Implemented + tested |

Honest limits of this stage:

- No tree-sitter: non-TS languages are heuristic line-structure extraction
  with recorded low confidence, not parser-grade or LSP-grade resolution.
  Language servers (Stage 4) are not wired.
- No cross-file reference resolution for non-import references; the call graph
  is import-based plus symbol lookup. Unresolved imports stay `unresolved`.
- Embeddings are optional and not wired to a hosted provider in runners yet;
  re-embedding reuse by content hash is implemented and tested with a stub.
- "Construct" covers hash-checked text edit and file creation; unified diff
  application, worktrees and rollback reuse the existing repository modules
  rather than being duplicated here. "Coordinate" (task DAG, run integration)
  remains the existing checkpoint/evolution machinery (`src/persistence`,
  `src/lab`), not the Forge facade.
- `codebase.db` lives at `<repo>/.forge/codebase.db` (gitignored). Secrets
  (`.env*`, keys, credentials), symlinks, binaries and vendor/build dirs are
  excluded from indexing.

## Measured on this repository (Dec 22, 2026, commit 67224f7)

`Forge.open(repo).index()` indexed 163 files, 3,025 symbols and 4,208 chunks
in 274 ms; an unchanged re-index took 20 ms (0 changed, 0 embedded);
`traceDependencies("src/safety/broker.ts")` found 26 direct importers and 39
transitive importers; `analyzeImpact` listed 26 direct importers and the
tests that reach them; `retrieveContext` for a broker task produced 7
verified slices (11,026 chars, truncated to budget) with provenance headers.

## Anti-hallucination rules (enforced in code)

1. Every slice shown to an agent carries `// source: path:start-end
   sha256:<hash> generation:<n> commit:<sha> status:<STATUS>`.
2. Indexed slices whose hash no longer matches current source are `STALE` and
   are reported under "Unknowns", never pasted as current fact.
3. A citation that does not resolve to a real file/range is `UNKNOWN`.
4. Absence from search results is never treated as absence from the
   repository; missing tokens become recorded unknowns.
5. Import edges carry `static` / `heuristic` / `unresolved`; heuristics are
   labelled and unresolved stays unknown.
6. The engine's understanding is benchmarked in `tests/forge.test.ts`
   (duplicate symbol names, circular imports, misleading documentation,
   stale index, secret exclusion, symlink skip).

## Roadmap

1. ~~Foundation, persistent index, multi-language extraction~~ (this stage)
2. ~~Hybrid retrieval (lexical + optional vector/rerank)~~ (this stage)
3. ~~Evidence ledger + context composer + Forge discover/investigate~~ (this stage)
4. Language servers (optional LSP navigation) and tree-sitter parsers
5. Forge `coordinate` (task DAG, worktree integration) over existing checkpoints
6. Wire the hosted embedder/reranker into runners behind the broker
