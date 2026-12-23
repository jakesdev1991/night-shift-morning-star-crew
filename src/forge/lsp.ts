/**
 * Read-only LSP adapter for Forge (PR8).
 *
 * A small JSON-RPC 2.0 client over stdio speaking the Language Server
 * Protocol: initialize/initialized, didOpen/didClose (never didChange),
 * textDocument/definition, references, implementation, typeDefinition,
 * diagnostic (pull when supported, otherwise publishDiagnostics) and
 * textDocument/rename PREVIEW only. Rename results are never applied here:
 * applying them requires Forge.construct.applyRenamePreview with explicit
 * expected SHA-256 hashes (hash-checked construction operation).
 *
 * Servers are optional: availability is checked honestly and a missing
 * server is reported, never simulated.
 */
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, isAbsolute, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { safeRelativePath } from "./evidence.ts";

export type LspServerKind = "typescript" | "clangd" | "rust-analyzer";

export interface LspServerConfig {
  kind?: string;
  command: string;
  args: string[];
  root: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  initializationOptions?: Record<string, unknown>;
}

export interface LspAvailability {
  available: boolean;
  reason?: string;
  command: string;
  args: string[];
  kind?: string;
}

export interface LspPosition { line: number; character: number }
export interface LspRange { start: LspPosition; end: LspPosition }
export interface LspLocation { uri: string; range: LspRange }
export interface LspDiagnostic {
  range: LspRange;
  severity?: number;
  code?: string | number;
  source?: string;
  message: string;
}
export interface LspTextEdit { range: LspRange; newText: string }
export interface LspWorkspaceEditPreview { changes: Record<string, LspTextEdit[]> }

export function resolveLspConfig(root: string, kind: LspServerKind = "typescript"): LspServerConfig {
  if (kind === "typescript") return { kind, root, command: "typescript-language-server", args: ["--stdio"] };
  if (kind === "clangd") return { kind, root, command: "clangd", args: [] };
  if (kind === "rust-analyzer") return { kind, root, command: "rust-analyzer", args: [] };
  throw new Error(`unknown language server kind: ${String(kind)}`);
}

export function checkLspAvailability(config: LspServerConfig): LspAvailability {
  const base = { command: config.command, args: [...config.args], ...(config.kind ? { kind: config.kind } : {}) };
  const looksLikePath = config.command.includes("/") || config.command.includes("\\");
  if (looksLikePath) {
    if (!existsSync(config.command)) return { ...base, available: false, reason: `executable not found: ${config.command}` };
    try {
      accessSync(config.command, constants.X_OK);
      return { ...base, available: true };
    } catch {
      return { ...base, available: false, reason: `executable is not runnable: ${config.command}` };
    }
  }
  const probe = spawnSync(config.command, ["--version"], { timeout: 3000, encoding: "utf8" });
  if (probe.error) {
    const code = (probe.error as NodeJS.ErrnoException).code;
    return { ...base, available: false, reason: code === "ENOENT" ? `language server not found on PATH: ${config.command}` : `language server probe failed: ${probe.error.message}` };
  }
  return { ...base, available: true };
}

export function languageIdFor(file: string): string {
  const ext = extname(file).toLowerCase();
  const map: Record<string, string> = {
    ".ts": "typescript", ".tsx": "typescriptreact", ".mts": "typescript", ".cts": "typescript",
    ".js": "javascript", ".jsx": "javascriptreact", ".mjs": "javascript", ".cjs": "javascript",
    ".py": "python", ".rs": "rust", ".go": "go", ".c": "c", ".h": "c", ".cc": "cpp", ".cpp": "cpp", ".hpp": "cpp",
  };
  return map[ext] ?? "plaintext";
}

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\n") starts.push(i + 1);
  }
  return starts;
}

