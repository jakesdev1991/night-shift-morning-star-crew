/**
 * Morningstar CIE — Context Composer.
 *
 * Assembles a task-specific context package from verified source: explicit
 * goal files, matched symbols, hybrid retrieval hits, dependency relations
 * and unknowns. Every slice is re-hashed against the working tree; stale or
 * unverifiable evidence is reported as an unknown, never pasted as fact.
 */
import { hybridRetrieve } from "./retrieve.ts";
import { readVerifiedSource, verifyIndexedSlice, type EvidenceItem, type EvidenceStatus } from "./evidence.ts";
import type { CodebaseStore } from "./store.ts";

export interface ContextSlice {
  file: string;
  startLine: number;
  endLine: number;
  contentHash: string;
  status: EvidenceStatus;
  reason: string;
}

export interface ContextPackage {
  task: string;
  generation: number | null;
  commit: string | null;
  text: string;
  slices: ContextSlice[];
  evidence: EvidenceItem[];
  unknowns: string[];
  truncated: boolean;
  totalChars: number;
  methods: string[];
  /** Honest retrieval availability: methods that contributed vs. skipped/failed paths. */
  retrieval: { methods: string[]; failures: string[]; embedModel: string | null };
}

export interface ComposeOptions {
  root: string;
  task: string;
  store?: CodebaseStore;
  maxChars?: number;
  embedQuery?: (query: string, signal?: AbortSignal) => Promise<number[]>;
  /** Identity of the embedding model behind embedQuery and stored vectors. */
  embedModel?: string;
  rerank?: (query: string, documents: Array<{ text: string; file: string }>) => Promise<number[]>;
  signal?: AbortSignal;
}

const PATH_RE = /[\w@][\w./-]*\.(?:ts|tsx|mts|cts|js|jsx|mjs|py|rs|go|c|h|cc|cpp|hpp|java|cs|md|json|ya?ml|toml)\b/g;
const TOKEN_RE = /\b[A-Za-z_][A-Za-z0-9_]{2,}\b/g;

export function goalFiles(task: string): string[] {
  return [...new Set(task.match(PATH_RE) ?? [])].slice(0, 8);
}

export function goalTokens(task: string): string[] {
  const withoutPaths = task.replace(PATH_RE, " ");
  const seen: string[] = [];
  for (const match of withoutPaths.matchAll(TOKEN_RE)) {
    const token = match[0];
    const structured = /[a-z][A-Z]/.test(token) || /^[A-Z][a-z]+[A-Z]/.test(token) || token.includes("_");
    if (structured && token.length >= 4 && !seen.includes(token)) seen.push(token);
  }
  return seen.slice(0, 16);
}

