import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { SymbolIndex } from "./symbol-index.ts";
import type { DependencyGraph } from "./dependency-graph.ts";
import { transitiveDependents } from "./dependency-graph.ts";

export interface ContextSlice {
  path: string;
  startLine: number;
  endLine: number;
  content: string;
  reason: string;
}

export interface BuiltContext {
  slices: ContextSlice[];
  totalChars: number;
  truncated: boolean;
}

export interface ContextRequest {
  /** Symbol names relevant to the task (e.g. from planning). */
  symbols?: string[];
  /** Files the agent already knows it will touch. */
  files?: string[];
  /** Hard cap on returned characters. */
  maxChars?: number;
  /** Include direct importers of matched files (bounded). */
  includeDependents?: boolean;
}

const DEFAULT_MAX = 24_000;

/**
 * Build a bounded, symbol-aware context: exact symbol bodies plus their
 * signatures, plus dependents when asked. Never dumps whole files blindly.
 */
export async function buildContext(
  root: string,
  index: SymbolIndex,
  graph: DependencyGraph,
  request: ContextRequest,
): Promise<BuiltContext> {
  const maxChars = request.maxChars ?? DEFAULT_MAX;
  const slices: ContextSlice[] = [];
  let total = 0;
  let truncated = false;

  const push = (slice: ContextSlice) => {
    if (total + slice.content.length > maxChars) {
      truncated = true;
      return false;
    }
    slices.push(slice);
    total += slice.content.length;
    return true;
  };

  const fileCache = new Map<string, string[]>();
  const linesOf = async (file: string): Promise<string[]> => {
    const cached = fileCache.get(file);
    if (cached) return cached;
    const text = await readFile(join(root, file), "utf8");
    const lines = text.split("\n");
    fileCache.set(file, lines);
    return lines;
  };

  const wantedFiles = new Set<string>(request.files ?? []);
  const wantedSymbols = new Set((request.symbols ?? []).map((s) => s.toLowerCase()));

  // 1) Explicitly requested files first: bounded head slice. Files the
  // caller named are the strongest signal and must not be crowded out
  // of the budget by symbol matches.
  for (const file of request.files ?? []) {
    if (slices.some((s) => s.path === file && s.reason.startsWith("file:"))) continue;
    try {
      const lines = await linesOf(file);
      const body = lines.slice(0, 200).join("\n");
      if (!push({ path: file, startLine: 1, endLine: Math.min(lines.length, 200), content: body, reason: "file:bounded-head" })) break;
    } catch {
      // Missing file: skip; caller sees it absent from slices.
    }
  }


  // 2) Exact symbol bodies for requested symbols.
  for (const symbol of index.all()) {
    if (!wantedSymbols.has(symbol.name.toLowerCase())) continue;
    const lines = await linesOf(symbol.file);
    const content = lines.slice(symbol.line - 1, symbol.endLine).join("\n");
    if (!push({ path: symbol.file, startLine: symbol.line, endLine: symbol.endLine, content, reason: `symbol:${symbol.kind}:${symbol.name}` })) break;
    wantedFiles.add(symbol.file);
  }

  // 3) Dependents of matched files, signatures only.
  if (request.includeDependents) {
    const dependents = new Set<string>();
    for (const file of [...wantedFiles]) {
      for (const dep of transitiveDependents(graph, file)) dependents.add(dep);
    }
    for (const dep of [...dependents].sort((a, b) => a.localeCompare(b))) {
      const sigs = index.all().filter((s) => s.file === dep).map((s) => `${s.line}: ${s.signature ?? s.name}`);
      if (!sigs.length) continue;
      if (!push({ path: dep, startLine: 1, endLine: 1, content: sigs.join("\n"), reason: "dependent-signatures" })) break;
    }
  }

  return { slices, totalChars: total, truncated };
}
