import { readdir, stat } from "node:fs/promises";
import { join, relative } from "node:path";

export interface RepositoryMap {
  root: string;
  files: string[];
  byDirectory: Record<string, number>;
  totalBytes: number;
}

const SKIP = new Set(["node_modules", ".git", "dist", "coverage", ".next", "runs"]);
const SOURCE_EXT = /\.(ts|tsx|mts|cts|js|mjs|cjs|json|md|yml|yaml|sh)$/;

/** Walk the repository and build a bounded structural map (no file contents). */
export async function buildRepositoryMap(root: string, maxFiles = 5000): Promise<RepositoryMap> {
  const files: string[] = [];
  const byDirectory: Record<string, number> = {};
  let totalBytes = 0;

  async function walk(dir: string): Promise<void> {
    if (files.length >= maxFiles) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.length >= maxFiles) return;
      if (entry.name.startsWith(".") && entry.name !== ".github") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP.has(entry.name)) continue;
        await walk(full);
      } else if (entry.isFile() && SOURCE_EXT.test(entry.name)) {
        try {
          const info = await stat(full);
          totalBytes += info.size;
        } catch {
          continue;
        }
        const rel = relative(root, full).replaceAll("\\", "/");
        files.push(rel);
        const dirName = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : ".";
        byDirectory[dirName] = (byDirectory[dirName] ?? 0) + 1;
      }
    }
  }

  await walk(root);
  files.sort((a, b) => a.localeCompare(b));
  return { root, files, byDirectory, totalBytes };
}
