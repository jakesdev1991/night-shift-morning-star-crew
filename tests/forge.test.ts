import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CodebaseStore, Forge, auditClaims, composeContext, hybridRetrieve, indexRepository, parseCitation, readVerifiedSource, verifyIndexedSlice } from "../src/forge/index.ts";
import { sha256 } from "../src/forge/languages.ts";
import { runEvolutionMission } from "../src/lab/mission.ts";
import { RunLog, verifyRunLog } from "../src/evidence/run-log.ts";
import { fourVariants } from "./fixtures.ts";

async function makeRepo(t: test.TestContext, files: Record<string, string>, symlinks: Record<string, string> = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "forge-"));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  }
  for (const [path, target] of Object.entries(symlinks)) await symlink(target, join(root, path));
  return root;
}

const FIXTURE: Record<string, string> = {
  "src/broker.ts": `import { drainBudget } from "./budget.ts";

export class SafetyBroker {
  reserve(amount: number): boolean {
    return amount > 0;
  }
}

export function clampRate(limit: number): number {
  return Math.min(limit, 100);
}
`,
  "src/budget.ts": `export interface Budget { remainingUsd: number }

export function drainBudget(budget: Budget): number {
  const remaining = Math.max(0, budget.remainingUsd);
  return remaining;
}
`,
  "src/util.py": `import os

def compute_remaining(budget):
    return budget - 1

class Ledger:
    def record(self, amount):
        return amount
`,
  "src/lib.rs": `use crate::budget;

pub fn settle(amount: u64) -> u64 {
    amount
}

pub struct Reservation {
    pub tokens: u64,
}
`,
  "src/budget.rs": `pub fn ledger_total() -> u64 {
    7
}
`,
  "src/main.go": `package main

import "fmt"

type Engine struct {
\tName string
}

func (e *Engine) Run() int {
\tfmt.Println(e.Name)
\treturn 1
}

func VerifyClaim() bool {
\treturn true
}
`,
  "src/engine.c": `#include "types.h"

int clamp_tokens(int n) {
  return n > 100 ? 100 : n;
}
`,
  "docs/readme.md": `# Safety Broker

## Budget reservation

Reservations happen before dispatch.
`,
  "docs/notes.md": `The quuxmagic subsystem notes live here.
`,
  "config/app.yaml": `broker:
  budget_usd: 5
`,
  "package.json": JSON.stringify({ name: "fixture", main: "src/broker.ts" }, null, 2),
  "tests/broker.test.ts": `import { SafetyBroker } from "../src/broker.ts";

export function testReserve(): boolean {
  return new SafetyBroker().reserve(1);
}
`,
  ".env": "NVIDIA_API_KEY=do-not-index-me\n",
};

test("indexer: multi-language atlas, symbols, confidence, import resolution, secret exclusion", async (t) => {
  const root = await makeRepo(t, FIXTURE, { "src/link.ts": "src/broker.ts" });
  const store = CodebaseStore.openInMemory();
  const result = await indexRepository({ root, store, commit: "c1" });

  assert.equal(result.commit, "c1");
  assert.equal(result.generation, 1);
  assert.ok(result.atlas.files.every((f) => f.path !== ".env"), "secret file must never be indexed");
  assert.ok((result.atlas.skipped.secret ?? 0) >= 1);
  assert.ok((result.atlas.skipped.symlink ?? 0) >= 1, "symlinks are skipped");
  assert.ok(!result.atlas.files.some((f) => f.path === "src/link.ts"), "symlink never followed");
  for (const lang of ["typescript", "python", "rust", "go", "c", "markdown", "json", "yaml"]) {
    assert.ok(result.atlas.languages[lang] >= 1, `language ${lang} indexed`);
  }
  assert.ok(result.atlas.manifests.includes("package.json"));
  assert.ok(result.atlas.entryPoints.includes("src/broker.ts"));
  assert.ok(result.atlas.testFiles.includes("tests/broker.test.ts"));

  const tsClass = store.searchSymbols("SafetyBroker").find((s) => s.kind === "class");
  assert.ok(tsClass, "TS class indexed");
  assert.equal(tsClass!.parser, "typescript-ast");
  assert.equal(tsClass!.parserConfidence, 1);
  assert.equal(tsClass!.file, "src/broker.ts");

  const py = store.searchSymbols("compute_remaining")[0];
  assert.ok(py, "python function indexed");
  assert.equal(py!.parser, "heuristic");
  assert.ok(py!.parserConfidence < 1, "heuristic findings carry low confidence");
  assert.ok(store.searchSymbols("settle").some((s) => s.file === "src/lib.rs" && s.kind === "function"));
  assert.ok(store.searchSymbols("VerifyClaim").some((s) => s.file === "src/main.go" && s.kind === "function"));
  assert.ok(store.searchSymbols("clamp_tokens").some((s) => s.file === "src/engine.c" && s.kind === "function"));
  assert.ok(store.searchSymbols("Budget reservation").some((s) => s.file === "docs/readme.md" && s.kind === "heading"));
  assert.ok(store.searchSymbols("broker").some((s) => s.file === "config/app.yaml" && s.kind === "key"));

  const neighbors = store.neighbors("src/broker.ts");
  assert.ok(neighbors.imports.some((i) => i.specifier === "./budget.ts" && i.toFile === "src/budget.ts" && i.resolution === "static"));
  const importers = neighbors.importers.map((i) => i.fromFile);
  assert.ok(importers.includes("tests/broker.test.ts"), "test import of broker resolved");
  const rust = store.neighbors("src/lib.rs");
  assert.ok(rust.imports.some((i) => i.specifier === "crate::budget" && i.toFile === "src/budget.rs" && i.resolution === "static"));
  const pyNeighbors = store.neighbors("src/util.py");
  assert.ok(pyNeighbors.unresolved.some((u) => u.specifier === "os"), "external python import stays unresolved, not invented");
  store.close();
});

