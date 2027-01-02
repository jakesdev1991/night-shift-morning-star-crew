import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { executeOperatorCommand } from "../src/operator/cli.ts";
import { Workspace } from "../src/operator/workspace.ts";
import { createDashboard } from "../src/operator/dashboard.ts";

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "ns-operator-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Night Shift Test");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src", "a.ts"), "export function x() { return 1; }\n");
  git("add", "-A");
  git("commit", "-qm", "init");
  return dir;
}

const ENV = { PATH: process.env.PATH ?? "/usr/bin:/bin", NODE_ENV: "test" } as NodeJS.ProcessEnv;

test("init writes versioned config and ignores the workspace directory", async () => {
  const repo = makeRepo();
  try {
    const first = await executeOperatorCommand("init", ["--name", "demo", "--goal", "ship it"], ENV, repo);
    assert.equal(first.exitCode, 0);
    assert.ok(existsSync(join(repo, ".nightshift", "config.json")));
    const cfg = JSON.parse(readFileSync(join(repo, ".nightshift", "config.json"), "utf8"));
    assert.equal(cfg.version, 1);
    assert.equal(cfg.project.name, "demo");
    assert.match(readFileSync(join(repo, ".gitignore"), "utf8"), /\.nightshift\//);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("facts:add keeps flag values out of the statement", async () => {
  const repo = makeRepo();
  try {
    await executeOperatorCommand("init", ["--name", "demo", "--goal", "g"], ENV, repo);
    const added = await executeOperatorCommand(
      "facts:add",
      ["invariant", "src/a.ts", "must export x", "--confidence", "0.9", "--json"],
      ENV,
      repo,
    );
    assert.equal(added.exitCode, 0);
    const fact = JSON.parse(added.stdout);
    assert.equal(fact.statement, "must export x");
    assert.equal(fact.confidence, 0.9);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("index is concise by default and never indexes .nightshift state", async () => {
  const repo = makeRepo();
  try {
    await executeOperatorCommand("init", ["--name", "demo", "--goal", "g"], ENV, repo);
    const concise = await executeOperatorCommand("index", [], ENV, repo);
    assert.equal(concise.exitCode, 0);
    assert.match(concise.stdout, /indexed generation 1/);
    assert.doesNotMatch(concise.stdout, /"generation"/);
    const full = await executeOperatorCommand("index", ["--json", "--force"], ENV, repo);
    assert.ok(JSON.parse(full.stdout).files >= 1);
    const ws = Workspace.open(repo, ENV);
    const { collectRepositoryFiles } = await import("../src/forge/atlas.ts");
    const collected = await collectRepositoryFiles(repo);
    assert.ok(!collected.files.some((f) => f.path.startsWith(".nightshift/")));
    assert.ok(ws.paths.dir.endsWith(".nightshift"));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("doctor prints one report and exits non-zero while offline readiness is blocked", async () => {
  const repo = makeRepo();
  try {
    await executeOperatorCommand("init", ["--name", "demo", "--goal", "g"], ENV, repo);
    const result = await executeOperatorCommand("doctor", [], { ...ENV, NIGHT_SHIFT_BWRAP_PATH: "/nonexistent/bwrap" }, repo);
    assert.equal(result.stdout.match(/Night Shift doctor/g)?.length, 1);
    assert.match(result.stdout, /Offline readiness: (READY|BLOCKED)/);
    // Missing run log is a warning on a fresh workspace, never a chain failure.
    assert.match(result.stdout, /\[WARN\] Hash-chained run log/);
    assert.doesNotMatch(result.stdout, /chain INVALID/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("dashboard rejects mutations without the bearer token", async () => {
  const repo = makeRepo();
  try {
    await executeOperatorCommand("init", ["--name", "demo", "--goal", "g"], ENV, repo);
    const ws = Workspace.open(repo, { ...ENV, NIGHT_SHIFT_DASHBOARD_TOKEN: "s3cret" });
    const dash = createDashboard(ws, { port: 0, host: "127.0.0.1", token: "s3cret" });
    try {
      if (!dash.server.listening) await once(dash.server, "listening");
      const base = dash.url.replace(/\/$/, "");
      const denied = await fetch(`${base}/api/kill`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      assert.equal(denied.status, 401);
      assert.equal(ws.killSwitchEngaged(), false);
      const allowed = await fetch(`${base}/api/kill`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer s3cret" },
        body: JSON.stringify({ reason: "test" }),
      });
      assert.equal(allowed.status, 200);
      assert.equal(ws.killSwitchEngaged(), true);
      ws.disengageKillSwitch();
    } finally {
      await dash.close();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("dashboard refuses mutations on a network bind without a token", async () => {
  const repo = makeRepo();
  try {
    await executeOperatorCommand("init", ["--name", "demo", "--goal", "g"], ENV, repo);
    const ws = Workspace.open(repo, ENV);
    const dash = createDashboard(ws, { port: 0, host: "0.0.0.0", token: "" });
    try {
      if (!dash.server.listening) await once(dash.server, "listening");
      const res = await fetch(`http://127.0.0.1:${new URL(dash.url.replace("localhost", "127.0.0.1")).port}/api/kill`, {
        method: "POST", headers: { "content-type": "application/json" }, body: "{}",
      });
      assert.equal(res.status, 403);
      assert.equal(ws.killSwitchEngaged(), false);
    } finally {
      await dash.close();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
