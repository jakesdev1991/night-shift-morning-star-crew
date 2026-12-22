/**
 * Strict JSON schema for the critique lane (OpenAI-compatible
 * `response_format: { type: "json_schema", json_schema: { strict: true } }`).
 *
 * llama.cpp constrains decoding with GBNF from this schema, so small local
 * models physically cannot emit a wrong verdict, wrong finding type, or a
 * citation outside the allowed repository-file enum. The schema mirrors the
 * exact parser contract in src/lab/brokered-evolution.ts parseCritique and
 * src/lab/critique-evidence.ts (CritiqueFinding) — keep them in sync.
 *
 * Flat by design: no $ref/$defs (llama.cpp JSON-schema-to-GBNF guidance).
 * When allowedCitations is empty the citation items are plain strings; when
 * non-empty every citation (critique-level and per-finding) is constrained to
 * the enum of repository-relative file paths that actually exist.
 */
import { safeRelativePath } from "../forge/evidence.ts";

export interface CritiqueResponseFormat {
  type: "json_schema";
  json_schema: {
    name: string;
    strict: true;
    schema: Record<string, unknown>;
  };
}

export const CRITIQUE_SCHEMA_NAME = "critique_verdict";
export const VERDICT_VALUES = ["support", "challenge", "reject"] as const;
export const FINDING_TYPE_VALUES = ["design", "performance", "reliability", "simplicity", "security", "other"] as const;

/** Sanitize candidate file paths into a deterministic enum of repo-relative paths. */
export function sanitizeAllowedCitations(files: string[] | undefined): string[] {
  if (!files) return [];
  const out: string[] = [];
  for (const raw of files) {
    if (typeof raw !== "string") continue;
    const clean = raw.trim().split("#")[0];
    if (!clean || !safeRelativePath(clean)) continue;
    if (!out.includes(clean)) out.push(clean);
  }
  return out.sort((a, b) => a.localeCompare(b));
}

export function buildCritiqueJsonSchema(options: { allowedCitations?: string[] } = {}): Record<string, unknown> {
  const allowed = sanitizeAllowedCitations(options.allowedCitations);
  const citationItems: Record<string, unknown> = allowed.length > 0 ? { type: "string", enum: allowed } : { type: "string" };
  const stringArray = { type: "array", items: { type: "string" } };
  const citationArray = { type: "array", items: citationItems };
  return {
    type: "object",
    additionalProperties: false,
    required: [
      "verdict", "weaknesses", "missingConsiderations", "citations",
      "suggestedVerification", "confidence", "speculative", "findings",
    ],
    properties: {
      verdict: { type: "string", enum: [...VERDICT_VALUES] },
      weaknesses: stringArray,
      missingConsiderations: stringArray,
      citations: citationArray,
      suggestedVerification: stringArray,
      confidence: { type: "number", minimum: 0, maximum: 1 },
      speculative: { type: "boolean" },
      findings: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["description", "type", "citations", "suggestedVerification"],
          properties: {
            description: { type: "string" },
            type: { type: "string", enum: [...FINDING_TYPE_VALUES] },
            citations: citationArray,
            suggestedVerification: stringArray,
          },
        },
      },
    },
  };
}

export function buildCritiqueResponseFormat(options: { allowedCitations?: string[] } = {}): CritiqueResponseFormat {
  return {
    type: "json_schema",
    json_schema: {
      name: CRITIQUE_SCHEMA_NAME,
      strict: true,
      schema: buildCritiqueJsonSchema(options),
    },
  };
}

/** Citation enum size, for logging/reporting. */
export function critiqueSchemaCitationCount(options: { allowedCitations?: string[] } = {}): number {
  return sanitizeAllowedCitations(options.allowedCitations).length;
}
