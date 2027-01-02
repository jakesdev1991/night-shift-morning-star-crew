/**
 * Structural validation of a challenge entry directory. Pure file-system
 * checks: it never runs the prover, the verifier, or Lean. Its job is to stop
 * a malformed entry from reaching a paid or timed run.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { ChallengeContract } from "./contract.ts";

export interface EntryCheck {
  ok: boolean;
  problems: string[];
  /** Relative file path -> sha256, for every file in the entry (stable manifest). */
  manifest: Record<string, string>;
  claim: Record<string, unknown> | null;
  proverFiles: string[];
}

function walkFiles(root: string, dir = root, out: string[] = []): string[] {
  for (const name of readdirSync(dir).sort()) {
    const abs = join(dir, name);
    const st = statSync(abs);
    if (st.isDirectory()) walkFiles(root, abs, out);
    else if (st.isFile()) out.push(relative(root, abs));
  }
  return out;
}

export function checkEntry(contract: ChallengeContract, entryDir: string): EntryCheck {
  const problems: string[] = [];
  const manifest: Record<string, string> = {};
  let claim: Record<string, unknown> | null = null;
  let proverFiles: string[] = [];

  if (!existsSync(entryDir) || !statSync(entryDir).isDirectory()) {
    return { ok: false, problems: [`entry directory missing: ${entryDir}`], manifest, claim, proverFiles };
  }

  for (const req of contract.requiredEntryFiles) {
    if (!existsSync(join(entryDir, req))) problems.push(`missing required file: ${req}`);
  }

  const claimPath = join(entryDir, "claim.json");
  if (existsSync(claimPath)) {
    try {
      const parsed = JSON.parse(readFileSync(claimPath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) problems.push("claim.json must be a JSON object");
      else claim = parsed as Record<string, unknown>;
    } catch (error) {
      problems.push(`claim.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const files = walkFiles(entryDir);
  proverFiles = files.filter((f) => f.startsWith("prover/") && f.endsWith(".s"));
  if (proverFiles.length === 0) problems.push("no prover assembly (prover/*.s) found");

  for (const f of files) {
    const buf = readFileSync(join(entryDir, f));
    manifest[f] = createHash("sha256").update(buf).digest("hex");
  }

  return { ok: problems.length === 0, problems, manifest, claim, proverFiles };
}
