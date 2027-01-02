/**
 * Project brain — durable knowledge + verified codebase intelligence.
 *
 * Facts are append-only, provenance-bearing, confidence-graded and never
 * invented: `ingestRunLog` converts explicit recorded failure events into
 * failure lessons so the next mission starts with what the last one learned.
 * Codebase queries go through Forge's verified slices and never claim more
 * than the index proves.
 */
import { gitHead } from "../forge/indexer.ts";
import { readRunLog, verifyRunLog, type RunEvent } from "../evidence/run-log.ts";
import { redact } from "../reporting/events.ts";
import type { KnowledgeFact, KnowledgeFactInput, KnowledgeKind } from "../forge/knowledge.ts";
import type { ContextPackage, DependencyReport, ImpactReport, SymbolHit, TextHit } from "../forge/index.ts";
import type { Workspace } from "./workspace.ts";

export type { KnowledgeFact, KnowledgeFactInput, KnowledgeKind };

export interface IngestResult {
  valid: boolean;
  events: number;
  recorded: KnowledgeFact[];
  skipped: number;
  errors: string[];
}

const FAILURE_EVENT = /fail|error|blocked|abort|reject|decline/i;

function eventText(event: RunEvent): string | null {
  const data = event.data ?? {};
  const raw = data.error ?? data.failureText ?? data.detail ?? data.reason ?? data.message;
  if (typeof raw !== "string") return null;
  const clean = redact(raw).replace(/\s+/g, " ").trim().slice(0, 1000);
  return clean.length >= 8 ? clean : null;
}

function eventSubject(event: RunEvent): string {
  const data = event.data ?? {};
  for (const key of ["targetId", "role", "critic", "stage", "missionId", "kind"]) {
    const value = data[key];
    if (typeof value === "string" && value.trim()) {
      return redact(value.trim().slice(0, 120));
    }
  }
  return event.type.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 120);
}

/** Learn failure lessons from an intact hash-chained run log. A broken chain is refused. */
export async function ingestRunLog(workspace: Workspace): Promise<IngestResult> {
  const verification = await verifyRunLog(workspace.paths.runLog);
  if (!verification.valid) {
    return { valid: false, events: verification.events, recorded: [], skipped: 0, errors: verification.errors };
  }
  let events: RunEvent[] = [];
  try {
    events = await readRunLog(workspace.paths.runLog);
  } catch (error) {
    return {
      valid: false, events: 0, recorded: [], skipped: 0,
      errors: [error instanceof Error ? error.message : String(error)],
    };
  }
  const knowledge = workspace.knowledge();
  const recorded: KnowledgeFact[] = [];
  let skipped = 0;
  try {
    const existing = knowledge.query({ limit: 200, includeSuperseded: true });
    const known = new Set(existing.map((f) => `${f.subject}\0${f.statement}`));
    for (const event of events) {
      if (!FAILURE_EVENT.test(event.type)) continue;
      const statement = eventText(event);
      if (!statement) { skipped += 1; continue; }
      const subject = eventSubject(event);
      const key = `${subject}\0${statement}`;
      if (known.has(key)) { skipped += 1; continue; }
      const commit = typeof event.data?.commit === "string" && /^[a-f0-9]{40,64}$/.test(event.data.commit)
        ? event.data.commit
        : null;
      const fact = knowledge.record({
        kind: "failure-lesson",
        subject,
        statement,
        source: `run-log:${event.seq}`,
        commit,
        evidence: `${workspace.paths.runLog}#${event.seq}`,
        confidence: 0.7,
      });
      known.add(key);
      recorded.push(fact);
    }
  } finally {
    knowledge.close();
  }
  return { valid: true, events: events.length, recorded, skipped, errors: [] };
}

/** Record a provenance-bearing fact. Rejects invalid kinds/confidence fail-closed. */
export function recordFact(workspace: Workspace, input: KnowledgeFactInput): KnowledgeFact {
  const knowledge = workspace.knowledge();
  try {
    return knowledge.record(input);
  } finally {
    knowledge.close();
  }
}

export function facts(
  workspace: Workspace,
  options: { subject?: string; kind?: KnowledgeKind; minConfidence?: number; limit?: number; includeSuperseded?: boolean } = {},
): KnowledgeFact[] {
  const knowledge = workspace.knowledge();
  try {
    return knowledge.query(options);
  } finally {
    knowledge.close();
  }
}

export function knowledgeStats(workspace: Workspace): { facts: number; current: number; superseded: number } {
  const knowledge = workspace.knowledge();
  try {
    return knowledge.stats();
  } finally {
    knowledge.close();
  }
}

export interface BrainSnapshot {
  stats: { facts: number; current: number; superseded: number };
  facts: KnowledgeFact[];
  index: { generation: number; commit: string; files: number; symbols: number; chunks: number; embeddedChunks: number } | null;
  error?: string;
}

export function brainSnapshot(workspace: Workspace, factLimit = 25): BrainSnapshot {
  const stats = knowledgeStats(workspace);
  const currentFacts = facts(workspace, { limit: factLimit });
  try {
    const forge = workspace.forge();
    const index = forge.store.stats();
    forge.close();
    return { stats, facts: currentFacts, index };
  } catch (error) {
    return {
      stats, facts: currentFacts, index: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Verified context for a goal; requires an up-to-date Forge index. */
export async function contextForGoal(workspace: Workspace, goal: string, maxChars = 16_000): Promise<ContextPackage> {
  if (!goal.trim()) throw new Error("goal is required");
  const forge = workspace.forge();
  try {
    const pkg = await forge.investigate.retrieveContext(goal, maxChars);
    if (pkg.commit !== "worktree") {
      const head = await gitHead(workspace.paths.root);
      if (head && head !== "worktree" && pkg.commit && pkg.commit !== head) {
        throw new Error(`forge index is stale (${pkg.commit.slice(0, 12)} vs HEAD ${head.slice(0, 12)}); run "nightshift index"`);
      }
    }
    return pkg;
  } finally {
    forge.close();
  }
}

export async function searchSymbols(workspace: Workspace, query: string, limit = 20): Promise<SymbolHit[]> {
  const forge = workspace.forge();
  try {
    return await forge.discover.searchSymbols(query, limit);
  } finally {
    forge.close();
  }
}

export async function searchText(workspace: Workspace, query: string, limit = 20): Promise<TextHit[]> {
  const forge = workspace.forge();
  try {
    return await forge.discover.searchText(query, limit);
  } finally {
    forge.close();
  }
}

export async function impactOf(workspace: Workspace, files: string[]): Promise<ImpactReport> {
  if (!files.length) throw new Error("at least one file is required");
  const forge = workspace.forge();
  try {
    return await forge.investigate.analyzeImpact(files);
  } finally {
    forge.close();
  }
}

export async function traceDependencies(workspace: Workspace, target: string): Promise<DependencyReport> {
  const forge = workspace.forge();
  try {
    return await forge.investigate.traceDependencies(target);
  } finally {
    forge.close();
  }
}
