#!/usr/bin/env node
/**
 * Minimal fake LSP server for Forge adapter tests.
 * Speaks Content-Length framed JSON-RPC 2.0 over stdio. Logs every received
 * method name to a .log path argument when provided.
 *
 * Flags: --version (print version, exit 0), --pull (advertise pull diagnostics),
 * --ignore-definition (never answer textDocument/definition to test timeouts).
 */
import { appendFileSync } from "node:fs";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("fake-lsp 1.0.0");
  process.exit(0);
}
const logPath = args.find((a) => a.endsWith(".log")) ?? null;
const pullMode = args.includes("--pull");
const ignoreDefinition = args.includes("--ignore-definition");
const log = (method) => {
  if (logPath) appendFileSync(logPath, `${method}\n`);
};

let buffer = Buffer.alloc(0);
const docs = new Map();

function send(message) {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
}

function diagFor(uri, message) {
  return [{
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } },
    severity: 1, source: "fake", message: `${message} ${uri}`,
  }];
}

function handle(message) {
  const { id, method, params } = message;
  if (method) log(method);
  if (method === "initialize") {
    send({
      jsonrpc: "2.0", id,
      result: {
        capabilities: {
          textDocumentSync: 1,
          definitionProvider: true,
          referencesProvider: true,
          implementationProvider: true,
          typeDefinitionProvider: true,
          renameProvider: true,
          ...(pullMode ? { diagnosticProvider: { interFileDependencies: false } } : {}),
        },
      },
    });
    return;
  }
  if (method === "initialized") return;
  if (method === "textDocument/didOpen") {
    docs.set(params.textDocument.uri, params.textDocument.text);
    if (!pullMode) {
      send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri: params.textDocument.uri, diagnostics: diagFor(params.textDocument.uri, "fake diagnostic") } });
    }
    return;
  }
  if (method === "textDocument/didClose") {
    docs.delete(params.textDocument.uri);
    return;
  }
  if (method === "textDocument/didChange") return; // logged; client must never send this
  if (method === "textDocument/definition") {
    if (ignoreDefinition) return; // deliberately unanswered for timeout test
    send({ jsonrpc: "2.0", id, result: [{ uri: params.textDocument.uri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } } }] });
    return;
  }
  if (method === "textDocument/references") {
    const includeDeclaration = params.context?.includeDeclaration ?? true;
    const locations = [{ uri: params.textDocument.uri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } } }];
    if (includeDeclaration) locations.push({ uri: params.textDocument.uri, range: { start: { line: 3, character: 27 }, end: { line: 3, character: 30 } } });
    send({ jsonrpc: "2.0", id, result: locations });
    return;
  }
  if (method === "textDocument/implementation") {
    send({ jsonrpc: "2.0", id, result: [{ uri: params.textDocument.uri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } }] });
    return;
  }
  if (method === "textDocument/typeDefinition") {
    send({ jsonrpc: "2.0", id, result: [{ uri: params.textDocument.uri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } }] });
    return;
  }
  if (method === "textDocument/diagnostic") {
    send({ jsonrpc: "2.0", id, result: { kind: "full", items: diagFor(params.textDocument.uri, "pull diagnostic") } });
    return;
  }
  if (method === "textDocument/rename") {
    const uri = params.textDocument.uri;
    const firstLine = (docs.get(uri) ?? "").split("\n")[0] ?? "";
    const idx = firstLine.indexOf("cap");
    const start = idx >= 0 ? idx : 0;
    send({
      jsonrpc: "2.0", id,
      result: { changes: { [uri]: [{ range: { start: { line: 0, character: start }, end: { line: 0, character: start + 3 } }, newText: params.newName }] } },
    });
    return;
  }
  if (method === "shutdown") {
    send({ jsonrpc: "2.0", id, result: null });
    return;
  }
  if (method === "exit") process.exit(0);
  if (id !== undefined) send({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
}

process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (true) {
    const headerEnd = buffer.indexOf("\r\n\r\n");
    if (headerEnd < 0) break;
    const header = buffer.slice(0, headerEnd).toString("utf8");
    const match = /Content-Length:\s*(\d+)/i.exec(header);
    if (!match) {
      buffer = buffer.slice(headerEnd + 4);
      continue;
    }
    const length = Number(match[1]);
    const bodyStart = headerEnd + 4;
    if (buffer.length < bodyStart + length) break;
    const body = buffer.slice(bodyStart, bodyStart + length).toString("utf8");
    buffer = buffer.slice(bodyStart + length);
    try {
      handle(JSON.parse(body));
    } catch {
      // ignore malformed messages in the test double
    }
  }
});
