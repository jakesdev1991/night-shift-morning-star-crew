import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { RunLog, readRunLog, verifyRunLog } from "../src/evidence/run-log.ts";

const WRITER = fileURLToPath(new URL("./fixtures/run-log-writer.mjs", import.meta.url));

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "run-log-lock-"));
}

function runWriter(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [WRITER, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
  });
}

async function deadPid(): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
    child.on("error", reject);
    child.on("exit", () => resolve(child.pid ?? 0));
  });
}

test("two OS processes appending to one log keep the hash chain intact", async () => {
  const dir = await tempDir();
  const path = join(dir, "shared.jsonl");
  const perWorker = 40;
  const [a, b] = await Promise.all([
    runWriter([path, "shared-run", "worker-a", String(perWorker)]),
    runWriter([path, "shared-run", "worker-b", String(perWorker)]),
  ]);
  assert.equal(a.code, 0, `worker-a failed: ${a.stderr}`);
  assert.equal(b.code, 0, `worker-b failed: ${b.stderr}`);

  const verification = await verifyRunLog(path);
  assert.equal(verification.valid, true, verification.errors.join("; "));
  assert.equal(verification.events, perWorker * 2);

  const events = await readRunLog(path);
  const seqs = events.map((event) => event.seq);
  assert.deepEqual(seqs, Array.from({ length: perWorker * 2 }, (_, i) => i + 1));
  const counts = new Map<string, number>();
  for (const event of events) {
    const worker = String(event.data.worker);
    counts.set(worker, (counts.get(worker) ?? 0) + 1);
  }
  assert.equal(counts.get("worker-a"), perWorker);
  assert.equal(counts.get("worker-b"), perWorker);
  assert.equal(existsSync(`${path}.lock`), false);
});

test("two in-process RunLog instances sharing a path interleave safely", async () => {
  const dir = await tempDir();
  const path = join(dir, "inproc.jsonl");
  const first = new RunLog(path, "inproc-run");
  const second = new RunLog(path, "inproc-run");
  const perInstance = 15;
  await Promise.all([
    Promise.all(Array.from({ length: perInstance }, (_, i) => first.append("tick", { instance: "first", i }))),
    Promise.all(Array.from({ length: perInstance }, (_, i) => second.append("tick", { instance: "second", i }))),
  ]);
  const verification = await verifyRunLog(path);
  assert.equal(verification.valid, true, verification.errors.join("; "));
  assert.equal(verification.events, perInstance * 2);
  const events = await readRunLog(path);
  assert.deepEqual(events.map((event) => event.seq), Array.from({ length: perInstance * 2 }, (_, i) => i + 1));
});

test("a fresh handle extends another writer's chain instead of forking it", async () => {
  const dir = await tempDir();
  const path = join(dir, "handoff.jsonl");
  const a = new RunLog(path, "handoff-run");
  const first = await a.append("a", {});
  const b = new RunLog(path, "handoff-run");
  const second = await b.append("b", {});
  assert.equal(second.seq, 2);
  assert.equal(second.prevHash, first.hash);
  const verification = await verifyRunLog(path);
  assert.equal(verification.valid, true, verification.errors.join("; "));
});

test("a lock held by a live process is never stolen and times out", async () => {
  const dir = await tempDir();
  const path = join(dir, "live-lock.jsonl");
  const lockPath = `${path}.lock`;
  const livePayload = JSON.stringify({ pid: process.pid, host: hostname(), token: "live-token", at: new Date().toISOString() });
  await writeFile(lockPath, livePayload);
  const log = new RunLog(path, "live-lock-run", { lockWaitMs: 200 });
  await assert.rejects(() => log.append("blocked", {}), /timed out/);
  assert.equal(await readFile(lockPath, "utf8"), livePayload);
  assert.equal(existsSync(path), false);
});

test("a lock owned by a dead process is reclaimed", async () => {
  const dir = await tempDir();
  const path = join(dir, "dead-lock.jsonl");
  const pid = await deadPid();
  const lockPath = `${path}.lock`;
  await writeFile(lockPath, JSON.stringify({ pid, host: hostname(), token: "dead-token", at: new Date().toISOString() }));
  const log = new RunLog(path, "dead-lock-run", { lockWaitMs: 500 });
  const event = await log.append("reclaimed", { revived: true });
  assert.equal(event.seq, 1);
  assert.equal(existsSync(lockPath), false);
  const verification = await verifyRunLog(path);
  assert.equal(verification.valid, true, verification.errors.join("; "));
});

test("a lock recorded by a foreign host is never stolen", async () => {
  const dir = await tempDir();
  const path = join(dir, "foreign-lock.jsonl");
  const lockPath = `${path}.lock`;
  const foreignPayload = JSON.stringify({ pid: 1, host: "some-other-host", token: "foreign-token", at: new Date().toISOString() });
  await writeFile(lockPath, foreignPayload);
  const old = new Date(Date.now() - 600_000);
  await utimes(lockPath, old, old);
  const log = new RunLog(path, "foreign-run", { lockWaitMs: 700, lockStaleMs: 50 });
  await assert.rejects(() => log.append("blocked", {}), /timed out/);
  assert.equal(await readFile(lockPath, "utf8"), foreignPayload);
});

test("an unparseable fresh lock is not stolen, but an old one is reclaimed", async () => {
  const dir = await tempDir();
  const path = join(dir, "garbage-lock.jsonl");
  const lockPath = `${path}.lock`;
  await writeFile(lockPath, "not-a-lock-record");
  const blocked = new RunLog(path, "garbage-run", { lockWaitMs: 150, lockStaleMs: 10_000 });
  await assert.rejects(() => blocked.append("blocked", {}), /timed out/);
  assert.equal(await readFile(lockPath, "utf8"), "not-a-lock-record");

  const old = new Date(Date.now() - 60_000);
  await utimes(lockPath, old, old);
  const log = new RunLog(path, "garbage-run", { lockWaitMs: 500, lockStaleMs: 5_000 });
  const event = await log.append("reclaimed", {});
  assert.equal(event.seq, 1);
  assert.equal(existsSync(lockPath), false);
});

test("a failed append releases the lock", async () => {
  const dir = await tempDir();
  const asDir = join(dir, "is-a-directory.jsonl");
  await mkdir(asDir);
  const log = new RunLog(asDir, "broken-run", { lockWaitMs: 300 });
  await assert.rejects(() => log.append("nope", {}));
  assert.equal(existsSync(`${asDir}.lock`), false);

  if (typeof process.getuid === "function" && process.getuid() !== 0) {
    const readOnly = join(dir, "readonly.jsonl");
    await writeFile(readOnly, "");
    await chmod(readOnly, 0o444);
    const locked = new RunLog(readOnly, "broken-run", { lockWaitMs: 300 });
    await assert.rejects(() => locked.append("nope", {}));
    assert.equal(existsSync(`${readOnly}.lock`), false);
    await chmod(readOnly, 0o644);
    const info = await stat(readOnly);
    assert.equal(info.size, 0);
  }
});
