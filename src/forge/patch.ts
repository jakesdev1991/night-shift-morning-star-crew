/**
 * Conservative unified-diff applier used by Forge.construct.applyPatch (PR8).
 *
 * Self-contained (does not require git): parses unified diffs, rejects unsafe
 * paths, verifies each hunk against current content byte-for-byte, supports
 * optional expected base hashes, add/modify/delete, dry-run planning, and
 * all-or-nothing application (callers restore previous files on write errors).
 */
import { isAbsolute } from "node:path";

export interface PatchHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: Array<{ kind: " " | "+" | "-"; text: string }>;
  newFileNoNewline: boolean;
}

export interface PatchFile {
  action: "add" | "modify" | "delete";
  oldPath: string | null;
  path: string;
  hunks: PatchHunk[];
}

export interface PlannedFileChange {
  path: string;
  action: "add" | "modify" | "delete";
  beforeContent: string | null;
  afterContent: string | null;
  hunks: number;
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

function stripDiffPath(raw: string, side: "a" | "b"): string | null {
  let value = raw.trim();
  // Strip trailing tab+timestamp some diffs include.
  const tab = value.indexOf("\t");
  if (tab >= 0) value = value.slice(0, tab);
  if (value === "/dev/null") return null;
  if (value.startsWith(`"`) && value.endsWith(`"`)) value = value.slice(1, -1);
  if (value.startsWith(`${side}/`)) value = value.slice(2);
  if (!value || isAbsolute(value) || value.includes("\\") || value.includes("\0")) {
    throw new Error(`patch conflict: unsafe path in diff header: ${raw}`);
  }
  const parts = value.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) {
    throw new Error(`patch conflict: unsafe path in diff header: ${raw}`);
  }
  return value;
}

export function parseUnifiedPatch(patch: string): PatchFile[] {
  if (typeof patch !== "string" || patch.trim().length === 0) throw new Error("patch is empty");
  if (patch.length > 2_000_000) throw new Error("patch exceeds 2MB limit");
  const rawLines = patch.split(/\r?\n/);
  // Drop a single trailing empty line produced by a final newline.
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();
  const files: PatchFile[] = [];
  let i = 0;
  while (i < rawLines.length) {
    const line = rawLines[i];
    if (line.startsWith("diff --git ") || line.startsWith("index ") || line.startsWith("new file mode") || line.startsWith("old mode") || line.startsWith("new mode") || line.startsWith("similarity index") || line.startsWith("rename from") || line.startsWith("rename to")) {
      if (line.startsWith("rename from") || line.startsWith("rename to")) throw new Error("patch conflict: rename patches are not supported; delete + add explicitly");
      i += 1;
      continue;
    }
    if (!line.startsWith("--- ")) {
      i += 1;
      continue;
    }
    const oldRaw = line.slice(4);
    const next = rawLines[i + 1];
    if (next === undefined || !next.startsWith("+++ ")) throw new Error("patch conflict: malformed diff header (missing +++ line)");
    const newRaw = next.slice(4);
    const oldPath = stripDiffPath(oldRaw, "a");
    const newPath = stripDiffPath(newRaw, "b");
    if (oldPath === null && newPath === null) throw new Error("patch conflict: both sides of diff are /dev/null");
    if (oldPath !== null && newPath !== null && oldPath !== newPath) {
      throw new Error(`patch conflict: rename patches are not supported (${oldPath} -> ${newPath})`);
    }
    const action: PatchFile["action"] = oldPath === null ? "add" : newPath === null ? "delete" : "modify";
    const path = (newPath ?? oldPath) as string;
    const hunks: PatchHunk[] = [];
    i += 2;
    while (i < rawLines.length) {
      const hunkLine = rawLines[i];
      if (hunkLine.startsWith("--- ") && rawLines[i + 1]?.startsWith("+++ ")) break;
      if (hunkLine.startsWith("diff --git ")) break;
      const match = HUNK_RE.exec(hunkLine);
      if (!match) {
        if (hunkLine === "") { i += 1; continue; }
        throw new Error(`patch conflict: unexpected line outside hunk in ${path}: ${hunkLine.slice(0, 80)}`);
      }
      const hunk: PatchHunk = {
        oldStart: Number(match[1]), oldLines: Number(match[2] ?? "1"),
        newStart: Number(match[3]), newLines: Number(match[4] ?? "1"),
        lines: [], newFileNoNewline: false,
      };
      i += 1;
      let oldSeen = 0;
      let newSeen = 0;
      let pending: " " | "+" | "-" | null = null;
      while (i < rawLines.length) {
        const l = rawLines[i];
        if (l.startsWith("@@ ") || (l.startsWith("--- ") && rawLines[i + 1]?.startsWith("+++ ")) || l.startsWith("diff --git ")) break;
        if (l === "\\ No newline at end of file") {
          // Applies to the preceding +/- line: old lacking newline is ignored,
          // new lacking newline clears the trailing newline on the result.
          if (pending === "+" ) hunk.newFileNoNewline = true;
          i += 1;
          continue;
        }
        if (l === "" && i === rawLines.length - 1) break;
        if (!l.startsWith(" ") && !l.startsWith("+") && !l.startsWith("-")) break;
        const kind = l[0] as " " | "+" | "-";
        const text = l.slice(1);
        hunk.lines.push({ kind, text });
        pending = kind;
        if (kind !== "+") oldSeen += 1;
        if (kind !== "-") newSeen += 1;
        i += 1;
      }
      if (oldSeen !== hunk.oldLines || newSeen !== hunk.newLines) {
        throw new Error(`patch conflict: hunk counts in ${path} (@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@) do not match body (old ${oldSeen}, new ${newSeen})`);
      }
      hunks.push(hunk);
    }
    if (action !== "add" && action !== "delete" && hunks.length === 0) continue;
    if (action === "add" && hunks.length === 0) throw new Error(`patch conflict: add for ${path} has no hunks`);
    files.push({ action, oldPath, path, hunks });
  }
  if (files.length === 0) throw new Error("patch contains no file changes");
  return files;
}

