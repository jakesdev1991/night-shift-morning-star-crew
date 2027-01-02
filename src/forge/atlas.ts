/**
 * Morningstar CIE — Repository Atlas.
 *
 * Walks the working tree safely (no symlink traversal, no secret files, no
 * binaries, bounded size/count), classifies files and derives modules,
 * manifests, entry points and test locations.
 */
import { lstat, readdir, readFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { detectLanguage, sha256 } from "./languages.ts";

export type FileKind = "source" | "test" | "config" | "doc" | "manifest" | "other";

export interface AtlasFile {
  path: string;
  language: string | null;
  kind: FileKind;
  sha256: string;
  bytes: number;
  lines: number;
}

export interface AtlasModule {
  name: string;
  files: number;
  languages: string[];
  entryFiles: string[];
}

export interface RepositoryAtlas {
  root: string;
  commit: string;
  files: AtlasFile[];
  languages: Record<string, number>;
  kinds: Record<FileKind, number>;
  modules: AtlasModule[];
  manifests: string[];
  entryPoints: string[];
  testFiles: string[];
  docs: string[];
  skipped: Record<string, number>;
}

export interface CollectedFile extends AtlasFile {
  content: string;
}

export interface CollectResult {
  files: CollectedFile[];
  skipped: Record<string, number>;
}

const SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "coverage", "runs", "vendor", ".next", ".nuxt",
  "target", ".venv", "venv", "__pycache__", ".forge", ".nightshift", ".hermes", ".cache", ".idea", ".vscode",
  "out", ".turbo", ".pytest_cache", ".ruff_cache", ".mypy_cache",
]);
const SECRET_FILE = /(^|\/)(\.env(\.[^/]*)?|[^/]*\.(pem|key|p12|pfx|keystore)|id_rsa[^/]*|credentials[^/]*)$/i;
const SECRET_DIR = /(^|\/)(\.ssh|\.gnupg|secrets?)(\/|$)/i;
const MANIFEST_NAMES = new Set([
  "package.json", "tsconfig.json", "pyproject.toml", "requirements.txt", "cargo.toml", "go.mod",
  "pom.xml", "build.gradle", "build.gradle.kts", "makefile", "cmakelists.txt", "deno.json",
  "composer.json", "gemfile", "nuget.config",
]);
const ENTRY_NAMES = new Set([
  "src/index.ts", "src/cli.ts", "src/main.ts", "main.py", "app.py", "src/main.rs", "src/lib.rs",
  "main.go", "program.cs", "main.java",
]);
const MAX_FILES_DEFAULT = 4000;
const MAX_BYTES_DEFAULT = 400_000;

export function isTestFile(path: string): boolean {
  return /(^|\/)(tests?|__tests__|spec)\//i.test(path)
    || /\.(test|spec)\.[a-z0-9]+$/i.test(path)
    || /(^|\/)test_[^/]+\.py$/i.test(path)
    || /_test\.(go|rs|py|c|cc|cpp)$/i.test(path);
}

function classify(path: string, language: string | null): FileKind {
  const base = (path.split("/").pop() ?? "").toLowerCase();
  if (MANIFEST_NAMES.has(base) || base.endsWith(".csproj") || base.endsWith(".sln")) return "manifest";
  if (isTestFile(path)) return "test";
  if (language === "json" || language === "yaml" || language === "toml") return "config";
  if (language === "markdown") return "doc";
  if (language) return "source";
  if (/^readme(\.|$)|^license(\.|$)|^changelog(\.|$)/i.test(base)) return "doc";
  return "other";
}

interface WalkState {
  files: CollectedFile[];
  skipped: Record<string, number>;
  maxFiles: number;
  maxBytes: number;
}

async function walk(root: string, relDir: string, state: WalkState): Promise<void> {
  const absDir = relDir ? join(root, relDir) : root;
  let entries;
  try {
    entries = await readdir(absDir, { withFileTypes: true });
  } catch {
    state.skipped.unreadableDirectory = (state.skipped.unreadableDirectory ?? 0) + 1;
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    // A linked worktree has a `.git` file at its root; it is git metadata, not source.
    if (entry.isFile() && entry.name === ".git") continue;
    if (entry.isSymbolicLink()) {
      state.skipped.symlink = (state.skipped.symlink ?? 0) + 1;
      continue;
    }
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || SECRET_DIR.test(rel)) {
        state.skipped.skippedDirectory = (state.skipped.skippedDirectory ?? 0) + 1;
        continue;
      }
      await walk(root, rel, state);
      continue;
    }
    if (!entry.isFile()) continue;
    if (SECRET_FILE.test(rel)) {
      state.skipped.secret = (state.skipped.secret ?? 0) + 1;
      continue;
    }
    if (state.files.length >= state.maxFiles) {
      state.skipped.fileLimit = (state.skipped.fileLimit ?? 0) + 1;
      continue;
    }
    const abs = join(root, rel);
    const info = await lstat(abs);
    if (!Number.isFinite(info.size) || info.size > state.maxBytes) {
      state.skipped.tooLarge = (state.skipped.tooLarge ?? 0) + 1;
      continue;
    }
    const buffer = await readFile(abs);
    const binary = buffer.includes(0);
    if (binary) {
      state.skipped.binary = (state.skipped.binary ?? 0) + 1;
      continue;
    }
    const content = buffer.toString("utf8");
    const lines = content.split("\n").length;
    const language = detectLanguage(rel);
    const kind = classify(rel, language);
    state.files.push({
      path: rel,
      language,
      kind,
      sha256: sha256(content),
      bytes: buffer.length,
      lines,
      content,
    });
  }
}

