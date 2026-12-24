/**
 * Implementation output integrity (2026-12-24 milestone).
 *
 * Live evidence: streaming transport completed 8/8 dispatches, but four
 * responses burned the whole output cap on reasoning with zero content,
 * two produced invalid JSON escapes, and two produced corrupt patches.
 * Transport is therefore not the wall; the output contract is.
 *
 * Contract decision: provider-enforced structured output is NOT assumed.
 * The implement lanes are NVIDIA Nemotron models behind LiteLLM; json_schema
 * enforcement through that stack is unverified, and the observed invalid
 * escapes show JSON serialization of a diff is itself a failure surface.
 * The deterministic contract is therefore strict plain text:
 *
 *   SUMMARY: <one line>
 *   --- a/<declared path>
 *   +++ b/<declared path>
 *   @@ -start,count +start,count @@
 *   ...
 *
 * or a decline:  DECLINE: <concrete reason>
 *
 * No prose, no fences, no JSON. A real unified-diff parser validates hunk
 * counts line by line (the corrupt-at-line-20 class), path scope is checked
 * against declared paths, and only then may git apply --check run.
 */
import { createHash } from "node:crypto";

/** Reasoning may never consume the deliverable allowance. */
export interface ImplementBudgets {
  reasoningTokens: number;
  deliverableTokens: number;
  totalOutputTokens: number;
}

export const IMPLEMENT_REASONING_BUDGET_TOKENS = 4_096;
export const IMPLEMENT_DELIVERABLE_BUDGET_TOKENS = 8_192;

export function implementBudgets(routeMaxOutputTokens: number): ImplementBudgets {
  const total = Math.max(1, Math.floor(routeMaxOutputTokens));
  const reasoningTokens = Math.min(IMPLEMENT_REASONING_BUDGET_TOKENS, Math.floor(total / 3));
  const deliverableTokens = Math.min(IMPLEMENT_DELIVERABLE_BUDGET_TOKENS, total - reasoningTokens);
  return { reasoningTokens, deliverableTokens, totalOutputTokens: reasoningTokens + deliverableTokens };
}

/**
 * Provider-native reasoning bound carried on the LiteLLM request.
 * reasoning_effort is the OpenAI-compatible knob LiteLLM forwards;
 * max_tokens caps reasoning+deliverable combined upstream, and the local
 * classification below refuses a response whose reasoning consumed the
 * deliverable reserve. Both counts are recorded separately from usage.
 */
export function implementRequestBudgetFields(routeMaxOutputTokens: number): {
  max_tokens: number;
  reasoning_effort: "low";
  metadata: { reasoning_budget_tokens: number; deliverable_budget_tokens: number };
} {
  const budgets = implementBudgets(routeMaxOutputTokens);
  return {
    max_tokens: budgets.totalOutputTokens,
    reasoning_effort: "low",
    metadata: {
      reasoning_budget_tokens: budgets.reasoningTokens,
      deliverable_budget_tokens: budgets.deliverableTokens,
    },
  };
}

export type ImplementOutputCategory =
  | "EMPTY_IMPLEMENTATION"
  | "INVALID_FORMAT"
  | "MALFORMED_DIFF"
  | "OUT_OF_SCOPE"
  | "DECLINED"
  | "VALID";

export interface ParsedImplementOutput {
  category: ImplementOutputCategory;
  patch: string;
  summary: string;
  changedPaths: string[];
  diagnostics: string[];
}

export const IMPLEMENT_PLAIN_CONTRACT = [
  "Respond with EXACTLY this plain-text format and nothing else:",
  "Line 1: SUMMARY: <one-line summary>",
  "Then a unified diff only: --- a/<path>, +++ b/<path>, @@ -start,count +start,count @@ hunks.",
  "No JSON, no markdown fences, no explanation before or after the diff.",
  "Every context/removed line copied character-for-character; hunk counts must match the lines that follow.",
  "At most 60 changed lines, declared paths only.",
  "If it cannot be implemented safely from the complete sources, reply exactly: DECLINE: <concrete reason>",
].join("\n");

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Deterministic hunk-count recount: models miscount by one live (Laguna
 * 2026-12-24 declared +31 body +32); context lines are exact, counts are
 * arithmetic, so rewrite counts from the body. Structure still validated. */