/** Compose a verified, bounded context package for a task. */
export async function composeContext(options: ComposeOptions): Promise<ContextPackage> {
  const maxChars = options.maxChars ?? 16_000;
  const store = options.store;
  const current = store?.current() ?? null;
  const slices: ContextSlice[] = [];
  const evidence: EvidenceItem[] = [];
  const unknowns: string[] = [];
  const methods: string[] = [];
  const parts: string[] = [];
  let total = 0;
  let truncated = false;
  let retrievalInfo: ContextPackage["retrieval"] = { methods: [], failures: [], embedModel: null };
  const covered = new Set<string>();
  const files = goalFiles(options.task);
  const tokens = goalTokens(options.task);

  const header = (file: string, startLine: number, endLine: number, hash: string, status: EvidenceStatus, reason: string) =>
    `// source: ${file}:${startLine}-${endLine} sha256:${hash || "n/a"} generation:${current?.generation ?? "none"} commit:${current?.commit ?? "none"} status:${status} (${reason})`;

  const addSlice = (file: string, startLine: number, endLine: number, text: string, contentHash: string, status: EvidenceStatus, reason: string): boolean => {
    const block = `${header(file, startLine, endLine, contentHash, status, reason)}\n${text}`;
    if (total + block.length > maxChars) {
      truncated = true;
      return false;
    }
    parts.push(block);
    total += block.length;
    slices.push({ file, startLine, endLine, contentHash, status, reason });
    evidence.push({ file, startLine, endLine, contentHash, status, generation: current?.generation, commit: current?.commit });
    covered.add(`${file}:${startLine}-${endLine}`);
    return true;
  };

  // 1) Explicit goal files: symbols matching task tokens, or a bounded head.
  for (const file of files) {
    if (truncated) break;
    const indexed = store?.fileInfo(file);
    if (store && current && !indexed) {
      // Not indexed (new/untracked or excluded): still read current source, but say so.
      unknowns.push(`${file} is not present in index generation ${current.generation} (unindexed or excluded)`);
    }
    const symbols = store ? store.symbolsInFile(file, 60) : [];
    const wanted = symbols.filter((s) => tokens.length === 0 || tokens.some((t) => s.qualifiedName.toLowerCase().includes(t.toLowerCase()) || s.signature.toLowerCase().includes(t.toLowerCase())));
    const picks = (wanted.length ? wanted : symbols.slice(0, 6));
    let addedAny = false;
    for (const symbol of picks) {
      if (truncated) break;
      const check = await verifyIndexedSlice(options.root, { file, startLine: symbol.startLine, endLine: symbol.endLine, contentHash: symbol.contentHash, generation: current?.generation, commit: current?.commit ?? undefined });
      if (check.status === "STALE") {
        unknowns.push(`${file}:${symbol.startLine}-${symbol.endLine} (${symbol.name}) is STALE: source changed since index generation ${current?.generation}`);
        continue;
      }
      const source = await readVerifiedSource(options.root, file, { startLine: symbol.startLine, endLine: symbol.endLine });
      if (source.status !== "VERIFIED") {
        unknowns.push(`${file}:${symbol.startLine}-${symbol.endLine} unverifiable: ${source.reason}`);
        continue;
      }
      if (addSlice(file, source.startLine, source.endLine, source.text, source.contentHash, "VERIFIED", `symbol:${symbol.kind}:${symbol.name} (${symbol.parser})`)) addedAny = true;
    }
    if (!addedAny && !truncated) {
      // Head of file: whole-file read first so the range is never invalid for short files.
      const full = await readVerifiedSource(options.root, file, { startLine: 1 });
      if (full.status === "VERIFIED") {
        const source = full.totalLines > 200 ? await readVerifiedSource(options.root, file, { startLine: 1, endLine: 200 }) : full;
        if (source.status === "VERIFIED") addedAny = addSlice(file, source.startLine, source.endLine, source.text, source.contentHash, "VERIFIED", "file:head");
        else unknowns.push(`${file}: ${source.reason}`);
      } else {
        unknowns.push(`${file}: ${full.reason}`);
      }
    }
    if (addedAny) methods.push("goal-file");
  }

  // 2) Token symbol lookup across the whole index.
  if (store && current && tokens.length) {
    let found = 0;
    for (const token of tokens) {
      if (truncated) break;
      for (const symbol of store.searchSymbols(token, 4)) {
        if (covered.has(`${symbol.file}:${symbol.startLine}-${symbol.endLine}`)) { found += 1; continue; }
        const check = await verifyIndexedSlice(options.root, { file: symbol.file, startLine: symbol.startLine, endLine: symbol.endLine, contentHash: symbol.contentHash, generation: current.generation, commit: current.commit });
        if (check.status !== "VERIFIED") {
          unknowns.push(`${symbol.file}:${symbol.startLine}-${symbol.endLine} (${symbol.name}) is ${check.status}: not current source`);
          continue;
        }
        const source = await readVerifiedSource(options.root, symbol.file, { startLine: symbol.startLine, endLine: symbol.endLine });
        if (source.status === "VERIFIED" && addSlice(symbol.file, source.startLine, source.endLine, source.text, source.contentHash, "VERIFIED", `symbol:${symbol.kind}:${symbol.name} (${symbol.parser})`)) found += 1;
        if (truncated) break;
      }
    }
    if (found) {
      methods.push("symbol");
    } else {
      for (const token of tokens) unknowns.push(`no indexed symbol matches token "${token}"`);
    }
  }

  // 3) Hybrid retrieval over the whole index (optional vector/rerank).
  if (store && current) {
    try {
      const retrieval = await hybridRetrieve(store, {
        query: options.task,
        limit: 8,
        embedQuery: options.embedQuery,
        embedModel: options.embedModel,
        rerank: options.rerank,
        signal: options.signal,
      });
      retrievalInfo = { methods: retrieval.methods, failures: retrieval.failures, embedModel: retrieval.embedModel };
      for (const failure of retrieval.failures) unknowns.push(`retrieval: ${failure}`);
      let added = 0;
      for (const hit of retrieval.hits) {
        if (truncated) break;
        if (covered.has(`${hit.file}:${hit.startLine}-${hit.endLine}`)) continue;
        if (hit.contentHash) {
          const check = await verifyIndexedSlice(options.root, { file: hit.file, startLine: hit.startLine, endLine: hit.endLine, contentHash: hit.contentHash, generation: current.generation, commit: current.commit });
          if (check.status !== "VERIFIED") {
            unknowns.push(`retrieval hit ${hit.file}:${hit.startLine}-${hit.endLine} is ${check.status}`);
            continue;
          }
        }
        const source = await readVerifiedSource(options.root, hit.file, { startLine: hit.startLine, endLine: hit.endLine });
        if (source.status !== "VERIFIED") continue;
        if (addSlice(source.file, source.startLine, source.endLine, source.text, source.contentHash, "VERIFIED", `retrieval:${hit.methods.join("+")}`)) added += 1;
      }
      methods.push(...retrieval.methods.filter((m) => !methods.includes(m)));
      if (retrieval.failures.length && !methods.includes("retrieval_degraded")) methods.push("retrieval_degraded");
      if (!added && !retrieval.hits.length) unknowns.push("hybrid retrieval returned no hits for the task text");
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      retrievalInfo = { methods: [], failures: [`retrieval unavailable: ${reason}`], embedModel: null };
      unknowns.push(`retrieval unavailable: ${reason}`);
    }
  } else if (!store) {
    unknowns.push("no codebase index supplied: context is limited to explicit goal files");
  }

  // 4) Dependency relations (labelled with resolution type; heuristic is not static truth).
  if (store && current) {
    const filesInSlices = [...new Set(slices.map((s) => s.file))].slice(0, 6);
    const relationLines: string[] = [];
    for (const file of filesInSlices) {
      const neighbors = store.neighbors(file);
      const importers = neighbors.importers.slice(0, 10).map((i) => `${i.fromFile} [${i.resolution}]`);
      const imports = neighbors.imports.slice(0, 10).map((i) => `${i.specifier}${i.toFile ? ` -> ${i.toFile}` : " [unresolved]"} [${i.resolution}]`);
      if (importers.length) relationLines.push(`importers of ${file}: ${importers.join(", ")}`);
      if (imports.length) relationLines.push(`imports of ${file}: ${imports.join(", ")}`);
    }
    if (relationLines.length) {
      const block = `// dependency relations (static = resolved import, heuristic = inferred; unknown stays unknown)\n${relationLines.join("\n")}`;
      if (total + block.length <= maxChars) { parts.push(block); total += block.length; methods.push("dependencies"); }
      else truncated = true;
    }
  }

  const unknownBlock = unknowns.length ? `\n## Unknowns / not established\n${unknowns.map((u) => `- ${u}`).join("\n")}` : "";
  const body = [
    `# MORNINGSTAR CONTEXT (generation ${current?.generation ?? "none"}, commit ${current?.commit ?? "none"})`,
    `## Task\n${options.task}`,
    ...(parts.length ? ["## Verified source", ...parts] : []),
    unknownBlock,
  ].filter(Boolean).join("\n\n");
  return {
    task: options.task,
    generation: current?.generation ?? null,
    commit: current?.commit ?? null,
    text: body,
    slices,
    evidence,
    unknowns,
    truncated,
    totalChars: total,
    methods: [...new Set(methods)],
    retrieval: retrievalInfo,
  };
}
