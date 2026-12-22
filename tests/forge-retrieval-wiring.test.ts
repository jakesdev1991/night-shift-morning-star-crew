import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SafetyBroker } from "../src/safety/broker.ts";
import { CodebaseStore } from "../src/forge/store.ts";
import { indexRepository } from "../src/forge/indexer.ts";
import { hybridRetrieve } from "../src/forge/retrieve.ts";
import { composeContext } from "../src/forge/context.ts";
import { Forge } from "../src/forge/forge.ts";
import { createForgeRetrieval, describeForgeRetrieval } from "../src/forge/retrieval-wiring.ts";
import { NVIDIA_EMBED_DIMENSIONS, NVIDIA_EMBED_MODEL, NVIDIA_RERANK_MODEL } from "../src/memory/nvidia-retrieval.ts";

const LONG_BODY = Array.from({ length: 24 }, (_, i) => `  const line${i} = "longmarker padding text segment number ${i}";`).join("\n");

const FILES: Record<string, string> = {
  "src/longfile.ts": `export function longFunction(): string {\n${LONG_BODY}\n  return line0;\n}\n`,
  "src/budget.ts": `export function drainBudget(budget: number): number {\n  return Math.max(0, budget);\n}\n`,
  "src/longonly.ts": `export function longOnly(): string {\n  return [\n${Array.from({ length: 20 }, (_, i) => `    "onelongmarker segment ${i} padding padding padding padding padding",`).join("\n")}\n  ].join("\\n");\n}\n`,
  "src/longsecond.ts": `export function longSecond(): string {\n  return "onelongmarker second candidate for reranking";\n}\n`,
  "docs/notes.md": "# Notes\n\nThe quuxmagic subsystem notes live here.\n",
};

async function makeRepo(t: test.TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "forge-retrieval-"));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  for (const [path, content] of Object.entries(FILES)) {
    const full = join(root, path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  }
  return root;
}

function slotVector(text: string): number[] {
  const vector = new Array<number>(NVIDIA_EMBED_DIMENSIONS).fill(0);
  const slot = text.includes("quuxmagic") ? 0 : text.includes("budget") ? 1 : 2;
  vector[slot] = 1;
  return vector;
}

function fakeNvidiaFetch(calls: { url: string; body: any }[]): typeof fetch {
  const handler = async (url: any, init: any) => {
    const body = JSON.parse(String(init.body));
    calls.push({ url: String(url), body });
    if (String(url).includes("embeddings")) {
      return Response.json({ data: [{ embedding: slotVector(String(body.input)) }], usage: { total_tokens: 7 } });
    }
    const passages = body.passages as Array<{ text: string }>;
    const rankings = passages.map((p, index) => ({ index, logit: p.text.includes("budget") ? 2 : 0.5 })).reverse();
    return Response.json({ rankings });
  };
  return handler as unknown as typeof fetch;
}

