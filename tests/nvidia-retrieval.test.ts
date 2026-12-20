import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafetyBroker } from "../src/safety/broker.ts";
import {
  NVIDIA_EMBED_DIMENSIONS, NVIDIA_EMBED_ENDPOINT, NVIDIA_EMBED_MODEL,
  NVIDIA_RERANK_ENDPOINT, NVIDIA_RERANK_MODEL,
  createNvidiaEmbeddings, createNvidiaReranker,
} from "../src/memory/nvidia-retrieval.ts";
import { LocalVectorStore } from "../src/memory/vector-store.ts";
import { EvolutionMemory } from "../src/memory/evolution-memory.ts";

const env = { NVIDIA_EMBED_API_KEY: "embed-test-key", NVIDIA_RERANK_API_KEY: "rerank-test-key" };

test("nvidia retrieval constants match the lucifermcp 8B pair", () => {
  assert.equal(NVIDIA_EMBED_MODEL, "nvidia/nemotron-3.5-embed-8b");
  assert.equal(NVIDIA_EMBED_ENDPOINT, "https://integrate.api.nvidia.com/v1/embeddings");
  assert.equal(NVIDIA_EMBED_DIMENSIONS, 4096);
  assert.equal(NVIDIA_RERANK_MODEL, "nvidia/nemotron-3.5-rerank-8b");
  assert.equal(NVIDIA_RERANK_ENDPOINT, "https://ai.api.nvidia.com/v1/retrieval/nvidia/nemotron-3.5-rerank-8b/reranking");
});

test("factories refuse missing keys by env name, never by value", () => {
  const broker = new SafetyBroker({ maxTokens: 1000, maxUsd: 1, maxRpm: 20 });
  assert.throws(() => createNvidiaEmbeddings({ broker, env: {} }), /NVIDIA_EMBED_API_KEY is required/);
  assert.throws(() => createNvidiaReranker({ broker, env: {} }), /NVIDIA_RERANK_API_KEY is required/);
});

test("embed sends model, input_type and float encoding; rerank sends passages and orders by logit", async () => {
  const broker = new SafetyBroker({ maxTokens: 100_000, maxUsd: 10, maxRpm: 60 });
  const seen: Array<{ url: string; body: any; auth: string }> = [];
  const fakeFetch = async (url: any, request: any) => {
    const body = JSON.parse(String(request.body));
    seen.push({ url: String(url), body, auth: request.headers.authorization });
    if (String(url).includes("embeddings")) {
      return Response.json({ data: [{ embedding: Array.from({ length: 4096 }, (_, i) => (i === 0 ? 1 : 0)) }], usage: { total_tokens: 7 } });
    }
    return Response.json({ rankings: [{ index: 1, logit: 2.5 }, { index: 0, logit: -1 }] });
  };
  const embeddings = createNvidiaEmbeddings({ broker, env, fetch: fakeFetch as typeof fetch });
  const vector = await embeddings.embed("reviewed repair summary", undefined, "query");
  assert.equal(vector.length, 4096);
  assert.equal(seen[0].url, NVIDIA_EMBED_ENDPOINT);
  assert.equal(seen[0].body.model, NVIDIA_EMBED_MODEL);
  assert.equal(seen[0].body.input_type, "query");
  assert.equal(seen[0].body.encoding_format, "float");
  assert.equal(seen[0].auth, "Bearer embed-test-key");

  const reranker = createNvidiaReranker({ broker, env, fetch: fakeFetch as typeof fetch });
  const ranked = await reranker.rerank("speed", ["unrelated doc", "speed doc"]);
  assert.deepEqual(ranked.map((r) => r.index), [1, 0]);
  assert.equal(seen[1].url, NVIDIA_RERANK_ENDPOINT);
  assert.equal(seen[1].body.model, NVIDIA_RERANK_MODEL);
  assert.deepEqual(seen[1].body.query, { text: "speed" });
  assert.deepEqual(seen[1].body.passages, [{ text: "unrelated doc" }, { text: "speed doc" }]);
  assert.equal(seen[1].auth, "Bearer rerank-test-key");
  await assert.rejects(reranker.rerank("q", []), /1-64/);
});

test("evolution memory recall is reranked when a reranker is configured", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nvidia-retrieval-test-"));
  try {
    const broker = new SafetyBroker({ maxTokens: 100_000, maxUsd: 10, maxRpm: 60 });
    const fakeFetch = async (url: any, request: any) => {
      const body = JSON.parse(String(request.body));
      if (String(url).includes("embeddings")) {
        // Cosine alone would rank the first record highest for every query.
        const hot = String(body.input).includes("alpha") ? 0 : 1;
        return Response.json({ data: [{ embedding: Array.from({ length: 4096 }, (_, i) => (i === hot ? 1 : 0)) }], usage: { total_tokens: 3 } });
      }
      // Reranker disagrees with cosine: last passage wins.
      return Response.json({ rankings: body.passages.map((_: any, i: number) => ({ index: i, logit: i })) });
    };
    const embeddings = createNvidiaEmbeddings({ broker, env, fetch: fakeFetch as typeof fetch });
    const reranker = createNvidiaReranker({ broker, env, fetch: fakeFetch as typeof fetch });
    const store = await LocalVectorStore.open(join(dir, "vectors.json"), NVIDIA_EMBED_MODEL, NVIDIA_EMBED_DIMENSIONS);
    const memory = new EvolutionMemory(embeddings, store, reranker);
    await memory.remember({ id: "alpha", text: "alpha repair", metadata: { kind: "repair" } });
    await memory.remember({ id: "beta", text: "beta evolution", metadata: { kind: "evolution" } });
    const matches = await memory.recall("alpha improvements", 1);
    assert.equal(matches.length, 1);
    assert.equal(matches[0].record.id, "beta");
  } finally { await rm(dir, { recursive: true, force: true }); }
});