test("indexer: incremental generations, vector reuse, deletions, stale detection", async (t) => {
  const root = await makeRepo(t, FIXTURE);
  let embedCalls = 0;
  const embed = async (texts: string[]): Promise<number[][]> => {
    embedCalls += texts.length;
    return texts.map((text) => [text.includes("quuxmagic") ? 1 : 0, text.includes("broker") ? 1 : 0]);
  };
  const store = CodebaseStore.openInMemory();
  const first = await indexRepository({ root, store, commit: "c1", embed, embedModel: "test-embed-v1" });
  assert.equal(first.embedded, first.chunks);
  assert.ok(embedCalls > 0);

  const oldHash = store.symbolsInFile("src/budget.ts").find((s) => s.name === "drainBudget")!.contentHash;
  // Unchanged re-index does nothing: no reparse, no re-embed, same generation.
  const same = await indexRepository({ root, store, commit: "c1", embed, embedModel: "test-embed-v1" });
  assert.equal(same.generation, first.generation);
  assert.deepEqual(same.changed, []);
  assert.equal(same.embedded, 0);

  // Modify one file, delete another: only the changed file is re-embedded.
  embedCalls = 0;
  await writeFile(join(root, "src/budget.ts"), `${await readFile(join(root, "src/budget.ts"), "utf8")}\nexport function extraBudget(): number { return 2; }\n`, "utf8");
  await rm(join(root, "src/engine.c"));
  const next = await indexRepository({ root, store, commit: "c2", embed, embedModel: "test-embed-v1" });
  assert.equal(next.generation, first.generation + 1);
  assert.deepEqual(next.changed, ["src/budget.ts"]);
  assert.deepEqual(next.removed, ["src/engine.c"]);
  assert.ok(next.embedded <= 3, "only the changed file's chunks were embedded");
  assert.ok(next.reused >= 1, "unchanged chunks inside the changed file reuse their stored vectors");
  assert.ok(next.embedded <= 2, "only new/changed chunks are embedded");
  assert.equal(store.current()!.commit, "c2");
  assert.equal(store.fileInfo("src/engine.c"), null);
  assert.ok(store.searchSymbols("extraBudget").length === 1);

  // Old slice hash is now STALE; unchanged slice stays VERIFIED.
  const stale = await verifyIndexedSlice(root, { file: "src/budget.ts", startLine: 1, endLine: 6, contentHash: oldHash });
  assert.equal(stale.status, "STALE");
  const stillGood = store.symbolsInFile("src/broker.ts").find((s) => s.name === "SafetyBroker")!;
  const verified = await verifyIndexedSlice(root, { file: "src/broker.ts", startLine: stillGood.startLine, endLine: stillGood.endLine, contentHash: stillGood.contentHash });
  assert.equal(verified.status, "VERIFIED");

  // Corrupt the source of a carried file without reindexing: carried index rows are stale.
  await writeFile(join(root, "src/broker.ts"), "export const changed = true;\n", "utf8");
  const nowStale = await verifyIndexedSlice(root, { file: "src/broker.ts", startLine: stillGood.startLine, endLine: stillGood.endLine, contentHash: stillGood.contentHash });
  assert.equal(nowStale.status, "STALE");
  store.close();
});