function positionToOffset(text: string, starts: number[], pos: LspPosition): number {
  if (!Number.isSafeInteger(pos.line) || !Number.isSafeInteger(pos.character) || pos.line < 0 || pos.character < 0) {
    throw new Error(`invalid LSP position ${JSON.stringify(pos)}`);
  }
  if (pos.line >= starts.length) throw new Error(`LSP position line ${pos.line} is outside the document (${starts.length} lines)`);
  const lineStart = starts[pos.line];
  const lineEnd = pos.line + 1 < starts.length ? starts[pos.line + 1] - 1 : text.length;
  const offset = lineStart + pos.character;
  if (offset > lineEnd) throw new Error(`LSP position character ${pos.character} is outside line ${pos.line}`);
  return offset;
}

/** Apply LSP text edits (UTF-16 code units, same as JS string indices). Refuses overlapping edits. */
export function applyTextEdits(text: string, edits: LspTextEdit[]): string {
  if (edits.length === 0) return text;
  const starts = lineStarts(text);
  const resolvedEdits = edits.map((edit, i) => {
    const start = positionToOffset(text, starts, edit.range.start);
    const end = positionToOffset(text, starts, edit.range.end);
    if (end < start) throw new Error(`text edit #${i} has an inverted range`);
    return { start, end, newText: edit.newText, i };
  });
  resolvedEdits.sort((a, b) => b.start - a.start || b.end - a.end || b.i - a.i);
  let result = text;
  let lastStart = Infinity;
  for (const edit of resolvedEdits) {
    if (edit.end > lastStart) throw new Error("overlapping text edits are refused");
    result = result.slice(0, edit.start) + edit.newText + result.slice(edit.end);
    lastStart = edit.start;
  }
  return result;
}

function normalizeLocations(raw: unknown): LspLocation[] {
  if (raw === null || raw === undefined) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  const out: LspLocation[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const loc = item as { uri?: string; range?: LspRange; targetUri?: string; targetSelectionRange?: LspRange; targetRange?: LspRange };
    if (typeof loc.uri === "string" && loc.range) {
      out.push({ uri: loc.uri, range: loc.range });
    } else if (typeof loc.targetUri === "string" && (loc.targetSelectionRange || loc.targetRange)) {
      out.push({ uri: loc.targetUri, range: (loc.targetSelectionRange ?? loc.targetRange) as LspRange });
    }
  }
  return out;
}

