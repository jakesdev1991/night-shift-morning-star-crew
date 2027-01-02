import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildTirionSandboxArgs, buildTirionSandboxPrefix, createSandboxedTirionExecutor } from "../src/execution/tirion-sandbox.ts";
import { bwrapAvailable, resolveSandbox, sandboxCommand } from "../src/execution/sandbox.ts";
import { SafetyBroker } from "../src/safety/broker.ts";

const candidate = { id: "cand-1", description: "add tests", changedPaths: ["src/b.ts"] };

test("sandbox args: read-only root, tmpfs home and /tmp, worktree bind after tmpfs, no network when disabled", { skip: bwrapAvailable() ? false : "bubblewrap not installed" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "tirion-sbx-"));
  const args = buildTirionSandboxArgs(dir, "do the thing", { allowNetwork: false, home: "/home/testuser" });
  assert.equal(args[0], "--ro-bind");
  const tmpfsTmp = args.indexOf("--tmpfs");
  const homeIdx = args.indexOf("/home/testuser");
  assert.ok(tmpfsTmp > -1 && homeIdx > tmpfsTmp, "tmpfs entries precede worktree bind");
  const bindIdx = args.indexOf("--bind");
  assert.ok(bindIdx > homeIdx, "worktree bound after tmpfs layers");
  assert.ok(args.includes("--unshare-net"));
  assert.ok(args.includes("--die-with-parent"));
  assert.equal(args.at(-2), "--prompt");
  assert.equal(args.at(-1), "do the thing");
});

test("sandbox args keep network by default", { skip: bwrapAvailable() ? false : "bubblewrap not installed" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "tirion-sbx-"));
  const args = buildTirionSandboxArgs(dir, "prompt", { home: "/home/testuser" });
  assert.ok(!args.includes("--unshare-net"));
});

test("sandbox prefix equals the plain args up to the command separator", { skip: bwrapAvailable() ? false : "bubblewrap not installed" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "tirion-sbx-"));
  const prefix = buildTirionSandboxPrefix(dir, { home: "/home/testuser" });
  const args = buildTirionSandboxArgs(dir, "prompt", { home: "/home/testuser" });
  assert.deepEqual(args.slice(0, prefix.length), prefix);
  assert.deepEqual(args.slice(prefix.length), ["--", "tirion", "--prompt", "prompt"]);
});

test("sandboxed executor requires a broker and loopback networking for metered Tirion", { skip: !bwrapAvailable() }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "tirion-sbx-"));
  const noBroker = createSandboxedTirionExecutor({});
  await assert.rejects(() => noBroker(dir, candidate), /requires a SafetyBroker/);
  const broker = new SafetyBroker({ maxTokens: 10_000, maxUsd: 1, maxRpm: 10 });
  const noNetwork = createSandboxedTirionExecutor({ broker, allowNetwork: false });
  await assert.rejects(() => noNetwork(dir, candidate), /loopback access/);
});

test("resolveSandbox requires explicit opt-out for unsandboxed execution", () => {
  assert.throws(() => resolveSandbox("none", {}), /NIGHT_SHIFT_ALLOW_UNSANDBOXED/);
  assert.equal(resolveSandbox("none", { NIGHT_SHIFT_ALLOW_UNSANDBOXED: "1" }), "none");
});

test("sandboxCommand rejects a missing worktree", () => {
  assert.throws(() => sandboxCommand("/definitely/not/here-9x7", "/bin/true", []), /worktree/);
});
