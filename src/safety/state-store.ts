import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Shared durable state for the safety broker.
 *
 * Budget and rate-limiter state live on disk so a restart cannot reset
 * spending, RPM, or reservations. Every mutation is written synchronously
 * (temp file + rename) before the call returns, so a crash after
 * `reserve()` cannot lose the reservation.
 *
 * Corrupt state fails closed: an unreadable or invalid file throws instead
 * of silently resetting to zero, which would hand the crew a fresh budget.
 */

export function loadJsonState<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  const raw = readFileSync(path, "utf8");
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new Error(`broker state is corrupt, refusing to reset budget: ${path}`);
  }
}

/** Cross-process exclusive lock (mkdir is atomic); stale locks expire. */
export function withStateLock<T>(path: string, fn: () => T): T {
  mkdirSync(dirname(path), { recursive: true });
  const lock = `${path}.lock`;
  const deadline = Date.now() + 10_000;
  for (;;) {
    try { mkdirSync(lock); break; }
    catch {
      if (Date.now() > deadline) { rmSync(lock, { recursive: true, force: true }); continue; }
      const until = Date.now() + 10; while (Date.now() < until) { /* spin */ }
    }
  }
  try { return fn(); } finally { rmSync(lock, { recursive: true, force: true }); }
}

export function saveJsonState(path: string, state: unknown): void {
  withStateLock(path, () => {
    const tmp = `${path}.tmp.${process.pid}`;
    writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
    renameSync(tmp, path);
  });
}

export function defaultStatePath(env: NodeJS.ProcessEnv = process.env): string {
  return env.NIGHT_SHIFT_STATE_FILE ?? "runs/broker-state.json";
}
