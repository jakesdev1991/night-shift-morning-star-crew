import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TransactionalCheckpointStore } from "../src/persistence/transactional.ts";
import { verifyTransactionalResume } from "../src/persistence/transactional-resume.ts";

const sha256 = (data: string): string => createHash("sha256").update(data).digest("hex");

const versionedBody = (
  seq: number,
  step: string,
  state: unknown,
  savedAt: string,
): string => {
  const selfHash = sha256(JSON.stringify({ seq, step, state, savedAt }));
  return JSON.stringify({ seq, step, state, savedAt, selfHash }, null, 2);
};

const readCommitFile = async (dir: string): Promise<string> => {
  const commit = JSON.parse(await readFile(join(dir, "COMMIT"), "utf8")) as { file: string };
  return join(dir, "checkpoints", commit.file);
};

test("saving three checkpoints loads the latest and verifies via COMMIT", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "night-shift-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new TransactionalCheckpointStore<{ count: number }>(dir);

  assert.equal(await store.load(), null);
  await store.save("triage", { count: 1 });
  await store.save("investigate", { count: 2 });
  await store.save("repair", { count: 3 });

  const loaded = await store.load();
  assert.ok(loaded);
  assert.equal(loaded.verified, true);
  assert.equal(loaded.checkpoint.seq, 3);
  assert.equal(loaded.checkpoint.step, "repair");
  assert.deepEqual(loaded.checkpoint.state, { count: 3 });

  const files = await readdir(join(dir, "checkpoints"));
  assert.equal(files.length, 3);
  assert.ok(files.every((name) => /^\d+-[A-Za-z0-9._-]+-[a-f0-9]{8}\.json$/.test(name)));

  const verification = await store.verify();
  assert.equal(verification.ok, true);
  assert.equal(verification.source, "commit");
  assert.equal(verification.step, "repair");
  assert.equal(verification.detail, "commit pointer verified");
});

test("orphan versioned file from a crash before COMMIT is ignored", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "night-shift-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new TransactionalCheckpointStore<{ count: number }>(dir);

  await store.save("triage", { count: 1 });
  await store.save("investigate", { count: 2 });

  const payload = versionedBody(3, "repair", { count: 99 }, new Date().toISOString());
  const orphanName = `3-repair-${sha256(payload).slice(0, 8)}.json`;
  await writeFile(join(dir, "checkpoints", orphanName), payload, "utf8");

  const loaded = await store.load();
  assert.ok(loaded);
  assert.equal(loaded.verified, true);
  assert.equal(loaded.checkpoint.seq, 2);
  assert.equal(loaded.checkpoint.step, "investigate");
  assert.deepEqual(loaded.checkpoint.state, { count: 2 });

  const verification = await store.verify();
  assert.equal(verification.ok, true);
  assert.equal(verification.source, "commit");
  assert.equal(verification.step, "investigate");
});

test("corrupt COMMIT falls back to scanning valid versioned files", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "night-shift-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new TransactionalCheckpointStore<{ count: number }>(dir);

  await store.save("triage", { count: 1 });
  await store.save("investigate", { count: 2 });
  await writeFile(join(dir, "COMMIT"), '{"seq":', "utf8");

  const loaded = await store.load();
  assert.ok(loaded);
  assert.equal(loaded.verified, true);
  assert.equal(loaded.checkpoint.seq, 2);
  assert.equal(loaded.checkpoint.step, "investigate");
  assert.deepEqual(loaded.checkpoint.state, { count: 2 });

  const verification = await store.verify();
  assert.equal(verification.ok, true);
  assert.equal(verification.source, "scan");
  assert.equal(verification.step, "investigate");
  assert.match(verification.detail, /commit/i);
});

test("all versioned files corrupt yields null load and failed verification", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "night-shift-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new TransactionalCheckpointStore<{ count: number }>(dir);

  await store.save("triage", { count: 1 });
  await store.save("investigate", { count: 2 });
  for (const name of await readdir(join(dir, "checkpoints"))) {
    await writeFile(join(dir, "checkpoints", name), "{broken", "utf8");
  }

  assert.equal(await store.load(), null);
  const verification = await store.verify();
  assert.equal(verification.ok, false);
  assert.equal(verification.source, "none");
  assert.equal(verification.step, null);
  assert.match(verification.detail, /none verified/);
});

test("tampered latest versioned file falls back to the older valid checkpoint", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "night-shift-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new TransactionalCheckpointStore<{ count: number }>(dir);

  await store.save("triage", { count: 1 });
  await store.save("investigate", { count: 2 });
  const latestPath = await readCommitFile(dir);
  const raw = await readFile(latestPath, "utf8");
  const tampered = raw.replace('"count": 2', '"count": 99');
  assert.notEqual(tampered, raw);
  await writeFile(latestPath, tampered, "utf8");

  const loaded = await store.load();
  assert.ok(loaded);
  assert.equal(loaded.verified, true);
  assert.equal(loaded.checkpoint.seq, 1);
  assert.equal(loaded.checkpoint.step, "triage");
  assert.deepEqual(loaded.checkpoint.state, { count: 1 });

  const verification = await store.verify();
  assert.equal(verification.ok, true);
  assert.equal(verification.source, "scan");
  assert.equal(verification.step, "triage");
});

test("verifyTransactionalResume reports resumable true only for verified checkpoints", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "night-shift-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new TransactionalCheckpointStore<{ count: number }>(dir);

  assert.deepEqual(await verifyTransactionalResume(dir), {
    resumable: false,
    step: null,
    reason: "transactional checkpoint unverified: no checkpoint files found",
  });

  await store.save("repair", { count: 1 });
  const resumable = await verifyTransactionalResume(dir);
  assert.equal(resumable.resumable, true);
  assert.equal(resumable.step, "repair");
  assert.match(resumable.reason, /commit/);

  await writeFile(join(dir, "COMMIT"), "not json", "utf8");
  for (const name of await readdir(join(dir, "checkpoints"))) {
    await writeFile(join(dir, "checkpoints", name), "not json", "utf8");
  }
  const notResumable = await verifyTransactionalResume(dir);
  assert.equal(notResumable.resumable, false);
  assert.equal(notResumable.step, null);
  assert.match(notResumable.reason, /unverified/);
});
