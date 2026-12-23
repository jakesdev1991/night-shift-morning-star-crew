import { createHash, randomBytes } from "node:crypto";
import { mkdir, appendFile, link, open, readFile, rename, stat, unlink } from "node:fs/promises";
import type { Stats } from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";
import { redact } from "../reporting/events.ts";

export interface RunEvent {
  seq: number;
  at: string;
  runId: string;
  type: string;
  data: Record<string, unknown>;
  prevHash: string;
  hash: string;
}

const GENESIS = "0".repeat(64);
const LOCK_SUFFIX = ".lock";
const DEFAULT_LOCK_WAIT_MS = 15_000;
const DEFAULT_LOCK_STALE_MS = 30_000;
const LOCK_POLL_MIN_MS = 10;
const LOCK_POLL_MAX_MS = 100;

export interface RunLogOptions {
  /** How long to wait for another process to release the append lock. */
  lockWaitMs?: number;
  /** Age after which an unparseable lock file is treated as stale. */
  lockStaleMs?: number;
}

interface LockRecord {
  pid: number;
  host: string;
  token: string;
}

function hashEvent(base: Omit<RunEvent, "hash">): string {
  return createHash("sha256").update(JSON.stringify(base)).digest("hex");
}

function parseLockRecord(raw: string): LockRecord | null {
  try {
    const value = JSON.parse(raw) as Partial<Record<keyof LockRecord, unknown>>;
    if (typeof value.pid !== "number" || typeof value.host !== "string" || typeof value.token !== "string") return null;
    return { pid: value.pid, host: value.host, token: value.token };
  } catch {
    return null;
  }
}

