import { readFile } from "node:fs/promises";
import { Heartbeat } from "./heartbeat.ts";

export type StaleReason =
  | "missing_heartbeat"
  | "stale_heartbeat"
  | "stale_checkpoint";

export interface WatchdogResult {
  stale: boolean;
  reason: StaleReason | null;
  heartbeatAgeMs: number | null;
  checkpointAgeMs: number | null;
  action: "proceed" | "fail_closed";
}

export interface LivenessOptions {
  heartbeatPath: string;
  checkpointPath?: string;
  heartbeatStaleMs?: number;
  checkpointStaleMs?: number;
  now?: number;
}

function failClosed(
  reason: StaleReason,
  heartbeatAgeMs: number | null,
  checkpointAgeMs: number | null,
): WatchdogResult {
  return {
    stale: true,
    reason,
    heartbeatAgeMs,
    checkpointAgeMs,
    action: "fail_closed",
  };
}

/**
 * Stale watchdog: missing or too-old heartbeat, or a checkpoint older than
 * its threshold, forces a fail-closed decision. Never throws; unreadable or
 * malformed liveness files are treated as stale.
 */
export async function checkLiveness(opts: LivenessOptions): Promise<WatchdogResult> {
  const now = opts.now ?? Date.now();
  const heartbeatStaleMs = opts.heartbeatStaleMs ?? 120_000;
  const checkpointStaleMs = opts.checkpointStaleMs ?? 600_000;

  let heartbeatAgeMs: number | null = null;
  try {
    const hb = await Heartbeat.read(opts.heartbeatPath);
    if (!hb) return failClosed("missing_heartbeat", null, null);
    const ts = Date.parse(hb.ts);
    if (!Number.isFinite(ts)) return failClosed("stale_heartbeat", null, null);
    heartbeatAgeMs = Math.max(0, now - ts);
    if (heartbeatAgeMs > heartbeatStaleMs) {
      return failClosed("stale_heartbeat", heartbeatAgeMs, null);
    }
  } catch {
    return failClosed("missing_heartbeat", null, null);
  }

  let checkpointAgeMs: number | null = null;
  if (opts.checkpointPath) {
    try {
      const raw = await readFile(opts.checkpointPath, "utf8");
      const parsed = JSON.parse(raw) as { savedAt?: unknown } | null;
      if (!parsed || typeof parsed.savedAt !== "string") {
        return failClosed("stale_checkpoint", heartbeatAgeMs, null);
      }
      const savedAt = Date.parse(parsed.savedAt);
      if (!Number.isFinite(savedAt)) {
        return failClosed("stale_checkpoint", heartbeatAgeMs, null);
      }
      checkpointAgeMs = Math.max(0, now - savedAt);
      if (checkpointAgeMs > checkpointStaleMs) {
        return failClosed("stale_checkpoint", heartbeatAgeMs, checkpointAgeMs);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        // No checkpoint yet is not staleness; the heartbeat still gates.
      } else {
        return failClosed("stale_checkpoint", heartbeatAgeMs, null);
      }
    }
  }

  return {
    stale: false,
    reason: null,
    heartbeatAgeMs,
    checkpointAgeMs,
    action: "proceed",
  };
}
