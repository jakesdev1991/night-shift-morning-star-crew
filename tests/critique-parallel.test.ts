import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OMEGA_ROLES, runOmegaEvolution, type EvolutionCheckpointState, type EvolutionRoundsDeps, type OmegaProposal } from "../src/lab/evolution-rounds.ts";
import { runEvolutionMission } from "../src/lab/mission.ts";
import { RunLog } from "../src/evidence/run-log.ts";
import { TransactionalCheckpointStore } from "../src/persistence/transactional.ts";
import type { CandidateEvaluation } from "../src/lab/tournament.ts";
import { fourVariants, repoFixture } from "./fixtures.ts";

const fixtureRoot = await repoFixture();
const citation = "src/b.ts";
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const passingEval: CandidateEvaluation = {
  gates: [
    { name: "tests", state: "pass", evidence: "ok" },
    { name: "sonar", state: "pass", evidence: "ok" },
    { name: "review", state: "pass", evidence: "ok" },
  ],
  changedPaths: [citation],
  scores: { maintainability: 0.8, simplicity: 0.8, impact: 0.8 },
};

interface RunStats {
  proposeActive: number;
  proposeMax: number;
  critiqueActive: number;
  critiqueMax: number;
  proposeCalls: number;
  critiqueCalls: number;
  proposeContexts: Array<{ role: string; context: string }>;
  critiqueContexts: Array<{ critic: string; proposalId: string; context: string }>;
  events: Array<{ type: string; data: Record<string, unknown> }>;
}

function makeDeps(overrides: Partial<EvolutionRoundsDeps> = {}, customCritique?: EvolutionRoundsDeps["critique"]): { deps: EvolutionRoundsDeps; stats: RunStats } {
  const stats: RunStats = {
    proposeActive: 0, proposeMax: 0, critiqueActive: 0, critiqueMax: 0,
    proposeCalls: 0, critiqueCalls: 0, proposeContexts: [], critiqueContexts: [], events: [],
  };
  const deps: EvolutionRoundsDeps = {
    mission: { kind: "evolution", goal: "harden evidence", baseCommit: "abc123" },
    context: "SHARED MISSION CONTEXT: src/b.ts",
    repoRoot: fixtureRoot,
    propose: async (role, context) => {
      stats.proposeCalls += 1;
      stats.proposeActive += 1;
      stats.proposeMax = Math.max(stats.proposeMax, stats.proposeActive);
      await sleep(15);
      stats.proposeActive -= 1;
      stats.proposeContexts.push({ role, context });
      return { summary: `${role} proposal`, changes: [{ path: citation, description: "c" }], risks: [], evidenceRefs: [citation] };
    },
    critique: async (critic, proposal, context, options) => {
      stats.critiqueCalls += 1;
      stats.critiqueActive += 1;
      stats.critiqueMax = Math.max(stats.critiqueMax, stats.critiqueActive);
      stats.critiqueContexts.push({ critic, proposalId: proposal.id, context });
      // Deterministic out-of-order completion: later jobs finish sooner.
      const delay = 5 + ((OMEGA_ROLES.indexOf(critic) + (proposal.role.length % 3) * 2) % 5) * 4;
      try {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, delay);
          options?.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("critique aborted")); }, { once: true });
        });
      } finally {
        stats.critiqueActive -= 1;
      }
      return { weaknesses: ["w"], missingConsiderations: [], citations: [citation], verdict: "challenge" as const };
    },
    synthesize: async (proposals) => ({ variants: fourVariants(proposals), originals: proposals as never }),
    evaluate: async () => passingEval,
    maxCandidates: 4,
    onEvent: (type, data) => { stats.events.push({ type, data }); },
    ...overrides,
  };
  if (customCritique) deps.critique = customCritique;
  return { deps, stats };
}

/** Expected deterministic order: active proposals order × OMEGA_ROLES order, skipping self-critique. */
function expectedOrder(proposals: OmegaProposal[]): string[] {
  const out: string[] = [];
  for (const proposal of proposals) {
    for (const critic of OMEGA_ROLES) {
      if (critic === proposal.role) continue;
      out.push(`${proposal.id}:${critic}`);
    }
  }
  return out;
}