test("retrieval: FTS + symbol + vector fusion and optional rerank", async (t) => {
  const root = await makeRepo(t, FIXTURE);
  const embed = async (texts: string[]): Promise<number[][]> => texts.map((text) => [text.includes("quuxmagic") ? 1 : 0, text.includes("budget") ? 1 : 0]);
  const embedQuery = async (query: string): Promise<number[]> => [query.includes("conceptual-nebula") ? 1 : 0, query.includes("budget") ? 1 : 0];
  const store = CodebaseStore.openInMemory();
  await indexRepository({ root, store, commit: "c1", embed, embedModel: "test-embed-v1" });

  const lexical = await hybridRetrieve(store, { query: "budget reservation dispatch" });
  assert.ok(lexical.hits.length > 0);
  assert.ok(lexical.methods.includes("fts"));
  assert.ok(lexical.hits.some((h) => h.file.includes("readme.md") || h.file.includes("broker")));

  const symbol = await hybridRetrieve(store, { query: "SafetyBroker" });
  assert.ok(symbol.methods.includes("symbol"));
  assert.equal(symbol.hits[0].file, "src/broker.ts");

  // Vector list: a query with no lexical overlap still finds the embedded chunk.
  const semantic = await hybridRetrieve(store, { query: "conceptual-nebula", embedQuery, embedModel: "test-embed-v1" });
  assert.ok(semantic.methods.includes("vector"), "vector list used");
  assert.ok(semantic.hits.some((h) => h.file === "docs/notes.md"), "semantic hit found without lexical overlap");

  // Reranker failure or success never loses the fused results.
  const reranked = await hybridRetrieve(store, {
    query: "budget reservation",
    rerank: async (_q, docs) => docs.map((d) => (d.file === "docs/readme.md" ? 10 : 1)),
  });
  assert.ok(reranked.methods.includes("rerank"));
  assert.equal(reranked.hits[0].file, "docs/readme.md");
  const failedRerank = await hybridRetrieve(store, {
    query: "budget reservation",
    rerank: async () => { throw new Error("reranker down"); },
  });
  assert.ok(!failedRerank.methods.includes("rerank"));
  assert.ok(failedRerank.hits.length > 0, "fused ranking survives a reranker failure");
  store.close();
});

test("evidence: verified reads, unsafe paths, citation audit, UNKNOWN stays UNKNOWN", async (t) => {
  const root = await makeRepo(t, FIXTURE);
  const source = await readVerifiedSource(root, "src/broker.ts", { startLine: 1, endLine: 2 });
  assert.equal(source.status, "VERIFIED");
  assert.equal(source.contentHash, sha256("import { drainBudget } from \"./budget.ts\";\n"));
  assert.equal((await readVerifiedSource(root, "src/missing.ts")).status, "UNKNOWN");
  assert.equal((await readVerifiedSource(root, "../outside.ts")).status, "UNKNOWN");
  assert.equal((await readVerifiedSource(root, "/etc/passwd")).status, "UNKNOWN");
  assert.equal((await readVerifiedSource(root, "src/broker.ts", { startLine: 999, endLine: 1000 })).status, "UNKNOWN");

  assert.equal(parseCitation("../x.ts"), null);
  assert.equal(parseCitation("/abs/x.ts"), null);
  assert.equal(parseCitation("src\\x.ts"), null);
  assert.deepEqual(parseCitation("src/broker.ts#L2-L4"), { file: "src/broker.ts", startLine: 2, endLine: 4 });

  const audits = await auditClaims(root, [
    { claim: "broker imports budget", citations: ["src/broker.ts#L1"] },
    { claim: "mixed", citations: ["src/broker.ts", "src/ghost.ts"] },
    { claim: "no evidence", citations: [] },
    { claim: "traversal", citations: ["../etc/passwd"] },
  ]);
  assert.equal(audits[0].status, "VERIFIED");
  assert.equal(audits[1].status, "PARTIAL");
  assert.equal(audits[2].status, "UNKNOWN");
  assert.equal(audits[3].status, "UNKNOWN");
  assert.equal(audits[0].evidence[0].contentHash, sha256("import { drainBudget } from \"./budget.ts\";"));
});

