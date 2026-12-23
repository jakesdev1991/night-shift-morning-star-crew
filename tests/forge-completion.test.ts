import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Forge, CodebaseStore } from "../src/forge/index.ts";
import { sha256 } from "../src/forge/languages.ts";

const exec = promisify(execFile);

async function tempRepo(files: Record<string, string> = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "forge-completion-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    await mkdir(join(full, ".."), { recursive: true });
    await writeFile(full, content);
  }
  return root;
}

const BASE = "export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\nexport const e = 5;\n";

test("applyPatch: add/modify/delete, dry-run, expected hashes, conflicts and unsafe paths", async () => {
  const root = await tempRepo({ "src/a.ts": BASE, "src/old.ts": "legacy line\n" });
  const forge = Forge.open(root, { store: CodebaseStore.openInMemory() });
  try {
    const patch =
      "diff --git a/src/a.ts b/src/a.ts\n" +
      "--- a/src/a.ts\n" +
      "+++ b/src/a.ts\n" +
      "@@ -1,4 +1,4 @@\n" +
      "-export const a = 1;\n" +
      "+export const a = 10;\n" +
      " export const b = 2;\n" +
      " export const c = 3;\n" +
      " export const d = 4;\n" +
      "diff --git a/src/new.ts b/src/new.ts\n" +
      "--- /dev/null\n" +
      "+++ b/src/new.ts\n" +
      "@@ -0,0 +1,2 @@\n" +
      "+export const fresh = true;\n" +
      "+export const alsoFresh = 1;\n" +
      "diff --git a/src/old.ts b/src/old.ts\n" +
      "--- a/src/old.ts\n" +
      "+++ /dev/null\n" +
      "@@ -1 +0,0 @@\n" +
      "-legacy line\n";

    // Dry run plans but writes nothing.
    const planned = await forge.construct.applyPatch({ patch, dryRun: true });
    assert.equal(planned.dryRun, true);
    assert.deepEqual(planned.files.map((f) => `${f.action}:${f.path}:${f.hunks}`), ["modify:src/a.ts:1", "add:src/new.ts:1", "delete:src/old.ts:1"]);
    assert.equal(await readFile(join(root, "src/a.ts"), "utf8"), BASE);
    assert.equal(existsSync(join(root, "src/new.ts")), false);
    assert.equal(existsSync(join(root, "src/old.ts")), true);

    const applied = await forge.construct.applyPatch({ patch, expectedHashes: { "src/a.ts": sha256(BASE), "src/old.ts": sha256("legacy line\n") } });
    assert.equal(applied.dryRun, false);
    assert.equal(await readFile(join(root, "src/a.ts"), "utf8"), BASE.replace("export const a = 1;", "export const a = 10;"));
    assert.equal(await readFile(join(root, "src/new.ts"), "utf8"), "export const fresh = true;\nexport const alsoFresh = 1;\n");
    assert.equal(existsSync(join(root, "src/old.ts")), false);
    assert.equal(applied.files[1].beforeSha256, null);
    assert.equal(applied.files[2].afterSha256, null);
    assert.equal(applied.files[1].afterSha256, sha256("export const fresh = true;\nexport const alsoFresh = 1;\n"));

    // Stale base hash refuses before any write.
    await assert.rejects(() => forge.construct.applyPatch({ patch, expectedHashes: { "src/a.ts": "0".repeat(64) } }), /stale base for src\/a\.ts/);

    // Hunk context mismatch refuses the entire patch (no partial writes).
    const conflictPatch =
      "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n-export const a = 10;\n+export const a = 11;\n export const b = 2;\n" +
      "--- /dev/null\n+++ b/src/never.ts\n@@ -0,0 +1 @@\n+should not exist\n";
    const before = await readFile(join(root, "src/a.ts"), "utf8");
    await assert.rejects(() => forge.construct.applyPatch({
      patch: conflictPatch.replace(" export const b = 2;", " export const b = 999;"),
    }), /patch conflict: src\/a\.ts: hunk @@ -1,2 @@ does not match current content at original line 2/);
    assert.equal(existsSync(join(root, "src/never.ts")), false, "conflicting batch wrote nothing");

    // Malformed hunk counts and unsafe paths are refused.
    await assert.rejects(() => forge.construct.applyPatch({ patch: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,5 +1,5 @@\n-export const a = 11;\n+export const a = 12;\n" }), /hunk counts/);
    await assert.rejects(() => forge.construct.applyPatch({ patch: "--- a/../evil.ts\n+++ b/../evil.ts\n@@ -1 +1 @@\n-x\n+y\n" }), /unsafe path/);
    assert.equal(await readFile(join(root, "src/a.ts"), "utf8"), before);
  } finally {
    forge.close();
  }
});

test("construct journal + rollback: LIFO restore, created file deletion, conflict refusal, dry-run", async () => {
  const root = await tempRepo({ "src/a.ts": BASE });
  const forge = Forge.open(root, { store: CodebaseStore.openInMemory() });
  try {
    const first = await forge.construct.editFile({ path: "src/a.ts", expectedSha256: sha256(BASE), edits: [{ oldText: "export const a = 1;", newText: "export const a = 42;" }] });
    const created = await forge.construct.createFile("src/b.ts", "export const b = 99;\n");
    const patched = await forge.construct.applyPatch({ patch: "--- /dev/null\n+++ b/src/c.ts\n@@ -0,0 +1 @@\n+export const c = 7;\n" });
    assert.equal(patched.files[0].path, "src/c.ts");
    const history = forge.construct.history();
    assert.deepEqual(history.map((h) => `${h.action}:${h.file}`), ["modify:src/a.ts", "create:src/b.ts", "create:src/c.ts"]);
    assert.equal(history[0].beforeSha256, sha256(BASE));
    assert.equal(history[0].afterSha256, first.afterSha256);
    assert.equal(history[1].afterSha256, created.afterSha256);

    // Dry run reports without mutating.
    const preview = await forge.construct.rollback({ steps: 3, dryRun: true });
    assert.deepEqual(preview.reverted.map((r) => `${r.action}:${r.file}:${r.restored}`), ["create:src/c.ts:deleted", "create:src/b.ts:deleted", "modify:src/a.ts:rewritten"]);
    assert.equal(existsSync(join(root, "src/c.ts")), true);

    // Conflict: file changed since journaled edit -> refuse and leave everything untouched.
    await writeFile(join(root, "src/c.ts"), "tampered\n");
    await assert.rejects(() => forge.construct.rollback({ steps: 3 }), /rollback conflict: src\/c\.ts changed since the journaled edit/);
    assert.equal(await readFile(join(root, "src/a.ts"), "utf8"), BASE.replace("export const a = 1;", "export const a = 42;"));
    assert.equal(existsSync(join(root, "src/b.ts")), true);
    assert.equal(forge.construct.history().length, 3, "failed rollback leaves the journal unchanged");

    // Restore c.ts to its journaled state then roll back all three.
    await writeFile(join(root, "src/c.ts"), "export const c = 7;\n");
    const reverted = await forge.construct.rollback({ steps: 3 });
    assert.equal(reverted.reverted.length, 3);
    assert.equal(await readFile(join(root, "src/a.ts"), "utf8"), BASE);
    assert.equal(existsSync(join(root, "src/b.ts")), false);
    assert.equal(existsSync(join(root, "src/c.ts")), false);
    assert.equal(forge.construct.history().length, 0);

    await assert.rejects(() => forge.construct.rollback({ steps: 1 }), /only 0 journaled edit/);
    await assert.rejects(() => forge.construct.rollback({ steps: 0 }), /positive integer/);
  } finally {
    forge.close();
  }
});

test("worktrees: isolated git worktree create/remove with safety checks", async () => {
  const root = await tempRepo({ "src/a.ts": "export const a = 1;\n" });
  await exec("git", ["init", "-q"], { cwd: root });
  await exec("git", ["config", "user.email", "forge@example.invalid"], { cwd: root });
  await exec("git", ["config", "user.name", "Forge Test"], { cwd: root });
  await exec("git", ["add", "."], { cwd: root });
  await exec("git", ["commit", "-q", "-m", "init"], { cwd: root });
  const forge = Forge.open(root, { store: CodebaseStore.openInMemory() });
  try {
    const created = await forge.construct.createWorktree({ name: "lane-1" });
    assert.equal(created.branch, "forge/lane-1");
    assert.match(created.baseCommit, /^[a-f0-9]{40,64}$/);
    assert.ok(created.path.includes("/.forge/worktrees/lane-1"));
    assert.equal(existsSync(join(created.path, "src/a.ts")), true);
    // Editing the worktree copy does not touch the main checkout.
    await writeFile(join(created.path, "src/a.ts"), "export const a = 'worktree';\n");
    assert.equal(await readFile(join(root, "src/a.ts"), "utf8"), "export const a = 1;\n");

    await assert.rejects(() => forge.construct.createWorktree({ name: "lane-1" }), /already exists|already checked out|already a branch|failed|exists/i);
    await assert.rejects(() => forge.construct.createWorktree({ name: "../escape" }), /invalid worktree name/);
    await assert.rejects(() => forge.construct.removeWorktree({ path: root }), /outside the Forge worktrees directory/);

    const removed = await forge.construct.removeWorktree({ path: created.path, force: true });
    assert.equal(removed.removed, true);
    assert.equal(existsSync(created.path), false);

    // Non-git directory reports a clear error.
    const plain = await tempRepo({ "x.txt": "hi" });
    const plainForge = Forge.open(plain, { store: CodebaseStore.openInMemory() });
    try {
      await assert.rejects(() => plainForge.construct.createWorktree({ name: "lane-2" }), /cannot resolve base commit/);
    } finally {
      plainForge.close();
      await rm(plain, { recursive: true, force: true });
    }
  } finally {
    forge.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("coordinate: task DAG planning, waves, readiness and failure modes", async () => {
  const root = await tempRepo({});
  const forge = Forge.open(root, { store: CodebaseStore.openInMemory() });
  try {
    const tasks = [
      { id: "probe", title: "Probe" },
      { id: "build", dependsOn: ["probe"] },
      { id: "test", dependsOn: ["probe"] },
      { id: "verify", dependsOn: ["build", "test"] },
    ];
    const plan = await forge.coordinate.plan(tasks);
    assert.deepEqual(plan.waves, [["probe"], ["build", "test"], ["verify"]]);
    assert.deepEqual(plan.order, ["probe", "build", "test", "verify"]);
    assert.equal(plan.tasks.find((t) => t.id === "verify")?.order, 3);
    assert.deepEqual(await forge.coordinate.ready(tasks, []), ["probe"]);
    assert.deepEqual(await forge.coordinate.ready(tasks, ["probe"], ["build"]), ["test"]);
    assert.deepEqual(await forge.coordinate.ready(tasks, ["probe", "build", "test"]), ["verify"]);
    assert.deepEqual(await forge.coordinate.ready(tasks, ["probe", "build", "test", "verify"]), []);

    await assert.rejects(() => forge.coordinate.plan([{ id: "a" }, { id: "a" }]), /duplicate task id: a/);
    await assert.rejects(() => forge.coordinate.plan([{ id: "a", dependsOn: ["ghost"] }]), /unknown task ghost/);
    await assert.rejects(() => forge.coordinate.plan([{ id: "a", dependsOn: ["a"] }]), /depends on itself/);
    await assert.rejects(() => forge.coordinate.plan([{ id: "a", dependsOn: ["b"] }, { id: "b", dependsOn: ["a"] }]), /cycle detected: (a -> b -> a|b -> a -> b)/);
    await assert.rejects(() => forge.coordinate.ready(tasks, ["ghost"]), /unknown task id: ghost/);
    await assert.rejects(() => forge.coordinate.plan([{ id: "bad id!" }]), /invalid task id/);
  } finally {
    forge.close();
  }
});

test("validate: npmScript, securityScan (redacted findings only), review, diagnostics availability", async () => {
  const root = await tempRepo({
    "package.json": JSON.stringify({ name: "s", version: "1.0.0", scripts: { ok: "node -e \"process.exit(0)\"", bad: "node -e \"process.exit(3)\"" } }),
    "src/clean.ts": "export const clean = 1;\n",
    "src/leak.ts": "const token = \"" + "ghp_" + "A".repeat(36) + "\";\nconst api_key = \"supersecret123456\";\nconst normal = 'nothing';\n",
  });
  const forge = Forge.open(root, { store: CodebaseStore.openInMemory() });
  try {
    const ok = await forge.validate.npmScript("ok");
    assert.equal(ok.ok, true);
    assert.equal(ok.exitCode, 0);
    const bad = await forge.validate.npmScript("bad");
    assert.equal(bad.ok, false);
    assert.equal(bad.exitCode, 3);
    await assert.rejects(() => forge.validate.npmScript("missing"), /not defined in package\.json/);
    await assert.rejects(() => forge.validate.npmScript("ok; rm -rf /"), /invalid npm script name/);

    const scan = await forge.validate.securityScan({ paths: ["src/leak.ts", "src/clean.ts"] });
    assert.equal(scan.scannedFiles, 2);
    assert.equal(scan.skippedFiles, 0);
    const patterns = scan.findings.map((f) => `${f.file}:${f.line}:${f.pattern}`);
    assert.ok(patterns.includes("src/leak.ts:1:github-token"));
    assert.ok(patterns.includes("src/leak.ts:2:assigned-secret"));
    assert.ok(!patterns.some((p) => p.includes("clean.ts")));
    const serialized = JSON.stringify(scan);
    assert.ok(!serialized.includes("ghp_" + "A".repeat(36)), "full token never appears in scan output");
    assert.ok(!serialized.includes("supersecret123456"), "assigned secret value never appears in scan output");
    assert.ok(scan.findings.every((f) => f.redacted.includes("redacted")));
    await assert.rejects(() => forge.validate.securityScan({ paths: ["../outside"] }), /unsafe path/);

    assert.deepEqual(await forge.validate.review({ diffReviewed: true, noSecretsInDiff: true, scopeBounded: true }), { approved: true });
    assert.deepEqual(await forge.validate.review({ diffReviewed: true, noSecretsInDiff: false, scopeBounded: true }), { approved: false });

    const diag = await forge.validate.diagnostics("src/clean.ts", { waitMs: 200 });
    assert.equal(typeof diag.available, "boolean");
    if (!diag.available) {
      assert.ok(typeof diag.reason === "string" && diag.reason.length > 0);
      assert.deepEqual(diag.diagnostics, []);
    } else {
      assert.ok(Array.isArray(diag.diagnostics));
    }
    await assert.rejects(() => forge.validate.diagnostics("../outside.ts"), /unsafe or invalid file path/);
  } finally {
    forge.close();
  }
});