test("parallel critique: proposals stay sequential, critique concurrency is bounded, results are deterministic", async () => {
  const { deps, stats } = makeDeps();
  const result = await runOmegaEvolution(deps);
  assert.equal(stats.proposeCalls, 5);
  assert.equal(stats.proposeMax, 1, "proposal generation remains strictly sequential");
  assert.equal(stats.critiqueCalls, 20);
  assert.equal(stats.critiqueMax, 4, "critique concurrency hits the default bound of 4 and never exceeds it");
  assert.equal(result.critiques.length, 20);

  // Deterministic order regardless of completion timing.
  const active = result.proposals.filter((p) => !p.declined);
  assert.deepEqual(result.critiques.map((c) => `${c.proposalId}:${c.criticRole}`), expectedOrder(active));
  // Duplicate prevention: every (proposal, critic) pair is unique.
  assert.equal(new Set(result.critiques.map((c) => `${c.proposalId}:${c.criticRole}`)).size, 20);

  // Shared-context behaviour preserved when no contextFor is supplied.
  assert.equal(stats.proposeContexts.length, 5);
  assert.ok(stats.proposeContexts.every((p) => p.context === deps.context), "propose receives the shared mission context");
  assert.ok(stats.critiqueContexts.every((c) => c.context === deps.context), "critique receives the shared mission context");
  // Every recorded critique carries timing telemetry.
  const critiqueEvents = stats.events.filter((e) => e.type === "evolution.critique");
  assert.equal(critiqueEvents.length, 20);
  assert.ok(critiqueEvents.every((e) => typeof e.data.durationMs === "number"));
  // Synthesis used the deterministic ordered critiques and four variants survived.
  assert.equal(result.synthesis.variants.length, 4);
});

test("parallel critique: contextFor supplies per-role context; shared context still drives synthesis", async () => {
  const seen = { propose: [] as string[], critique: [] as string[], synthesize: [] as string[] };
  const { deps } = makeDeps({
    contextFor: async (stage, role, proposal) => {
      if (stage === "propose") return `ROLE-CONTEXT:propose:${role}`;
      return `ROLE-CONTEXT:critique:${role}:${proposal?.id ?? "none"}`;
    },
    synthesize: async (proposals, _critiques, context) => {
      seen.synthesize.push(context);
      return { variants: fourVariants(proposals), originals: proposals as never };
    },
  });
  const basePropose = deps.propose;
  const baseCritique = deps.critique;
  deps.propose = async (role, context) => { seen.propose.push(context); assert.equal(context, `ROLE-CONTEXT:propose:${role}`); return basePropose(role, context); };
  deps.critique = async (critic, proposal, context, options) => {
    seen.critique.push(context);
    assert.equal(context, `ROLE-CONTEXT:critique:${critic}:${proposal.id}`);
    return baseCritique(critic, proposal, context, options);
  };
  const result = await runOmegaEvolution(deps);
  assert.equal(result.critiques.length, 20);
  assert.equal(seen.propose.length, 5);
  assert.equal(seen.critique.length, 20);
  assert.deepEqual(seen.synthesize, [deps.context], "synthesis still receives the shared mission context in PR4");
});

test("parallel critique: timeout marks the critic unavailable, cancels its request and keeps quorum", async () => {
  const { deps, stats } = makeDeps({ critiqueTimeoutMs: 40, critiqueConcurrency: 4 }, undefined);
  const baseCritique = deps.critique;
  let abortedSignal = false;
  deps.critique = async (critic, proposal, context, options) => {
    if (critic === "performance" && proposal.role === "architect") {
      return new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => { abortedSignal = true; reject(new Error("cancelled")); }, { once: true });
      });
    }
    return baseCritique(critic, proposal, context, options);
  };
  const result = await runOmegaEvolution(deps);
  assert.equal(abortedSignal, true, "timeout aborts the per-job signal");
  assert.equal(result.critiques.length, 19, "timed-out critic is not recorded as a critique");
  assert.ok(!result.critiques.some((c) => c.proposalId === "proposal-architect" && c.criticRole === "performance"));
  const types = stats.events.map((e) => e.type);
  assert.ok(types.includes("evolution.critique_timeout"), "timeout telemetry emitted");
  const timeoutEvent = stats.events.find((e) => e.type === "evolution.critique_timeout")!;
  assert.equal(timeoutEvent.data.timeoutMs, 40);
  assert.ok(types.includes("evolution.critique_failed"));
  // Quorum: proposal-architect still has 3 successful critiques (minimum 3).
  assert.equal(result.critiques.filter((c) => c.proposalId === "proposal-architect").length, 3);
});

