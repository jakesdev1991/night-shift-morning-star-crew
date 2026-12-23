import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBrokeredEvolution, DEFAULT_DISPATCH_CAPS } from "../src/lab/brokered-evolution.ts";
import { parseRoutes } from "../src/routing/model-routing.ts";
import { runEvolutionMission } from "../src/lab/mission.ts";
import { buildCodeIntelligence } from "../src/intelligence/index-manager.ts";
import { RunLog } from "../src/evidence/run-log.ts";
import { fourVariants, repoFixture } from "./fixtures.ts";

const fixtureRoot = await repoFixture();

const echoRoutes = parseRoutes(JSON.stringify({
  proposal: { backend: "direct", model: "echo", account: "default", maxOutputTokens: 1500, reason: "test double", pricing: { inputUsdPerToken: 1e-9, outputUsdPerToken: 1e-9 } },
  critique: { backend: "direct", model: "echo", account: "default", maxOutputTokens: 700, reason: "test double", pricing: { inputUsdPerToken: 1e-9, outputUsdPerToken: 1e-9 } },
  synthesis: { backend: "direct", model: "echo", account: "default", maxOutputTokens: 2048, reason: "test double", pricing: { inputUsdPerToken: 1e-9, outputUsdPerToken: 1e-9 } },
}));

const proposalJson = JSON.stringify({
  summary: "s",
  changes: [{ path: "src/b.ts", description: "d" }],
  risks: [],
  evidenceRefs: ["src/b.ts"],
});

function fakeEvolution(dispatchCaps: Parameters<typeof createBrokeredEvolution>[0]["dispatchCaps"]) {
  let calls = 0;
  const toolNames: string[] = [];
  const events: Array<Record<string, unknown>> = [];
  const evo = createBrokeredEvolution({
    broker: { run: async (_e: unknown, fn: () => Promise<{ result: unknown }>) => (await fn()).result } as never,
    provider: {
      id: "echo",
      supports: ["text"],
      honorsMaxOutputTokens: true,
      generate: async (req: { tools?: Array<{ name?: string }> }) => {
        calls += 1;
        toolNames.push(...(req.tools ?? []).map((t) => t.name ?? ""));
        return { content: proposalJson, usage: { totalTokens: 10 } };
      },
    } as never,
    cwd: ".",
    directModel: "echo",
    routes: echoRoutes,
    dispatchCaps,
    onDispatch: (d) => { events.push(d as unknown as Record<string, unknown>); },
  });
  return { evo, events, toolNames, calls: () => calls };
}

test("per-role dispatch cap fails closed before the provider is called again", async () => {
  const { evo, events, calls } = fakeEvolution({ perRole: { proposal: 1 } });
  const first = await evo.propose("architect", "ctx src/b.ts");
  assert.equal(first.summary, "s");
  assert.equal(calls(), 1);
  await assert.rejects(() => evo.propose("architect", "ctx src/b.ts"), /dispatch cap exceeded/);
  assert.equal(calls(), 1, "capped call must never reach the provider");
  const capEvent = events.find((e) => e.outcome === "error" && String(e.error).includes("dispatch cap"));
  assert.ok(capEvent, "cap refusal must be recorded as dispatch evidence");
  assert.match(String(capEvent.agentId), /architect/);
  // A different role still has its own allowance.
  const other = await evo.propose("performance", "ctx src/b.ts");
  assert.equal(other.summary, "s");
  assert.equal(calls(), 2);
});

test("per-stage dispatch cap bounds the whole stage across roles", async () => {
  const { evo, calls } = fakeEvolution({ perRole: { proposal: 99 }, perStage: { proposal: 1 } });
  await evo.propose("architect", "ctx src/b.ts");
  await assert.rejects(() => evo.propose("performance", "ctx src/b.ts"), /dispatch cap exceeded: stage proposal/);
  assert.equal(calls(), 1);
});

test("invalid dispatch caps are rejected at construction", () => {
  assert.throws(() => fakeEvolution({ perRole: { proposal: 0 } }), /dispatch cap/);
  assert.throws(() => fakeEvolution({ perStage: { critique: 1.5 } }), /dispatch cap/);
  assert.ok(DEFAULT_DISPATCH_CAPS.perStage.proposal <= 20);
  assert.ok(DEFAULT_DISPATCH_CAPS.perRole.proposal <= 4);
});

