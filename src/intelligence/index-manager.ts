import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { extractSymbols, SymbolIndex, type FileSymbols } from "./symbol-index.ts";
import { buildDependencyGraph, type DependencyGraph } from "./dependency-graph.ts";
import { buildRepositoryMap, type RepositoryMap } from "./repository-map.ts";

export interface CodeIntelligence {
  map: RepositoryMap;
  index: SymbolIndex;
  graph: DependencyGraph;
  /** sha256 of the sorted file list + per-file content hashes; changes when any indexed file changes. */
  fingerprint: string;
}

const TS_FILE = /\.(ts|tsx|mts|cts)$/;

/** Build the full intelligence snapshot from the working tree. Read-only; never mutates the repo. */
export async function buildCodeIntelligence(root: string, maxFiles = 5000): Promise<CodeIntelligence> {
  const map = await buildRepositoryMap(root, maxFiles);
  const index = new SymbolIndex();
  const hash = createHash("sha256");
  for (const file of map.files) {
    if (!TS_FILE.test(file)) continue;
    let source: string;
    try {
      source = await readFile(join(root, file), "utf8");
    } catch {
      continue;
    }
    hash.update(file).update("\0").update(source).update("\0");
    index.add(extractSymbols(join(root, file), source, root));
  }
  const graph = buildDependencyGraph(index);
  return { map, index, graph, fingerprint: hash.digest("hex") };
}