test("parallel critique: fatal broker error stops queued jobs, aborts in-flight, persists checkpoint, resume completes without duplicates", async () => {
  const checkpointDir = await mkdtemp(join(tmpdir(), "crit-parallel-ckpt-"));
  let firstCalls = 0;
  let fatalSignalObserved = false;
  const first = makeDeps({ checkpointDir, critiqueConcurrency: 2, critiqueTimeoutMs: 5000 });
  const baseCritique = first.deps.critique;
  let signalHangingStarted: (() => void) | null = null;
  const hangingStarted = new Promise<void>((resolve) => { signalHangingStarted = resolve; });
  first.deps.critique = async (critic, proposal, context, options) => {
    firstCalls += 1;
    // Deterministic ordering: job 1 (performance) completes and is persisted,
    // then worker 1 starts a hanging job. The fatal job (worker 2) waits until
    // that hanging job is in flight before raising the broker hard stop, so
    // the abort assertion does not depend on timers under CI load.
    if (critic === "reliability" && proposal.role === "architect") {
      await hangingStarted;
      await sleep(10);
      throw new Error("broker hard stop: budget exhausted");
    }
    if (critic === "simplicity" || critic === "adversarial") {
      return new Promise((_resolve, reject) => {
        signalHangingStarted?.();
        const safety = setTimeout(() => { reject(new Error("should have been aborted")); }, 4000);
        options?.signal?.addEventListener("abort", () => {
          clearTimeout(safety);
          fatalSignalObserved = true;
          reject(new Error("aborted by fatal"));
        }, { once: true });
      });
    }
    return baseCritique(critic, proposal, context, options);
  };
  await assert.rejects(() => runOmegaEvolution(first.deps), /budget exhausted/);
  assert.ok(firstCalls <= 4, `queued critics never started after the fatal stop (started ${firstCalls}/20)`);
  assert.ok(first.stats.events.some((e) => e.type === "evolution.critique_fatal"));
  assert.ok(first.stats.events.some((e) => e.type === "evolution.critique_skipped"), "unscheduled jobs are logged as skipped");
  assert.ok(fatalSignalObserved, "an in-flight critique was cancelled when the fatal error arrived");

  // Durable checkpoint survived the concurrent abort and holds completed critiques.
  const store = new TransactionalCheckpointStore<EvolutionCheckpointState>(checkpointDir);
  const loaded = await store.load();
  assert.ok(loaded, "checkpoint exists after fatal abort");
  const persisted = loaded!.checkpoint.state.critiques;
  assert.ok(persisted.length >= 1, `at least one completed critique was durably checkpointed (got ${persisted.length})`);
  const persistedPairs = new Set(persisted.map((c) => `${c.proposalId}:${c.criticRole}`));
  assert.equal(persistedPairs.size, persisted.length, "checkpoint critiques are unique");

  // Resume: only the missing critiques run; final result is complete and deterministic.
  let resumeCalls = 0;
  const second = makeDeps({ checkpointDir });
  const resumeBase = second.deps.critique;
  second.deps.critique = async (critic, proposal, context, options) => {
    resumeCalls += 1;
    assert.ok(!persistedPairs.has(`${proposal.id}:${critic}`), "resume never repeats a persisted critique");
    return resumeBase(critic, proposal, context, options);
  };
  const result = await runOmegaEvolution(second.deps);
  assert.equal(resumeCalls, 20 - persisted.length, "only the critiques missing from the checkpoint ran");
  assert.equal(result.critiques.length, 20);
  assert.equal(new Set(result.critiques.map((c) => `${c.proposalId}:${c.criticRole}`)).size, 20);
  const active = result.proposals.filter((p) => !p.declined);
  assert.deepEqual(result.critiques.map((c) => `${c.proposalId}:${c.criticRole}`), expectedOrder(active));
  assert.ok(second.stats.events.some((e) => e.type === "evolution.resume"));
});

test("parallel critique: serialized checkpoint writes stay valid under concurrency", async () => {
  const checkpointDir = await mkdtemp(join(tmpdir(), "crit-parallel-serial-"));
  const { deps } = makeDeps({ checkpointDir, critiqueConcurrency: 4 });
  const result = await runOmegaEvolution(deps);
  assert.equal(result.critiques.length, 20);
  const store = new TransactionalCheckpointStore<EvolutionCheckpointState>(checkpointDir);
  const loaded = await store.load();
  assert.ok(loaded);
  assert.equal(loaded!.checkpoint.state.critiques.length, 20);
  assert.equal(new Set(loaded!.checkpoint.state.critiques.map((c) => `${c.proposalId}:${c.criticRole}`)).size, 20);
  // The checkpoint chain must verify (no torn/partial write corrupted the hash chain).
  assert.equal(loaded!.checkpoint.state.mission.goal, "harden evidence");
});

