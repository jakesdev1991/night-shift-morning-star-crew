import test from "node:test";
import assert from "node:assert/strict";
import { candidateCheckEnv, candidateScores } from "../src/lab/candidate-arena.ts";
import { sandboxCommand } from "../src/execution/sandbox.ts";
import { bwrapAvailable } from "../src/execution/sandbox.ts";
import { withStateLock, saveJsonState, loadJsonState } from "../src/safety/state-store.ts";
import { mkdtempSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";

test("candidate env never carries provider secrets", () => {
  const env = candidateCheckEnv({ PATH: "/usr/bin", NVIDIA_NIM_API_KEY: "planted-secret", SONAR_TOKEN: "x" });
  assert.equal(env.NVIDIA_NIM_API_KEY, undefined); assert.equal(env.SONAR_TOKEN, undefined);
  assert.equal(env.PATH, "/usr/bin"); assert.equal(env.HOME, "/nonexistent"); assert.equal(env.NS_CANDIDATE_SANDBOX, "1");
});
test("sandbox unshares pid and net namespaces", { skip: bwrapAvailable() ? false : "bubblewrap not installed" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "ns-sbx-"));
  const cmd = sandboxCommand(dir, "/bin/true", []);
  assert.ok(cmd.args.includes("--unshare-pid")); assert.ok(cmd.args.includes("--unshare-net"));
});
test("impact is breadth not line count", () => {
  assert.equal(candidateScores(["a.ts"], 1, 1).impact, candidateScores(["a.ts"], 500, 500).impact);
});
test("state lock serializes and round-trips", () => {
  const dir = mkdtempSync(join(tmpdir(), "ns-lock-")); const f = join(dir, "s.json");
  saveJsonState(f, { n: 1 }); assert.deepEqual(loadJsonState(f), { n: 1 });
  assert.equal(withStateLock(f, () => 42), 42);
});
