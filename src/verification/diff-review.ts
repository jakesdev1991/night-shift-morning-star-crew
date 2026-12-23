/**
 * Deterministic review of a candidate diff. This is a real check computed
 * from the applied diff (no model opinion): the diff must be non-empty, the
 * changed paths must be bounded repository-relative paths, and no added line
 * may match a known secret pattern. Secret values are never emitted — only
 * the file, line and pattern name.
 */
import { reviewApproved } from "./review.ts";

export interface SecretFinding {
  file: string;
  line: number;
  pattern: string;
}

export interface DiffReviewResult {
  approved: boolean;
  checklist: { diffReviewed: boolean; noSecretsInDiff: boolean; scopeBounded: boolean };
  changedPaths: string[];
  addedLines: number;
  removedLines: number;
  secretFindings: SecretFinding[];
  reasons: string[];
}

const SECRET_PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: "private-key-block", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: "github-token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { name: "openai-style-key", re: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { name: "nvidia-key", re: /\bnvapi-[A-Za-z0-9_-]{20,}\b/ },
  { name: "aws-access-key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "slack-token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: "assigned-secret", re: /\b(?:api[_-]?key|secret|password|access[_-]?token|auth[_-]?token)\s*[:=]\s*["'][A-Za-z0-9_./+-]{16,}["']/i },
];

const SENSITIVE_PATH_RE = /(?:(?:^|\/)(?:\.github|security|safety|auth|migrations?)(?:\/|$))|(?:(?:^|\/)(?:package(?:-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|dockerfile|\.env.*)$)/;

/** Repo-relative, bounded, non-sensitive path check used for the scope bound. */
export function boundedScopePaths(paths: string[], maxFiles = 20): { bounded: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (paths.length === 0) reasons.push("no changed paths");
  if (paths.length > maxFiles) reasons.push(`more than ${maxFiles} files changed`);
  for (const path of paths) {
    const normalized = path.replaceAll("\\", "/").toLowerCase();
    if (!normalized || normalized.startsWith("/") || normalized.split("/").includes("..")) {
      reasons.push(`invalid path: ${path}`);
    } else if (SENSITIVE_PATH_RE.test(normalized)) {
      reasons.push(`sensitive path: ${path}`);
    }
  }
  return { bounded: reasons.length === 0, reasons };
}

/** Scan added lines of a unified diff for secret patterns (values redacted by omission). */
export function scanDiffForSecrets(diff: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  let file = "";
  let newLine = 0;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("+++ ")) {
      const raw = line.slice(4).trim().split("\t")[0];
      file = raw.startsWith("b/") ? raw.slice(2) : raw;
      continue;
    }
    if (line.startsWith("--- ")) continue;
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      newLine = Number(hunk[1]);
      continue;
    }
    if (!line.startsWith("+")) continue;
    const added = line.slice(1);
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.re.test(added)) findings.push({ file, line: newLine, pattern: pattern.name });
    }
    newLine += 1;
  }
  return findings;
}

/** Review an applied candidate diff against the scope, size and secret checks. */
export function reviewDiff(options: { diff: string; changedPaths: string[]; maxFiles?: number }): DiffReviewResult {
  let addedLines = 0;
  let removedLines = 0;
  for (const line of options.diff.split(/\r?\n/)) {
    if (line.startsWith("+++ ") || line.startsWith("--- ")) continue;
    if (line.startsWith("+")) addedLines += 1;
    else if (line.startsWith("-")) removedLines += 1;
  }
  const scope = boundedScopePaths(options.changedPaths, options.maxFiles ?? 20);
  const secretFindings = scanDiffForSecrets(options.diff);
  const checklist = {
    diffReviewed: options.diff.trim().length > 0 && options.changedPaths.length > 0 && addedLines + removedLines > 0,
    noSecretsInDiff: secretFindings.length === 0,
    scopeBounded: scope.bounded,
  };
  const reasons: string[] = [];
  if (!checklist.diffReviewed) reasons.push("diff is empty or has no changed paths");
  if (!checklist.noSecretsInDiff) reasons.push(`${secretFindings.length} secret-like added line(s): ${secretFindings.map((f) => `${f.file}:${f.line}:${f.pattern}`).join(", ")}`);
  for (const reason of scope.reasons) reasons.push(reason);
  return {
    approved: reviewApproved(checklist),
    checklist,
    changedPaths: options.changedPaths,
    addedLines,
    removedLines,
    secretFindings,
    reasons,
  };
}
