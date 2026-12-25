import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  Forge, CodebaseStore, LspClient, applyTextEdits, checkLspAvailability, normalizeWorkspaceEdit, resolveLspConfig, uriToRepoRelative,
  type LspServerConfig,
} from "../src/forge/index.ts";
import { sha256 } from "../src/forge/languages.ts";

const fakeServer = join(process.cwd(), "tests/fake-lsp-server.mjs");
const SOURCE = "export function reserve(cap: number): number {\n  return cap;\n}\n\nexport function caller() { return reserve(1); }\n";

async function lspRepo(): Promise<{ root: string; log: string }> {
  const root = await mkdtemp(join(tmpdir(), "forge-lsp-"));
  await writeFile(join(root, "counter.ts"), SOURCE);
  return { root, log: join(root, "lsp-calls.log") };
}

function config(root: string, log: string, extraArgs: string[] = [], timeoutMs = 4000): LspServerConfig {
  return { command: process.execPath, args: [fakeServer, log, ...extraArgs], root, timeoutMs };
}

test("LSP availability: honest checks for missing and present executables; config resolution", async () => {
  const { root } = await lspRepo();
  const present = checkLspAvailability({ command: process.execPath, args: [fakeServer], root });
  assert.equal(present.available, true);
  const missingPath = checkLspAvailability({ command: "/nonexistent/path/to/lsp-server", args: [], root });
  assert.equal(missingPath.available, false);
  assert.match(missingPath.reason ?? "", /executable not found/);
  const missingPathCmd = checkLspAvailability({ command: "definitely-not-a-real-lsp-binary-xyz", args: [], root });
  assert.equal(missingPathCmd.available, false);
  assert.match(missingPathCmd.reason ?? "", /not found on PATH|probe failed/);
  const ts = resolveLspConfig(root, "typescript");
  assert.equal(ts.command, "typescript-language-server");
  assert.deepEqual(ts.args, ["--stdio"]);
  assert.equal(resolveLspConfig(root, "clangd").command, "clangd");
  assert.equal(resolveLspConfig(root, "rust-analyzer").command, "rust-analyzer");
  const forge = Forge.open(root, { store: CodebaseStore.openInMemory() });
  try {
    assert.equal((await forge.lsp.config("typescript")).command, "typescript-language-server");
    const avail = await forge.lsp.availability("typescript");
    assert.equal(typeof avail.available, "boolean");
    if (!avail.available) assert.ok(typeof avail.reason === "string" && avail.reason.length > 0);
    const custom = await forge.lsp.start(config(root, join(root, "lsp-calls.log")));
    assert.ok(custom instanceof LspClient);
    await custom.close();
  } finally {
    forge.close();
  }
});

test("LspClient: initialize, definition/references/implementation/typeDefinition, publish diagnostics, read-only rename preview", async () => {
  const { root, log } = await lspRepo();
  const client = await LspClient.start(config(root, log));
  try {
    assert.ok(client.initializeResult);
    assert.equal((client.capabilities as Record<string, unknown>).definitionProvider, true);
    const file = "counter.ts";
    const definition = await client.definition(file, { line: 4, character: 32 });
    assert.equal(definition.relativePath, file);
    assert.equal(definition.locations.length, 1);
    assert.equal(definition.locations[0].uri, pathToFileURL(join(root, file)).href);
    assert.deepEqual(definition.locations[0].range.start, { line: 0, character: 0 });

    const refsAll = await client.references(file, { line: 0, character: 24 }, true);
    assert.equal(refsAll.locations.length, 2);
    const refsNoDecl = await client.references(file, { line: 0, character: 24 }, false);
    assert.equal(refsNoDecl.locations.length, 1);

    assert.equal((await client.implementations(file, { line: 0, character: 0 })).locations.length, 1);
    assert.equal((await client.typeDefinition(file, { line: 0, character: 0 })).locations.length, 1);

    const diagnostics = await client.diagnostics(file, 1000);
    assert.equal(diagnostics.via, "publish");
    assert.equal(diagnostics.diagnostics.length, 1);
    assert.match(diagnostics.diagnostics[0].message, /fake diagnostic/);

    // Rename preview only: returns edits, never mutates the file.
    const rename = await client.renamePreview(file, { line: 0, character: 24 }, "limit");
    assert.equal(rename.relativePath, file);
    assert.ok(rename.preview);
    const uri = pathToFileURL(join(root, file)).href;
    assert.equal(rename.preview!.changes[uri].length, 1);
    assert.equal(rename.preview!.changes[uri][0].newText, "limit");
    assert.equal(await readFile(join(root, file), "utf8"), SOURCE, "rename preview does not write to disk");
    await assert.rejects(() => client.renamePreview(file, { line: 0, character: 24 }, "not valid!"), /invalid rename identifier/);
    await assert.rejects(() => client.definition("../outside.ts", { line: 0, character: 0 }), /unsafe or invalid file path/);
    await assert.rejects(() => client.definition(file, { line: 99, character: 0 }), /outside the document/);

    // External edit -> close + reopen (never didChange); request still works.
    await writeFile(join(root, file), SOURCE + "// edited outside\n");
    const again = await client.definition(file, { line: 0, character: 0 });
    assert.equal(again.locations.length, 1);

    // No read-only violations in the protocol log.
    const methods = (await readFile(log, "utf8")).trim().split("\n");
    assert.ok(methods.includes("initialize"));
    assert.ok(methods.includes("textDocument/definition"));
    assert.ok(methods.includes("textDocument/references"));
    assert.ok(methods.includes("textDocument/rename"));
    assert.ok(methods.includes("textDocument/didOpen"));
    assert.ok(methods.includes("textDocument/didClose"), "reopen after external change closes first");
    assert.ok(!methods.includes("textDocument/didChange"), "client never sends didChange");
    assert.ok(!methods.includes("workspace/applyEdit"), "client never asks the server to apply edits");
  } finally {
    await client.close();
  }
  assert.equal(client.isAlive(), false);
});

