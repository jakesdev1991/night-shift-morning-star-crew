/**
 * Native Forge — persistent project knowledge.
 *
 * Append-only facts learned across runs: decisions, failure lessons,
 * verified invariants, and unknowns. Every fact carries provenance (who or
 * what recorded it, at which commit, with which evidence reference) and a
 * confidence in [0, 1]. Facts are never edited in place; a correction
 * supersedes the earlier fact and keeps the audit trail. Queries are
 * bounded and malformed input fails closed with an error, never a guess.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type KnowledgeKind = "decision" | "failure-lesson" | "invariant" | "unknown" | "observation";

export interface KnowledgeFactInput {
  kind: KnowledgeKind;
  /** What the fact is about, e.g. a file, symbol, or subsystem name. */
  subject: string;
  statement: string;
  /** Who or what recorded it (agent id, human, tool). Required. */
  source: string;
  /** Commit the fact was observed at, when known. */
  commit?: string | null;
  /** Evidence reference (run id, PR, file:line, log path). */
  evidence?: string | null;
  /** Confidence in [0, 1]. Required: ungraded facts are not stored. */
  confidence: number;
  /** Id of a fact this one supersedes, when correcting the record. */
  supersedes?: number | null;
}

export interface KnowledgeFact extends Required<Omit<KnowledgeFactInput, "commit" | "evidence" | "supersedes">> {
  id: number;
  commit: string | null;
  evidence: string | null;
  supersedes: number | null;
  /** Id of the fact that superseded this one, or null while current. */
  supersededBy: number | null;
  recordedAt: string;
}

const KINDS: ReadonlySet<string> = new Set(["decision", "failure-lesson", "invariant", "unknown", "observation"]);
const MAX_LIMIT = 200;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS knowledge_facts (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  subject TEXT NOT NULL,
  statement TEXT NOT NULL,
  source TEXT NOT NULL,
  commit_sha TEXT,
  evidence TEXT,
  confidence REAL NOT NULL,
  supersedes INTEGER,
  superseded_by INTEGER,
  recorded_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_knowledge_subject ON knowledge_facts(subject);
CREATE INDEX IF NOT EXISTS idx_knowledge_kind ON knowledge_facts(kind);
`;

function validate(input: KnowledgeFactInput): void {
  if (!KINDS.has(input.kind)) throw new Error(`knowledge: unknown kind ${JSON.stringify(input.kind)}`);
  if (!input.subject?.trim()) throw new Error("knowledge: subject is required");
  if (!input.statement?.trim()) throw new Error("knowledge: statement is required");
  if (!input.source?.trim()) throw new Error("knowledge: source (provenance) is required");
  if (typeof input.confidence !== "number" || !Number.isFinite(input.confidence) || input.confidence < 0 || input.confidence > 1) {
    throw new Error("knowledge: confidence must be a finite number in [0, 1]");
  }
  if (input.subject.length > 512 || input.statement.length > 8192) {
    throw new Error("knowledge: subject/statement exceeds bounds");
  }
}

interface FactRow {
  id: number; kind: string; subject: string; statement: string; source: string;
  commit_sha: string | null; evidence: string | null; confidence: number;
  supersedes: number | null; superseded_by: number | null; recorded_at: string;
}

function toFact(row: FactRow): KnowledgeFact {
  return {
    id: row.id,
    kind: row.kind as KnowledgeKind,
    subject: row.subject,
    statement: row.statement,
    source: row.source,
    commit: row.commit_sha,
    evidence: row.evidence,
    confidence: row.confidence,
    supersedes: row.supersedes,
    supersededBy: row.superseded_by,
    recordedAt: row.recorded_at,
  };
}

export class ProjectKnowledge {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  /** Append a fact. Returns the stored fact with its id. */
  record(input: KnowledgeFactInput): KnowledgeFact {
    validate(input);
    const recordedAt = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (input.supersedes != null) {
        const prior = this.db.prepare("SELECT id, superseded_by FROM knowledge_facts WHERE id = ?").get(input.supersedes) as
          | { id: number; superseded_by: number | null }
          | undefined;
        if (!prior) throw new Error(`knowledge: cannot supersede missing fact ${input.supersedes}`);
        if (prior.superseded_by != null) {
          throw new Error(`knowledge: fact ${input.supersedes} already superseded by ${prior.superseded_by}`);
        }
      }
      const result = this.db
        .prepare(
          `INSERT INTO knowledge_facts (kind, subject, statement, source, commit_sha, evidence, confidence, supersedes, superseded_by, recorded_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
        )
        .run(
          input.kind, input.subject.trim(), input.statement.trim(), input.source.trim(),
          input.commit ?? null, input.evidence ?? null, input.confidence, input.supersedes ?? null, recordedAt,
        );
      const id = Number(result.lastInsertRowid);
      if (input.supersedes != null) {
        this.db.prepare("UPDATE knowledge_facts SET superseded_by = ? WHERE id = ?").run(id, input.supersedes);
      }
      this.db.exec("COMMIT");
      return this.get(id)!;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  get(id: number): KnowledgeFact | null {
    const row = this.db.prepare("SELECT * FROM knowledge_facts WHERE id = ?").get(id) as FactRow | undefined;
    return row ? toFact(row) : null;
  }

  /**
   * Bounded query. By default only current (non-superseded) facts return;
   * pass includeSuperseded to see the full audit trail.
   */
  query(options: {
    subject?: string;
    kind?: KnowledgeKind;
    minConfidence?: number;
    includeSuperseded?: boolean;
    limit?: number;
  } = {}): KnowledgeFact[] {
    if (options.kind !== undefined && !KINDS.has(options.kind)) {
      throw new Error(`knowledge: unknown kind ${JSON.stringify(options.kind)}`);
    }
    const limit = Math.min(Math.max(options.limit ?? 50, 1), MAX_LIMIT);
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (!options.includeSuperseded) clauses.push("superseded_by IS NULL");
    if (options.subject !== undefined) { clauses.push("subject = ?"); params.push(options.subject); }
    if (options.kind !== undefined) { clauses.push("kind = ?"); params.push(options.kind); }
    if (options.minConfidence !== undefined) { clauses.push("confidence >= ?"); params.push(options.minConfidence); }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM knowledge_facts ${where} ORDER BY id DESC LIMIT ?`)
      .all(...params, limit) as unknown as FactRow[];
    return rows.map(toFact);
  }

  /** Full supersession chain for a fact, oldest first. */
  history(id: number): KnowledgeFact[] {
    const chain: KnowledgeFact[] = [];
    let current = this.get(id);
    if (!current) return chain;
    while (current.supersedes != null) {
      const prior = this.get(current.supersedes);
      if (!prior) break;
      current = prior;
    }
    let node: KnowledgeFact | null = current;
    while (node) {
      chain.push(node);
      node = node.supersededBy != null ? this.get(node.supersededBy) : null;
    }
    return chain;
  }

  stats(): { facts: number; current: number; superseded: number } {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS facts,
                SUM(CASE WHEN superseded_by IS NULL THEN 1 ELSE 0 END) AS current_count,
                SUM(CASE WHEN superseded_by IS NOT NULL THEN 1 ELSE 0 END) AS superseded_count
         FROM knowledge_facts`,
      )
      .get() as { facts: number; current_count: number | null; superseded_count: number | null };
    return { facts: row.facts, current: row.current_count ?? 0, superseded: row.superseded_count ?? 0 };
  }
}
