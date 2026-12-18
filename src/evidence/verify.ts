import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, posix, relative, resolve } from "node:path";

export type EvidenceVerdict = "verified" | "unverified";

export interface VerifiedEvidence {
  label: string;
  verdict: EvidenceVerdict;
  reason: string;
  artifactPath?: string;
  sha256?: string;
  runId?: string;
}

export interface VerifyOptions {
  runId?: string;
  /** Defaults to process.cwd(). Artifact paths must resolve inside this directory. */
  rootDir?: string;
}

interface EvidenceRefInput {
  label: string;
  artifactPath?: string;
  sha256?: string;
  note?: string;
  runId?: string;
}

function safeArtifactPath(path: string): string | undefined {
  if (!path || path.includes("\\") || posix.isAbsolute(path) || path.split("/").some((part) => !part || part === "." || part === "..")) {
    return undefined;
  }
  return path;
}

function resolveInsideRoot(root: string, path: string): string | undefined {
  const safe = safeArtifactPath(path);
  if (!safe) return undefined;
  const target = resolve(root, safe);
  const rel = relative(root, target);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;
  return target;
}

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function verifyEvidenceRef(ref: EvidenceRefInput, opts?: VerifyOptions): Promise<VerifiedEvidence> {
  const base = {
    label: ref.label,
    ...(ref.artifactPath !== undefined ? { artifactPath: ref.artifactPath } : {}),
    ...(ref.runId !== undefined ? { runId: ref.runId } : opts?.runId !== undefined ? { runId: opts.runId } : {}),
  };

  if (!ref.artifactPath) {
    return { ...base, verdict: "unverified", reason: "no artifact path supplied" };
  }

  const root = resolve(opts?.rootDir ?? process.cwd());
  const target = resolveInsideRoot(root, ref.artifactPath);
  if (!target) {
    return { ...base, verdict: "unverified", reason: "path outside run root" };
  }

  let bytes: Buffer;
  try {
    bytes = await readFile(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return {
      ...base,
      verdict: "unverified",
      reason: code === "ENOENT" || code === "ENOTDIR" ? "artifact missing" : "artifact unreadable",
    };
  }

  const actualSha256 = sha256Hex(bytes);

  if (ref.sha256 !== undefined) {
    if (ref.sha256.trim().toLowerCase() !== actualSha256) {
      return { ...base, verdict: "unverified", reason: "sha256 mismatch", sha256: actualSha256 };
    }
  }

  if (opts?.runId && ref.runId && opts.runId !== ref.runId) {
    return { ...base, verdict: "unverified", reason: "run id mismatch", sha256: actualSha256 };
  }

  if (ref.sha256 === undefined) {
    return { ...base, verdict: "verified", reason: "existence-only (no sha256 supplied)", sha256: actualSha256 };
  }

  return { ...base, verdict: "verified", reason: "sha256 match", sha256: actualSha256 };
}

export async function verifyEvidenceRefs(refs: EvidenceRefInput[], opts?: VerifyOptions): Promise<VerifiedEvidence[]> {
  return Promise.all(refs.map((ref) => verifyEvidenceRef(ref, opts)));
}
