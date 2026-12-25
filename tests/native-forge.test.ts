import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ProjectKnowledge, extractStructural, resolveReferences, summarizeStructural,
} from "../src/forge/index.ts";

const TS_SOURCE = `
export function drainBudget(amount: number): number {
  return Math.max(0, amount);
}
export function reserve(amount: number): number {
  const drained = drainBudget(amount);
  return missingHelper(drained);
}
export const LIMIT = drainBudget(10);
`;

test("structural extraction carries parser provenance and confidence", () => {
  const extraction = extractStructural("src/budget.ts", TS_SOURCE);
  assert.ok(extraction.symbols.length >= 3);
  for (const symbol of extraction.symbols) {
    assert.equal(symbol.parser, "typescript-ast");
    assert.equal(symbol.parserConfidence, 1);
  }
  const calls = extraction.references.filter((r) => r.kind === "call");
  assert.ok(calls.some((r) => r.targetName === "drainBudget" && r.fromSymbol === "reserve"));
  assert.ok(calls.some((r) => r.targetName === "missingHelper"));
  for (const reference of extraction.references) {
    assert.equal(reference.parser, "typescript-ast");
    assert.equal(reference.parserConfidence, 1);
  }
});

test("unresolved references stay unresolved: absent and ambiguous are never guessed", () => {
  const a = extractStructural("src/a.ts", "export function helper(): number { return 1; }\n");
  const b = extractStructural("src/b.ts", "export function helper(): number { return 2; }\n");
  const main = extractStructural(
    "src/main.ts",
    "export function run(): number { return helper() + ghost(); }\n",
  );
  const symbols = [...a.symbols, ...b.symbols, ...main.symbols];
  const resolved = resolveReferences(main.references, symbols);
  const helper = resolved.find((r) => r.targetName === "helper");
  const ghost = resolved.find((r) => r.targetName === "ghost");
  assert.equal(helper?.resolution, "unresolved");
  assert.equal(helper?.unresolvedReason, "ambiguous");
  assert.equal(helper?.candidateCount, 2);
  assert.equal(helper?.targetSymbolId, null);
  assert.equal(ghost?.resolution, "unresolved");
  assert.equal(ghost?.unresolvedReason, "absent");
  assert.equal(ghost?.targetSymbolId, null);

  const unique = resolveReferences(
    extractStructural("src/c.ts", "export function go(): number { return run(); }\n").references,
    symbols,
  );
  const run = unique.find((r) => r.targetName === "run");
  assert.equal(run?.resolution, "resolved");
  assert.equal(run?.targetFile, "src/main.ts");

  const summary = summarizeStructural(symbols, resolved);
  assert.equal(summary.unresolvedAmbiguous, 1);
  assert.equal(summary.unresolvedAbsent, 1);
  assert.ok(summary.provenance.some((p) => p.parser === "typescript-ast"));
});

test("heuristic languages record lower confidence, not AST authority", () => {
  const extraction = extractStructural(
    "src/util.py",
    "def compute(budget):\n    return drain(budget)\n",
  );
  const call = extraction.references.find((r) => r.targetName === "drain");
  assert.ok(call);
  assert.equal(call.parser, "heuristic");
  assert.ok(call.parserConfidence < 1);
});

test("project knowledge is append-only with provenance and supersession", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "knowledge-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const path = join(dir, "knowledge.db");
  const knowledge = new ProjectKnowledge(path);
  const first = knowledge.record({
    kind: "invariant",
    subject: "src/safety/broker.ts",
    statement: "Budget reservations never go negative.",
    source: "mission-director",
    commit: "abc123",
    evidence: "tests/broker.test.ts",
    confidence: 0.9,
  });
  assert.equal(first.supersededBy, null);
  const corrected = knowledge.record({
    kind: "invariant",
    subject: "src/safety/broker.ts",
    statement: "Budget reservations never go negative; refunds restore headroom.",
    source: "mission-director",
    confidence: 0.95,
    supersedes: first.id,
  });
  const current = knowledge.query({ subject: "src/safety/broker.ts" });
  assert.equal(current.length, 1);
  assert.equal(current[0].id, corrected.id);
  const all = knowledge.query({ subject: "src/safety/broker.ts", includeSuperseded: true });
  assert.equal(all.length, 2);
  assert.deepEqual(knowledge.history(corrected.id).map((f) => f.id), [first.id, corrected.id]);
  assert.deepEqual(knowledge.stats(), { facts: 2, current: 1, superseded: 1 });
  knowledge.close();

  // Persistence: reopening the same file sees the same record.
  const reopened = new ProjectKnowledge(path);
  assert.equal(reopened.query({}).length, 1);
  reopened.close();
});

test("project knowledge fails closed on malformed facts", () => {
  const knowledge = new ProjectKnowledge(":memory:");
  assert.throws(
    () => knowledge.record({ kind: "invariant", subject: "x", statement: "y", source: "", confidence: 0.5 }),
    /provenance/,
  );
  assert.throws(
    () => knowledge.record({ kind: "invariant", subject: "x", statement: "y", source: "s", confidence: 2 }),
    /confidence/,
  );
  assert.throws(
    () => knowledge.record({
      kind: "invariant", subject: "x", statement: "y", source: "s", confidence: 0.5, supersedes: 999,
    }),
    /missing fact/,
  );
  knowledge.close();
});
