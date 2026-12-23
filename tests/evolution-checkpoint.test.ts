import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOmegaEvolution, type EvolutionRoundsDeps } from "../src/lab/evolution-rounds.ts";
import { runEvolutionMission } from "../src/lab/mission.ts";
import { RunLog, verifyRunLog } from "../src/evidence/run-log.ts";
import type { CandidateEvaluation } from "../src/lab/tournament.ts";
import { fourVariants, repoFixture } from "./fixtures.ts";

const fixtureRoot = await repoFixture();
const citation = "src/b.ts";

const passingEval: CandidateEvaluation = {
  gates: [
    { name: "tests", state: "pass", evidence: "ok" },
    { name: "sonar", state: "pass", evidence: "ok" },
    { name: "review", state: "pass", evidence: "ok" },
  ],
  changedPaths: [citation],
  scores: { maintainability: 0.8, simplicity: 0.8, impact: 0.8 },
};

function makeRun(overrides: Partial<EvolutionRoundsDeps> = {}, checkpointDir?: string) {
  const counts = { propose: 0, critique: 0, synthesize: 0, evaluate: 0 };
  const events: Array<{ type: string; data: Record<string, unknown> }> = [];
  const deps: EvolutionRoundsDeps = {
    mission: { kind: "evolution", goal: "harden checkpoint recovery", baseCommit: "abc123" },
    context: "ctx",
    repoRoot: fixtureRoot,
    checkpointDir,
    onEvent: (type, data) => { events.push({ type, data }); },
    propose: async (role) => {
      counts.propose += 1;
      return {
        summary: `${role} proposal`,
        changes: [{ path: citation, description: `${role} change` }],
        risks: [],
        evidenceRefs: [citation],
      };
    },
    critique: async () => {
      counts.critique += 1;
      return { weaknesses: ["w"], missingConsiderations: [], citations: [citation], verdict: "challenge" as const };
    },
    synthesize: async (proposals) => {
      counts.synthesize += 1;
      return { variants: fourVariants(proposals), originals: proposals };
    },
    evaluate: async () => {
      counts.evaluate += 1;
      return passingEval;
    },
    ...overrides,
  };
  return { deps, counts, events };
}

async function checkpointDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "evo-ckpt-"));
}

function killOnNthEvent(events: string[], target: string, n: number): (type: string) => void {
  let seen = 0;
  return (type: string) => {
    events.push(type);
    if (type === target) {
      seen += 1;
      if (seen === n) throw new Error(`killed on ${target} #${n}`);
    }
  };
}

