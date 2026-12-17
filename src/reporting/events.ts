import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

const SECRET_PATTERNS: RegExp[] = [
  /nvapi-[A-Za-z0-9_-]+/g,
  /sk-[A-Za-z0-9_-]{16,}/g,
  /ghp_[A-Za-z0-9]+/g,
  /Bearer\s+[A-Za-z0-9._-]+/g,
];

export function redact(text: string): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, "[REDACTED]");
  return out;
}

/** Append-only timestamped event log; the morning report is built from it. */
export class EventLog {
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  async log(event: string, detail = ""): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const line = `${new Date().toISOString()} ${event}${detail ? ` ${redact(detail)}` : ""}\n`;
    await appendFile(this.path, line, "utf8");
  }
}
