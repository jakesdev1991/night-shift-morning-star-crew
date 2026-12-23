import { createHash } from "node:crypto";
import { mkdir, appendFile, readFile } from "node:fs/promises";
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

function hashEvent(base: Omit<RunEvent, "hash">): string {
  return createHash("sha256").update(JSON.stringify(base)).digest("hex");
}

/** Append-only, hash-chained JSONL run log. Each line commits to the previous line's hash. */
export class RunLog {
  private tail: string = GENESIS;
  private seq = 0;
  private loaded = false;
  private queue: Promise<unknown> = Promise.resolve();

  private readonly path: string;
  readonly runId: string;

  constructor(path: string, runId: string) {
    this.path = path;
    this.runId = runId;
  }

  /**
   * Open (or create) the log. An existing log is fully re-verified before
   * any append is allowed: a corrupted or truncated history is a hard error,
   * never a silent continuation.
   */
  private async load(): Promise<void> {
    if (this.loaded) return;
    let raw: string | null = null;
    try {
      raw = await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (raw !== null && raw.trim()) {
      const errors: string[] = [];
      let prev = GENESIS;
      let seq = 0;
      let lastHash = GENESIS;
      let lastSeq = 0;
      for (const [index, line] of raw.split("\n").entries()) {
        if (!line.trim()) continue;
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
        lastHash = event.hash;
        lastSeq = event.seq;
      }
      if (errors.length > 0) {
        throw new Error(`run log failed integrity check; refusing to append: ${errors.join("; ")}`);
      }
      this.tail = lastHash;
      this.seq = lastSeq;
    }
    this.loaded = true;
  }

  /** Append an event. Appends are serialized within this process. */
  append(type: string, data: Record<string, unknown> = {}): Promise<RunEvent> {
    const op = this.queue.then(() => this.appendNow(type, data));
    this.queue = op.catch(() => undefined);
    return op;
  }

  private async appendNow(type: string, data: Record<string, unknown>): Promise<RunEvent> {
    await this.load();
    await mkdir(dirname(this.path), { recursive: true });
    const safeData = JSON.parse(redact(JSON.stringify(data))) as Record<string, unknown>;
    const base = { seq: this.seq + 1, at: new Date().toISOString(), runId: this.runId, type, data: safeData, prevHash: this.tail };
    const event: RunEvent = { ...base, hash: hashEvent(base) };
    await appendFile(this.path, `${JSON.stringify(event)}\n`, "utf8");
    this.tail = event.hash;
    this.seq = event.seq;
    return event;
  }
}

export interface RunLogVerification { valid: boolean; events: number; errors: string[] }

/** Verify hash-chain integrity of a run log. Does not prove completeness, only integrity of what was written. */
export async function verifyRunLog(path: string): Promise<RunLogVerification> {
  const errors: string[] = [];
  let prev = GENESIS;
  let seq = 0;
  let count = 0;
  let raw = "";
  try {
    raw = await readFile(path, "utf8");
  } catch {
    return { valid: false, events: 0, errors: ["run log unreadable or missing"] };
  }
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
