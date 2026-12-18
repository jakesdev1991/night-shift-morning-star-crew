import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface Checkpoint<T> {
  step: string;
  state: T;
  savedAt: string;
}

export interface ManifestEntry {
  sha256: string;
  savedAt: string;
}

export type CheckpointManifest = Record<string, ManifestEntry>;

const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

/**
 * Atomic JSON checkpoint store: write to a temp file, rename over the
 * target. A crash mid-write never corrupts the last good checkpoint,
 * which is what makes the pull-the-plug test pass.
 */
export class CheckpointStore<T> {
  private readonly path: string;
  private readonly manifestPath: string;

  constructor(path: string) {
    this.path = path;
    this.manifestPath = `${path}.manifest.json`;
  }

  async save(step: string, state: T): Promise<void> {
    await this.saveWithManifest(step, state);
  }

  async saveWithManifest(step: string, state: T): Promise<void> {
    const checkpoint: Checkpoint<T> = { step, state, savedAt: new Date().toISOString() };
    const payload = JSON.stringify(checkpoint, null, 2);
    await mkdir(dirname(this.path), { recursive: true });
    await this.atomicWrite(this.path, payload);
    const manifest = await this.readManifest();
    manifest[step] = { sha256: sha256(payload), savedAt: checkpoint.savedAt };
    await this.atomicWrite(this.manifestPath, JSON.stringify(manifest, null, 2));
  }

  private async atomicWrite(path: string, data: string): Promise<void> {
    const tmp = `${path}.tmp`;
    await writeFile(tmp, data, "utf8");
    await rename(tmp, path);
  }

  private async readManifest(): Promise<CheckpointManifest> {
    try {
      const parsed = JSON.parse(await readFile(this.manifestPath, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as CheckpointManifest;
    } catch {
      // A missing or unreadable manifest is rebuilt on the next save.
    }
    return {};
  }

  async verifyManifest(): Promise<{ ok: boolean; mismatches: string[]; missing: string[] }> {
    const mismatches: string[] = [];
    const missing: string[] = [];
    let manifest: CheckpointManifest;
    try {
      const parsed = JSON.parse(await readFile(this.manifestPath, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        mismatches.push("manifest");
        return { ok: false, mismatches, missing };
      }
      manifest = parsed as CheckpointManifest;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") missing.push("manifest");
      else mismatches.push("manifest");
      return { ok: false, mismatches, missing };
    }
    let raw: Buffer;
    try {
      raw = await readFile(this.path);
    } catch {
      missing.push("checkpoint");
      return { ok: false, mismatches, missing };
    }
    let checkpoint: Checkpoint<T>;
    try {
      checkpoint = JSON.parse(raw.toString("utf8")) as Checkpoint<T>;
    } catch {
      mismatches.push("checkpoint");
      return { ok: false, mismatches, missing };
    }
    const entry = manifest[checkpoint.step];
    if (!entry) {
      missing.push(checkpoint.step);
      return { ok: false, mismatches, missing };
    }
    if (sha256(raw) !== entry.sha256) mismatches.push(checkpoint.step);
    return { ok: mismatches.length === 0 && missing.length === 0, mismatches, missing };
  }

  async load(): Promise<Checkpoint<T> | null> {
    try {
      const raw = await readFile(this.path, "utf8");
      return JSON.parse(raw) as Checkpoint<T>;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }
}