export function normalizeHunkCounts(patch: string): string {
  const lines = patch.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = HUNK_RE.exec(lines[i]);
    if (!m) { out.push(lines[i]); continue; }
    let oldSeen = 0, newSeen = 0, j = i + 1;
    while (j < lines.length && !lines[j].startsWith("@@") && !lines[j].startsWith("--- ") && !lines[j].startsWith("diff --git ")) {
      const b = lines[j];
      if (b.startsWith("\\")) { j++; continue; }
      if (b.startsWith("+")) newSeen++;
      else if (b.startsWith("-")) oldSeen++;
      else if (b.startsWith(" ") || b === "") { if (b === "" && j === lines.length - 1) break; oldSeen++; newSeen++; }
      else break;
      j++;
    }
    const declaredOld = m[2] === undefined ? 1 : Number(m[2]);
    const declaredNew = m[4] === undefined ? 1 : Number(m[4]);
    out.push(declaredOld === oldSeen && declaredNew === newSeen ? lines[i] : `@@ -${m[1]},${oldSeen} +${m[3]},${newSeen} @@${lines[i].slice(m[0].length)}`);
    for (let k = i + 1; k < j; k++) out.push(lines[k]);
    i = j - 1;
  }
  return out.join("\n");
}

/** Strict unified-diff parser: validates structure and hunk line counts. */
export function parseUnifiedDiff(patch: string): { paths: string[]; diagnostics: string[] } {
  const diagnostics: string[] = [];
  const paths: string[] = [];
  const lines = patch.replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  let files = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line === "" && i === lines.length - 1) break;
    if (line.startsWith("diff --git ") || line.startsWith("new file mode") || line.startsWith("deleted file mode") || line.startsWith("index ") || line.startsWith("similarity") || line.startsWith("rename ")) { i += 1; continue; }
    if (!line.startsWith("--- ")) {
      diagnostics.push(`line ${i + 1}: expected --- header, got: ${line.slice(0, 80)}`);
      break;
    }
    const oldPath = line.slice(4).trim().replace(/^a\//, "");
    const newLine = lines[i + 1] ?? "";
    if (!newLine.startsWith("+++ ")) {
      diagnostics.push(`line ${i + 2}: expected +++ header after ---`);
      break;
    }
    const newPath = newLine.slice(4).trim().replace(/^b\//, "");
    const path = newPath === "/dev/null" ? oldPath : newPath;
    if (!path || path.startsWith("/") || path.split("/").includes("..")) {
      diagnostics.push(`line ${i + 1}: unsafe path ${path}`);
    } else if (!paths.includes(path)) paths.push(path);
    files += 1;
    i += 2;
    let hunks = 0;
    while (i < lines.length && lines[i].startsWith("@@")) {
      const match = HUNK_RE.exec(lines[i]);
      if (!match) {
        diagnostics.push(`line ${i + 1}: malformed hunk header: ${lines[i].slice(0, 80)}`);
        i += 1;
        break;
      }
      const oldCount = match[2] === undefined ? 1 : Number(match[2]);
      const newCount = match[4] === undefined ? 1 : Number(match[4]);
      const hunkStart = i + 1;
      i += 1;
      let oldSeen = 0;
      let newSeen = 0;
      while (i < lines.length && (oldSeen < oldCount || newSeen < newCount)) {
        const body = lines[i];
        if (body.startsWith("\\")) { i += 1; continue; }
        if (body.startsWith("+")) newSeen += 1;
        else if (body.startsWith("-")) oldSeen += 1;
        else if (body.startsWith(" ") || body === "") { oldSeen += 1; newSeen += 1; }
        else {
          diagnostics.push(`line ${i + 1}: corrupt patch body (hunk at line ${hunkStart}): ${body.slice(0, 80)}`);
          break;
        }
        i += 1;
      }
      if (oldSeen !== oldCount || newSeen !== newCount) {
        diagnostics.push(
          `hunk at line ${hunkStart}: declared -${oldCount}/+${newCount} but body has -${oldSeen}/+${newSeen}`,
        );
      }
      hunks += 1;
    }
    if (hunks === 0) diagnostics.push(`file ${path}: no hunks`);
    if (diagnostics.length) break;
  }
  if (files === 0 && diagnostics.length === 0) diagnostics.push("no file diffs found");
  return { paths, diagnostics };
}

/**
 * Parse + classify one implement response. Empty content with reasoning is
 * EMPTY_IMPLEMENTATION, never success. JSON replies are rejected as
 * INVALID_FORMAT (the contract is plain diff; invalid escapes cannot occur).
 */
