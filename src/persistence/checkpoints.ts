import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface Checkpoint<T> {
  step: string;
  state: T;
  savedAt: string;
}

/**
 * Atomic JSON checkpoint store: write to a temp file, rename over the
 * target. A crash mid-write never corrupts the last good checkpoint,
 * which is what makes the pull-the-plug test pass.
 */
export class CheckpointStore<T> {
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  async save(step: string, state: T): Promise<void> {
    const checkpoint: Checkpoint<T> = { step, state, savedAt: new Date().toISOString() };
    await mkdir(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    await writeFile(tmp, JSON.stringify(checkpoint, null, 2), "utf8");
    await rename(tmp, this.path);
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