test("native mission context always carries the goal, even with empty recall", async () => {
  const contexts: string[] = [];
  const dir = await mkdtemp(join(tmpdir(), "mission-goal-"));
  const runLog = new RunLog(join(dir, "run.jsonl"), "mission-goal");
  const canned = {
    propose: async (_role: string, context: string) => {
      contexts.push(context);
      return { summary: "s", changes: [{ path: "src/b.ts", description: "d" }], risks: [], evidenceRefs: ["src/b.ts"] };
    },
    critique: async () => ({ weaknesses: [], missingConsiderations: [], citations: ["src/b.ts"], verdict: "support" as const }),
    synthesize: async (proposals: Array<{ id: string }>) => ({
      variants: fourVariants(proposals),
      originals: proposals as never,
    }),
  };
  const result = await runEvolutionMission({
    mission: { kind: "evolution", goal: "Improve verifyRunLog evidence", baseCommit: "abc123" },
    memory: { recall: async () => [] },
    plan: async () => { throw new Error("planner must not run in native mode"); },
    evaluate: async () => ({
      gates: [{ name: "tests", state: "unknown" as const }, { name: "sonar", state: "unknown" as const }, { name: "review", state: "unknown" as const }],
      changedPaths: [],
      scores: { maintainability: 0, simplicity: 0, impact: 0 },
    }),
    maxCandidates: 2,
    repoRoot: fixtureRoot,
    runLog,
    native: canned as never,
  });
  assert.ok(result.evolution);
  assert.equal(contexts.length, 5);
  for (const context of contexts) {
    assert.match(context, /MISSION GOAL: Improve verifyRunLog evidence/);
    assert.match(context, /Base commit: abc123/);
  }
});

test("intelligence wiring adds symbol context for goal symbols", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mission-intel-"));
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(join(dir, "src", "run-log.ts"), "export function verifyRunLog(path: string): boolean {\n  return path.length > 0;\n}\n");
  const runLog = new RunLog(join(dir, "run.jsonl"), "mission-intel");
  const intelligence = await buildCodeIntelligence(dir);
  let seen = "";
  const canned = {
    propose: async (_role: string, context: string) => {
      seen = context;
      return { decline: true, summary: "no", changes: [], risks: [], evidenceRefs: [], declined: true, declineReason: "test" };
    },
    critique: async () => ({ weaknesses: [], missingConsiderations: [], citations: [], verdict: "support" as const }),
    synthesize: async () => ({ variants: [], originals: [] }),
  };
  await assert.rejects(
    runEvolutionMission({
      mission: { kind: "evolution", goal: "Improve verifyRunLog in src/run-log.ts", baseCommit: "abc123" },
      memory: { recall: async () => [] },
      plan: async () => [],
      evaluate: async () => ({ gates: [], changedPaths: [], scores: { maintainability: 0, simplicity: 0, impact: 0 } }),
      maxCandidates: 2,
      intelligence,
      repoRoot: dir,
      runLog,
      native: canned as never,
    }),
    /insufficient proposals/,
  );
  assert.match(seen, /MISSION GOAL/);
  assert.match(seen, /src\/run-log\.ts/);
  assert.match(seen, /export function verifyRunLog/);
});

test("shipped runners wire goal context, intelligence, the real arena cycle, and dispatch evidence", async () => {
  for (const runner of ["runs/smoke-runner.ts", "runs/six-hour-runner.ts", "runs/arena-smoke.ts"]) {
    const source = await readFile(new URL(`../${runner}`, import.meta.url), "utf8");
    assert.match(source, /buildCodeIntelligence/, `${runner} must build code intelligence`);
    assert.match(source, /intelligence,/, `${runner} must pass intelligence to the mission`);
    assert.match(source, /runArenaCycle/, `${runner} must run the real candidate arena cycle`);
  }
  const cycle = await readFile(new URL("../runs/arena-cycle.ts", import.meta.url), "utf8");
  assert.match(cycle, /const repoRoot = process\.cwd\(\)/, "arena cycle must bind repoRoot to the working tree");
  assert.match(cycle, /onDispatch/, "arena cycle must record dispatch evidence");
  assert.match(cycle, /createLiveCandidateArena/, "arena cycle must use the real candidate arena");
  assert.match(cycle, /attemptWinnerMerge/, "arena cycle must decide the winner merge");
});

