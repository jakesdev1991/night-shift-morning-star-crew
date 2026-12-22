/**
 * Morningstar CIE — Evidence Ledger.
 *
 * Every source observation carries repository identity, file, line range,
 * content hash and a verification status. The working tree is the source of
 * truth: an indexed hash that no longer matches current source is STALE, and
 * an unresolvable citation is UNKNOWN — never silently accepted.
 */
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { sha256 } from "./languages.ts";
import type { CodebaseStore } from "./store.ts";

export type EvidenceStatus = "VERIFIED" | "PARTIAL" | "INFERRED" | "UNKNOWN" | "STALE" | "CONTRADICTED";

export interface Citation {
  file: string;
  startLine?: number;
  endLine?: number;
}

export interface EvidenceItem {
  file: string;
  startLine: number;
  endLine: number;
  contentHash: string;
  status: EvidenceStatus;
  generation?: number;
  commit?: string;
}

export interface VerifiedSource {
  file: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  text: string;
  contentHash: string;
  status: EvidenceStatus;
  reason?: string;
}

export interface ClaimAudit {
  claim: string;
  status: EvidenceStatus;
  evidence: Array<{ citation: string; file: string | null; startLine: number | null; endLine: number | null; contentHash: string | null; status: EvidenceStatus; reason?: string }>;
}

const CITATION_RE = /^(.+?)(?:#L(\d+)(?:-L?(\d+))?)?$/;

/** Parse "path", "path#L10" or "path#L10-L20"; reject unsafe paths. */
export function parseCitation(ref: string): Citation | null {
  const trimmed = ref.trim();
  const match = CITATION_RE.exec(trimmed);
  if (!match) return null;
  const file = match[1];
  if (!safeRelativePath(file)) return null;
  const startLine = match[2] ? Number(match[2]) : undefined;
  const endLine = match[3] ? Number(match[3]) : startLine;
  if (startLine !== undefined && (!Number.isSafeInteger(startLine) || startLine < 1)) return null;
  if (endLine !== undefined && (!Number.isSafeInteger(endLine) || (startLine !== undefined && endLine < startLine))) return null;
  return { file, startLine, endLine };
}

/** Repository-relative, no traversal, no absolute paths, no backslashes or NULs. */
export function safeRelativePath(file: string): boolean {
  if (!file || file.includes("\0") || file.includes("\\") || isAbsolute(file)) return false;
  const parts = file.split("/");
  return !parts.includes("..") && !parts.some((p) => p === "" || p === ".") && !file.startsWith("/");
}

function resolveInsideRoot(root: string, file: string): string | null {
  if (!safeRelativePath(file)) return null;
  try {
    const realRoot = realpathSync(root);
    const target = resolve(realRoot, file);
    const rel = relative(realRoot, target);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
    const realTarget = realpathSync(target);
    const actual = relative(realRoot, realTarget);
    if (actual === ".." || actual.startsWith(`..${sep}`) || isAbsolute(actual)) return null;
    return realTarget;
  } catch {
    return null;
  }
}

/** Read a slice of current source with its hash. VERIFIED = read from working tree. */
export async function readVerifiedSource(
  root: string,
  file: string,
  options: { startLine?: number; endLine?: number } = {},
): Promise<VerifiedSource> {
  const resolved = resolveInsideRoot(root, file);
  if (!resolved) {
    return { file, startLine: options.startLine ?? 1, endLine: options.endLine ?? 1, totalLines: 0, text: "", contentHash: "", status: "UNKNOWN", reason: "path is missing, outside the repository, or not a readable file" };
  }
  let text: string;
  try {
    text = await readFile(resolved, "utf8");
  } catch {
    return { file, startLine: options.startLine ?? 1, endLine: options.endLine ?? 1, totalLines: 0, text: "", contentHash: "", status: "UNKNOWN", reason: "file is unreadable" };
  }
  const lines = text.split("\n");
  const startLine = options.startLine ?? 1;
  const endLine = options.endLine ?? lines.length;
  if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) || startLine < 1 || endLine < startLine || endLine > lines.length) {
    return { file, startLine, endLine, totalLines: lines.length, text: "", contentHash: "", status: "UNKNOWN", reason: `line range ${startLine}-${endLine} is outside the file (${lines.length} lines)` };
  }
  const slice = lines.slice(startLine - 1, endLine).join("\n");
  return {
    file,
    startLine,
    endLine,
    totalLines: lines.length,
    text: slice,
    contentHash: sha256(slice),
    status: "VERIFIED",
  };
}

