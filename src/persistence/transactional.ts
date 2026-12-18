import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { Checkpoint } from "./checkpoints.ts";

export interface TransactionalCheckpoint<T> extends Checkpoint<T> {
  seq: number;
}

export interface CommitPointer {
  seq: number;
  file: string;
  sha256: string;
  step: string;
  savedAt: string;
}

export interface TransactionalVerification {
  ok: boolean;
  source: "commit" | "scan" | "none";
  step: string | null;
  detail: string;
}

interface Resolved<T> {
  checkpoint: TransactionalCheckpoint<T>;
  source: "commit" | "scan";
  detail: string;
}

interface VersionedFile {
  name: string;
  seq: number;
}

const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

const VERSIONED_FILE = /^(\d+)-.+\.json$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const sanitizeStep = (step: string): string => {
  const cleaned = step.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 64) : "step";
};

const payloadHash = (parts: { seq: number; step: string; state: unknown; savedAt: string }): string =>
  sha256(JSON.stringify(parts));

const parseCheckpoint = <T>(raw: Buffer): TransactionalCheckpoint<T> | null => {
  try {
    const parsed = JSON.parse(raw.toString("utf8")) as unknown;
    if (!isRecord(parsed)) return null;
    const { seq, step, state, savedAt, selfHash } = parsed;
    if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 1) return null;
    if (typeof step !== "string" || typeof savedAt !== "string") return null;
    if (typeof selfHash !== "string" || !/^[a-f0-9]{64}$/.test(selfHash)) return null;
    if (payloadHash({ seq, step, state, savedAt }) !== selfHash) return null;
    return { seq, step, state: state as T, savedAt };
  } catch {
    return null;
  }
};

const atomicWrite = async (path: string, data: string): Promise<void> => {
  const tmp = `${path}.tmp`;
  await writeFile(tmp, data, "utf8");
  await rename(tmp, path);
};

/**
 * Transactional checkpoint store: every checkpoint is written to a
 * versioned file, then a single COMMIT pointer is atomically replaced.
 * The COMMIT file is the source of truth, so a crash between the two
 * writes leaves an orphan versioned file that is ignored. If COMMIT is
 * missing or damaged, the store falls back to the highest-seq versioned
 * file whose embedded selfHash still matches its payload.
 */
export class TransactionalCheckpointStore<T> {
  private readonly dir: string;
  private readonly checkpointDir: string;
  private readonly commitPath: string;

  constructor(dir: string) {
    this.dir = dir;
    this.checkpointDir = join(dir, "checkpoints");
    this.commitPath = join(dir, "COMMIT");
  }

  async save(step: string, state: T): Promise<void> {
    const seq = await this.nextSeq();
    const savedAt = new Date().toISOString();
    const selfHash = payloadHash({ seq, step, state, savedAt });
    const payload = JSON.stringify({ seq, step, state, savedAt, selfHash }, null, 2);
    const file = `${seq}-${sanitizeStep(step)}-${sha256(payload).slice(0, 8)}.json`;

    await mkdir(this.checkpointDir, { recursive: true });
    await atomicWrite(join(this.checkpointDir, file), payload);

    const commit: CommitPointer = { seq, file, sha256: sha256(payload), step, savedAt };
    await atomicWrite(this.commitPath, JSON.stringify(commit, null, 2));
  }

  async load(): Promise<{ checkpoint: TransactionalCheckpoint<T>; verified: true } | null> {
    try {
      const resolved = await this.resolve();
      return resolved ? { checkpoint: resolved.checkpoint, verified: true } : null;
    } catch {
      return null;
    }
  }

  async verify(): Promise<TransactionalVerification> {
    try {
      const resolved = await this.resolve();
      if (resolved) {
        return {
          ok: true,
          source: resolved.source,
          step: resolved.checkpoint.step,
          detail: resolved.detail,
        };
      }
      const files = await this.versionedFiles();
      return {
        ok: false,
        source: "none",
        step: null,
        detail:
          files.length === 0
            ? "no checkpoint files found"
            : `${files.length} checkpoint file(s) present but none verified`,
      };
    } catch (err) {
      return {
        ok: false,
        source: "none",
        step: null,
        detail: `verification failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  private async resolve(): Promise<Resolved<T> | null> {
    let commitProblem = "commit missing or corrupt";
    const commit = await this.readCommit();
    if (commit) {
      const raw = await this.readFileOrNull(join(this.checkpointDir, commit.file));
      if (!raw) commitProblem = "commit target missing";
      else if (sha256(raw) !== commit.sha256) commitProblem = "commit hash mismatch";
      else {
        const checkpoint = parseCheckpoint<T>(raw);
        if (checkpoint && checkpoint.seq === commit.seq) {
          return { checkpoint, source: "commit", detail: "commit pointer verified" };
        }
        commitProblem = "commit target invalid";
      }
    }

    for (const candidate of await this.versionedFiles()) {
      const raw = await this.readFileOrNull(join(this.checkpointDir, candidate.name));
      if (!raw) continue;
      const checkpoint = parseCheckpoint<T>(raw);
      if (checkpoint && checkpoint.seq === candidate.seq) {
        return {
          checkpoint,
          source: "scan",
          detail: `${commitProblem}; recovered seq ${candidate.seq} from ${candidate.name}`,
        };
      }
    }
    return null;
  }

  private async nextSeq(): Promise<number> {
    const commit = await this.readCommit();
    if (commit) return commit.seq + 1;
    const files = await this.versionedFiles();
    return files.length > 0 ? files[0].seq + 1 : 1;
  }

  private async readCommit(): Promise<CommitPointer | null> {
    try {
      const parsed = JSON.parse(await readFile(this.commitPath, "utf8")) as unknown;
      if (!isRecord(parsed)) return null;
      const { seq, file, sha256: hash, step, savedAt } = parsed;
      if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 1) return null;
      if (typeof file !== "string" || file.length === 0 || basename(file) !== file) return null;
      if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) return null;
      if (typeof step !== "string" || typeof savedAt !== "string") return null;
      return { seq, file, sha256: hash, step, savedAt };
    } catch {
      return null;
    }
  }

  private async versionedFiles(): Promise<VersionedFile[]> {
    try {
      const names = await readdir(this.checkpointDir);
      return names
        .map((name) => {
          const match = VERSIONED_FILE.exec(name);
          return match ? { name, seq: Number(match[1]) } : null;
        })
        .filter((entry): entry is VersionedFile => entry !== null)
        .sort((a, b) => b.seq - a.seq || b.name.localeCompare(a.name));
    } catch {
      return [];
    }
  }

  private async readFileOrNull(path: string): Promise<Buffer | null> {
    try {
      return await readFile(path);
    } catch {
      return null;
    }
  }
}