/** Normalize a WorkspaceEdit to { changes: uri -> TextEdit[] }. Resource operations are refused. */
export function normalizeWorkspaceEdit(raw: unknown): LspWorkspaceEditPreview | null {
  if (raw === null || raw === undefined) return null;
  const edit = raw as { changes?: Record<string, LspTextEdit[]>; documentChanges?: unknown[] };
  const changes: Record<string, LspTextEdit[]> = {};
  const push = (uri: string, edits: LspTextEdit[]): void => {
    if (typeof uri !== "string" || !Array.isArray(edits)) throw new Error("invalid workspace edit entry");
    const clean = edits.map((e) => ({ range: e.range, newText: e.newText }));
    changes[uri] = [...(changes[uri] ?? []), ...clean];
  };
  if (edit.changes && typeof edit.changes === "object") {
    for (const [uri, edits] of Object.entries(edit.changes)) push(uri, edits);
  }
  if (Array.isArray(edit.documentChanges)) {
    for (const change of edit.documentChanges) {
      const c = change as { kind?: string; textDocument?: { uri?: string }; edits?: LspTextEdit[] };
      if (c.kind) throw new Error(`unsupported workspace edit resource operation: ${String(c.kind)}`);
      if (!c.textDocument?.uri) throw new Error("invalid documentChanges entry");
      push(c.textDocument.uri, c.edits ?? []);
    }
  }
  return Object.keys(changes).length > 0 ? { changes } : null;
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class LspClient {
  readonly config: LspServerConfig;
  readonly root: string;
  private readonly child: ChildProcessWithoutNullStreams;
  private buffer: Buffer = Buffer.alloc(0);
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly documents = new Map<string, { version: number; text: string }>();
  private readonly diagCache = new Map<string, LspDiagnostic[]>();
  private readonly diagWaiters = new Map<string, Array<(diags: LspDiagnostic[]) => void>>();
  private stderrBuf = "";
  private closed = false;
  capabilities: Record<string, unknown> = {};
  initializeResult: Record<string, unknown> | null = null;

  private constructor(config: LspServerConfig, child: ChildProcessWithoutNullStreams) {
    this.config = config;
    this.root = config.root;
    this.child = child;
    child.stdout.on("data", (chunk: Buffer) => this.onData(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      this.stderrBuf = (this.stderrBuf + chunk.toString("utf8")).slice(-4000);
    });
    child.on("error", (error) => this.failAll(`LSP server process error: ${error.message}`));
    child.on("exit", (code, signal) => {
      if (!this.closed) this.failAll(`LSP server exited (code ${String(code)}, signal ${String(signal)})${this.stderrBuf ? `: ${this.stderrBuf.slice(-400)}` : ""}`);
    });
  }

  static async start(config: LspServerConfig): Promise<LspClient> {
    const availability = checkLspAvailability(config);
    if (!availability.available) throw new Error(`LSP server unavailable: ${availability.reason ?? "unknown reason"}`);
    const child = spawn(config.command, config.args, {
      cwd: config.root,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...(config.env ?? {}) },
    });
    const client = new LspClient(config, child);
    try {
      const result = await client.request("initialize", {
        processId: process.pid,
        rootUri: pathToFileURL(config.root).href,
        rootPath: config.root,
        capabilities: {
          textDocument: {
            synchronization: { didSave: false, willSave: false, dynamicRegistration: false },
            definition: { linkSupport: true },
            references: {},
            implementation: {},
            typeDefinition: {},
            rename: { prepareSupport: false },
            diagnostic: { dynamicRegistration: false },
            publishDiagnostics: {},
          },
          workspace: { workspaceFolders: false },
        },
        ...(config.initializationOptions ? { initializationOptions: config.initializationOptions } : {}),
      }, config.timeoutMs ?? 30_000);
      client.initializeResult = (result ?? {}) as Record<string, unknown>;
      client.capabilities = ((result as { capabilities?: Record<string, unknown> } | null)?.capabilities ?? {}) as Record<string, unknown>;
      client.notify("initialized", {});
      return client;
    } catch (error) {
      await client.close().catch(() => {});
      throw error;
    }
  }

  stderr(): string {
    return this.stderrBuf;
  }

  isAlive(): boolean {
    return !this.closed && this.child.exitCode === null;
  }

  private failAll(message: string): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`${message} (pending ${pending.method})`));
      this.pending.delete(id);
    }
  }

  private write(message: Record<string, unknown>): void {
    if (this.closed || !this.child.stdin.writable) throw new Error("LSP client is closed");
    const body = Buffer.from(JSON.stringify(message), "utf8");
    this.child.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
    this.child.stdin.write(body);
  }

  private notify(method: string, params: unknown): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  private request(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    const id = this.nextId;
    this.nextId += 1;
    const timeout = timeoutMs ?? this.config.timeoutMs ?? 15_000;
    return new Promise<unknown>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          rejectPromise(new Error(`LSP request ${method} timed out after ${timeout}ms`));
        }
      }, timeout);
      this.pending.set(id, { method, resolve: resolvePromise, reject: rejectPromise, timer });
      try {
        this.write({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectPromise(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (true) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const header = this.buffer.slice(0, headerEnd).toString("utf8");
      const match = /Content-Length:\s*(\d+)/i.exec(header);
      if (!match) {
        // Malformed frame: drop the header and continue.
        this.buffer = this.buffer.slice(headerEnd + 4);
        continue;
      }
      const length = Number(match[1]);
      const bodyStart = headerEnd + 4;
      if (this.buffer.length < bodyStart + length) return;
      const body = this.buffer.slice(bodyStart, bodyStart + length).toString("utf8");
      this.buffer = this.buffer.slice(bodyStart + length);
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(body) as Record<string, unknown>;
      } catch {
        continue;
      }
      this.dispatch(message);
    }
  }

  private dispatch(message: Record<string, unknown>): void {
    const id = typeof message.id === "number" ? message.id : undefined;
    if (id !== undefined && this.pending.has(id)) {
      const pending = this.pending.get(id)!;
      clearTimeout(pending.timer);
      this.pending.delete(id);
      if (message.error) {
        const err = message.error as { message?: string; code?: number };
        pending.reject(new Error(`LSP ${pending.method} failed: ${err.message ?? "unknown error"} (code ${String(err.code)})`));
      } else {
        pending.resolve(message.result);
      }
      return;
    }
    if (id !== undefined && message.method) {
      // Server-to-client request (e.g. workspace/configuration): answer defensively with null.
      try {
        this.write({ jsonrpc: "2.0", id, result: null });
      } catch { /* ignore */ }
      return;
    }
    const method = message.method;
    if (method === "textDocument/publishDiagnostics") {
      const params = message.params as { uri?: string; diagnostics?: LspDiagnostic[] };
      if (params?.uri) {
        const diags = Array.isArray(params.diagnostics) ? params.diagnostics : [];
        this.diagCache.set(params.uri, diags);
        for (const waiter of this.diagWaiters.get(params.uri) ?? []) waiter(diags);
        this.diagWaiters.delete(params.uri);
      }
    }
  }

  private resolveFile(file: string): { relativePath: string; uri: string } {
    if (!safeRelativePath(file)) throw new Error(`unsafe or invalid file path: ${file}`);
    const absolute = resolve(this.root, file);
    return { relativePath: file, uri: pathToFileURL(absolute).href };
  }

  private async ensureOpen(file: string): Promise<{ relativePath: string; uri: string }> {
    const { relativePath, uri } = this.resolveFile(file);
    let text: string;
    try {
      text = await readFile(resolve(this.root, relativePath), "utf8");
    } catch {
      throw new Error(`cannot open missing file: ${relativePath}`);
    }
    const existing = this.documents.get(uri);
    if (existing && existing.text === text) return { relativePath, uri };
    if (existing) {
      // External change: close and reopen (never didChange; read-only sync).
      this.notify("textDocument/didClose", { textDocument: { uri } });
      const version = existing.version + 1;
      this.documents.set(uri, { version, text });
      this.diagCache.delete(uri);
      this.notify("textDocument/didOpen", { textDocument: { uri, languageId: languageIdFor(relativePath), version, text } });
      return { relativePath, uri };
    }
    const version = 1;
    this.documents.set(uri, { version, text });
    this.diagCache.delete(uri);
    this.notify("textDocument/didOpen", { textDocument: { uri, languageId: languageIdFor(relativePath), version, text } });
    return { relativePath, uri };
  }

  async closeDocument(file: string): Promise<void> {
    const { uri } = this.resolveFile(file);
    if (this.documents.has(uri)) {
      this.notify("textDocument/didClose", { textDocument: { uri } });
      this.documents.delete(uri);
      this.diagCache.delete(uri);
    }
  }

  private refinePosition(file: string, text: string, position: LspPosition): void {
    const lines = lineStarts(text);
    positionToOffset(text, lines, position);
    void file;
  }

  private async locationRequest(method: string, file: string, position: LspPosition): Promise<{ relativePath: string; locations: LspLocation[] }> {
    const { relativePath, uri } = await this.ensureOpen(file);
    const text = this.documents.get(uri)!.text;
    this.refinePosition(relativePath, text, position);
    const raw = await this.request(method, { textDocument: { uri }, position });
    return { relativePath, locations: normalizeLocations(raw) };
  }

  definition(file: string, position: LspPosition): Promise<{ relativePath: string; locations: LspLocation[] }> {
    return this.locationRequest("textDocument/definition", file, position);
  }

  async references(file: string, position: LspPosition, includeDeclaration = true): Promise<{ relativePath: string; locations: LspLocation[] }> {
    const { relativePath, uri } = await this.ensureOpen(file);
    this.refinePosition(relativePath, this.documents.get(uri)!.text, position);
    const raw = await this.request("textDocument/references", { textDocument: { uri }, position, context: { includeDeclaration } });
    return { relativePath, locations: normalizeLocations(raw) };
  }

  implementations(file: string, position: LspPosition): Promise<{ relativePath: string; locations: LspLocation[] }> {
    return this.locationRequest("textDocument/implementation", file, position);
  }

  typeDefinition(file: string, position: LspPosition): Promise<{ relativePath: string; locations: LspLocation[] }> {
    return this.locationRequest("textDocument/typeDefinition", file, position);
  }

  async diagnostics(file: string, waitMs?: number): Promise<{ relativePath: string; diagnostics: LspDiagnostic[]; via: "pull" | "publish" }> {
    const { relativePath, uri } = await this.ensureOpen(file);
    const provider = this.capabilities.diagnosticProvider as { interFileDependencies?: boolean } | undefined;
    if (provider) {
      try {
        const raw = await this.request("textDocument/diagnostic", { textDocument: { uri } });
        const result = raw as { items?: LspDiagnostic[] } | null;
        return { relativePath, diagnostics: Array.isArray(result?.items) ? result.items : [], via: "pull" };
      } catch {
        // Fall through to publishDiagnostics when the pull request is unsupported.
      }
    }
    const cached = this.diagCache.get(uri);
    if (cached) return { relativePath, diagnostics: cached, via: "publish" };
    const timeout = waitMs ?? Math.min(this.config.timeoutMs ?? 2000, 2000);
    const diagnostics = await new Promise<LspDiagnostic[]>((resolvePromise) => {
      const timer = setTimeout(() => {
        this.diagWaiters.set(uri, (this.diagWaiters.get(uri) ?? []).filter((w) => w !== onDiag));
        resolvePromise(this.diagCache.get(uri) ?? []);
      }, timeout);
      const onDiag = (diags: LspDiagnostic[]): void => {
        clearTimeout(timer);
        resolvePromise(diags);
      };
      this.diagWaiters.set(uri, [...(this.diagWaiters.get(uri) ?? []), onDiag]);
    });
    return { relativePath, diagnostics, via: "publish" };
  }

  /** Rename PREVIEW only (textDocument/rename). Never applies edits. */
  async renamePreview(file: string, position: LspPosition, newName: string): Promise<{ relativePath: string; preview: LspWorkspaceEditPreview | null }> {
    if (typeof newName !== "string" || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(newName)) {
      throw new Error(`invalid rename identifier: ${JSON.stringify(newName)}`);
    }
    const { relativePath, uri } = await this.ensureOpen(file);
    this.refinePosition(relativePath, this.documents.get(uri)!.text, position);
    const raw = await this.request("textDocument/rename", { textDocument: { uri }, position, newName });
    return { relativePath, preview: normalizeWorkspaceEdit(raw) };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    try {
      await this.request("shutdown", null, 1000);
    } catch { /* ignore */ }
    this.closed = true;
    try {
      this.notify("exit", null);
    } catch { /* ignore */ }
    this.failAll("LSP client closed");
    await new Promise<void>((resolvePromise) => {
      const timer = setTimeout(() => {
        try { this.child.kill("SIGKILL"); } catch { /* ignore */ }
        resolvePromise();
      }, 500);
      this.child.once("exit", () => { clearTimeout(timer); resolvePromise(); });
      if (this.child.exitCode !== null) { clearTimeout(timer); resolvePromise(); }
    });
  }
}

/** Convert a file:// URI inside root to a repo-relative path; throws for foreign/non-file URIs. */
export function uriToRepoRelative(root: string, uri: string): string {
  if (!uri.startsWith("file://")) throw new Error(`unsupported URI (not a file URI): ${uri}`);
  const absolute = fileURLToPath(uri);
  const rootResolved = resolve(root);
  const rel = absolute.startsWith(rootResolved + "/") ? absolute.slice(rootResolved.length + 1) : null;
  if (!rel || isAbsolute(rel) || !safeRelativePath(rel)) throw new Error(`rename target is outside the repository: ${uri}`);
  return rel;
}
