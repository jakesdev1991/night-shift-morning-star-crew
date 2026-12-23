# Forge completion: construct, validate, coordinate, LSP (PR8)

Extends the existing `Forge` facade (`src/forge/forge.ts`) without adding a
second API or any MCP dependency. The repository remains the source of truth;
LSP servers are optional read-only navigation, and every writing operation is
hash-checked and journaled.

## Construct

All writing operations are journaled in memory (`construct.history()`, up to
200 entries) and can be reverted with `construct.rollback({ steps })`.

- `createFile(file, content)` — exclusive create (`wx`), journaled.
- `editFile({ path, expectedSha256, edits })` — exact-text hash-checked edit;
  stale base or ambiguous oldText refused; journaled.
- `applyPatch({ patch, expectedHashes?, dryRun? })` — native unified-diff
  applier (`src/forge/patch.ts`, no git required):
  - add (`--- /dev/null`), modify, delete (`+++ /dev/null`); rename patches
    are refused explicitly.
  - strict hunk application: hunk old-line counts must equal the body; every
    context/`-` line must match current content byte-for-byte; hunks must be
    in order and in range. Any mismatch is a `patch conflict` that refuses
    the whole patch before touching disk.
  - optional `expectedHashes` per file (stale base refused).
  - `dryRun` returns planned actions/hashes without writing.
  - writes are per-file temp+rename; if a later write fails, previously
    written files are restored best-effort from memory (reported honestly).
  - unsafe paths (`..`, absolute, backslash, NUL) are refused at parse time.
- `rollback({ steps?, dryRun? })` — LIFO; validates every journaled entry's
  current file sha256 before mutating anything (changed/missing file =
  rollback conflict, nothing changed, journal intact); created files are
  deleted, modified/patched files rewritten to their previous content.
- `createWorktree({ name, baseCommit? })` — `git worktree add -b forge/<name>
  <root>/.forge/worktrees/<name> <resolved commit>`; validates name regex and
  resolves the base commit to a full object id.
- `removeWorktree({ path, force? })` — refuses any path outside
  `<root>/.forge/worktrees`; `git worktree remove` (+ prune if still present),
  error if the directory remains.
- `applyRenamePreview({ preview, expectedHashes })` — applies an
  `LspClient.renamePreview` WorkspaceEdit as a hash-checked batch: every
  affected file must be inside the repository and have an explicit 64-hex
  expected SHA-256 that matches current content; UTF-16 LSP positions are
  applied via `applyTextEdits` (overlapping edits refused); all-or-nothing
  write with rollback; journaled so `construct.rollback` can revert it.

Limits: the journal is per-Forge-instance in memory (not persisted across
processes); batch rollback on write failure is best-effort and reported.

## Validate

- `validate.test()` — existing `runTestsDetailed`.
- `validate.npmScript(script, { timeoutMs? })` — runs only script names
  defined in the repository's `package.json` `scripts` (allowlist by
  definition); returns `{ ok, exitCode, durationMs, output }`; timeout
  1s..30min.
- `validate.securityScan({ paths? })` — heuristic regex scan (private keys,
  AWS access key ids, GitHub tokens, `nvapi-` keys, assigned
  api_key/secret/token/password string literals) over given safe paths or
  collected repository files (files >512KB or binary skipped). Findings carry
  file/line/pattern and a REDACTED preview only — secret values are never
  emitted (tested). Heuristic, not a replacement for gitleaks in CI.
- `validate.review(checklist)` — pure delegate to
  `verification/review.ts reviewApproved`.
- `validate.diagnostics(file, { server?, waitMs? })` — starts the configured
  LSP server read-only, returns `{ available, reason?, diagnostics, via }`.
  If the server executable is missing the result is honestly
  `available: false` with a reason (no fake output). Default server is
  `typescript-language-server --stdio`, which is NOT installed on this
  machine; clangd and rust-analyzer are present on PATH but no live LSP
  session was run against them in this PR.

## Coordinate

- `coordinate.plan(tasks)` / `coordinate.ready(tasks, completed, running)` —
  pure task DAG (`src/forge/task-dag.ts`): validates ids (regex), duplicates,
  unknown dependencies, self-dependencies and cycles (reports the cycle
  path); Kahn topological order with deterministic waves; readiness requires
  all dependencies completed and unknown completed/running ids rejected.
  Executes no agents.

## LSP adapter (read-only)

`src/forge/lsp.ts`:

- `resolveLspConfig(root, kind)` for `typescript` | `clangd` |
  `rust-analyzer`; `checkLspAvailability(config)` checks executable existence
  (path or PATH probe with `--version`), reporting honest reasons.
- `LspClient.start(config)` — Content-Length framed JSON-RPC 2.0 over stdio;
  initialize/initialized handshake with read-only capabilities; per-request
  timeout; server stderr captured (bounded) for error messages; defensive
  reply to server-to-client requests; clean shutdown/exit with kill fallback.
- `definition`, `references(includeDeclaration)`, `implementation`,
  `typeDefinition` — normalized `LspLocation[]` (Location and LocationLink).
- `diagnostics(file, waitMs?)` — pull (`textDocument/diagnostic`) when the
  server advertises `diagnosticProvider`, otherwise waits for
  `textDocument/publishDiagnostics` (reported `via: "pull" | "publish"`).
- `renamePreview(file, position, newName)` — `textDocument/rename` PREVIEW
  only: returns normalized `{ changes: uri -> TextEdit[] }`, refuses invalid
  identifiers and resource operations; never writes and never calls
  `workspace/applyEdit`. Applying requires
  `Forge.construct.applyRenamePreview` with explicit hashes.
- Read-only guarantee: the client never sends `textDocument/didChange`;
  external file changes are handled by `didClose` + `didOpen` with an
  incremented version. Paths are validated with `safeRelativePath`; positions
  validated against the document bounds.
- `Forge.lsp = { config(kind), availability(kind), start(kind | config) }`.

Tests (`tests/forge-lsp.test.ts`) use a fake stdio LSP server
(`tests/fake-lsp-server.mjs`) that logs every method: initialize, definition,
references (declaration toggle), implementation, typeDefinition, publish and
pull diagnostics, rename preview (file unchanged on disk), no didChange and
no applyEdit in the log, reopen after external edit, request timeout, and
hash-checked `applyRenamePreview` success/stale/missing/outside-URI plus
`applyTextEdits` bounds/overlap checks.

## Not in this PR

- Tree-sitter multi-language intelligence (PR9, optional).
- Live LSP sessions against real language servers (no typescript-language-
  server installed; clangd/rust-analyzer present but unverified live).
- Persisted edit journals, automatic branch commits/PR creation, or running
  agents from the task DAG.
