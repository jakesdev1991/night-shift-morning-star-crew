import { readFile, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";

export interface MemoryRecord { id: string; text: string; vector: number[]; metadata: Record<string, string> }
interface StoreFile { version: 1; model: string; dimensions: number; records: MemoryRecord[] }
function validVector(vector: number[], dimensions?: number): boolean {
  return Array.isArray(vector) && vector.length > 0 && vector.length <= 16384 && (dimensions === undefined || vector.length === dimensions) &&
    vector.every((n) => typeof n === "number" && Number.isFinite(n)) && vector.some((n) => n !== 0);
}
function cosine(a: number[], b: number[]): number {
  // Scale first to avoid overflow for otherwise valid finite vectors.
  const scaleA = Math.max(...a.map(Math.abs)), scaleB = Math.max(...b.map(Math.abs));
  let dot = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] / scaleA, y = b[i] / scaleB;
    dot += x * y; aa += x * x; bb += y * y;
  }
  return dot / Math.sqrt(aa * bb);
}

/** Small single-writer local vector store. Not a multi-process database or an authenticity boundary. */
export class LocalVectorStore {
  private readonly path: string;
  private data: StoreFile;
  private constructor(path: string, data: StoreFile) { this.path = path; this.data = data; }
  static async open(path: string, model: string, dimensions: number): Promise<LocalVectorStore> {
    if (!model.trim() || !Number.isSafeInteger(dimensions) || dimensions < 1 || dimensions > 16384) throw new Error("invalid model or dimensions");
    let data: StoreFile;
    try { data = JSON.parse(await readFile(path, "utf8")) as StoreFile; }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("invalid vector store");
      data = { version: 1, model, dimensions, records: [] };
    }
    if (data.version !== 1 || data.model !== model || data.dimensions !== dimensions || !Array.isArray(data.records) ||
        data.records.some((r) => !r || typeof r.id !== "string" || !r.id || typeof r.text !== "string" ||
          !r.metadata || typeof r.metadata !== "object" || Array.isArray(r.metadata) || Object.values(r.metadata).some((v) => typeof v !== "string") || !validVector(r.vector, dimensions)) ||
        new Set(data.records.map((r) => r.id)).size !== data.records.length) {
      throw new Error("vector store has incompatible or invalid data");
    }
    return new LocalVectorStore(path, data);
  }
  private validateRecord(record: MemoryRecord): void {
    if (!record.id.trim() || typeof record.text !== "string" || !record.metadata || typeof record.metadata !== "object" || Array.isArray(record.metadata) ||
        Object.values(record.metadata).some((v) => typeof v !== "string") || !validVector(record.vector, this.data.dimensions)) throw new Error("invalid memory record");
  }
  private async persist(records: MemoryRecord[]): Promise<void> {
    const next: StoreFile = { ...this.data, records: structuredClone(records) };
    const temp = `${this.path}.${randomUUID()}.tmp`;
    try { await writeFile(temp, JSON.stringify(next), { mode: 0o600, flag: "wx" }); await rename(temp, this.path); }
    catch (error) { const { unlink } = await import("node:fs/promises"); await unlink(temp).catch(() => {}); throw error; }
    this.data = next;
  }
  async upsert(record: MemoryRecord): Promise<void> {
    this.validateRecord(record);
    await this.persist([...this.data.records.filter((r) => r.id !== record.id), record]);
  }
  /** Snapshot used for incremental indexing. Do not mutate returned records. */
  list(): MemoryRecord[] { return structuredClone(this.data.records); }
  /** Replace an index namespace atomically; other memories remain untouched. Single writer only. */
  async replaceNamespace(namespace: string, records: MemoryRecord[]): Promise<void> {
    if (!namespace.trim() || records.some((r) => r.metadata?.namespace !== namespace)) throw new Error("invalid namespace");
    records.forEach((r) => this.validateRecord(r));
    const retained = this.data.records.filter((r) => r.metadata.namespace !== namespace);
    const ids = [...retained, ...records].map((r) => r.id);
    if (new Set(ids).size !== ids.length) throw new Error("duplicate memory id");
    await this.persist([...retained, ...records]);
  }
  search(vector: number[], limit = 5): Array<{ record: MemoryRecord; similarity: number }> {
    if (!validVector(vector, this.data.dimensions) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("invalid vector or limit");
    return this.data.records.map((record) => ({ record: structuredClone(record), similarity: cosine(vector, record.vector) }))
      .sort((a, b) => b.similarity - a.similarity || a.record.id.localeCompare(b.record.id)).slice(0, limit);
  }
}