test("implementation stage makes one direct provider turn, honors the low reasoning effort, and parses the diff", async () => {
  const patch = "--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1 +1 @@\n-export const b = 1;\n+export const b = 2;\n";
  const requests: Array<Record<string, unknown>> = [];
  let reply: unknown = JSON.stringify({ patch, summary: "bump" });
  let failure: Error | null = null;
  const evo = createBrokeredEvolution({
    broker: { run: async (_e: unknown, fn: () => Promise<{ result: unknown }>) => (await fn()).result } as never,
    provider: {
      id: "echo",
      supports: ["text"],
      honorsMaxOutputTokens: true,
      generate: async (req: Record<string, unknown>) => {
        requests.push(req);
        if (failure) throw failure;
        return { content: reply, usage: { totalTokens: 10 } };
      },
    } as never,
    cwd: ".",
    directModel: "echo",
    routes: echoRoutes,
  });
  const variant = { kind: "standalone" as const, description: "d", parentProposalIds: ["p"], retained: [], discarded: [], combined: [], rationale: "r" };
  const draft = await evo.implement("PROMPT TEXT", variant);
  assert.equal(draft.summary, "bump");
  assert.equal(requests.length, 1, "exactly one provider dispatch per implement call");
  const request = requests[0] as {
    tools?: unknown[];
    modalities?: string[];
    reasoningEffort?: string;
    maxOutputTokens?: number;
    messages?: Array<{ role: string; content: string }>;
    metadata?: Record<string, unknown>;
  };
  assert.deepEqual(request.tools, []);
  assert.deepEqual(request.modalities, ["text"]);
  assert.equal(request.reasoningEffort, "low");
  assert.equal(request.maxOutputTokens, 2048);
  assert.equal(request.messages?.[0]?.role, "system");
  assert.match(String(request.messages?.[1]?.content), /PROMPT TEXT/);
  assert.equal(request.metadata?.variantKind, "standalone");

  reply = [{ type: "text", text: JSON.stringify({ patch, summary: "parts" }) }, { type: "image", url: "x" }];
  const fromParts = await evo.implement("PROMPT TEXT", variant);
  assert.equal(fromParts.summary, "parts");

  reply = "not json at all";
  await assert.rejects(() => evo.implement("PROMPT TEXT", variant), /implementation invalid/);

  failure = new Error("Model stream stalled");
  await assert.rejects(
    () => evo.implement("PROMPT TEXT", variant),
    (error: Error & { fatal?: boolean }) => error.message.includes("stalled") && error.fatal !== true,
  );
});

test("roles are never offered ask_agent delegation tools", async () => {
  const { evo, toolNames } = fakeEvolution(undefined);
  await evo.propose("architect", "ctx src/b.ts");
  assert.ok(!toolNames.includes("ask_agent"), `delegation tool leaked: ${toolNames.join(",")}`);
  assert.ok(!toolNames.includes("ask_agent_result"));
});

test("hallucinated proposal paths are rejected and repaired", async () => {
  let calls = 0;
  const evo = createBrokeredEvolution({
    broker: null as never,
    provider: { id: "fake" } as never,
    cwd: ".",
    directModel: "nvidia/nemotron-3.5-super-vl-120b-a12b",
    runAgent: async () => {
      calls += 1;
      const path = calls === 1 ? "src/gateway/invented.ts" : "src/b.ts";
      return JSON.stringify({ summary: "s", changes: [{ path, description: "d" }], risks: [], evidenceRefs: [path] });
    },
  });
  const proposal = await evo.propose("architect", "MISSION GOAL: fix src/b.ts");
  assert.equal(proposal.changes[0].path, "src/b.ts");
  assert.equal(calls, 2, "invented path must trigger exactly one repair");
});

test("cap refusal never reaches the broker: no reservation for a refused call", async () => {
  let brokerRuns = 0;
  let providerCalls = 0;
  const evo = createBrokeredEvolution({
    broker: { run: async (_e: unknown, fn: () => Promise<{ result: unknown }>) => { brokerRuns += 1; return (await fn()).result; } } as never,
    provider: {
      id: "echo",
      supports: ["text"],
      honorsMaxOutputTokens: true,
      generate: async () => { providerCalls += 1; return { content: proposalJson, usage: { totalTokens: 10 } }; },
    } as never,
    cwd: ".",
    directModel: "echo",
    routes: echoRoutes,
    dispatchCaps: { perRole: { proposal: 1 } },
  });
  await evo.propose("architect", "ctx src/b.ts");
  await assert.rejects(() => evo.propose("architect", "ctx src/b.ts"), /dispatch cap exceeded/);
  assert.equal(providerCalls, 1);
  assert.equal(brokerRuns, 1, "cap-refused call must not reserve broker budget");
});

test("synthesis prompt demands compact variants and preserves first-attempt error", async () => {
  const prompts: string[] = [];
  const evo = createBrokeredEvolution({
    broker: { run: async (_e: unknown, fn: () => Promise<{ result: unknown }>) => (await fn()).result } as never,
    provider: { id: "echo", supports: ["text"], honorsMaxOutputTokens: true, generate: async () => ({ content: "{}", usage: { totalTokens: 1 } }) } as never,
    cwd: ".",
    directModel: "echo",
    routes: echoRoutes,
    runAgent: async (_role: string, input: string) => { prompts.push(input); return "not json at all"; },
  });
  const proposals = [{ id: "proposal-architect", role: "architect", summary: "s", changes: [], risks: [], evidenceRefs: [] }] as never;
  await assert.rejects(
    () => evo.synthesize(proposals, [], "ctx"),
    /synthesis failed: first attempt: no JSON object in model output; repair: no JSON object in model output/,
  );
  assert.equal(prompts.length, 2, "initial plus one repair");
  assert.match(prompts[0], /Exactly 4 variants, one per kind/);
  assert.match(prompts[0], /at most 240 characters/);
  assert.equal(DEFAULT_DISPATCH_CAPS.perRole.synthesis, 4);
  assert.equal(DEFAULT_DISPATCH_CAPS.perStage.synthesis, 4);
});
