import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CheckpointStore } from "../src/persistence/checkpoints.ts";
import { remainingSteps } from "../src/persistence/recovery.ts";

test("checkpoint round-trips and recovery skips finished steps", async () => {
  const dir = await mkdtemp(join(tmpdir(), "night-shift-"));
  const store = new CheckpointStore<{ completedSteps: string[] }>(join(dir, "checkpoint.json"));
  assert.equal(await store.load(), null);
  await store.save("investigate", { completedSteps: ["triage", "investigate"] });
  const remaining = await remainingSteps(store, ["triage", "investigate", "repair", "verify"]);
  assert.deepEqual(remaining, ["repair", "verify"]);
});
