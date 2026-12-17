import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEvidenceCapsule, verifyEvidenceCapsule } from "../src/evidence/capsule.ts";

const sample = {
  mission: "Prove this change is safe to review",
  acceptance: ["tests pass", "review findings are recorded"],
  verdict: "partial" as const,
  generatedAt: "2026-12-17T00:00:00.000Z",
  events: [{ at: "2026-12-17T00:00:00.000Z", type: "test", summary: "Unit suite completed", status: "pass" as const }],
  artifacts: [{ path: "results/tests.txt", mediaType: "text/plain", content: "33 tests passed\n" }],
};

test("evidence capsule is portable and detects modified evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "night-shift-capsule-"));
  const capsule = join(root, "capsule");
  try {
    const created = await createEvidenceCapsule(capsule, sample);
    assert.equal(created.format, "night-shift-evidence-capsule/v1");
    assert.equal((await verifyEvidenceCapsule(capsule)).valid, true);
    await writeFile(join(capsule, "results/tests.txt"), "fabricated\n");
    const tampered = await verifyEvidenceCapsule(capsule);
    assert.equal(tampered.valid, false);
    assert.match(tampered.errors.join(" "), /integrity mismatch/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("evidence capsule rejects path traversal and cannot overwrite artifacts", async () => {
  const root = await mkdtemp(join(tmpdir(), "night-shift-capsule-path-"));
  try {
    await assert.rejects(createEvidenceCapsule(join(root, "bad"), {
      ...sample, artifacts: [{ path: "../outside.txt", mediaType: "text/plain", content: "x" }],
    }), /unsafe artifact path/);
    const dir = join(root, "one");
    await createEvidenceCapsule(dir, sample);
    await assert.rejects(createEvidenceCapsule(dir, sample));
    assert.equal(await readFile(join(dir, "results/tests.txt"), "utf8"), "33 tests passed\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
