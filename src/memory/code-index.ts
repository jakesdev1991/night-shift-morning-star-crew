import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import type { HostedEmbeddings } from "./embeddings.ts";
import type { LocalVectorStore, MemoryRecord } from "./vector-store.ts";

const exec = promisify(execFile);
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const EXCLUDED = /(^|\/)(\.env[^/]*|[^/]*\.(?:pem|key|p12|pfx)|node_modules|\.git)(\/|$)/i;
export interface IndexSummary { commit: string; files: number; chunks: number; embedded: number; reused: number }

/**
 * Index an explicit, reviewed allowlist from a Git commit. Sends content to the
 * embedding service. A worktree or a file extension is not privacy approval.
 * The namespace is replaced only after all embeddings succeed; this is a
 * single-writer operation. Files are split into bounded line-based chunks,
 * not language-aware syntax trees.
 */
export async function indexCodebase(options: {
  repo: string; commit: string; namespace: string; paths: string[];
  store: LocalVectorStore; embeddings: Pick<HostedEmbeddings, "embed">; signal?: AbortSignal;
}): Promise<IndexSummary> {
  if (!options.namespace.trim() || !options.commit.trim() || !options.paths.length || options.paths.length > 1000 ||
      options.paths.some((p) => !p || p.startsWith("/") || p.split("/").includes("..") || p.includes("\\") || EXCLUDED.test(p))) {
    throw new Error("index requires an explicit safe file allowlist and namespace");
  }
  if (new Set(options.paths).size !== options.paths.length) throw new Error("duplicate index paths");
  options.signal?.throwIfAborted();
  const sha = (await exec("git", ["rev-parse", "--verify", "--end-of-options", `${options.commit}^{commit}`], { cwd: options.repo })).stdout.trim();
  if (!/^[a-f0-9]{40,64}$/.test(sha)) throw new Error("invalid commit");
  const tree = await exec("git", ["ls-tree", "-r", "-z", "--full-tree", sha], { cwd: options.repo, maxBuffer: 10_000_000 });
  const files = new Map<string, string>();
  for (const row of tree.stdout.split("\0")) {
    if (!row) continue;
    const match = /^(100644|100755) blob ([a-f0-9]{40,64})\t([\s\S]+)$/.exec(row);
    if (match) files.set(match[3], match[2]);
  }
  const old = new Map(options.store.list().filter((r) => r.metadata.namespace === options.namespace).map((r) => [r.id, r]));
  const records: MemoryRecord[] = [];
  let embedded = 0, reused = 0, indexedFiles = 0;
  for (const path of [...options.paths].sort((a, b) => a.localeCompare(b))) {
    options.signal?.throwIfAborted();
    const oid = files.get(path);
    // An allowlisted path absent from this commit represents a deletion; it
    // is omitted from the next index instead of retaining stale chunks.
    if (!oid) continue;
    const sizeText = (await exec("git", ["cat-file", "-s", oid], { cwd: options.repo })).stdout.trim();
    const size = Number(sizeText);
    if (!Number.isSafeInteger(size) || size > 256_000) throw new Error(`file too large to index: ${path}`);
    const content = (await exec("git", ["cat-file", "blob", oid], { cwd: options.repo, maxBuffer: 300_000 })).stdout;
    if (content.includes("\0") || content.includes("\uFFFD")) throw new Error(`non-text file cannot be indexed: ${path}`);
    indexedFiles++;
    const lines = content.split("\n");
    let start = 0;
    while (start < lines.length) {
      let end = start, text = "";
      while (end < lines.length) {
        const line = lines[end];
        if (line.length > 6000) throw new Error(`line too long to index: ${path}`);
        if (text.length && text.length + line.length + 1 > 6000) break;
        text += (text ? "\n" : "") + line;
        end++;
      }
      if (text.trim()) {
        const digest = hash(text);
        const id = `code:${hash(options.namespace)}:${hash(path)}:${start + 1}`;
        const previous = old.get(id);
        const vector = previous?.metadata.contentHash === digest ? (reused++, previous.vector) : (embedded++, await options.embeddings.embed(text, options.signal, "passage"));
        records.push({ id, text, vector, metadata: { namespace: options.namespace, kind: "code", path, commit: sha, lineStart: String(start + 1), lineEnd: String(end), contentHash: digest } });
      }
      start = end;
    }
  }
  options.signal?.throwIfAborted();
  await options.store.replaceNamespace(options.namespace, records);
  return { commit: sha, files: indexedFiles, chunks: records.length, embedded, reused };
}
