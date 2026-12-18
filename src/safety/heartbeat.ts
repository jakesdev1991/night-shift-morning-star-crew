import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface HeartbeatData {
  ts: string;
  pid: number;
}

export interface HeartbeatOptions {
  intervalMs?: number;
  staleMs?: number;
}

/**
 * File-backed liveness heartbeat. The caller drives `beat()` (no background
 * timer inside the class), so tests and shutdown paths never leave dangling
 * handles. Writes go through a temp file + rename so a crash mid-write never
 * leaves a half-written heartbeat.
 */
export class Heartbeat {
  readonly filePath: string;
  readonly intervalMs: number;
  readonly staleMs: number;

  constructor(filePath: string, opts: HeartbeatOptions = {}) {
    this.filePath = filePath;
    this.intervalMs = opts.intervalMs ?? 30_000;
    this.staleMs = opts.staleMs ?? 120_000;
  }

  beat(): void {
    const heartbeat: HeartbeatData = { ts: new Date().toISOString(), pid: process.pid };
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(heartbeat, null, 2), "utf8");
    renameSync(tmp, this.filePath);
  }

  static async read(filePath: string): Promise<HeartbeatData | null> {
    try {
      const raw = await readFile(filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<HeartbeatData> | null;
      if (
        !parsed ||
        typeof parsed.ts !== "string" ||
        typeof parsed.pid !== "number"
      ) {
        return null;
      }
      return { ts: parsed.ts, pid: parsed.pid };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  static ageMs(hb: HeartbeatData): number {
    const ts = Date.parse(hb.ts);
    if (!Number.isFinite(ts)) return Number.POSITIVE_INFINITY;
    return Math.max(0, Date.now() - ts);
  }
}
