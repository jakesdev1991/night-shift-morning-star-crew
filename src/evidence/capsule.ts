import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, posix, resolve } from "node:path";

export type CapsuleVerdict = "verified" | "partial" | "blocked" | "failed";
export interface CapsuleArtifactInput {
  path: string;
  mediaType: string;
  content: string;
}
export interface CapsuleInput {
  mission: string;
  acceptance: string[];
  verdict: CapsuleVerdict;
  generatedAt?: string;
  events: Array<{ at: string; type: string; summary: string; status: "pass" | "fail" | "info" }>;
  artifacts: CapsuleArtifactInput[];
}
interface CapsuleArtifact {
  path: string;
  mediaType: string;
  bytes: number;
  sha256: string;
}
interface CapsuleManifest {
  format: "night-shift-evidence-capsule/v1";
  mission: string;
  acceptance: string[];
  verdict: CapsuleVerdict;
  generatedAt: string;
  events: CapsuleInput["events"];
  artifacts: CapsuleArtifact[];
  manifestSha256: string;
}

const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
const canonicalManifest = (manifest: Omit<CapsuleManifest, "manifestSha256">): string => JSON.stringify(manifest);

function safeArtifactPath(path: string): string {
  if (!path || path.includes("\\") || posix.isAbsolute(path) || path.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error(`unsafe artifact path: ${path}`);
  }
  return path;
}

export async function createEvidenceCapsule(directory: string, input: CapsuleInput): Promise<CapsuleManifest> {
  if (!input.mission.trim() || input.acceptance.length === 0) throw new Error("mission and acceptance criteria are required");
  if (!new Set(["verified", "partial", "blocked", "failed"]).has(input.verdict)) throw new Error("invalid verdict");
  const root = resolve(directory);
  await mkdir(root, { recursive: true });
  const seen = new Set<string>();
  const artifacts: CapsuleArtifact[] = [];
  for (const artifact of input.artifacts) {
    const path = safeArtifactPath(artifact.path);
    if (path === "manifest.json" || seen.has(path)) throw new Error(`duplicate or reserved artifact path: ${path}`);
    seen.add(path);
    const bytes = Buffer.from(artifact.content, "utf8");
    const target = resolve(root, path);
    if (!target.startsWith(`${root}/`)) throw new Error(`artifact escapes capsule: ${path}`);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, bytes, { flag: "wx" });
    artifacts.push({ path, mediaType: artifact.mediaType, bytes: bytes.length, sha256: sha256(bytes) });
  }
  const base: Omit<CapsuleManifest, "manifestSha256"> = {
    format: "night-shift-evidence-capsule/v1",
    mission: input.mission,
    acceptance: [...input.acceptance],
    verdict: input.verdict,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    events: input.events,
    artifacts,
  };
  const manifest: CapsuleManifest = { ...base, manifestSha256: sha256(canonicalManifest(base)) };
  await writeFile(join(root, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
  return manifest;
}

export async function verifyEvidenceCapsule(directory: string): Promise<{ valid: boolean; errors: string[]; manifest?: CapsuleManifest }> {
  const root = resolve(directory);
  try {
    const manifest = JSON.parse(await readFile(join(root, "manifest.json"), "utf8")) as CapsuleManifest;
    const errors: string[] = [];
    if (manifest.format !== "night-shift-evidence-capsule/v1") errors.push("unsupported format");
    const { manifestSha256, ...base } = manifest;
    if (sha256(canonicalManifest(base)) !== manifestSha256) errors.push("manifest digest mismatch");
    const seen = new Set<string>();
    for (const artifact of manifest.artifacts) {
      let path: string;
      try { path = safeArtifactPath(artifact.path); } catch { errors.push(`unsafe artifact path: ${artifact.path}`); continue; }
      if (seen.has(path)) { errors.push(`duplicate artifact path: ${path}`); continue; }
      seen.add(path);
      const target = resolve(root, path);
      if (!target.startsWith(`${root}/`)) { errors.push(`artifact escapes capsule: ${path}`); continue; }
      try {
        const bytes = await readFile(target);
        if (bytes.length !== artifact.bytes || sha256(bytes) !== artifact.sha256) errors.push(`artifact integrity mismatch: ${path}`);
      } catch { errors.push(`artifact missing or unreadable: ${path}`); }
    }
    return { valid: errors.length === 0, errors, manifest };
  } catch (error) {
    return { valid: false, errors: [`manifest unreadable: ${String(error)}`] };
  }
}
