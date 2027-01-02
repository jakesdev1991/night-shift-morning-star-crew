/**
 * Adaptive Mission Director — durable, evidence-ranked, native to the app.
 *
 * A mission is a SQLite-backed record: lifecycle state, candidate targets
 * with evidence, a cycle ledger, a decision ledger (continue / switch /
 * stop, each with a recorded explanation), failure classification with
 * strategy updates, and a cumulative promotion ledger for verified winners
 * on the mission branch. State survives process death; resume re-reads the
 * ledger instead of trusting memory.
 *
 * Authority invariant: no model certifies its own patch. Promotion requires
 * a certifier different from the proposer plus recorded verification
 * evidence. A self-certification attempt is rejected and ledgered.
 *
 * No Hermes, lucifermcp, or external MCP runtime is involved.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type MissionState = "planned" | "running" | "interrupted" | "completed" | "stopped" | "failed";
export type DecisionKind = "continue" | "switch" | "stop";
export type FailureClass =
  | "empty-implementation" | "patch-invalid" | "tests-failed" | "gate-rejected"
  | "provider-stall" | "scope-violation" | "unknown";

export interface EvidenceComponent {
  component: string;
  /** Normalized value in [0, 1]. */
  value: number;
  /** Where this evidence came from (required: un-sourced scores do not rank). */
  source: string;
}

export interface CandidateTarget {
  id: string;
  title: string;
  evidence: EvidenceComponent[];
}

export interface RankedTarget extends CandidateTarget {
  score: number;
  explanation: string;
}

export interface CycleOutcome {
  targetId: string;
  proposer: string;
  /** Identity that verified the result; required for a verified outcome. */
  certifier?: string | null;
  status: "verified" | "failed";
  /** Patch/commit identity of the candidate, when one was produced. */
  patchId?: string | null;
  /** Verification evidence reference (test run, gate result). */
  evidence?: string | null;
  /** Real patch artifact (unified diff) used for a verified outcome. */
  patch?: string | null;
  /** Commit created on the mission branch by a real promotion. */
  commit?: string | null;
  /** Recorded base commit the promoted patch applied to. */
  baseCommit?: string | null;
  failureText?: string | null;
  failureClass?: FailureClass | null;
}

export interface CycleRecord extends CycleOutcome {
  missionId: string;
  cycle: number;
  failureClass: FailureClass | null;
  recordedAt: string;
}

export interface DecisionRecord {
  missionId: string;
  cycle: number;
  kind: DecisionKind;
  targetId: string | null;
  explanation: string;
  strategy: string;
  recordedAt: string;
}

export interface PromotionRecord {
  missionId: string;
  seq: number;
  cycle: number;
  targetId: string;
  patchId: string;
  proposer: string;
  certifier: string;
  evidence: string;
  missionBranch: string;
  /** Resulting commit on the mission branch for a real promotion. */
  commit: string | null;
  /** Recorded base commit the promotion applied to. */
  baseCommit: string | null;
  recordedAt: string;
}

export interface ForgeRefreshRecord {
  missionId: string;
  seq: number;
  cycle: number;
  status: "ok" | "failed";
  expectedCommit: string;
  indexCommit: string | null;
  generation: number | null;
  reason: string | null;
  discovered: number;
  added: number;
  updated: number;
  skipped: number;
  recordedAt: string;
}

export interface TargetChangeRecord {
  missionId: string;
  seq: number;
  targetId: string;
  oldTitle: string | null;
  newTitle: string;
  oldEvidence: string | null;
  newEvidence: string;
  reason: string;
  commit: string | null;
  recordedAt: string;
}

export interface LedgerTarget extends RankedTarget {
  status: string;
}

export interface TargetAdmission {
  targetId: string;
  action: "added" | "updated" | "unchanged" | "skipped";
  reason?: string;
}

export interface MissionRecord {
  id: string;
  goal: string;
  state: MissionState;
  missionBranch: string;
  baseCommit: string | null;
  maxCycles: number;
  cyclesRun: number;
  currentTargetId: string | null;
  strategy: string;
  createdAt: string;
  updatedAt: string;
}