/** Collect indexable files under `root`. Never follows symlinks or reads secret files. */
export async function collectRepositoryFiles(
  root: string,
  options: { maxFiles?: number; maxBytesPerFile?: number } = {},
): Promise<CollectResult> {
  const state: WalkState = {
    files: [],
    skipped: {},
    maxFiles: options.maxFiles ?? MAX_FILES_DEFAULT,
    maxBytes: options.maxBytesPerFile ?? MAX_BYTES_DEFAULT,
  };
  await walk(root, "", state);
  state.files.sort((a, b) => a.path.localeCompare(b.path));
  return { files: state.files, skipped: state.skipped };
}

function moduleNameOf(path: string): string {
  const parts = path.split("/");
  if (parts.length <= 2) return parts.length === 2 ? parts[0] : ".";
  return `${parts[0]}/${parts[1]}`;
}

/** Build the atlas (modules, manifests, entry points, tests, docs) from collected files. */
export function buildAtlas(root: string, commit: string, collected: CollectResult): RepositoryAtlas {
  const files: AtlasFile[] = collected.files.map(({ content: _content, ...meta }) => meta);
  const languages: Record<string, number> = {};
  const kinds: Record<FileKind, number> = { source: 0, test: 0, config: 0, doc: 0, manifest: 0, other: 0 };
  const modules = new Map<string, { files: number; languages: Set<string>; entryFiles: string[] }>();
  const manifests: string[] = [];
  const entryPoints: string[] = [];
  const testFiles: string[] = [];
  const docs: string[] = [];
  for (const file of files) {
    const lang = file.language ?? "other";
    languages[lang] = (languages[lang] ?? 0) + 1;
    kinds[file.kind] += 1;
    const modName = moduleNameOf(file.path);
    const mod = modules.get(modName) ?? { files: 0, languages: new Set<string>(), entryFiles: [] };
    mod.files += 1;
    mod.languages.add(lang);
    if (ENTRY_NAMES.has(file.path) || /(^|\/)cmd\/[^/]+\/main\.go$/.test(file.path)) {
      entryPoints.push(file.path);
      mod.entryFiles.push(file.path);
    }
    modules.set(modName, mod);
    if (file.kind === "manifest") manifests.push(file.path);
    if (file.kind === "test") testFiles.push(file.path);
    if (file.kind === "doc") docs.push(file.path);
  }
  // package.json main/bin fields name entry points the name list cannot know.
  for (const file of collected.files) {
    if (!file.path.endsWith("package.json") && file.path !== "package.json") continue;
    try {
      const parsed = JSON.parse(file.content) as { main?: unknown; bin?: unknown };
      const candidates: string[] = [];
      if (typeof parsed.main === "string") candidates.push(parsed.main);
      if (typeof parsed.bin === "string") candidates.push(parsed.bin);
      else if (parsed.bin && typeof parsed.bin === "object") candidates.push(...Object.values(parsed.bin as Record<string, unknown>).filter((v): v is string => typeof v === "string"));
      for (const candidate of candidates) {
        const normalized = posix.normalize(candidate.replace(/^\.\//, ""));
        if (!normalized.startsWith("..") && files.some((f) => f.path === normalized) && !entryPoints.includes(normalized)) {
          entryPoints.push(normalized);
        }
      }
    } catch {
      // Malformed manifest: still a manifest file, just no parsed entry points.
    }
  }
  return {
    root,
    commit,
    files,
    languages,
    kinds,
    modules: [...modules.entries()]
      .map(([name, mod]) => ({ name, files: mod.files, languages: [...mod.languages].sort((a, b) => a.localeCompare(b)), entryFiles: mod.entryFiles.sort((a, b) => a.localeCompare(b)) }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    manifests: manifests.sort((a, b) => a.localeCompare(b)),
    entryPoints: [...new Set(entryPoints)].sort((a, b) => a.localeCompare(b)),
    testFiles: testFiles.sort((a, b) => a.localeCompare(b)),
    docs: docs.sort((a, b) => a.localeCompare(b)),
    skipped: collected.skipped,
  };
}
