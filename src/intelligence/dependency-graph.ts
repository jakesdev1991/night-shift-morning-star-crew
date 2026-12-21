import { posix } from "node:path";
import type { SymbolIndex } from "./symbol-index.ts";

export interface DependencyGraph {
  /** file -> files it imports (resolved to repo-relative paths where resolvable) */
  edges: Map<string, string[]>;
  /** file -> files that import it */
  reverse: Map<string, string[]>;
}

const TS_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"];

/** Resolve a relative import specifier against the importing file; returns repo-relative path or null for bare/external imports. */
export function resolveImport(fromFile: string, specifier: string, knownFiles: Set<string>): string | null {
  const cleaned = specifier.replace(/\.(ts|tsx|mts|cts|js|mjs|cjs)$/, "");
  const candidates: string[] = [];
  if (cleaned.startsWith(".")) {
    const base = posix.normalize(posix.join(posix.dirname(fromFile), cleaned));
    for (const ext of TS_EXTS) candidates.push(base + ext);
    for (const ext of TS_EXTS) candidates.push(`${base}/index${ext}`);
  } else {
    return null; // package import — external, not part of the repo graph
  }
  for (const candidate of candidates) {
    if (knownFiles.has(candidate)) return candidate;
  }
  return null;
}

export function buildDependencyGraph(index: SymbolIndex): DependencyGraph {
  const known = new Set(index.files.map((f) => f.file));
  const edges = new Map<string, string[]>();
  const reverse = new Map<string, string[]>();
  for (const file of known) {
    const deps = new Set<string>();
    for (const spec of index.importsOf(file)) {
      const resolved = resolveImport(file, spec, known);
      if (resolved && resolved !== file) deps.add(resolved);
    }
    edges.set(file, [...deps]);
    for (const dep of deps) {
      const list = reverse.get(dep) ?? [];
      list.push(file);
      reverse.set(dep, list);
    }
  }
  return { edges, reverse };
}

/** All files transitively importing `file` (reverse reachability). */
export function transitiveDependents(graph: DependencyGraph, file: string): string[] {
  const seen = new Set<string>();
  const queue = [...(graph.reverse.get(file) ?? [])];
  while (queue.length) {
    const current = queue.shift()!;
    if (seen.has(current)) continue;
    seen.add(current);
    queue.push(...(graph.reverse.get(current) ?? []));
  }
  return [...seen];
}