test("LspClient: pull diagnostics when the server advertises diagnosticProvider", async () => {
  const { root, log } = await lspRepo();
  const client = await LspClient.start(config(root, log, ["--pull"]));
  try {
    assert.ok((client.capabilities as Record<string, unknown>).diagnosticProvider);
    const result = await client.diagnostics("counter.ts", 1000);
    assert.equal(result.via, "pull");
    assert.equal(result.diagnostics.length, 1);
    assert.match(result.diagnostics[0].message, /pull diagnostic/);
  } finally {
    await client.close();
  }
});

test("LspClient: unanswered request rejects with a timeout error", async () => {
  const { root, log } = await lspRepo();
  const client = await LspClient.start(config(root, log, ["--ignore-definition"], 2000));
  try {
    const started = Date.now();
    await assert.rejects(() => client.definition("counter.ts", { line: 0, character: 0 }), /LSP request textDocument\/definition timed out after 2000ms/);
    assert.ok(Date.now() - started < 8000);
  } finally {
    await client.close();
  }
});

test("applyRenamePreview: hash-checked Forge construction operation (success, stale hash, missing hash, outside URI)", async () => {
  const { root, log } = await lspRepo();
  const forge = Forge.open(root, { store: CodebaseStore.openInMemory() });
  const client = await LspClient.start(config(root, log));
  try {
    const rename = await client.renamePreview("counter.ts", { line: 0, character: 24 }, "limit");
    const preview = rename.preview!;
    const uri = pathToFileURL(join(root, "counter.ts")).href;
    assert.equal(uriToRepoRelative(root, uri), "counter.ts");
    assert.throws(() => uriToRepoRelative(root, "file:///etc/passwd"), /outside the repository/);
    assert.throws(() => uriToRepoRelative(root, "untitled:foo"), /not a file URI/);

    // Missing expected hash -> refused.
    await assert.rejects(() => forge.construct.applyRenamePreview({ preview, expectedHashes: {} }), /explicit sha256 expectedHashes entry for counter\.ts/);
    // Wrong hash -> refused before writing.
    await assert.rejects(() => forge.construct.applyRenamePreview({ preview, expectedHashes: { "counter.ts": "0".repeat(64) } }), /stale rename: counter\.ts is sha256:/);
    assert.equal(await readFile(join(root, "counter.ts"), "utf8"), SOURCE);

    const results = await forge.construct.applyRenamePreview({ preview, expectedHashes: { "counter.ts": sha256(SOURCE) } });
    assert.equal(results.length, 1);
    assert.equal(results[0].beforeSha256, sha256(SOURCE));
    const expectedText = SOURCE.replace("reserve(cap: number)", "reserve(limit: number)");
    assert.equal(await readFile(join(root, "counter.ts"), "utf8"), expectedText);
    assert.equal(results[0].afterSha256, sha256(expectedText));
    // Journaled as a normal modify, so rollback works.
    const history = forge.construct.history();
    assert.equal(history[history.length - 1].file, "counter.ts");
    const rolledBack = await forge.construct.rollback({ steps: 1 });
    assert.equal(rolledBack.reverted[0].restored, "rewritten");
    assert.equal(await readFile(join(root, "counter.ts"), "utf8"), SOURCE);

    // Resource operations in a workspace edit are refused.
    assert.throws(() => normalizeWorkspaceEdit({ documentChanges: [{ kind: "create", uri }] }), /unsupported workspace edit resource operation/);
    assert.equal(normalizeWorkspaceEdit({ changes: {} }), null);
  } finally {
    await client.close();
    forge.close();
  }
});

test("applyTextEdits: UTF-16 positions, multi-edit ordering, out-of-range and overlap refusal", () => {
  const text = "line one\nline two\nline three\n";
  const edited = applyTextEdits(text, [
    { range: { start: { line: 2, character: 5 }, end: { line: 2, character: 10 } }, newText: "THREE" },
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }, newText: "LINE" },
  ]);
  assert.equal(edited, "LINE one\nline two\nline THREE\n");
  assert.throws(() => applyTextEdits(text, [{ range: { start: { line: 9, character: 0 }, end: { line: 9, character: 1 } }, newText: "x" }]), /outside the document/);
  assert.throws(() => applyTextEdits(text, [{ range: { start: { line: 0, character: 99 }, end: { line: 0, character: 99 } }, newText: "x" }]), /outside line/);
  assert.throws(() => applyTextEdits(text, [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } }, newText: "a" },
    { range: { start: { line: 0, character: 3 }, end: { line: 0, character: 8 } }, newText: "b" },
  ]), /overlapping text edits/);
});