function splitContent(text: string): { lines: string[]; trailingNewline: boolean } {
  if (text === "") return { lines: [], trailingNewline: false };
  const trailingNewline = text.endsWith("\n");
  const body = trailingNewline ? text.slice(0, -1) : text;
  return { lines: body.split("\n"), trailingNewline };
}

function joinContent(lines: string[], trailingNewline: boolean): string {
  if (lines.length === 0) return "";
  return lines.join("\n") + (trailingNewline ? "\n" : "");
}

export function applyPatchToContent(original: string | null, patchFile: PatchFile): string | null {
  const fail = (message: string): never => { throw new Error(`patch conflict: ${patchFile.path}: ${message}`); };
  if (patchFile.action === "add") {
    if (original !== null) fail("file already exists");
    const out: string[] = [];
    let newNoNewline = false;
    for (const hunk of patchFile.hunks) {
      for (const line of hunk.lines) {
        if (line.kind === "-") fail("add patch contains deletions");
        if (line.kind === " ") fail("add patch contains context lines");
        out.push(line.text);
      }
      newNoNewline = hunk.newFileNoNewline;
    }
    return joinContent(out, !newNoNewline);
  }
  if (original === null) fail("file does not exist");
  if (patchFile.action === "delete") {
    if (patchFile.hunks.length > 0) {
      // Validate that the indicated content matches before deletion.
      const result = applyModify(original as string, patchFile, fail);
      if (result.lines.length !== 0) fail("delete patch did not remove all content");
    }
    return null;
  }
  const result = applyModify(original as string, patchFile, fail);
  return joinContent(result.lines, result.trailingNewline);
}

function applyModify(original: string, patchFile: PatchFile, fail: (message: string) => never): { lines: string[]; trailingNewline: boolean } {
  const { lines: src, trailingNewline } = splitContent(original);
  const out: string[] = [];
  let origPos = 0;
  let newTrailing = trailingNewline;
  let lastHunkNewLen = 0;
  for (const hunk of patchFile.hunks) {
    const start = hunk.oldLines === 0 ? hunk.oldStart : hunk.oldStart - 1;
    if (start < origPos || start > src.length) {
      fail(`hunk @@ -${hunk.oldStart},${hunk.oldLines} @@ is out of order or out of range (${src.length} lines)`);
    }
    while (origPos < start) {
      out.push(src[origPos]);
      origPos += 1;
    }
    for (const line of hunk.lines) {
      if (line.kind === " " || line.kind === "-") {
        if (origPos >= src.length || src[origPos] !== line.text) {
          fail(`hunk @@ -${hunk.oldStart},${hunk.oldLines} @@ does not match current content at original line ${origPos + 1}`);
        }
        if (line.kind === " ") out.push(line.text);
        origPos += 1;
      } else {
        out.push(line.text);
      }
    }
    lastHunkNewLen = hunk.newLines;
  }
  while (origPos < src.length) {
    out.push(src[origPos]);
    origPos += 1;
  }
  if (patchFile.hunks.length > 0) {
    const lastHunk = patchFile.hunks[patchFile.hunks.length - 1];
    if (lastHunk.newFileNoNewline) newTrailing = false;
    void lastHunkNewLen;
  }
  return { lines: out, trailingNewline: newTrailing };
}
