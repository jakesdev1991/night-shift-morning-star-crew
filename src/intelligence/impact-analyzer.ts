import type { DependencyGraph } from "./dependency-graph.ts";
import { transitiveDependents } from "./dependency-graph.ts";
import type { SymbolIndex } from "./symbol-index.ts";

export interface ImpactReport {
  changedFiles: string[];
  affectedFiles: string[];
  affectedSymbols: { file: string; name: string; kind: string }[];
  tests: string[];
  risk: "low" | "medium" | "high";
}

const TEST_RE = /(^|\/)(tests?|__tests__|spec)\//;

/** Identify what a change to `changedFiles` can affect: importers, their symbols, and covering tests. */
export function analyzeImpact(
  changedFiles: string[],
  graph: DependencyGraph,
  index: SymbolIndex,
): ImpactReport {
  const affected = new Set<string>();
  for (const file of changedFiles) {
    affected.add(file);
    for (const dep of transitiveDependents(graph, file)) affected.add(dep);
  }
  const affectedFiles = [...affected].sort((a, b) => a.localeCompare(b));
  const affectedSymbols = index.all()
    .filter((s) => affected.has(s.file))
    .map((s) => ({ file: s.file, name: s.name, kind: s.kind as string }));
  const tests = affectedFiles.filter((f) => TEST_RE.test(f));
  const risk: ImpactReport["risk"] =
    affectedFiles.length > 15 ? "high" : affectedFiles.length > 5 ? "medium" : "low";
  return { changedFiles: [...changedFiles].sort((a, b) => a.localeCompare(b)), affectedFiles, affectedSymbols, tests, risk };
}