test("kill mid-critique resumes without redoing proposals or finished critiques", async () => {
  const dir = await checkpointDir();
  const killed = makeRun({ onEvent: killOnNthEvent([], "evolution.critique", 3) }, dir);
  await assert.rejects(() => runOmegaEvolution(killed.deps), /killed on evolution\.critique #3/);
  assert.equal(killed.counts.propose, 5, "first run finished all proposals");

  const resumed = makeRun({}, dir);
  const result = await runOmegaEvolution(resumed.deps);
  assert.equal(resumed.counts.propose, 0, "durable proposals are never regenerated");
  assert.equal(resumed.counts.critique, 17, "only the unfinished critiques run");
  assert.equal(result.critiques.length, 20);
  const pairs = new Set(result.critiques.map((c) => `${c.proposalId}:${c.criticRole}`));
  assert.equal(pairs.size, 20, "no critique pair is duplicated");
  assert.equal(result.tournament.status, "selected");
  const resumeEvent = resumed.events.find((e) => e.type === "evolution.resume");
  assert.ok(resumeEvent, "resume is recorded in the audit stream");
  assert.equal((resumeEvent.data.proposals as string[]).length, 5);
  assert.equal((resumeEvent.data.critiques as string[]).length, 3);
});

test("kill during synthesis safely regenerates it and finishes", async () => {
  const dir = await checkpointDir();
  const killed = makeRun({
    synthesize: async () => { throw new Error("killed during synthesis"); },
  }, dir);
  await assert.rejects(() => runOmegaEvolution(killed.deps), /killed during synthesis/);
  assert.equal(killed.counts.critique, 20);

  const resumed = makeRun({}, dir);
  const result = await runOmegaEvolution(resumed.deps);
  assert.equal(resumed.counts.propose, 0);
  assert.equal(resumed.counts.critique, 0, "all twenty critiques restored from the checkpoint");
  assert.equal(resumed.counts.synthesize, 1, "synthesis is regenerated once");
  assert.equal(result.synthesis.variants.length, 4);
  assert.equal(result.tournament.status, "selected");
});

test("a completed synthesis is reused on resume instead of paying for it again", async () => {
  const dir = await checkpointDir();
  const killed = makeRun({ onEvent: killOnNthEvent([], "evolution.variant", 1) }, dir);
  await assert.rejects(() => runOmegaEvolution(killed.deps), /killed on evolution\.variant #1/);
  assert.equal(killed.counts.synthesize, 1);

  const resumed = makeRun({}, dir);
  const result = await runOmegaEvolution(resumed.deps);
  assert.equal(resumed.counts.propose, 0);
  assert.equal(resumed.counts.critique, 0);
  assert.equal(resumed.counts.synthesize, 0, "completed synthesis is reused, not regenerated");
  assert.equal(result.synthesis.variants.length, 4);
  assert.equal(result.tournament.status, "selected");
  assert.ok(resumed.events.some((e) => e.type === "evolution.synthesis_reused"));
});

test("a corrupt latest checkpoint falls back to the last valid prior checkpoint", async () => {
  const dir = await checkpointDir();
  const killed = makeRun({ onEvent: killOnNthEvent([], "evolution.critique", 4) }, dir);
  await assert.rejects(() => runOmegaEvolution(killed.deps), /killed on evolution\.critique #4/);
  const files = await readdir(join(dir, "checkpoints"));
  const latest = files.sort((a, b) => Number(b.split("-")[0]) - Number(a.split("-")[0]))[0];
  await writeFile(join(dir, "checkpoints", latest), "{corrupted checkpoint", "utf8");

  const resumed = makeRun({}, dir);
  const result = await runOmegaEvolution(resumed.deps);
  assert.equal(resumed.counts.propose, 0, "valid prior checkpoint still avoids regenerating proposals");
  assert.equal(resumed.counts.critique, 17, "falls back to the checkpoint before the corrupted one (3 critiques durable)");
  assert.equal(result.critiques.length, 20);
  assert.equal(result.tournament.status, "selected");
});

test("a checkpoint from a different mission is ignored", async () => {
  const dir = await checkpointDir();
  await runOmegaEvolution(makeRun({}, dir).deps);
  const other = makeRun({ mission: { kind: "evolution", goal: "a completely different goal", baseCommit: "def456" } }, dir);
  const result = await runOmegaEvolution(other.deps);
  assert.equal(other.counts.propose, 5, "foreign checkpoint contributes nothing");
  assert.equal(result.critiques.length, 20);
  assert.ok(other.events.some((e) => e.type === "evolution.checkpoint_ignored"));
});

test("a durable role failure is not re-attempted on resume", async () => {
  const dir = await checkpointDir();
  const failing = async (role: string) => {
    if (role === "performance") throw new Error("provider down");
    return {
      summary: `${role} proposal`,
      changes: [{ path: citation, description: "c" }],
      risks: [],
      evidenceRefs: [citation],
    };
  };
  const killed = makeRun({
    propose: failing,
    onEvent: killOnNthEvent([], "evolution.critique", 2),
  }, dir);
  await assert.rejects(() => runOmegaEvolution(killed.deps), /killed on evolution\.critique #2/);

  const resumed = makeRun({ propose: failing }, dir);
  const result = await runOmegaEvolution(resumed.deps);
  assert.equal(resumed.counts.propose, 0, "failed and succeeded roles are both durable outcomes");
  assert.equal(result.proposals.length, 4);
  assert.equal(result.critiques.length, 16);
  assert.equal(result.tournament.status, "selected");
});

test("native mission with a checkpoint directory resumes after a fatal abort", async () => {
  const dir = await checkpointDir();
  const intent = "harden the run log";
  const proposal = (role: string) => ({
    summary: `${role} proposal`,
    changes: [{ path: citation, description: "c" }],
    risks: [],
    evidenceRefs: [citation],
  });
  const critiqued = () => ({
    weaknesses: ["w"], missingConsiderations: [], citations: [citation], verdict: "challenge" as const,
  });

  const logPath = join(dir, "run.jsonl");
  const firstCounts = { propose: 0, critique: 0, synthesize: 0 };
  let critiqueCalls = 0;
  await assert.rejects(
    runEvolutionMission({
      mission: { kind: "evolution", goal: intent, baseCommit: "abc123" },
      memory: { recall: async () => [] },
      plan: async () => { throw new Error("planner must not run in native mode"); },
      evaluate: async () => passingEval,
      maxCandidates: 4,
      repoRoot: fixtureRoot,
      checkpointDir: join(dir, "ckpt"),
      runLog: new RunLog(logPath, "resume-run"),
      native: {
        propose: async (role: string) => { firstCounts.propose += 1; return proposal(role); },
        critique: async () => {
          firstCounts.critique += 1;
          critiqueCalls += 1;
          if (critiqueCalls === 4) throw new Error("broker hard stop: budget exhausted");
          return critiqued();
        },
        synthesize: async (proposals: Array<{ id: string }>) => {
          firstCounts.synthesize += 1;
          return { variants: fourVariants(proposals), originals: proposals as never };
        },
      },
    }),
    /budget exhausted/,
  );
  assert.equal(firstCounts.propose, 5);
  assert.equal(firstCounts.critique, 4, "the fatal stop ends the critique stage immediately");
  assert.equal((await verifyRunLog(logPath)).valid, true);
  const firstLog = await readFile(logPath, "utf8");
  assert.match(firstLog, /evolution\.proposal/);
  assert.match(firstLog, /evolution\.failed/);

  const logPath2 = join(dir, "run2.jsonl");
  const secondCounts = { propose: 0, critique: 0, synthesize: 0 };
  const result = await runEvolutionMission({
    mission: { kind: "evolution", goal: intent, baseCommit: "abc123" },
    memory: { recall: async () => [] },
    plan: async () => { throw new Error("planner must not run in native mode"); },
    evaluate: async () => passingEval,
    maxCandidates: 4,
    repoRoot: fixtureRoot,
    checkpointDir: join(dir, "ckpt"),
    runLog: new RunLog(logPath2, "resume-run-2"),
    native: {
      propose: async (role: string) => { secondCounts.propose += 1; return proposal(role); },
      critique: async () => { secondCounts.critique += 1; return critiqued(); },
      synthesize: async (proposals: Array<{ id: string }>) => {
        secondCounts.synthesize += 1;
        return { variants: fourVariants(proposals), originals: proposals as never };
      },
    },
  });
  assert.equal(secondCounts.propose, 0, "proposals restored from the durable checkpoint");
  assert.equal(secondCounts.critique, 17, "only the critiques not made before the abort run again");
  assert.equal(secondCounts.synthesize, 1);
  assert.equal(result.evolution?.critiques.length, 20);
  assert.equal(result.tournament.status, "selected");
  assert.equal((await verifyRunLog(logPath2)).valid, true);
  assert.match(await readFile(logPath2, "utf8"), /evolution\.resume/);
});

test("a fatal broker stop during critique aborts instead of burning the remaining critics", async () => {
  let critiqueCalls = 0;
  // Sequential critique scheduling (concurrency 1) keeps this deterministic:
  // once the second critic hits a broker hard stop, critics 3+ never start.
  const run = makeRun({
    critiqueConcurrency: 1,
    critique: async () => {
      critiqueCalls += 1;
      if (critiqueCalls === 2) throw new Error("broker hard stop: budget exhausted");
      return { weaknesses: ["w"], missingConsiderations: [], citations: [citation], verdict: "challenge" as const };
    },
  });
  await assert.rejects(() => runOmegaEvolution(run.deps), /budget exhausted/);
  assert.equal(critiqueCalls, 2, "remaining critics are never called after the fatal stop");
});

test("resuming after findings classification does not duplicate findings or re-emit duplicate events", async () => {
  const dir = await checkpointDir();
  let unique = 0;
  const critique: EvolutionRoundsDeps["critique"] = async (critic, proposal) => {
    unique += 1;
    return {
      weaknesses: [`weakness ${unique} in ${proposal.id} from ${critic}`],
      missingConsiderations: [`missing consideration ${unique} in ${proposal.id} from ${critic}`],
      citations: [citation],
      verdict: "challenge",
    };
  };
  const killed = makeRun({
    critique,
    synthesize: async () => { throw new Error("killed during synthesis"); },
  }, dir);
  await assert.rejects(() => runOmegaEvolution(killed.deps), /killed during synthesis/);
  const firstSummary = killed.events.find((e) => e.type === "evolution.findings.summary")!;
  assert.equal(firstSummary.data.findings, 40);
  assert.equal(firstSummary.data.duplicates, 0);
  assert.equal(killed.events.filter((e) => e.type === "evolution.finding_duplicate").length, 0);

  const resumed = makeRun({ critique }, dir);
  const result = await runOmegaEvolution(resumed.deps);
  assert.equal(resumed.counts.propose, 0);
  assert.equal(resumed.counts.critique, 0, "all critiques restored from findings-classification checkpoint");
  const resumeEvent = resumed.events.find((e) => e.type === "evolution.resume");
  assert.equal(resumeEvent?.data.source, "findings-classification");
  const resumedSummary = resumed.events.find((e) => e.type === "evolution.findings.summary")!;
  assert.equal(resumedSummary.data.findings, 40, "restored findings are not re-derived");
  assert.equal(resumedSummary.data.duplicates, 0);
  assert.equal(resumed.events.filter((e) => e.type === "evolution.finding_duplicate").length, 0);
  assert.equal(result.critiques.flatMap((c) => c.findings ?? []).length, 40);
});