test("mission: critique lane configuration is logged and forwarded", async () => {
  const logPath = join(await mkdtemp(join(tmpdir(), "crit-lane-log-")), "run.jsonl");
  const log = new RunLog(logPath, "lane-run");
  const contexts: string[] = [];
  const result = await runEvolutionMission({
    mission: { kind: "evolution", goal: "harden evidence in src/b.ts", baseCommit: "abc123" },
    memory: { recall: async () => [] },
    plan: async () => [],
    evaluate: async () => passingEval,
    maxCandidates: 4,
    repoRoot: fixtureRoot,
    runLog: log,
    critiqueConcurrency: 3,
    critiqueTimeoutMs: 15000,
    contextFor: async (stage, role) => { contexts.push(`${stage}:${role}`); return `CTX:${stage}:${role}`; },
    native: {
      propose: async (role: string, context: string) => {
        assert.equal(context, `CTX:propose:${role}`);
        return { summary: `${role} proposal`, changes: [{ path: citation, description: "c" }], risks: [], evidenceRefs: [citation] };
      },
      critique: async (critic: string, proposal: { id: string }, context: string) => {
        assert.equal(context, `CTX:critique:${critic}`);
        return { weaknesses: ["w"], missingConsiderations: [], citations: [citation], verdict: "challenge" as const };
      },
      synthesize: async (proposals: Array<{ id: string }>) => ({ variants: fourVariants(proposals), originals: proposals as never }),
    },
  });
  assert.equal(result.evolution?.critiques.length, 20);
  assert.equal(contexts.filter((c) => c.startsWith("propose:")).length, 5);
  assert.equal(contexts.filter((c) => c.startsWith("critique:")).length, 20);
  const lines = (await readFile(logPath, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { type: string; data: Record<string, unknown> });
  const lane = lines.find((l) => l.type === "mission.critique.lane");
  assert.ok(lane, "mission.critique.lane event recorded");
  assert.equal(lane!.data.concurrency, 3);
  assert.equal(lane!.data.timeoutMs, 15000);
  assert.equal(lane!.data.contextMode, "caller-provided");
});

test("mission: critique timeout defaults to 300s and honors NIGHT_SHIFT_CRITIQUE_TIMEOUT_MS", async () => {
  const laneTimeout = async (): Promise<unknown> => {
    const logPath = join(await mkdtemp(join(tmpdir(), "crit-timeout-log-")), "run.jsonl");
    const log = new RunLog(logPath, "timeout-run");
    await runEvolutionMission({
      mission: { kind: "evolution", goal: "harden evidence in src/b.ts", baseCommit: "abc123" },
      memory: { recall: async () => [] },
      plan: async () => [],
      evaluate: async () => passingEval,
      maxCandidates: 4,
      repoRoot: fixtureRoot,
      runLog: log,
      contextFor: async () => "CTX",
      native: {
        propose: async () => ({ summary: "p", changes: [{ path: citation, description: "c" }], risks: [], evidenceRefs: [citation] }),
        critique: async () => ({ weaknesses: ["w"], missingConsiderations: [], citations: [citation], verdict: "challenge" as const }),
        synthesize: async (proposals: Array<{ id: string }>) => ({ variants: fourVariants(proposals), originals: proposals as never }),
      },
    });
    const lines = (await readFile(logPath, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { type: string; data: Record<string, unknown> });
    const lane = lines.find((l) => l.type === "mission.critique.lane");
    assert.ok(lane, "mission.critique.lane event recorded");
    return lane!.data.timeoutMs;
  };
  const prior = process.env.NIGHT_SHIFT_CRITIQUE_TIMEOUT_MS;
  try {
    delete process.env.NIGHT_SHIFT_CRITIQUE_TIMEOUT_MS;
    assert.equal(await laneTimeout(), 300_000, "provider first-byte timeout is 240s; job timer must outlast it");
    process.env.NIGHT_SHIFT_CRITIQUE_TIMEOUT_MS = "12345";
    assert.equal(await laneTimeout(), 12345);
  } finally {
    if (prior === undefined) delete process.env.NIGHT_SHIFT_CRITIQUE_TIMEOUT_MS;
    else process.env.NIGHT_SHIFT_CRITIQUE_TIMEOUT_MS = prior;
  }
});
