import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CheckpointStore } from "../src/persistence/checkpoints.ts";
import { remainingSteps } from "../src/persistence/recovery.ts";
import { verifyResume } from "../src/persistence/resume.ts";

test("checkpoint round-trips and recovery skips finished steps", async () => {
  const dir = await mkdtemp(join(tmpdir(), "night-shift-"));
  const store = new CheckpointStore<{ completedSteps: string[] }>(join(dir, "checkpoint.json"));
  assert.equal(await store.load(), null);
  await store.save("investigate", { completedSteps: ["triage", "investigate"] });
  const remaining = await remainingSteps(store, ["triage", "investigate", "repair", "verify"]);
  assert.deepEqual(remaining, ["repair", "verify"]);
});

test("manifest verifies after saving three checkpoints", async () => {
  const dir = await mkdtemp(join(tmpdir(), "night-shift-"));
  const path = join(dir, "checkpoint.json");
  const store = new CheckpointStore<{ completedSteps: string[] }>(path);
  await store.save("triage", { completedSteps: ["triage"] });
  await store.save("investigate", { completedSteps: ["triage", "investigate"] });
  await store.save("repair", { completedSteps: ["triage", "investigate", "repair"] });
  const verification = await store.verifyManifest();
  assert.deepEqual(verification, { ok: true, mismatches: [], missing: [] });
  const manifest = JSON.parse(await readFile(`${path}.manifest.json`, "utf8")) as Record<
    string,
    { sha256: string; savedAt: string }
  >;
  assert.deepEqual(Object.keys(manifest), ["triage", "investigate", "repair"]);
  assert.match(manifest.repair.sha256, /^[a-f0-9]{64}$/);
  const resume = await verifyResume(path);
  assert.deepEqual(resume, { resumable: true, step: "repair", reason: "checkpoint manifest verified" });
});

test("tampering with a checkpoint byte fails manifest and resume verification", async () => {
  const dir = await mkdtemp(join(tmpdir(), "night-shift-"));
  const path = join(dir, "checkpoint.json");
  const store = new CheckpointStore<{ count: number }>(path);
  await store.saveWithManifest("repair", { count: 3 });
  const raw = await readFile(path, "utf8");
  await writeFile(path, raw.replace('"count": 3', '"count": 9'), "utf8");
  const verification = await store.verifyManifest();
  assert.equal(verification.ok, false);
  assert.deepEqual(verification.mismatches, ["repair"]);
  assert.deepEqual(verification.missing, []);
  const resume = await verifyResume(path);
  assert.equal(resume.resumable, false);
  assert.match(resume.reason, /mismatch/i);
});

test("missing manifest is reported as not resumable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "night-shift-"));
  const path = join(dir, "checkpoint.json");
  const store = new CheckpointStore<{ completedSteps: string[] }>(path);
  await store.save("repair", { completedSteps: ["triage", "repair"] });
  await rm(`${path}.manifest.json`);
  const verification = await store.verifyManifest();
  assert.equal(verification.ok, false);
  assert.ok(verification.missing.includes("manifest"));
  const resume = await verifyResume(path);
  assert.equal(resume.resumable, false);
  assert.match(resume.reason, /manifest/i);
});

test("truncated temp file from a killed write leaves the last good checkpoint resumable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "night-shift-"));
  const path = join(dir, "checkpoint.json");
  const store = new CheckpointStore<{ completedSteps: string[] }>(path);
  await store.save("investigate", { completedSteps: ["triage", "investigate"] });
  await writeFile(`${path}.tmp`, '{"step":"repair","state":{"completedSteps":["tri', "utf8");
  const checkpoint = await store.load();
  assert.equal(checkpoint?.step, "investigate");
  const verification = await store.verifyManifest();
  assert.equal(verification.ok, true);
  const resume = await verifyResume(path);
  assert.equal(resume.resumable, true);
  assert.equal(resume.step, "investigate");
  assert.equal((await verifyResume(join(dir, "absent.json"))).resumable, false);
});