async function readLockRecord(lockPath: string): Promise<LockRecord | null> {
  try {
    return parseLockRecord(await readFile(lockPath, "utf8"));
  } catch {
    return null;
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the pid exists but belongs to another user: still alive.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Append-only, hash-chained JSONL run log. Each line commits to the previous
 * line's hash.
 *
 * Appends are serialized within the process (promise queue) AND across
 * processes sharing the same path via an exclusive lock file created with
 * O_EXCL. The lock file holds the owner's pid/host/token; it is released on
 * every exit path. A lock whose owner pid is dead (same host) or whose content
 * is unparseable and older than `lockStaleMs` is reclaimed; a lock held by a
 * live process is never stolen. Under the lock the tail/seq/prevHash are
 * re-read from disk whenever the file changed, so concurrent writers extend
 * the true chain instead of forking it.
 */
export class RunLog {
  private tail: string = GENESIS;
  private seq = 0;
  private verified = false;
  private knownSize = -1;
  private knownMtimeMs = -1;
  private queue: Promise<unknown> = Promise.resolve();

  private readonly path: string;
  private readonly lockWaitMs: number;
  private readonly lockStaleMs: number;
  readonly runId: string;

  constructor(path: string, runId: string, options: RunLogOptions = {}) {
    this.path = path;
    this.runId = runId;
    this.lockWaitMs = options.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS;
    this.lockStaleMs = options.lockStaleMs ?? DEFAULT_LOCK_STALE_MS;
  }

  /**
   * Re-read the log from disk when it changed since the last verified snapshot.
   * An existing log is fully re-verified before any append is allowed: a
   * corrupted or truncated history is a hard error, never a silent continuation.
   */
  private async refresh(): Promise<void> {
    let info: Stats | null = null;
    try {
      info = await stat(this.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (this.verified && info !== null && info.size === this.knownSize && info.mtimeMs === this.knownMtimeMs) return;
    if (info === null) {
      this.tail = GENESIS;
      this.seq = 0;
      this.verified = true;
      this.knownSize = -1;
      this.knownMtimeMs = -1;
      return;
    }
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.tail = GENESIS;
      this.seq = 0;
      this.verified = true;
      this.knownSize = -1;
      this.knownMtimeMs = -1;
      return;
    }
    if (raw.trim()) {
      const verification = verifyRunLogRaw(raw);
      if (!verification.valid) {
        throw new Error(`run log failed integrity check; refusing to append: ${verification.errors.join("; ")}`);
      }
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        const event = JSON.parse(line) as RunEvent;
        this.tail = event.hash;
        this.seq = event.seq;
      }
    } else {
      this.tail = GENESIS;
      this.seq = 0;
    }
    this.verified = true;
    this.knownSize = info.size;
    this.knownMtimeMs = info.mtimeMs;
  }

  private lockPath(): string {
    return `${this.path}${LOCK_SUFFIX}`;
  }

  /** Attempt an exclusive O_EXCL create of the lock file. */
  private async tryCreateLock(lockPath: string, payload: string): Promise<"created" | "exists"> {
    let handle;
    try {
      handle = await open(lockPath, "wx");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return "exists";
      throw error;
    }
    try {
      await handle.writeFile(payload, "utf8");
    } catch (error) {
      await handle.close().catch(() => undefined);
      await unlink(lockPath).catch(() => undefined);
      throw error;
    }
    await handle.close();
    return "created";
  }

  /**
   * Reclaim a stale lock. Returns true when the caller should retry acquiring
   * immediately (stale lock removed, or the lock vanished). A lock owned by a
   * live process on this host, or by another host, is never reclaimed.
   */
  private async reclaimStaleLock(lockPath: string): Promise<boolean> {
    let info: Stats;
    let raw: string;
    try {
      info = await stat(lockPath);
      raw = await readFile(lockPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      throw error;
    }
    const age = Date.now() - info.mtimeMs;
    const record = parseLockRecord(raw);
    let stale: boolean;
    if (record === null) {
      stale = age > this.lockStaleMs;
    } else if (record.host === hostname()) {
      stale = !isProcessAlive(record.pid);
    } else {
      // A different host owns it; we cannot test liveness, so never steal it.
      stale = false;
    }
    if (!stale) return false;

    // Move the lock aside atomically, then confirm we moved the same inode we
    // judged stale. If a fresh lock replaced it between the read and rename,
    // put the fresh lock back instead of discarding it.
    const aside = `${lockPath}.stale-${process.pid}-${randomBytes(4).toString("hex")}`;
    try {
      await rename(lockPath, aside);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      throw error;
    }
    let movedIno = -1;
    try {
      movedIno = (await stat(aside)).ino;
    } catch {
      movedIno = -1;
    }
    if (movedIno !== info.ino) {
      await link(aside, lockPath).catch(() => undefined);
    }
    await unlink(aside).catch(() => undefined);
    return true;
  }

  /** Acquire the cross-process lock with a bounded wait. Resolves to the release function. */
  private async acquireLock(): Promise<() => Promise<void>> {
    const lockPath = this.lockPath();
    const token = randomBytes(8).toString("hex");
    const payload = JSON.stringify({ pid: process.pid, host: hostname(), token, at: new Date().toISOString() });
    const deadline = Date.now() + this.lockWaitMs;
    let delay = LOCK_POLL_MIN_MS;
    for (;;) {
      const outcome = await this.tryCreateLock(lockPath, payload);
      if (outcome === "created") {
        const held = await readLockRecord(lockPath);
        if (held?.token === token) {
          return () => this.releaseLock(lockPath, token);
        }
        // Lost the lock immediately (a stale-lock racer reclaimed it); retry as contended.
      } else if (await this.reclaimStaleLock(lockPath)) {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`timed out after ${this.lockWaitMs}ms waiting for run log lock ${lockPath}`);
      }
      await sleep(delay);
      delay = Math.min(delay * 2, LOCK_POLL_MAX_MS);
    }
  }

  private async releaseLock(lockPath: string, token: string): Promise<void> {
    const held = await readLockRecord(lockPath);
    if (held?.token !== token) return; // not ours any more; leave it alone
    try {
      await unlink(lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  /** Append an event. Appends are serialized within this process and across processes. */
  append(type: string, data: Record<string, unknown> = {}): Promise<RunEvent> {
    const op = this.queue.then(() => this.appendNow(type, data));
    this.queue = op.catch(() => undefined);
    return op;
  }

  private async appendNow(type: string, data: Record<string, unknown>): Promise<RunEvent> {
    await mkdir(dirname(this.path), { recursive: true });
    const release = await this.acquireLock();
    let appendFailure: unknown;
    let event: RunEvent | undefined;
    try {
      event = await this.appendLocked(type, data);
    } catch (error) {
      appendFailure = error;
    }
    try {
      await release();
    } catch (releaseError) {
      if (appendFailure === undefined) throw releaseError;
    }
    if (appendFailure !== undefined) throw appendFailure;
    return event as RunEvent;
  }

  private async appendLocked(type: string, data: Record<string, unknown>): Promise<RunEvent> {
    await this.refresh();
    const safeData = JSON.parse(redact(JSON.stringify(data))) as Record<string, unknown>;
    const base = { seq: this.seq + 1, at: new Date().toISOString(), runId: this.runId, type, data: safeData, prevHash: this.tail };
    const event: RunEvent = { ...base, hash: hashEvent(base) };
    await appendFile(this.path, `${JSON.stringify(event)}\n`, "utf8");
    this.tail = event.hash;
    this.seq = event.seq;
    try {
      const info = await stat(this.path);
      this.knownSize = info.size;
      this.knownMtimeMs = info.mtimeMs;
    } catch {
      // Unknown size: force a full re-verify on the next append.
      this.knownSize = -1;
      this.knownMtimeMs = -1;
    }
    return event;
  }
}

export interface RunLogVerification { valid: boolean; events: number; errors: string[] }

/** Verify hash-chain integrity of a run log. Does not prove completeness, only integrity of what was written. */
export async function verifyRunLog(path: string): Promise<RunLogVerification> {
  let raw = "";
  try {
    raw = await readFile(path, "utf8");
  } catch {
    return { valid: false, events: 0, errors: ["run log unreadable or missing"] };
  }
  return verifyRunLogRaw(raw);
}

function verifyRunLogRaw(raw: string): RunLogVerification {
  const errors: string[] = [];
  let prev = GENESIS;
  let seq = 0;
  let count = 0;
  for (const [index, line] of raw.split("\n").entries()) {
    if (!line.trim()) continue;
    count += 1;
    let event: RunEvent;
    try {
      event = JSON.parse(line) as RunEvent;
    } catch {
      errors.push(`line ${index + 1}: unparseable JSON`);
      continue;
    }
    if (event.seq !== seq + 1) errors.push(`line ${index + 1}: seq ${event.seq}, expected ${seq + 1}`);
    if (event.prevHash !== prev) errors.push(`line ${index + 1}: prevHash mismatch`);
    const { hash, ...base } = event;
    if (hashEvent(base) !== hash) errors.push(`line ${index + 1}: hash mismatch`);
    prev = event.hash;
    seq = event.seq;
  }
  return { valid: errors.length === 0, events: count, errors };
}

export async function readRunLog(path: string): Promise<RunEvent[]> {
  const raw = await readFile(path, "utf8");
  return raw.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as RunEvent);
}
