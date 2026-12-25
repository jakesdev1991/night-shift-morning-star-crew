# Native Forge + Adaptive Mission Director — architecture proposal

Status: proposal with incremental implementation in progress (2026-12-24).
Scope rule: everything here is native to this app. No Hermes, lucifermcp, or
external MCP runtime is a dependency at build, test, or run time. Existing
gates (tests, typecheck, Sonar, gitleaks, winner-merge authority) are not
weakened; new code must pass them, not route around them.

## Audit of the existing foundation (origin/main a14daf9, PR #110)

Verified by reading the tree at that commit:

- `src/forge/atlas.ts` — repository inventory: file collection, kinds
  (source/test/config/doc/manifest), modules, skipped-file accounting.
- `src/forge/languages.ts` — structural extraction. TypeScript/JavaScript
  uses the TypeScript compiler AST (parser `typescript-ast`, confidence 1).
  Other languages use a conservative line-structure extractor (parser
  `heuristic`) whose confidence is recorded on every symbol.
- `src/forge/store.ts` — persistent SQLite store (WAL, FTS5): generations
  published atomically in one transaction, files/symbols/chunks/edges,
  content hash on every row, vector blobs with embedding-model identity.
- `src/forge/indexer.ts` — incremental refresh: unchanged files are carried,
  changed/removed files are re-extracted, an embedding-model change forces
  re-embedding instead of mixing vector spaces. Import resolution records
  `static` / `heuristic` / `unresolved`; unresolved stays unresolved.
- `src/forge/retrieve.ts` — hybrid retrieval (FTS + vector + symbol lists,
  fused, optional rerank) with honest method/failure reporting.
- `src/forge/context.ts` — bounded context composition: every slice is
  re-hashed against the working tree, stale evidence becomes an unknown,
  never pasted as fact; hard character bound with truncation flagged.
- `src/forge/forge.ts` — facade: dependency and impact reports (direct and
  transitive importers, affected tests), patch application with journal and
  rollback, LSP integration, evidence audit.
- `src/lab/mission.ts` — a one-shot evolution mission (context, tournament,
  decider). It is not a durable, adaptive, multi-cycle director.
- Winner status at audit time: PR #110 merged an arena candidate into main;
  the only open PR was #80 (an arena candidate branch). No verified winner
  was pending promotion.

## Gaps against the 2026-12-24 specification

1. No Tree-sitter structural backend, and no parser-backend interface that a
   Tree-sitter grammar could plug into without rewriting callers. Reference
   (call/use) extraction does not exist; only imports are edges.
2. No persistent project knowledge: facts learned across runs (decisions,
   failure lessons, verified invariants) have no durable, provenance-carrying
   home inside the app.
3. No durable mission lifecycle: missions do not survive interruption with
   recorded state, target selection is not evidence-ranked across cycles,
   continue/switch/stop decisions are not recorded with explanations, failure
   classification does not feed strategy updates, and cumulative promotion of
   verified winners onto a mission branch is not a first-class operation.
4. Authority separation (no model certifies its own patch) exists in pieces
   in the tournament/winner-merge path but is not an enforced invariant of a
   mission director.

## Design

### Native Forge (incremental, on the existing foundation)

- **Structural backend interface** (`src/forge/structural.ts`): a
  `StructuralBackend` produces symbols and references for one file, each
  carrying `parser` provenance and `parserConfidence`. The default backend
  wraps the existing extractors. A Tree-sitter backend can be registered
  later behind the same interface; until a grammar is vendored and verified,
  nothing claims Tree-sitter provenance it did not produce.
- **References with unresolved left unresolved**: call/use references are
  extracted with the enclosing symbol, target name, and confidence. A
  reference resolves only to a uniquely identified indexed symbol; ambiguous
  or absent targets stay `unresolved` with the candidate count recorded.
  Guessing a target is a defect, not a feature.
- **Persistent project knowledge** (`src/forge/knowledge.ts`): append-only
  SQLite store of facts with kind, subject, statement, provenance (source,
  commit, evidence reference), confidence, and supersession. Facts are never
  edited in place; a correction supersedes and keeps the audit trail.
  Queries are bounded and fail closed on malformed input.
- Inventory, hybrid retrieval, impact analysis, bounded fail-closed context,
  and incremental refresh already exist and are reused, not duplicated.

### Adaptive Mission Director (`src/mission/`)

- **Durable lifecycle**: a mission is a SQLite-backed record with states
  `planned -> running -> interrupted -> running -> completed | stopped |
  failed`, a cycle ledger, and a decision ledger. State survives process
  death; resume re-reads the ledger instead of trusting memory.
- **Evidence-ranked target selection**: candidate targets carry evidence
  (score components with sources). Selection is deterministic given the
  ledger: rank by recorded evidence, break ties by target id, and record why
  the winner won and why runners-up lost.
- **Continue / switch / stop**: after each cycle the director records one of
  the three decisions with a human-readable explanation derived from cycle
  outcomes (progress, repeated failure class, budget, target exhaustion).
- **Failure classification and strategy updates**: failures are classified
  (e.g. `empty-implementation`, `patch-invalid`, `tests-failed`,
  `gate-rejected`, `provider-stall`, `unknown`). Repeated classes update the
  recorded strategy (e.g. shrink scope, change approach, switch target)
  instead of retrying identically.
- **Provenance and authority**: every cycle records proposer identity and
  certifier identity. Promotion requires a certifier different from the
  proposer and recorded verification evidence; a self-certification attempt
  is rejected and ledgered, never silently accepted.
- **Cumulative promotion**: verified winners are promoted onto the mission
  branch in cycle order; the ledger records each promotion (cycle, commit
  or patch identity, certifier, evidence) so the branch state is auditable
  and resumable.
- **Ten-cycle acceptance**: a deterministic fixture drives ten cycles with
  scripted outcomes, including an interrupt/resume in the middle, a target
  switch, a strategy update, a rejected self-certification, and cumulative
  promotion of the verified winners only.

## Incremental PR sequence

1. This proposal (docs only).
2. Forge gaps: structural backend interface + reference extraction with
   unresolved preservation; persistent project knowledge store; tests.
3. Mission Director core: durable lifecycle, evidence-ranked selection,
   decision ledger, failure classification/strategy, authority enforcement,
   cumulative promotion record; tests.
4. Ten-cycle acceptance fixture (interrupt/resume included); tests.
5. Later, separately gated: vendored Tree-sitter grammars behind the
   structural interface; wiring the director to live tournament cycles;
   CLI surface. None of these weaken existing gates.

## Non-goals

- No new external runtime dependency; Node built-ins and existing deps only.
- No claim of readiness beyond what tests and CI at each PR head prove.
- No model, including the director itself, certifies its own patch.