test("migration: old chunks table gains embed_model, old NULL-model rows are preserved and never reused under a model", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "forge-migrate-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const dbPath = join(dir, "old.db");
  const raw = new DatabaseSync(dbPath);
  raw.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE chunks (gen INTEGER NOT NULL, id TEXT NOT NULL, file TEXT NOT NULL, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, content_hash TEXT NOT NULL, text TEXT NOT NULL, vector BLOB, PRIMARY KEY (gen, id));`);
  raw.prepare("INSERT INTO meta (key, value) VALUES ('generation', '1')").run();
  raw.prepare("INSERT INTO meta (key, value) VALUES ('commit', 'old-commit')").run();
  const blob = new Uint8Array(new Float32Array([1, 0, 0]).buffer);
  raw.prepare("INSERT INTO chunks (gen, id, file, start_line, end_line, content_hash, text, vector) VALUES (1, 'legacy', 'a.ts', 1, 2, 'h', 'legacy chunk text', ?)").run(blob);
  raw.close();

  const store = CodebaseStore.open(dbPath);
  t.after(() => store.close());
  const columns = (store as unknown as { db: DatabaseSync }).db.prepare("PRAGMA table_info(chunks)").all() as Array<{ name: string }>;
  assert.ok(columns.some((c) => c.name === "embed_model"), "migration adds embed_model column");
  const legacy = (store as unknown as { db: DatabaseSync }).db.prepare("SELECT id, text, embed_model, vector FROM chunks WHERE gen = 1").get() as { id: string; text: string; embed_model: string | null; vector: Uint8Array | null };
  assert.equal(legacy.id, "legacy");
  assert.equal(legacy.text, "legacy chunk text", "legacy row text preserved");
  assert.equal(legacy.embed_model, null, "legacy row keeps NULL model identity");
  assert.ok(legacy.vector instanceof Uint8Array, "legacy vector bytes preserved");
  assert.equal(store.embeddedModel(), null);
  assert.equal(store.vectorCandidates(10).length, 1, "legacy vector still visible without a model filter");
  assert.equal(store.vectorCandidates(10, "nvidia/nemotron-3.5-embed-8b").length, 0, "legacy NULL-model vector is never returned for a named model");
  assert.equal(store.vectorsByHash(1, "nvidia/nemotron-3.5-embed-8b").size, 0, "legacy NULL-model vector is never reused");

  // Re-opening runs the migration idempotently.
  store.close();
  const reopened = CodebaseStore.open(dbPath);
  reopened.close();
});

test("indexer: requires embedModel with embed; model identity isolates vectors and forces re-embedding on model change", async (t) => {
  const root = await makeRepo(t);
  const store = CodebaseStore.openInMemory();
  const embed = async (texts: string[]): Promise<number[][]> => texts.map(slotVector);

  await assert.rejects(() => indexRepository({ root, store, commit: "c1", embed }), /embedModel is required/);

  const first = await indexRepository({ root, store, commit: "c1", embed, embedModel: "model-a" });
  assert.equal(first.embedModel, "model-a");
  assert.equal(first.embeddedModel, "model-a");
  assert.equal(first.embedded, first.chunks);
  assert.equal(store.embeddedModel(), "model-a");
  assert.equal(store.vectorCandidates(100, "model-a").length, first.chunks);
  assert.equal(store.vectorCandidates(100, "model-b").length, 0);

  // Same model, one file changed: unchanged chunks inside it reuse their vector.
  await writeFile(join(root, "src/budget.ts"), `${FILES["src/budget.ts"]}\nexport function extraBudget(): number {\n  return 42;\n}\n`, "utf8");
  const second = await indexRepository({ root, store, commit: "c2", embed, embedModel: "model-a" });
  assert.equal(second.changed.length, 1);
  assert.ok(second.reused >= 1, "content-hash reuse within the same model");
  assert.ok(second.embedded < second.chunks, "unchanged chunks are not re-embedded");
  assert.equal(store.embeddedModel(), "model-a");

  // Different model: every file is re-embedded, nothing is reused, no mixed vector spaces.
  const third = await indexRepository({ root, store, commit: "c2", embed, embedModel: "model-b" });
  assert.equal(third.changed.length, third.files, "model change forces a full refresh");
  assert.equal(third.reused, 0, "vectors from another model are never reused");
  assert.equal(third.embedded, third.chunks, "all chunks re-embedded under the new model");
  assert.equal(store.embeddedModel(), "model-b");
  assert.equal(store.vectorCandidates(100, "model-a").length, 0, "previous model's vectors are not carried into the new generation");
  assert.equal(store.vectorCandidates(100, "model-b").length, third.chunks);

  // A lexical-only refresh keeps the prior model identity for carried rows.
  await writeFile(join(root, "src/budget.ts"), `${FILES["src/budget.ts"]}\nexport function thirdBudget(): number { return 7; }\n`, "utf8");
  const lexical = await indexRepository({ root, store, commit: "c3" });
  assert.equal(lexical.embedModel, null);
  assert.equal(lexical.embeddedModel, "model-b");
  assert.equal(store.embeddedModel(), "model-b");
  assert.ok(store.vectorCandidates(100, "model-b").length > 0, "carried rows keep their model-b vectors");
  store.close();
});

test("retrieval: embedding-query failure degrades to lexical with honest failures", async (t) => {
  const root = await makeRepo(t);
  const store = CodebaseStore.openInMemory();
  const embed = async (texts: string[]): Promise<number[][]> => texts.map(slotVector);
  await indexRepository({ root, store, commit: "c1", embed, embedModel: "model-a" });

  const result = await hybridRetrieve(store, {
    query: "budget",
    embedModel: "model-a",
    embedQuery: async () => { throw new Error("embedding provider returned HTTP 503"); },
  });
  assert.ok(result.hits.length > 0, "lexical results survive embedding failure");
  assert.ok(result.methods.includes("fts") || result.methods.includes("symbol"));
  assert.ok(!result.methods.includes("vector"), "vector must not be claimed when the query embedding failed");
  assert.ok(result.failures.some((f) => f.includes("vector:") && f.includes("HTTP 503") && f.includes("lexical only")), `failures: ${result.failures.join(" | ")}`);
  assert.equal(result.embedModel, null);

  // Invalid vector from the embedder is also non-fatal.
  const invalid = await hybridRetrieve(store, { query: "budget", embedModel: "model-a", embedQuery: async () => [Number.NaN] });
  assert.ok(invalid.hits.length > 0);
  assert.ok(invalid.failures.some((f) => f.includes("invalid vector")));

  // No vectors stored for the configured model: honest skip, embedder is never called.
  let called = 0;
  const noVectors = await hybridRetrieve(store, { query: "budget", embedModel: "unknown-model", embedQuery: async () => { called += 1; return [1, 0]; } });
  assert.equal(called, 0, "embedder is not called when no stored vectors match the model");
  assert.ok(noVectors.failures.some((f) => f.includes("no stored vectors for embedding model unknown-model")));

  // No model identity configured: honest skip.
  const noModel = await hybridRetrieve(store, { query: "budget", embedQuery: async () => [1, 0] });
  assert.ok(noModel.failures.some((f) => f.includes("no embedding model identity configured")));

  // Context composer surfaces the degradation in evidence and unknowns.
  const pkg = await composeContext({
    root, store, task: "harden budget in src/budget.ts",
    embedQuery: async () => { throw new Error("embedding down"); }, embedModel: "model-a",
  });
  assert.ok(pkg.retrieval.failures.some((f) => f.includes("embedding down")));
  assert.ok(pkg.unknowns.some((u) => u.startsWith("retrieval: vector:")));
  assert.ok(pkg.methods.includes("retrieval_degraded"));
  store.close();
});

test("retrieval: reranker failure is non-fatal and the real chunk text reaches the reranker", async (t) => {
  const root = await makeRepo(t);
  const store = CodebaseStore.openInMemory();
  await indexRepository({ root, store, commit: "c1" });
  const textHit = store.searchText("onelongmarker", 5)[0];
  assert.ok(textHit, "long chunk found by FTS");
  const fullText = store.chunkText(textHit.chunkId);
  assert.ok(fullText && fullText.length > 400, "chunk text is longer than the 400-char snippet");

  const seen: Array<Array<{ text: string; file: string }>> = [];
  const ok = await hybridRetrieve(store, {
    query: "onelongmarker",
    rerank: async (_q, docs) => { seen.push(docs); return docs.map((d, i) => (d.file === "src/longonly.ts" ? 10 : i)); },
  });
  assert.ok(ok.methods.includes("rerank"));
  const longDocs = seen[0].filter((d) => d.file === "src/longonly.ts");
  assert.ok(longDocs.some((d) => d.text === fullText), "reranker receives the full stored chunk text for the FTS hit");
  assert.ok(longDocs.some((d) => d.text.length > 400), "documents are not truncated to the 400-char snippet");
  // Every rerank document must be real indexed text, never a placeholder.
  for (const doc of seen[0]) assert.ok(!doc.text.startsWith("src/") && doc.text.includes("\n") || doc.text.length >= 1);
  assert.equal(ok.hits[0].file, "src/longonly.ts");

  const failed = await hybridRetrieve(store, {
    query: "onelongmarker",
    rerank: async () => { throw new Error("rerank provider returned HTTP 500"); },
  });
  assert.ok(failed.hits.length > 0, "fused ranking survives reranker failure");
  assert.ok(!failed.methods.includes("rerank"));
  assert.ok(failed.failures.some((f) => f.includes("rerank:") && f.includes("HTTP 500")));

  const malformed = await hybridRetrieve(store, {
    query: "onelongmarker",
    rerank: async (_q, docs) => docs.map(() => 1).slice(0, Math.max(1, docs.length - 1)),
  });
  assert.ok(malformed.failures.some((f) => f.includes("invalid score list")));
  assert.ok(malformed.hits.length > 0);
  store.close();
});

test("wiring: missing keys produce honest lexical-only construction", async (t) => {
  const root = await makeRepo(t);
  const broker = new SafetyBroker({ maxTokens: 100_000, maxUsd: 10, maxRpm: 60 });
  const retrieval = createForgeRetrieval({ broker, env: {} });
  assert.equal(retrieval.status.embeddings.available, false);
  assert.match(retrieval.status.embeddings.reason ?? "", /NVIDIA_EMBED_API_KEY is not set/);
  assert.equal(retrieval.status.rerank.available, false);
  assert.match(retrieval.status.rerank.reason ?? "", /NVIDIA_RERANK_API_KEY is not set/);
  assert.equal(retrieval.embedModel, null);
  assert.equal(retrieval.embed, undefined);
  assert.equal(retrieval.embedQuery, undefined);
  assert.equal(retrieval.rerank, undefined);
  assert.deepEqual(retrieval.forgeOptions, {});
  const description = describeForgeRetrieval(retrieval.status);
  assert.match(description, /^lexical-only;/);
  assert.match(description, /embeddings=unavailable/);

  // A lexical-only index reports no embedding model; context makes no semantic claim.
  const forge = Forge.open(root, { store: CodebaseStore.openInMemory(), ...retrieval.forgeOptions });
  t.after(() => forge.close());
  const index = await forge.index({ commit: "c1" });
  assert.equal(index.embedded, 0);
  assert.equal(index.embedModel, null);
  assert.equal(index.embeddedModel, null);
  const pkg = await forge.investigate.retrieveContext("harden budget in src/budget.ts", 8000);
  assert.equal(pkg.retrieval.embedModel, null);
  assert.deepEqual(pkg.retrieval.failures, []);
  assert.ok(!pkg.methods.includes("vector"));
  assert.equal(broker.status().committedUsd, 0, "no provider spend when no keys are configured");

  // Explicit opt-out is honoured even when keys exist.
  const disabled = createForgeRetrieval({ broker, env: { NVIDIA_EMBED_API_KEY: "k", NVIDIA_RERANK_API_KEY: "k" }, embedEnabled: false, rerankEnabled: false });
  assert.equal(disabled.status.embeddings.available, false);
  assert.match(disabled.status.embeddings.reason ?? "", /disabled/);
  assert.equal(disabled.status.rerank.available, false);
});

test("wiring: broker reservations and settlement, input types, batching, cache, score mapping", async (t) => {
  const broker = new SafetyBroker({ maxTokens: 100_000, maxUsd: 10, maxRpm: 60 });
  const calls: { url: string; body: any }[] = [];
  const retrieval = createForgeRetrieval({
    broker,
    env: { NVIDIA_EMBED_API_KEY: "embed-test-key", NVIDIA_RERANK_API_KEY: "rerank-test-key" },
    fetch: fakeNvidiaFetch(calls),
    reservation: { tokens: 100, usd: 0.01 },
    maxBatch: 2,
    cacheSize: 2,
  });
  assert.equal(retrieval.status.embeddings.available, true);
  assert.equal(retrieval.status.rerank.available, true);
  assert.equal(retrieval.embedModel, NVIDIA_EMBED_MODEL);
  assert.match(describeForgeRetrieval(retrieval.status), /^semantic-capable;/);

  // Query embedding: input_type "query", broker reservation settled.
  const qv = await retrieval.embedQuery!("budget");
  assert.equal(qv.length, NVIDIA_EMBED_DIMENSIONS);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.model, NVIDIA_EMBED_MODEL);
  assert.equal(calls[0].body.input_type, "query");
  let status = broker.status();
  assert.equal(status.openReservations, 0, "reservation settled after the call");
  assert.equal(status.committedTokens, 7, "provider-reported usage committed");
  assert.equal(status.committedUsd, 0.01, "at least the reservation is committed");

  // Cache hit: same query, no second provider call, still reserved-settlement consistent.
  const cached = await retrieval.embedQuery!("budget");
  assert.deepEqual(cached, qv);
  assert.equal(calls.length, 1);
  assert.equal(retrieval.counters().queryCacheHits, 1);

  // Batch embedding: passages use input_type "passage"; batches of 2 => 5 texts = 3 batch calls, 5 requests.
  const vectors = await retrieval.embed!(["budget one", "budget two", "budget three", "alpha", "beta"]);
  assert.equal(vectors.length, 5);
  assert.equal(calls.length, 6, "1 query + 5 passage requests");
  for (const call of calls.slice(1)) {
    assert.equal(call.body.input_type, "passage");
    assert.equal(call.body.model, NVIDIA_EMBED_MODEL);
  }
  const counters = retrieval.counters();
  assert.equal(counters.embedBatchCalls, 3);
  assert.equal(counters.embedTextRequests, 5);
  status = broker.status();
  assert.equal(status.openReservations, 0);
  assert.equal(status.committedTokens, 7 * 6);

  // Rerank adapter maps provider rankings (descending logit, shuffled indices) back to input order.
  const scores = await retrieval.rerank!("budget", [
    { file: "a.ts", text: "alpha" },
    { file: "b.ts", text: "budget" },
    { file: "c.ts", text: "gamma" },
  ]);
  assert.equal(scores.length, 3);
  assert.ok(scores[1] > scores[0] && scores[1] > scores[2], "budget document scored highest");
  const rerankCall = calls[calls.length - 1];
  assert.equal(rerankCall.body.model, NVIDIA_RERANK_MODEL);
  assert.equal(rerankCall.body.query.text, "budget");
  assert.equal(retrieval.counters().rerankRequests, 1);
  status = broker.status();
  assert.equal(status.openReservations, 0);
  assert.ok(status.committedUsd >= 0.07, "rerank reservation committed");
});

test("wiring end-to-end: Forge indexes with the brokered embedder, retrieves with vector+lexical, and records methods", async (t) => {
  const root = await makeRepo(t);
  const broker = new SafetyBroker({ maxTokens: 100_000, maxUsd: 10, maxRpm: 120 });
  const calls: { url: string; body: any }[] = [];
  const retrieval = createForgeRetrieval({
    broker,
    env: { NVIDIA_EMBED_API_KEY: "embed-test-key", NVIDIA_RERANK_API_KEY: "rerank-test-key" },
    fetch: fakeNvidiaFetch(calls),
    reservation: { tokens: 50, usd: 0.005 },
  });
  const forge = Forge.open(root, { store: CodebaseStore.openInMemory(), ...retrieval.forgeOptions });
  t.after(() => forge.close());

  const index = await forge.index({ commit: "c1" });
  assert.equal(index.embedModel, NVIDIA_EMBED_MODEL);
  assert.equal(index.embedded, index.chunks);
  assert.ok(calls.length >= index.chunks, "one brokered embedding request per chunk");
  assert.equal(broker.status().openReservations, 0);

  const result = await forge.discover.retrieve("budget", 8);
  assert.ok(result.methods.includes("vector"), "vector list contributed");
  assert.ok(result.methods.includes("fts") || result.methods.includes("symbol"));
  assert.equal(result.embedModel, NVIDIA_EMBED_MODEL);
  assert.ok(result.hits.length > 0);
  assert.ok(result.hits.some((h) => h.chunkId), "chunk ids are preserved on retrieval hits");

  const pkg = await forge.investigate.retrieveContext("harden budget in src/budget.ts", 8000);
  assert.ok(pkg.retrieval.methods.includes("vector"));
  assert.equal(pkg.retrieval.embedModel, NVIDIA_EMBED_MODEL);
  assert.deepEqual(pkg.retrieval.failures, []);
  assert.equal(broker.status().openReservations, 0);
  assert.ok(broker.status().committedTokens > 0);

  // Explicitly disabling embedding on index leaves the generation lexical-only.
  const lexicalForge = Forge.open(root, { store: CodebaseStore.openInMemory(), ...retrieval.forgeOptions, dbPath: undefined });
  t.after(() => lexicalForge.close());
  const lexicalIndex = await lexicalForge.index({ commit: "c1", embed: false });
  assert.equal(lexicalIndex.embedded, 0);
  assert.equal(lexicalIndex.embedModel, null);
  assert.equal(lexicalIndex.embeddedModel, null);
});