/**
 * Compare an indexed observation against current source. VERIFIED only when
 * the exact slice hash still matches; a changed file makes it STALE.
 */
export async function verifyIndexedSlice(
  root: string,
  citation: { file: string; startLine: number; endLine: number; contentHash: string; generation?: number; commit?: string },
): Promise<EvidenceItem> {
  const current = await readVerifiedSource(root, citation.file, { startLine: citation.startLine, endLine: citation.endLine });
  const base = {
    file: citation.file,
    startLine: citation.startLine,
    endLine: citation.endLine,
    contentHash: citation.contentHash,
    generation: citation.generation,
    commit: citation.commit,
  };
  if (current.status !== "VERIFIED") {
    return { ...base, contentHash: current.contentHash || citation.contentHash, status: current.reason?.includes("line range") ? "STALE" : "UNKNOWN" };
  }
  return { ...base, status: current.contentHash === citation.contentHash ? "VERIFIED" : "STALE" };
}

/** Audit a claim's citations against current source (optionally with an index for staleness). */
export async function auditClaims(
  root: string,
  claims: Array<{ claim: string; citations: string[] }>,
): Promise<ClaimAudit[]> {
  const audits: ClaimAudit[] = [];
  for (const item of claims) {
    const evidence: ClaimAudit["evidence"] = [];
    let verified = 0;
    let considered = 0;
    if (!item.citations.length) {
      audits.push({ claim: item.claim, status: "UNKNOWN", evidence });
      continue;
    }
    for (const ref of item.citations) {
      considered += 1;
      const citation = parseCitation(ref);
      if (!citation) {
        evidence.push({ citation: ref, file: null, startLine: null, endLine: null, contentHash: null, status: "UNKNOWN", reason: "malformed or unsafe citation" });
        continue;
      }
      const source = await readVerifiedSource(root, citation.file, { startLine: citation.startLine, endLine: citation.endLine });
      if (source.status === "VERIFIED") verified += 1;
      evidence.push({
        citation: ref,
        file: citation.file,
        startLine: source.startLine,
        endLine: source.endLine,
        contentHash: source.contentHash || null,
        status: source.status,
        reason: source.reason,
      });
    }
    const status: EvidenceStatus = verified === considered ? "VERIFIED" : verified > 0 ? "PARTIAL" : "UNKNOWN";
    audits.push({ claim: item.claim, status, evidence });
  }
  return audits;
}

/** Convenience: verify a store hit against current source (used by the Forge facade). */
export async function verifyHit(
  root: string,
  store: CodebaseStore,
  hit: { file: string; startLine: number; endLine: number; contentHash: string | null },
): Promise<EvidenceItem> {
  const current = store.current();
  if (!hit.contentHash) {
    const source = await readVerifiedSource(root, hit.file, { startLine: hit.startLine, endLine: hit.endLine });
    return { file: hit.file, startLine: hit.startLine, endLine: hit.endLine, contentHash: source.contentHash, status: source.status === "VERIFIED" ? "PARTIAL" : "UNKNOWN", generation: current?.generation, commit: current?.commit };
  }
  return verifyIndexedSlice(root, { file: hit.file, startLine: hit.startLine, endLine: hit.endLine, contentHash: hit.contentHash, generation: current?.generation, commit: current?.commit });
}
