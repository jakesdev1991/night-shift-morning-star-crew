import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafetyBroker } from "../src/safety/broker.ts";
import { HostedEmbeddings } from "../src/memory/embeddings.ts";
import { LocalVectorStore } from "../src/memory/vector-store.ts";
import { EvolutionMemory } from "../src/memory/evolution-memory.ts";

test("hosted embedding memory persists and retrieves repairs and evolution decisions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "memory-test-"));
  try {
    const path = join(dir, "vectors.json");
    const broker = new SafetyBroker({ maxTokens: 1000, maxUsd: 1, maxRpm: 20 });
    let calls = 0;
    const embedding = new HostedEmbeddings({ endpoint: "https://example.invalid/v1/embeddings", apiKey: "test-key", model: "test-model", dimensions: 2, reservation: { tokens: 10, usd: 0.01 }, broker,
      fetch: async (_url, request) => { calls++; const data = JSON.parse(String(request?.body)); return Response.json({ data: [{ embedding: data.input.includes("speed") ? [1, 0] : [0, 1] }], usage: { total_tokens: 2 } }); } });
    const store = await LocalVectorStore.open(path, "test-model", 2);
    const memory = new EvolutionMemory(embedding, store);
    await memory.remember({ id: "evolution-1", text: "speed up parsing", metadata: { kind: "evolution" } });
    await memory.remember({ id: "repair-1", text: "repair a bug", metadata: { kind: "repair" } });
    const matches = await memory.recall("speed improvements");
    assert.equal(matches[0].record.id, "evolution-1"); assert.equal(calls, 3);
    assert.equal(broker.status().committedTokens, 6); assert.equal(broker.status().committedUsd, 0.03);
    const reopened = await LocalVectorStore.open(path, "test-model", 2);
    assert.equal(reopened.search([0, 1])[0].record.id, "repair-1");
    await assert.rejects(LocalVectorStore.open(path, "other-model", 2), /incompatible/);
    assert.throws(() => reopened.search([1]), /invalid/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("hosted embeddings reject invalid vectors and kill switch blocks dispatch", async () => {
  const broker = new SafetyBroker({ maxTokens: 100, maxUsd: 1, maxRpm: 20 });
  let calls = 0;
  const embedding = new HostedEmbeddings({ endpoint: "https://example.invalid/embeddings", model: "test", apiKey: "test", dimensions: 2, reservation: { tokens: 10, usd: 0.01 }, broker,
    fetch: async () => { calls++; return Response.json({ data: [{ embedding: [0, 0] }] }); } });
  await assert.rejects(embedding.embed("text"), /invalid vector/);
  process.env.NIGHT_SHIFT_KILL_SWITCH = "1";
  try { await assert.rejects(embedding.embed("text"), /kill switch/); assert.equal(calls, 1); }
  finally { delete process.env.NIGHT_SHIFT_KILL_SWITCH; }
});