test("context composer: verified provenance, budget bound, stale evidence reported", async (t) => {
  const root = await makeRepo(t, FIXTURE);
  const store = CodebaseStore.openInMemory();
  await indexRepository({ root, store, commit: "c1" });

  const pkg = await composeContext({ root, store, task: "harden reserve in src/broker.ts for the budget reservation", maxChars: 20_000 });
  assert.ok(pkg.slices.length > 0);
  assert.ok(pkg.slices.every((s) => s.status === "VERIFIED"));
  assert.match(pkg.text, /# MORNINGSTAR CONTEXT \(generation 1, commit c1\)/);
  assert.match(pkg.text, /\/\/ source: src\/broker\.ts:\d+-\d+ sha256:[a-f0-9]{64} generation:1 commit:c1 status:VERIFIED/);
  assert.ok(pkg.text.includes("reserve"), "target symbol source included");
  assert.equal(pkg.truncated, false);

  const bounded = await composeContext({ root, store, task: "harden reserve in src/broker.ts", maxChars: 400 });
  assert.ok(bounded.totalChars <= 400);
  assert.equal(bounded.truncated, true);

  // Modify broker.ts without reindexing: the indexed slice is stale and is reported, not pasted.
  await writeFile(join(root, "src/broker.ts"), "export const replaced = 1;\n", "utf8");
  const after = await composeContext({ root, store, task: "harden reserve in src/broker.ts" });
  assert.ok(after.unknowns.some((u) => u.includes("STALE")), "stale indexed slice reported as unknown");

  // No store: only explicit goal files, with load-bearing unknowns.
  const noStore = await composeContext({ root, task: "update src/budget.ts" });
  assert.ok(noStore.unknowns.some((u) => u.includes("no codebase index supplied")));
  assert.ok(noStore.slices.some((s) => s.file === "src/budget.ts" && s.status === "VERIFIED"));
  store.close();
});

test("forge facade: discover, trace, impact, hash-checked edits", async (t) => {
  const root = await makeRepo(t, FIXTURE);
  const forge = Forge.open(root, { store: CodebaseStore.openInMemory() });
  t.after(() => forge.close());
  const index = await forge.index({ commit: "c1" });
  assert.ok(index.symbols > 10);

  const atlas = await forge.discover.scanRepository();
  assert.ok(atlas.files.length >= 10);
  assert.ok((await forge.discover.searchSymbols("SafetyBroker")).length > 0);
  assert.ok((await forge.discover.searchText("Reservations happen before dispatch")).length > 0);

  const trace = await forge.investigate.traceDependencies("SafetyBroker");
  assert.ok(trace.files.includes("src/broker.ts"));
  assert.ok(trace.imports.some((i) => i.toFile === "src/budget.ts" && i.resolution === "static"));
  assert.ok(trace.directImporters.some((d) => d.fromFile === "tests/broker.test.ts"));
  assert.ok(trace.symbols.some((s) => s.name === "SafetyBroker"));

  const impact = await forge.investigate.analyzeImpact(["src/budget.ts"]);
  assert.ok(impact.files[0].directImporters.some((f) => f.startsWith("src/broker.ts")));
  assert.ok(impact.files[0].affectedTests.includes("tests/broker.test.ts"), "test reaches the change transitively");
  assert.ok(impact.notes.some((n) => n.includes("dynamic/runtime dispatch is unknown")));

  const unknownImpact = await forge.investigate.analyzeImpact(["src/ghost.ts"]);
  assert.ok(unknownImpact.notes.some((n) => n.includes("impact is unknown")));

  const claims = await forge.investigate.auditClaims([{ claim: "reserve exists", citations: ["src/broker.ts#L3-L7"] }]);
  assert.equal(claims[0].status, "VERIFIED");

  // Hash-checked edit: stale expected hash refused, ambiguous text refused, valid edit applied.
  const before = await readFile(join(root, "src/broker.ts"), "utf8");
  await assert.rejects(() => forge.construct.editFile({ path: "src/broker.ts", expectedSha256: "0".repeat(64), edits: [{ oldText: "return amount > 0;", newText: "return amount >= 0;" }] }), /stale edit/);
  await assert.rejects(() => forge.construct.editFile({ path: "src/broker.ts", expectedSha256: sha256(before), edits: [{ oldText: "return", newText: "yield" }] }), /ambiguous/);
  await assert.rejects(() => forge.construct.editFile({ path: "../escape.ts", expectedSha256: sha256(before), edits: [{ oldText: "a", newText: "b" }] }), /unsafe path/);
  const edit = await forge.construct.editFile({ path: "src/broker.ts", expectedSha256: sha256(before), edits: [{ oldText: "return amount > 0;", newText: "return amount >= 0;" }] });
  assert.notEqual(edit.afterSha256, edit.beforeSha256);
  assert.match(await readFile(join(root, "src/broker.ts"), "utf8"), /amount >= 0/);
  assert.equal(edit.reindexRequired, true);

  await assert.rejects(() => forge.construct.createFile("src/broker.ts", "x"), /already exists/);
  const created = await forge.construct.createFile("src/new/helper.ts", "export const helper = 1;\n");
  assert.equal(created.created, true);
  assert.equal(created.afterSha256, sha256("export const helper = 1;\n"));
});

test("mission integration: forge context package reaches the mission and the run log", async (t) => {
  const root = await makeRepo(t, {
    ...FIXTURE,
    "tests/fixtures.test.ts": "export const fixtureMarker = true;\n",
  });
  const forge = Forge.open(root, { store: CodebaseStore.openInMemory() });
  t.after(() => forge.close());
  await forge.index({ commit: "c1" });
  const logPath = join(root, "run.jsonl");
  const log = new RunLog(logPath, "forge-mission");
  const seen: string[] = [];
  const result = await runEvolutionMission({
    mission: { kind: "evolution", goal: "harden reserve in src/broker.ts", baseCommit: "c1" },
    memory: { recall: async () => [] },
    plan: async () => [],
    evaluate: async () => ({ gates: [{ name: "tests", state: "unknown" }], changedPaths: [], scores: { maintainability: 0, simplicity: 0, impact: 0 } }),
    maxCandidates: 1,
    repoRoot: root,
    forge,
    runLog: log,
    native: {
      propose: async (role: string, context: string) => {
        seen.push(context);
        return { summary: `${role} proposal`, changes: [{ path: "src/broker.ts", description: "harden reserve" }], risks: [], evidenceRefs: ["src/broker.ts"] };
      },
      critique: async () => ({ weaknesses: ["w"], missingConsiderations: [], citations: ["src/broker.ts"], verdict: "challenge" as const }),
      synthesize: async (proposals: Array<{ id: string }>) => ({
        variants: fourVariants(proposals),
        originals: proposals as never,
      }),
    },
  });
  assert.ok(result.context.length > 0);
  assert.equal(result.context[0].record.id, "forge:context");
  assert.match(result.context[0].record.text, /# MORNINGSTAR CONTEXT/);
  assert.match(seen[0], /# MORNINGSTAR CONTEXT|src\/broker\.ts/);
  const logText = await readFile(logPath, "utf8");
  assert.match(logText, /mission\.context\.forge/);
  const verification = await verifyRunLog(logPath);
  assert.equal(verification.valid, true);
});

test("self-audit benchmark: duplicate names, cycles, misleading docs, unknown stays unknown", async (t) => {
  const root = await makeRepo(t, {
    "src/a/tax.ts": `import { helper } from "../b/tax.ts";
export function computeTax(value: number): number {
  return helper(value) + 1;
}
`,
    "src/b/tax.ts": `import { computeTax } from "../a/tax.ts";
export function helper(value: number): number {
  return computeTax(value) - 1;
}
export function computeTax(value: number): number {
  return value * 2;
}
`,
    "docs/README.md": "# Tax\n\ncomputeTax is implemented in src/legacy.ts.\n",
  });
  const forge = Forge.open(root, { store: CodebaseStore.openInMemory() });
  t.after(() => forge.close());
  await forge.index({ commit: "c1" });

  // Duplicate symbol names: both definitions are returned with distinct files.
  const duplicates = await forge.discover.searchSymbols("computeTax");
  const files = new Set(duplicates.filter((s) => s.name === "computeTax").map((s) => s.file));
  assert.ok(files.has("src/a/tax.ts") && files.has("src/b/tax.ts"), "both duplicate definitions reported");

  // Circular dependency: traversal terminates and reports the cycle members.
  const trace = await forge.investigate.traceDependencies("src/a/tax.ts");
  const transitive = trace.transitiveImporters.map((t) => t.file);
  assert.ok(transitive.includes("src/b/tax.ts"));
  assert.ok(trace.directImporters.some((d) => d.fromFile === "src/b/tax.ts"));

  // Misleading documentation: the cited legacy file does not exist -> UNKNOWN, not accepted.
  const audit = await forge.investigate.auditClaims([{ claim: "computeTax is implemented in src/legacy.ts", citations: ["src/legacy.ts"] }]);
  assert.equal(audit[0].status, "UNKNOWN");

  // Task naming an explicit file pulls that verified source, not the doc's claim.
  const pkg = await forge.investigate.retrieveContext("fix computeTax in src/b/tax.ts", 8000);
  assert.ok(pkg.slices.some((s) => s.file === "src/b/tax.ts" && s.status === "VERIFIED"));
  assert.ok(!pkg.slices.some((s) => s.file === "src/legacy.ts"));
});