const FAILURE_PATTERNS: Array<[FailureClass, RegExp]> = [
  ["empty-implementation", /empty[_ -]?implementation|no (code|patch|diff) (was )?(produced|returned)|blank output/i],
  ["patch-invalid", /patch (is )?invalid|does not apply|hunk|malformed diff|unparseable/i],
  ["tests-failed", /tests? (failed|failing)|assertion|regression/i],
  ["gate-rejected", /gate (rejected|failed)|sonar|gitleaks|quality gate/i],
  ["provider-stall", /timeout|timed out|stall|rate.?limit|provider.*(down|error)/i],
  ["scope-violation", /out of scope|undeclared file|scope violation/i],
];

export function classifyFailure(text: string | null | undefined): FailureClass {
  if (!text?.trim()) return "unknown";
  for (const [klass, pattern] of FAILURE_PATTERNS) {
    if (pattern.test(text)) return klass;
  }
  return "unknown";
}

const STRATEGY_BY_FAILURE: Record<FailureClass, string> = {
  "empty-implementation": "shrink-scope: split the target into a smaller single-file step",
  "patch-invalid": "change-approach: require a plain unified diff against declared files only",
  "tests-failed": "shrink-scope: add a failing-test-first step before implementation",
  "gate-rejected": "change-approach: address the gate finding before any new feature work",
  "provider-stall": "change-approach: switch provider lane and shorten the cycle budget",
  "scope-violation": "shrink-scope: re-declare the exact file set and reject anything outside it",
  "unknown": "change-approach: gather more evidence before retrying",
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS missions (
  id TEXT PRIMARY KEY, goal TEXT NOT NULL, state TEXT NOT NULL,
  mission_branch TEXT NOT NULL, base_commit TEXT, max_cycles INTEGER NOT NULL,
  cycles_run INTEGER NOT NULL DEFAULT 0, current_target_id TEXT,
  strategy TEXT NOT NULL DEFAULT 'initial: evidence-ranked target selection',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS mission_targets (
  mission_id TEXT NOT NULL, target_id TEXT NOT NULL, title TEXT NOT NULL,
  evidence TEXT NOT NULL, score REAL NOT NULL, status TEXT NOT NULL DEFAULT 'candidate',
  PRIMARY KEY (mission_id, target_id)
);
CREATE TABLE IF NOT EXISTS mission_cycles (
  mission_id TEXT NOT NULL, cycle INTEGER NOT NULL, target_id TEXT NOT NULL,
  proposer TEXT NOT NULL, certifier TEXT, status TEXT NOT NULL,
  patch_id TEXT, evidence TEXT, failure_class TEXT, failure_text TEXT,
  recorded_at TEXT NOT NULL, PRIMARY KEY (mission_id, cycle)
);
CREATE TABLE IF NOT EXISTS mission_decisions (
  mission_id TEXT NOT NULL, cycle INTEGER NOT NULL, kind TEXT NOT NULL,
  target_id TEXT, explanation TEXT NOT NULL, strategy TEXT NOT NULL,
  recorded_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS mission_promotions (
  mission_id TEXT NOT NULL, seq INTEGER NOT NULL, cycle INTEGER NOT NULL,
  target_id TEXT NOT NULL, patch_id TEXT NOT NULL, proposer TEXT NOT NULL,
  certifier TEXT NOT NULL, evidence TEXT NOT NULL, mission_branch TEXT NOT NULL,
  commit_id TEXT, base_commit TEXT,
  recorded_at TEXT NOT NULL, PRIMARY KEY (mission_id, seq)
);
CREATE TABLE IF NOT EXISTS mission_target_changes (
  mission_id TEXT NOT NULL, seq INTEGER NOT NULL, target_id TEXT NOT NULL,
  old_title TEXT, new_title TEXT NOT NULL, old_evidence TEXT, new_evidence TEXT NOT NULL,
  reason TEXT NOT NULL, commit_id TEXT, recorded_at TEXT NOT NULL,
  PRIMARY KEY (mission_id, seq)
);
CREATE TABLE IF NOT EXISTS mission_forge_refreshes (
  mission_id TEXT NOT NULL, seq INTEGER NOT NULL, cycle INTEGER NOT NULL,
  status TEXT NOT NULL, expected_commit TEXT NOT NULL, index_commit TEXT,
  generation INTEGER, reason TEXT, discovered INTEGER NOT NULL DEFAULT 0,
  added INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0, recorded_at TEXT NOT NULL,
  PRIMARY KEY (mission_id, seq)
);
`;

function now(): string {
  return new Date().toISOString();
}

function toMissionRecord(row: Record<string, unknown>): MissionRecord {
  return {
    id: String(row.id), goal: String(row.goal), state: String(row.state) as MissionState,
    missionBranch: String(row.mission_branch),
    baseCommit: row.base_commit == null ? null : String(row.base_commit),
    maxCycles: Number(row.max_cycles),
    cyclesRun: Number(row.cycles_run),
    currentTargetId: row.current_target_id == null ? null : String(row.current_target_id),
    strategy: String(row.strategy), createdAt: String(row.created_at), updatedAt: String(row.updated_at),
  };
}

function scoreEvidence(evidence: EvidenceComponent[]): number {
  if (!evidence.length) return 0;
  return evidence.reduce((sum, e) => sum + e.value, 0) / evidence.length;
}

export class MissionDirector {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(SCHEMA);
    this.ensureColumn("missions", "base_commit", "TEXT");
    this.ensureColumn("mission_promotions", "commit_id", "TEXT");
    this.ensureColumn("mission_promotions", "base_commit", "TEXT");
  }

  /** Additive migration for stores created before Unit 2 promotion columns. */
  private ensureColumn(table: string, column: string, definition: string): void {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!columns.some((entry) => entry.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  close(): void {
    this.db.close();
  }

  createMission(input: { id: string; goal: string; maxCycles?: number; baseCommit?: string | null }): MissionRecord {
    if (!input.id.trim() || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(input.id)) {
      throw new Error("mission: id must be a safe identifier");
    }
    if (!input.goal.trim()) throw new Error("mission: goal is required");
    const maxCycles = input.maxCycles ?? 10;
    if (!Number.isInteger(maxCycles) || maxCycles < 1) throw new Error("mission: maxCycles must be a positive integer");
    const stamp = now();
    this.db
      .prepare(
        `INSERT INTO missions (id, goal, state, mission_branch, base_commit, max_cycles, created_at, updated_at)
         VALUES (?, ?, 'planned', ?, ?, ?, ?, ?)`,
      )
      .run(input.id, input.goal.trim(), `mission/${input.id}`, input.baseCommit?.trim() || null, maxCycles, stamp, stamp);
    return this.mission(input.id)!;
  }

  mission(id: string): MissionRecord | null {
    const row = this.db.prepare("SELECT * FROM missions WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? toMissionRecord(row) : null;
  }

  /** All missions, newest first. Used by the operator status and dashboard. */
  missions(): MissionRecord[] {
    const rows = this.db.prepare("SELECT * FROM missions ORDER BY updated_at DESC, id ASC").all() as Array<Record<string, unknown>>;
    return rows.map(toMissionRecord);
  }

  private requireMission(id: string): MissionRecord {
    const mission = this.mission(id);
    if (!mission) throw new Error(`mission: unknown mission ${id}`);
    return mission;
  }

  private setState(id: string, state: MissionState): void {
    this.db.prepare("UPDATE missions SET state = ?, updated_at = ? WHERE id = ?").run(state, now(), id);
  }

  /** Record the initial base commit for a mission before its first cycle. */
  setBaseCommit(id: string, baseCommit: string): MissionRecord {
    const mission = this.requireMission(id);
    if (!baseCommit.trim()) throw new Error("mission: baseCommit is required");
    if (mission.baseCommit && mission.baseCommit !== baseCommit.trim()) {
      throw new Error(`mission: base commit already recorded as ${mission.baseCommit}`);
    }
    this.db.prepare("UPDATE missions SET base_commit = ?, updated_at = ? WHERE id = ?")
      .run(baseCommit.trim(), now(), id);
    return this.mission(id)!;
  }

  start(id: string): MissionRecord {
    const mission = this.requireMission(id);
    if (mission.state !== "planned" && mission.state !== "interrupted") {
      throw new Error(`mission: cannot start from state ${mission.state}`);
    }
    this.setState(id, "running");
    return this.mission(id)!;
  }

  /** Interrupt a running mission; the ledger is the resume point. */
  interrupt(id: string): MissionRecord {
    const mission = this.requireMission(id);
    if (mission.state !== "running") throw new Error(`mission: cannot interrupt from state ${mission.state}`);
    this.setState(id, "interrupted");
    return this.mission(id)!;
  }

  /** Fail closed: stop a non-terminal mission so no further cycle runs. */
  fail(id: string): MissionRecord {
    const mission = this.requireMission(id);
    if (mission.state === "completed" || mission.state === "stopped" || mission.state === "failed") return mission;
    this.setState(id, "failed");
    return this.mission(id)!;
  }

  /** Operator-requested clean stop. Unlike fail(), records a deliberate halt. */
  stop(id: string): MissionRecord {
    const mission = this.requireMission(id);
    if (mission.state === "completed" || mission.state === "stopped" || mission.state === "failed") return mission;
    this.setState(id, "stopped");
    return this.mission(id)!;
  }

  /** Resume after interruption (or process death) from the durable ledger. */
  resume(id: string): MissionRecord {
    const mission = this.requireMission(id);
    if (mission.state !== "interrupted" && mission.state !== "running") {
      throw new Error(`mission: cannot resume from state ${mission.state}`);
    }
    this.setState(id, "running");
    return this.mission(id)!;
  }

  addTarget(missionId: string, target: CandidateTarget): RankedTarget {
    this.requireMission(missionId);
    if (!target.id.trim() || !target.title.trim()) throw new Error("mission: target id and title are required");
    for (const component of target.evidence) {
      if (!component.source?.trim()) throw new Error("mission: every evidence component needs a source");
      if (!Number.isFinite(component.value) || component.value < 0 || component.value > 1) {
        throw new Error("mission: evidence values must be in [0, 1]");
      }
    }
    const score = scoreEvidence(target.evidence);
    this.db
      .prepare(
        `INSERT INTO mission_targets (mission_id, target_id, title, evidence, score)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(mission_id, target_id) DO UPDATE SET title = excluded.title, evidence = excluded.evidence, score = excluded.score`,
      )
      .run(missionId, target.id, target.title, JSON.stringify(target.evidence), score);
    return { ...target, score, explanation: this.explainScore(target, score) };
  }

  /**
   * Admit a discovered target into the ledger without duplicating a completed,
   * promoted, or existing identity. Existing candidates are updated when their
   * evidence changes, and every update is recorded in the target change log.
   */
  admitTarget(
    missionId: string,
    target: CandidateTarget,
    context: { commit?: string | null; source?: string | null; reason?: string } = {},
  ): TargetAdmission {
    this.requireMission(missionId);
    if (!target.id.trim() || !target.title.trim()) throw new Error("mission: target id and title are required");
    for (const component of target.evidence) {
      if (!component.source?.trim()) throw new Error("mission: every evidence component needs a source");
      if (!Number.isFinite(component.value) || component.value < 0 || component.value > 1) {
        throw new Error("mission: evidence values must be in [0, 1]");
      }
    }
    const existing = this.db
      .prepare("SELECT title, evidence, status FROM mission_targets WHERE mission_id = ? AND target_id = ?")
      .get(missionId, target.id) as { title: string; evidence: string; status: string } | undefined;
    if (existing) {
      const promoted = this.db
        .prepare("SELECT 1 AS found FROM mission_promotions WHERE mission_id = ? AND target_id = ? LIMIT 1")
        .get(missionId, target.id) as { found: number } | undefined;
      if (existing.status === "done" || promoted) {
        return { targetId: target.id, action: "skipped", reason: "target is already completed or promoted" };
      }
      const newEvidence = JSON.stringify(target.evidence);
      if (existing.status === "candidate" && existing.title === target.title && existing.evidence === newEvidence) {
        return { targetId: target.id, action: "unchanged" };
      }
      const score = scoreEvidence(target.evidence);
      this.db
        .prepare("UPDATE mission_targets SET title = ?, evidence = ?, score = ? WHERE mission_id = ? AND target_id = ?")
        .run(target.title, newEvidence, score, missionId, target.id);
      const seqRow = this.db
        .prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM mission_target_changes WHERE mission_id = ?")
        .get(missionId) as { max_seq: number };
      const reason = context.reason ?? context.source ?? "evidence changed";
      this.db
        .prepare(
          `INSERT INTO mission_target_changes (mission_id, seq, target_id, old_title, new_title, old_evidence, new_evidence, reason, commit_id, recorded_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(missionId, Number(seqRow.max_seq) + 1, target.id, existing.title, target.title, existing.evidence, newEvidence, reason, context.commit ?? null, now());
      return { targetId: target.id, action: "updated", reason };
    }
    const score = scoreEvidence(target.evidence);
    this.db
      .prepare(
        `INSERT INTO mission_targets (mission_id, target_id, title, evidence, score)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(missionId, target.id, target.title, JSON.stringify(target.evidence), score);
    return { targetId: target.id, action: "added" };
  }

  private explainScore(target: CandidateTarget, score: number): string {
    if (!target.evidence.length) return `${target.id}: no evidence recorded, score 0`;
    const parts = target.evidence.map((e) => `${e.component}=${e.value.toFixed(2)} (${e.source})`);
    return `${target.id}: score ${score.toFixed(3)} from ${parts.join(", ")}`;
  }

  /** All ledger targets with their status (candidate or done). */
  targets(missionId: string): LedgerTarget[] {
    const rows = this.db
      .prepare("SELECT * FROM mission_targets WHERE mission_id = ? ORDER BY target_id")
      .all(missionId) as Array<Record<string, unknown>>;
    return rows.map((row) => {
      const target: CandidateTarget = {
        id: String(row.target_id), title: String(row.title),
        evidence: JSON.parse(String(row.evidence)) as EvidenceComponent[],
      };
      const score = Number(row.score);
      return {
        ...target, score, explanation: this.explainScore(target, score), status: String(row.status),
      };
    });
  }

  targetChanges(missionId: string): TargetChangeRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM mission_target_changes WHERE mission_id = ? ORDER BY seq")
      .all(missionId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      missionId, seq: Number(row.seq), targetId: String(row.target_id),
      oldTitle: row.old_title == null ? null : String(row.old_title),
      newTitle: String(row.new_title),
      oldEvidence: row.old_evidence == null ? null : String(row.old_evidence),
      newEvidence: String(row.new_evidence),
      reason: String(row.reason),
      commit: row.commit_id == null ? null : String(row.commit_id),
      recordedAt: String(row.recorded_at),
    }));
  }

  recordForgeRefresh(
    missionId: string,
    input: {
      cycle: number;
      status: "ok" | "failed";
      expectedCommit: string;
      indexCommit?: string | null;
      generation?: number | null;
      reason?: string | null;
      discovered?: number;
      added?: number;
      updated?: number;
      skipped?: number;
    },
  ): ForgeRefreshRecord {
    this.requireMission(missionId);
    const seqRow = this.db
      .prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM mission_forge_refreshes WHERE mission_id = ?")
      .get(missionId) as { max_seq: number };
    const seq = Number(seqRow.max_seq) + 1;
    const recordedAt = now();
    this.db
      .prepare(
        `INSERT INTO mission_forge_refreshes (mission_id, seq, cycle, status, expected_commit, index_commit, generation, reason, discovered, added, updated, skipped, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        missionId, seq, input.cycle, input.status, input.expectedCommit,
        input.indexCommit ?? null, input.generation ?? null, input.reason ?? null,
        input.discovered ?? 0, input.added ?? 0, input.updated ?? 0, input.skipped ?? 0, recordedAt,
      );
    return {
      missionId, seq, cycle: input.cycle, status: input.status,
      expectedCommit: input.expectedCommit,
      indexCommit: input.indexCommit ?? null,
      generation: input.generation ?? null,
      reason: input.reason ?? null,
      discovered: input.discovered ?? 0,
      added: input.added ?? 0,
      updated: input.updated ?? 0,
      skipped: input.skipped ?? 0,
      recordedAt,
    };
  }

  forgeRefreshes(missionId: string): ForgeRefreshRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM mission_forge_refreshes WHERE mission_id = ? ORDER BY seq")
      .all(missionId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      missionId, seq: Number(row.seq), cycle: Number(row.cycle),
      status: String(row.status) as "ok" | "failed",
      expectedCommit: String(row.expected_commit),
      indexCommit: row.index_commit == null ? null : String(row.index_commit),
      generation: row.generation == null ? null : Number(row.generation),
      reason: row.reason == null ? null : String(row.reason),
      discovered: Number(row.discovered), added: Number(row.added),
      updated: Number(row.updated), skipped: Number(row.skipped),
      recordedAt: String(row.recorded_at),
    }));
  }

  /** Deterministic evidence ranking: score desc, target id asc on ties. */
  rankTargets(missionId: string): RankedTarget[] {
    const rows = this.db
      .prepare("SELECT * FROM mission_targets WHERE mission_id = ? AND status = 'candidate'")
      .all(missionId) as Array<Record<string, unknown>>;
    return rows
      .map((row) => {
        const target: CandidateTarget = {
          id: String(row.target_id), title: String(row.title),
          evidence: JSON.parse(String(row.evidence)) as EvidenceComponent[],
        };
        const score = Number(row.score);
        return { ...target, score, explanation: this.explainScore(target, score) };
      })
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  }

  /**
   * Select the next target by recorded evidence and ledger the decision,
   * including why runners-up lost. Returns null when no candidate remains.
   */
  selectTarget(missionId: string, kind: DecisionKind = "continue"): RankedTarget | null {
    const mission = this.requireMission(missionId);
    const ranked = this.rankTargets(missionId);
    if (!ranked.length) {
      this.recordDecision(missionId, mission.cyclesRun, "stop", null,
        "No candidate targets remain; stopping instead of inventing work.", mission.strategy);
      this.setState(missionId, "completed");
      return null;
    }
    const [winner, ...runnersUp] = ranked;
    const explanation =
      `Selected ${winner.id} by evidence. ${winner.explanation}.` +
      (runnersUp.length ? ` Runners-up: ${runnersUp.map((r) => r.explanation).join("; ")}.` : " No other candidates.");
    this.db.prepare("UPDATE missions SET current_target_id = ?, updated_at = ? WHERE id = ?")
      .run(winner.id, now(), missionId);
    this.recordDecision(missionId, mission.cyclesRun, kind, winner.id, explanation, mission.strategy);
    return winner;
  }

  private recordDecision(
    missionId: string, cycle: number, kind: DecisionKind,
    targetId: string | null, explanation: string, strategy: string,
  ): DecisionRecord {
    const recordedAt = now();
    this.db
      .prepare(
        `INSERT INTO mission_decisions (mission_id, cycle, kind, target_id, explanation, strategy, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(missionId, cycle, kind, targetId, explanation, strategy, recordedAt);
    return { missionId, cycle, kind, targetId, explanation, strategy, recordedAt };
  }

  decisions(missionId: string): DecisionRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM mission_decisions WHERE mission_id = ? ORDER BY rowid")
      .all(missionId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      missionId, cycle: Number(row.cycle), kind: String(row.kind) as DecisionKind,
      targetId: row.target_id == null ? null : String(row.target_id),
      explanation: String(row.explanation), strategy: String(row.strategy),
      recordedAt: String(row.recorded_at),
    }));
  }

  cycles(missionId: string): CycleRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM mission_cycles WHERE mission_id = ? ORDER BY cycle")
      .all(missionId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      missionId, cycle: Number(row.cycle), targetId: String(row.target_id),
      proposer: String(row.proposer),
      certifier: row.certifier == null ? null : String(row.certifier),
      status: String(row.status) as CycleOutcome["status"],
      patchId: row.patch_id == null ? null : String(row.patch_id),
      evidence: row.evidence == null ? null : String(row.evidence),
      failureClass: row.failure_class == null ? null : (String(row.failure_class) as FailureClass),
      failureText: row.failure_text == null ? null : String(row.failure_text),
      recordedAt: String(row.recorded_at),
    }));
  }

  /**
   * Record one cycle outcome, classify any failure, update strategy on
   * repeated failure classes, and ledger the continue/switch/stop decision
   * with its explanation. Verified outcomes are promoted cumulatively.
   */
  recordCycle(missionId: string, outcome: CycleOutcome): { cycle: CycleRecord; decision: DecisionRecord; promotion: PromotionRecord | null } {
    const mission = this.requireMission(missionId);
    if (mission.state !== "running") throw new Error(`mission: cannot record a cycle while ${mission.state}`);
    if (!outcome.proposer?.trim()) throw new Error("mission: proposer identity is required");
    const cycleNumber = mission.cyclesRun + 1;
    const failureClass = outcome.status === "failed"
      ? outcome.failureClass ?? classifyFailure(outcome.failureText)
      : null;

    // Authority: a verified outcome needs an independent certifier.
    let promotion: PromotionRecord | null = null;
    let rejected: string | null = null;
    if (outcome.status === "verified") {
      if (!outcome.certifier?.trim()) rejected = "verified outcome without a certifier";
      else if (outcome.certifier === outcome.proposer) rejected = `self-certification by ${outcome.proposer} refused`;
      else if (!outcome.patchId?.trim()) rejected = "verified outcome without a patch identity";
      else if (!outcome.evidence?.trim()) rejected = "verified outcome without verification evidence";
      else if (mission.baseCommit) {
        if (typeof outcome.patch !== "string" || !outcome.patch.trim()) {
          rejected = "verified outcome without a real patch artifact (a patch id is not a patch)";
        } else if (!/^(diff --git |--- .+\r?\n\+\+\+ )/m.test(outcome.patch)) {
          rejected = "verified outcome patch artifact is not a unified diff";
        } else if (!outcome.commit || !/^[a-f0-9]{40,64}$/.test(outcome.commit)) {
          rejected = "verified outcome without a promoted commit on the mission branch";
        }
      }
    }
    const rejectedClass: FailureClass = rejected && /patch|promoted commit/i.test(rejected)
      ? "patch-invalid"
      : "gate-rejected";

    const recordedAt = now();
    this.db
      .prepare(
        `INSERT INTO mission_cycles (mission_id, cycle, target_id, proposer, certifier, status, patch_id, evidence, failure_class, failure_text, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        missionId, cycleNumber, outcome.targetId, outcome.proposer, outcome.certifier ?? null,
        rejected ? "failed" : outcome.status, outcome.patchId ?? null, outcome.evidence ?? null,
        rejected ? rejectedClass : failureClass, rejected ?? outcome.failureText ?? null, recordedAt,
      );
    this.db.prepare("UPDATE missions SET cycles_run = ?, updated_at = ? WHERE id = ?")
      .run(cycleNumber, recordedAt, missionId);

    const cycle: CycleRecord = {
      ...outcome, missionId, cycle: cycleNumber,
      status: rejected ? "failed" : outcome.status,
      failureClass: rejected ? rejectedClass : failureClass,
      failureText: rejected ?? outcome.failureText ?? null, recordedAt,
    };

    if (outcome.status === "verified" && !rejected) {
      promotion = this.promote(mission, cycle, outcome.baseCommit ?? mission.baseCommit ?? null, outcome.commit ?? null);
      this.db.prepare("UPDATE mission_targets SET status = 'done' WHERE mission_id = ? AND target_id = ?")
        .run(missionId, outcome.targetId);
    }

    const decision = this.decide(missionId, cycle, rejected);
    return { cycle, decision, promotion };
  }

  private promote(mission: MissionRecord, cycle: CycleRecord, baseCommit: string | null, commit: string | null): PromotionRecord {
    const row = this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM mission_promotions WHERE mission_id = ?")
      .get(mission.id) as { max_seq: number };
    const seq = Number(row.max_seq) + 1;
    const recordedAt = now();
    this.db
      .prepare(
        `INSERT INTO mission_promotions (mission_id, seq, cycle, target_id, patch_id, proposer, certifier, evidence, mission_branch, commit_id, base_commit, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(mission.id, seq, cycle.cycle, cycle.targetId, cycle.patchId!, cycle.proposer,
        cycle.certifier!, cycle.evidence!, mission.missionBranch, commit, baseCommit, recordedAt);
    if (commit) {
      // Advance the recorded base so the next cycle runs against this commit.
      this.db.prepare("UPDATE missions SET base_commit = ?, updated_at = ? WHERE id = ?")
        .run(commit, recordedAt, mission.id);
    }
    return {
      missionId: mission.id, seq, cycle: cycle.cycle, targetId: cycle.targetId,
      patchId: cycle.patchId!, proposer: cycle.proposer, certifier: cycle.certifier!,
      evidence: cycle.evidence!, missionBranch: mission.missionBranch,
      commit, baseCommit, recordedAt,
    };
  }

  promotions(missionId: string): PromotionRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM mission_promotions WHERE mission_id = ? ORDER BY seq")
      .all(missionId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      missionId, seq: Number(row.seq), cycle: Number(row.cycle),
      targetId: String(row.target_id), patchId: String(row.patch_id),
      proposer: String(row.proposer), certifier: String(row.certifier),
      evidence: String(row.evidence), missionBranch: String(row.mission_branch),
      commit: row.commit_id == null ? null : String(row.commit_id),
      baseCommit: row.base_commit == null ? null : String(row.base_commit),
      recordedAt: String(row.recorded_at),
    }));
  }

  private decide(missionId: string, cycle: CycleRecord, rejected: string | null): DecisionRecord {
    const mission = this.requireMission(missionId);
    const history = this.cycles(missionId);
    const remaining = this.rankTargets(missionId).filter((t) => t.id !== cycle.targetId || cycle.status === "failed");

    if (mission.cyclesRun >= mission.maxCycles) {
      const decision = this.recordDecision(missionId, cycle.cycle, "stop", null,
        `Cycle budget exhausted (${mission.cyclesRun}/${mission.maxCycles}); stopping with ${this.promotions(missionId).length} cumulative promotion(s) on ${mission.missionBranch}.`,
        mission.strategy);
      this.setState(missionId, "completed");
      return decision;
    }

    if (cycle.status === "verified") {
      if (!remaining.length) {
        const decision = this.recordDecision(missionId, cycle.cycle, "stop", null,
          `Target ${cycle.targetId} verified and promoted; no candidate targets remain.`, mission.strategy);
        this.setState(missionId, "completed");
        return decision;
      }
      return this.recordDecision(missionId, cycle.cycle, "continue", remaining[0].id,
        `Target ${cycle.targetId} verified by ${cycle.certifier} and promoted cumulatively; continuing with next evidence-ranked target ${remaining[0].id}.`,
        mission.strategy);
    }

    const klass = cycle.failureClass ?? "unknown";
    const sameClass = history.filter((c) => c.failureClass === klass).length;
    let strategy = mission.strategy;
    if (sameClass >= 2) {
      strategy = STRATEGY_BY_FAILURE[klass];
      this.db.prepare("UPDATE missions SET strategy = ?, updated_at = ? WHERE id = ?")
        .run(strategy, now(), missionId);
    }
    const prefix = rejected
      ? `Promotion refused: ${rejected}. `
      : `Cycle failed (${klass}). `;
    if (sameClass >= 3 && remaining.some((t) => t.id !== cycle.targetId)) {
      const next = remaining.find((t) => t.id !== cycle.targetId)!;
      this.db.prepare("UPDATE missions SET current_target_id = ?, updated_at = ? WHERE id = ?")
        .run(next.id, now(), missionId);
      return this.recordDecision(missionId, cycle.cycle, "switch", next.id,
        `${prefix}${sameClass} failures of class ${klass} on ${cycle.targetId}; switching to ${next.id} instead of retrying identically. Strategy: ${strategy}.`,
        strategy);
    }
    return this.recordDecision(missionId, cycle.cycle, "continue", cycle.targetId,
      `${prefix}Failure class ${klass} seen ${sameClass} time(s); continuing on ${cycle.targetId}. Strategy: ${strategy}.`,
      strategy);
  }
}
