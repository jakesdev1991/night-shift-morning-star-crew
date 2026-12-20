import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalVectorStore } from "../src/memory/vector-store.ts";
import { indexCodebase } from "../src/memory/code-index.ts";
import { rememberReviewedOutcome } from "../src/memory/outcomes.ts";
import { SafetyBroker } from "../src/safety/broker.ts";
import { HostedDecider } from "../src/lab/decider.ts";
import { runEvolutionMission } from "../src/lab/mission.ts";
import { renderEvolutionDashboard } from "../src/lab/dashboard.ts";
import { runTournament } from "../src/lab/tournament.ts";

test("incremental commit indexing reuses vectors, removes stale files, and preserves other memories", async () => {
  const dir = await mkdtemp(join(tmpdir(), "evolution-index-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  try {
    git("init", "-q"); git("config", "user.email", "test@example.invalid"); git("config", "user.name", "Test");
    await writeFile(join(dir, "one.ts"), "const one = 1;\n"); await writeFile(join(dir, "two.ts"), "const two = 2;\n");
    git("add", "one.ts", "two.ts"); git("commit", "-qm", "base");
    const store = await LocalVectorStore.open(join(dir, "vectors.json"), "fake", 2);
    await store.upsert({ id: "history", text: "old decision", vector: [1, 1], metadata: { kind: "decision" } });
    let calls = 0;
    const embeddings = { embed: async () => { calls++; return [1, 0]; } };
    const base = { repo: dir, namespace: "repo", paths: ["one.ts", "two.ts"], store, embeddings };
    assert.deepEqual((await indexCodebase({ ...base, commit: "HEAD" })).embedded, 2);
    const unchanged = await indexCodebase({ ...base, commit: "HEAD" }); assert.equal(unchanged.reused, 2); assert.equal(calls, 2);
    await writeFile(join(dir, "one.ts"), "const one = 3;\n"); git("rm", "-q", "two.ts"); git("add", "one.ts"); git("commit", "-qm", "change");
    const updated = await indexCodebase({ ...base, commit: "HEAD" }); assert.equal(updated.embedded, 1); assert.equal(updated.files, 1);
    assert.deepEqual(store.list().map((r) => r.metadata.path ?? r.id).sort(), ["history", "one.ts"]);
    assert.ok(store.list().find((r) => r.metadata.path === "one.ts")?.metadata.commit === git("rev-parse", "HEAD").trim());
    await assert.rejects(indexCodebase({ ...base, paths: [".env"], commit: "HEAD" }), /allowlist/);
    const prior = store.list();
    await writeFile(join(dir, "one.ts"), "const one = 4;\n"); git("add", "one.ts"); git("commit", "-qm", "change again");
    await assert.rejects(indexCodebase({ ...base, commit: "HEAD", embeddings: { embed: async () => { throw new Error("offline"); } } }), /offline/);
    assert.deepEqual(store.list(), prior);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

const candidate = { id: "good", description: "improve", changedPaths: ["src/a.ts"] };
const evaluation = { changedPaths: ["src/a.ts"], gates: ["tests", "sonar", "review"].map((name) => ({ name, state: "pass" as const, evidence: "artifact" })), scores: { maintainability: 1, impact: 1, simplicity: 1 } };
test("decider accepts only eligible candidates and never calls provider when none pass", async () => {
  const broker = new SafetyBroker({ maxTokens: 1000, maxUsd: 1, maxRpm: 100 }); let calls = 0;
  let answer = "good";
  const decider = new HostedDecider({ endpoint: "https://example.invalid/v1/chat/completions", model: "model", apiKey: "key", maxOutputTokens: 100, reservation: { tokens: 100, usd: 0.01 }, broker,
    fetch: async () => { calls++; return Response.json({ choices: [{ message: { content: JSON.stringify({ candidateId: answer, rationale: "best tested" }) } }], usage: { total_tokens: 50 } }); } });
  const result = await runTournament({ mission: { kind: "evolution", goal: "test", baseCommit: "abc" }, candidates: [candidate], maxCandidates: 1, evaluate: async () => evaluation });
  assert.equal((await decider.choose(result))?.candidateId, "good"); assert.equal(broker.status().committedUsd, 0.01);
  answer = "not-eligible"; await assert.rejects(decider.choose(result), /ineligible/);
  const blocked = await runTournament({ mission: result.mission, candidates: [candidate], maxCandidates: 1, evaluate: async () => ({ ...evaluation, gates: [] }) });
  assert.equal(await decider.choose(blocked), null); assert.equal(calls, 2);
});

test("mission retrieves context, evaluates candidates, and dashboard escapes content", async () => {
  const result = await runEvolutionMission({ mission: { kind: "evolution", goal: "<script>alert(1)</script>", baseCommit: "abc" },
    memory: { recall: async () => [{ record: { id: "1", text: "past", vector: [1], metadata: { kind: "decision" } }, similarity: 1 }] },
    plan: async (_m, context) => { assert.equal(context[0].record.id, "1"); return [candidate]; },
    evaluate: async () => evaluation, maxCandidates: 1,
    decider: { choose: async () => ({ candidateId: "good", rationale: "fits", model: "fake" }) },
  });
  assert.equal(result.decision?.candidateId, "good");
  const html = renderEvolutionDashboard([result]); assert.doesNotMatch(html, /<script>/); assert.match(html, /&lt;script&gt;/);
  await assert.rejects(runEvolutionMission({ mission: result.tournament.mission, memory: { recall: async () => [] }, plan: async () => [candidate], evaluate: async () => evaluation, maxCandidates: 1,
    decider: { choose: async () => ({ candidateId: "not-eligible", rationale: "fake", model: "fake" }) } }), /ineligible/);
});

test("only explicitly reviewed outcomes with evidence are sent to memory", async () => {
  const records: unknown[] = []; const memory = { remember: async (record: unknown) => { records.push(record); } };
  const input = { id: "a", kind: "decision" as const, summary: "use simpler strategy", commit: "a".repeat(40), evidenceRefs: ["results/test.txt"], reviewed: false };
  await assert.rejects(rememberReviewedOutcome(memory, input), /reviewed/); assert.equal(records.length, 0);
  await rememberReviewedOutcome(memory, { ...input, reviewed: true }); assert.equal(records.length, 1);
});

test("Omega architect can plan with retrieved context through the broker", async () => {
  const { createOmegaLabPlanner } = await import("../src/lab/omega-planner.ts");
  const broker = new SafetyBroker({ maxTokens: 50_000, maxUsd: 2, maxRpm: 100 });
  let prompt = "";
  const provider: any = { id: "fake", supports: ["text"], honorsMaxOutputTokens: true, async generate(req: any) {
    prompt = JSON.stringify(req.messages);
    return { content: JSON.stringify([candidate]), usage: { totalTokens: 20 } };
  } };
  const plan = createOmegaLabPlanner({ broker, provider, cwd: process.cwd() });
  const proposals = await plan({ kind: "evolution", goal: "improve", baseCommit: "abc" }, [{ record: { id: "1", text: "remembered context", vector: [1], metadata: {} }, similarity: 0.8 }]);
  assert.deepEqual(proposals, [candidate]); assert.match(prompt, /remembered context/); assert.ok(broker.status().committedTokens > 0);
});

test("patch evaluator attaches real test outcome and trusted verification to the trial diff", async () => {
  const { createPatchEvaluator } = await import("../src/lab/patch-evaluator.ts");
  const dir = await mkdtemp(join(tmpdir(), "lab-evaluator-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  try {
    git("init", "-q"); git("config", "user.email", "test@example.invalid"); git("config", "user.name", "Test");
    await writeFile(join(dir, "file.txt"), "before\n"); git("add", "file.txt"); git("commit", "-qm", "base");
    const baseCommit = git("rev-parse", "HEAD").trim();
    await writeFile(join(dir, "file.txt"), "after\n"); const patch = git("diff"); git("checkout", "--", "file.txt");
    const proposed = { id: "p", description: "change", changedPaths: ["file.txt"] };
    const evaluate = createPatchEvaluator({ repo: dir, baseCommit, patches: { p: patch }, testCommand: { file: process.execPath, args: ["-e", "process.exit(1)"] },
      recordTrial: async (_c, trial) => { assert.match(trial.diff, /after/); return { testEvidence: "test.txt", diffRef: "diff.patch" }; },
      verify: async () => ({ gates: [{ name: "sonar", state: "pass", evidence: "sonar.txt" }, { name: "review", state: "pass", evidence: "review.txt" }], scores: evaluation.scores }),
    });
    const result = await runTournament({ mission: { kind: "evolution", goal: "change", baseCommit }, candidates: [proposed], maxCandidates: 1, evaluate });
    assert.equal(result.winnerId, null); assert.equal(result.candidates[0].evaluation?.gates[0].state, "fail");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("decider council uses deterministic plurality and cannot select ineligible candidates", async () => {
  const { DeciderCouncil } = await import("../src/lab/decider.ts");
  const b = { ...candidate, id: "other" };
  const result = await runTournament({ mission: { kind: "repair", goal: "fix", baseCommit: "abc" }, candidates: [candidate, b], maxCandidates: 2, evaluate: async () => evaluation });
  const council = new DeciderCouncil([
    { choose: async () => ({ candidateId: "other", rationale: "alternative", model: "a" }) },
    { choose: async () => ({ candidateId: "good", rationale: "simpler", model: "b" }) },
  ]);
  assert.equal((await council.choose(result))?.candidateId, "good");
  const bad = new DeciderCouncil([{ choose: async () => ({ candidateId: "bad", rationale: "wrong", model: "c" }) }]);
  await assert.rejects(bad.choose(result), /ineligible/);
});