export function parseImplementOutput(
  text: string,
  options: { declaredPaths?: string[]; reasoningChars?: number; reasoningTokens?: number } = {},
): ParsedImplementOutput {
  const fail = (category: ImplementOutputCategory, diagnostics: string[]): ParsedImplementOutput => ({
    category, patch: "", summary: "", changedPaths: [], diagnostics,
  });
  if (!text.trim()) {
    const reasoning = options.reasoningTokens ?? options.reasoningChars ?? 0;
    return fail("EMPTY_IMPLEMENTATION", [
      reasoning > 0
        ? `reasoning consumed the output allowance with zero implementation content (reasoning=${reasoning})`
        : "model returned no implementation content",
    ]);
  }
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("```")) {
    return fail("INVALID_FORMAT", ["contract is plain SUMMARY + unified diff; JSON/fences rejected"]);
  }
  const firstBreak = trimmed.indexOf("\n");
  const firstLine = firstBreak === -1 ? trimmed : trimmed.slice(0, firstBreak);
  if (firstLine.startsWith("DECLINE:")) {
    const reason = firstLine.slice("DECLINE:".length).trim();
    if (!reason) return fail("INVALID_FORMAT", ["DECLINE without a reason"]);
    return { category: "DECLINED", patch: "", summary: reason, changedPaths: [], diagnostics: [] };
  }
  if (!firstLine.startsWith("SUMMARY:")) {
    return fail("INVALID_FORMAT", [`first line must be SUMMARY: or DECLINE:, got: ${firstLine.slice(0, 80)}`]);
  }
  const summary = firstLine.slice("SUMMARY:".length).trim();
  const patch = firstBreak === -1 ? "" : trimmed.slice(firstBreak + 1).trim();
  if (!patch) return fail("EMPTY_IMPLEMENTATION", ["SUMMARY with no diff"]);
  if (patch.length > 200_000) return fail("MALFORMED_DIFF", ["patch exceeds 200000 characters"]);
  const normalized = normalizeHunkCounts(patch);
  const { paths, diagnostics } = parseUnifiedDiff(normalized);
  if (diagnostics.length) return { ...fail("MALFORMED_DIFF", diagnostics), summary };
  const declared = options.declaredPaths ?? [];
  if (declared.length) {
    const outside = paths.filter((path) => !declared.includes(path));
    if (outside.length) {
      return { category: "OUT_OF_SCOPE", patch: "", summary, changedPaths: paths,
        diagnostics: [`patch edits undeclared path(s) ${outside.join(", ")} (declared: ${declared.join(", ")})`] };
    }
  }
  return { category: "VALID", patch: `${normalized}\n`, summary, changedPaths: paths, diagnostics: normalized === patch ? [] : ["hunk counts recounted deterministically"] };
}

export interface ImplementEvidence {
  originalSha256: string;
  originalChars: number;
  normalizedPatchSha256?: string;
  repairedPatchSha256?: string;
  candidateHash?: string;
  category: ImplementOutputCategory | string;
  diagnostics: string[];
  reasoningTokens?: number;
  deliverableTokens?: number;
  repairAttempted: boolean;
}

export function implementEvidence(options: {
  original: string;
  parsed: ParsedImplementOutput;
  repairedPatch?: string;
  reasoningTokens?: number;
  deliverableTokens?: number;
  repairAttempted?: boolean;
}): ImplementEvidence {
  const sha = (value: string) => createHash("sha256").update(value).digest("hex");
  const candidate = options.repairedPatch ?? options.parsed.patch;
  return {
    originalSha256: sha(options.original),
    originalChars: options.original.length,
    ...(options.parsed.patch ? { normalizedPatchSha256: sha(options.parsed.patch) } : {}),
    ...(options.repairedPatch ? { repairedPatchSha256: sha(options.repairedPatch) } : {}),
    ...(candidate ? { candidateHash: sha(candidate) } : {}),
    category: options.parsed.category,
    diagnostics: options.parsed.diagnostics,
    ...(options.reasoningTokens !== undefined ? { reasoningTokens: options.reasoningTokens } : {}),
    ...(options.deliverableTokens !== undefined ? { deliverableTokens: options.deliverableTokens } : {}),
    repairAttempted: options.repairAttempted === true,
  };
}
