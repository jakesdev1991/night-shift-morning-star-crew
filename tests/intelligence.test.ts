import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractSymbols, SymbolIndex } from "../src/intelligence/symbol-index.ts";
import { buildDependencyGraph, transitiveDependents } from "../src/intelligence/dependency-graph.ts";
import { analyzeImpact } from "../src/intelligence/impact-analyzer.ts";
import { buildContext } from "../src/intelligence/context-builder.ts";
import { buildCodeIntelligence } from "../src/intelligence/index-manager.ts";

const SRC_A = `import { helper } from "./b.ts";\nexport function alpha(x: number): number {\n  return helper(x) + 1;\n}\nexport const TOP = 1;\n`;
const SRC_B = `export function helper(n: number): number {\n  return n * 2;\n}\nexport class Widget { run(): number { return helper(1); } }\n`;
const SRC_TEST = `import { alpha } from "../src/a.ts";\nexport const t = () => alpha(2);\n`;

async function fixtureRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "intel-test-"));
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(join(dir, "src/a.ts"), SRC_A);
  await writeFile(join(dir, "src/b.ts"), SRC_B);
  await mkdir(join(dir, "tests"), { recursive: true });
  await writeFile(join(dir, "tests/a.test.ts"), SRC_TEST);
  return dir;
}

test("extractSymbols finds functions, classes, variables with line ranges", async () => {
  const { symbols } = extractSymbols("/repo/src/b.ts", SRC_B, "/repo");
  const names = symbols.map((s) => s.name).sort();
  assert.deepEqual(names, ["Widget", "helper", "run"]);
  const helper = symbols.find((s) => s.name === "helper")!;
  assert.equal(helper.kind, "function");
  assert.equal(helper.exported, true);
  assert.equal(helper.line, 1);
  assert.ok(helper.hash.length === 64);
});

test("imports are captured and resolved to repo-relative files", async () => {
  const root = await fixtureRepo();
  const intel = await buildCodeIntelligence(root);
  const fileA = intel.index.files.find((f) => f.file === "src/a.ts")!;
  assert.deepEqual(fileA.imports, ["./b.ts"]);
  assert.deepEqual(intel.graph.edges.get("src/a.ts"), ["src/b.ts"]);
  assert.deepEqual(intel.graph.reverse.get("src/b.ts"), ["src/a.ts"]);
  assert.deepEqual(intel.graph.reverse.get("src/a.ts"), ["tests/a.test.ts"]);
});

test("impact analysis reports dependents, symbols, tests and risk", async () => {
  const root = await fixtureRepo();
  const intel = await buildCodeIntelligence(root);
  const report = analyzeImpact(["src/b.ts"], intel.graph, intel.index);
  assert.ok(report.affectedFiles.includes("src/a.ts"));
  assert.ok(report.affectedFiles.includes("tests/a.test.ts"));
  assert.ok(report.affectedSymbols.some((s) => s.name === "helper"));
  assert.ok(report.tests.includes("tests/a.test.ts"));
  assert.equal(report.risk, "low");
});

test("transitiveDependents walks the reverse graph", async () => {
  const root = await fixtureRepo();
  const intel = await buildCodeIntelligence(root);
  const deps = transitiveDependents(intel.graph, "src/b.ts");
  assert.ok(deps.includes("src/a.ts"));
  assert.ok(deps.includes("tests/a.test.ts"));
});

test("buildContext returns symbol bodies and respects the character cap", async () => {
  const root = await fixtureRepo();
  const intel = await buildCodeIntelligence(root);
  const ctx = await buildContext(root, intel.index, intel.graph, { symbols: ["helper"], maxChars: 10_000 });
  const helperSlice = ctx.slices.find((s) => s.reason.includes("helper"));
  assert.ok(helperSlice, "expected a slice for helper");
  assert.match(helperSlice!.content, /return n \* 2/);
  const tiny = await buildContext(root, intel.index, intel.graph, { symbols: ["helper", "alpha"], maxChars: 20 });
  assert.equal(tiny.truncated, true);
});
