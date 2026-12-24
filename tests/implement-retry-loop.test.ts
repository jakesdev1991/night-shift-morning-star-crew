import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBrokeredEvolution, DEFAULT_IMPLEMENT_TIMEOUT_MS } from "../src/lab/brokered-evolution.ts";
import { SafetyBroker } from "../src/safety/broker.ts";
import { parseRoutes } from "../src/routing/model-routing.ts";
import { runOmegaEvolution, type EvolutionRoundsDeps, type SynthesisVariant } from "../src/lab/evolution-rounds.ts";
import { fourVariants } from "./fixtures.ts";
import type { CandidateEvaluation, LabCandidate } from "../src/lab/tournament.ts";

const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8" });

async function gitFixture(): Promise<{ dir: string; base: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "arena-retry-"));
  git(dir, "init", "-q");
  git(dir, "config", "user.email", "test@example.invalid");
  git(dir, "config", "user.name", "Test");
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(join(dir, "src", "b.ts"), "export const b = 1;\n");
  git(dir, "add", "src/b.ts");
  git(dir, "commit", "-qm", "base");
  return { dir, base: git(dir, "rev-parse", "HEAD").trim(), cleanup: () => rm(dir, { recursive: true, force: true }) };
}

const patchB = (value: number): string =>
  [
    "diff --git a/src/b.ts b/src/b.ts",
    "--- a/src/b.ts",
    "+++ b/src/b.ts",
    "@@ -1 +1 @@",
    "-export const b = 1;",
    `+export const b = ${value};`,
    "",
  ].join("\n");

const badAnchorPatch = (): string =>
  [
    "diff --git a/src/b.ts b/src/b.ts",
    "--- a/src/b.ts",
    "+++ b/src/b.ts",
    "@@ -1 +1 @@",
    "-export const z = 9;",
    "+export const z = 10;",
    "",
  ].join("\n");

const refusal = "DECLINE: sources out of scope";

const echoRoutes = parseRoutes(JSON.stringify({
  proposal: { backend: "litellm", model: "echo", account: "default", maxOutputTokens: 1500, reason: "test double", pricing: { inputUsdPerToken: 1e-9, outputUsdPerToken: 1e-9 } },
  critique: { backend: "litellm", model: "echo", account: "default", maxOutputTokens: 700, reason: "test double", pricing: { inputUsdPerToken: 1e-9, outputUsdPerToken: 1e-9 } },
  synthesis: { backend: "litellm", model: "echo", account: "default", maxOutputTokens: 2048, reason: "test double", pricing: { inputUsdPerToken: 1e-9, outputUsdPerToken: 1e-9 } },
}));

interface Reply {
  content?: unknown;
  raw?: unknown;
  decline?: unknown;
  metadata?: unknown;
  error?: Error;
}

interface Diagnostic {
  variantKind: string;
  outcome: string;
  category: string;
  contentChars: number;
  finishReason?: string;
  servedModel?: string;
  latencyMs: number;
  error?: string;
}

function scriptedEvo(
  script: (kind: string, call: number, prompt: string, req: Record<string, unknown>) => Reply | Promise<Reply>,
  options: {
    broker?: unknown;
    implementTimeoutMs?: number;
    onImplementCall?: (diagnostic: Diagnostic) => void | Promise<void>;
    onDispatch?: (dispatch: Record<string, unknown>) => void | Promise<void>;
  } = {},
) {
  const calls: Array<{ kind: string; prompt: string }> = [];
  const diagnostics: Diagnostic[] = [];
  const broker = options.broker ?? {
    run: async (_e: unknown, fn: () => Promise<{ result: unknown }>) => (await fn()).result,
  };
  const evo = createBrokeredEvolution({
    broker: broker as never,
    litellmTransport: {
      id: "echo",
      supports: ["text"],
      honorsMaxOutputTokens: true,
      generate: async (req: Record<string, unknown>) => {
        const messages = req.messages as Array<{ role?: string; content?: string }> | undefined;
        const prompt = String(messages?.[1]?.content ?? "");
        const metadata = req.metadata as { variantKind?: string } | undefined;
        const kind = metadata?.variantKind ?? "unknown";
        const call = calls.filter((entry) => entry.kind === kind).length + 1;
        calls.push({ kind, prompt });
        const reply = await script(kind, call, prompt, req);
        if (reply.error) throw reply.error;
        return {
          content: reply.content ?? "",
          ...(reply.raw !== undefined ? { raw: reply.raw } : {}),
          ...(reply.decline !== undefined ? { decline: reply.decline } : {}),
          ...(reply.metadata !== undefined ? { metadata: reply.metadata } : {}),
          usage: { totalTokens: 10 },
        };
      },
    } as never,
    cwd: ".",
    routes: echoRoutes,
    implementTimeoutMs: options.implementTimeoutMs ?? DEFAULT_IMPLEMENT_TIMEOUT_MS,
    onImplementCall: async (diagnostic) => {
      diagnostics.push(diagnostic as unknown as Diagnostic);
      await options.onImplementCall?.(diagnostic as unknown as Diagnostic);
    },
    ...(options.onDispatch ? { onDispatch: options.onDispatch as never } : {}),
  });
  return { evo, calls, diagnostics };
}

function roundsDeps(repoDir: string, base: string, implement: NonNullable<EvolutionRoundsDeps["implement"]>): {
  deps: EvolutionRoundsDeps;
  candidates: LabCandidate[];
  events: Array<{ type: string; data: Record<string, unknown> }>;
  prompts: Array<{ prompt: string; kind: string }>;
} {
  const candidates: LabCandidate[] = [];
  const events: Array<{ type: string; data: Record<string, unknown> }> = [];
  const prompts: Array<{ prompt: string; kind: string }> = [];
  const deps: EvolutionRoundsDeps = {
    mission: { kind: "evolution", goal: "improve b in src/b.ts", baseCommit: base },
    context: "ctx",
    repoRoot: repoDir,
    onEvent: (type, data) => { events.push({ type, data }); },
    propose: async (role) => ({ summary: `${role} summary`, changes: [{ path: "src/b.ts", description: `${role} change` }], risks: [], evidenceRefs: ["src/b.ts"] }),
    critique: async () => ({ weaknesses: ["w"], missingConsiderations: [], citations: ["src/b.ts"], verdict: "challenge" as const }),
    synthesize: async (proposals) => ({ variants: fourVariants(proposals), originals: proposals }),
    implement: async (prompt, variant, options) => {
      prompts.push({ prompt, kind: variant.kind });
      return implement(prompt, variant, options);
    },
    implementContextFor: async () => "--- src/b.ts ---\nexport const b = 1;\n",
    evaluate: async (candidate): Promise<CandidateEvaluation> => {
      candidates.push(candidate);
      if (!candidate.patch) {
        return {
          changedPaths: candidate.changedPaths,
          scores: { maintainability: 0, simplicity: 0, impact: 0 },
          gates: [
            { name: "tests", state: "fail", evidence: "implementation failed" },
            { name: "sonar", state: "fail", evidence: "not requested" },
            { name: "review", state: "fail", evidence: "not requested" },
          ],
        };
      }
      return {
        changedPaths: candidate.changedPaths,
        scores: { maintainability: 0.5, simplicity: 0.5, impact: 0.5 },
        gates: [
          { name: "tests", state: "pass", evidence: "tests ok" },
          { name: "sonar", state: "pass", evidence: "sonar ok" },
          { name: "review", state: "pass", evidence: "review ok" },
        ],
      };
    },
  };
  return { deps, candidates, events, prompts };
}

test("A: no JSON then valid diff receives original task + exact failure and yields a verified candidate", async () => {
  const repo = await gitFixture();
  try {
    const { evo, calls, diagnostics } = scriptedEvo((kind, call) => {
      if (kind !== "standalone") return { content: refusal };
      if (call === 1) return { content: "not a JSON object at all", raw: { choices: [{ finish_reason: "stop" }] } };
      return {
        content: "SUMMARY: bump to 2\n" + (patchB(2)),
        raw: { choices: [{ finish_reason: "stop" }] },
        metadata: { servedModel: "echo-served" },
      };
    });
    const run = roundsDeps(repo.dir, repo.base, evo.implement);
    const result = await runOmegaEvolution(run.deps);
    const standalone = calls.filter((entry) => entry.kind === "standalone");
    assert.equal(standalone.length, 2, "one initial call plus one repair call");
    assert.match(standalone[0].prompt, /IMPLEMENTATION TASK/);
    assert.match(standalone[1].prompt, /IMPLEMENTATION TASK/);
    assert.match(standalone[1].prompt, /Mission goal: improve b in src\/b\.ts/);
    assert.match(standalone[1].prompt, /Your previous attempt failed or was invalid: implementation INVALID_FORMAT/);
    assert.match(standalone[1].prompt, /not a JSON object at all/);
    const candidate = run.candidates.find((entry) => entry.id === "candidate-standalone-1");
    assert.ok(candidate);
    assert.equal(candidate.implementationError, undefined);
    assert.deepEqual(candidate.changedPaths, ["src/b.ts"]);
    assert.match(candidate.patch ?? "", /export const b = 2;/);
    const standaloneDiagnostics = diagnostics.filter((entry) => entry.variantKind === "standalone");
    assert.equal(standaloneDiagnostics.length, 2);
    assert.equal(standaloneDiagnostics[0].outcome, "error");
    assert.equal(standaloneDiagnostics[0].category, "invalid_schema");
    assert.equal(standaloneDiagnostics[0].contentChars, "not a JSON object at all".length);
    assert.equal(standaloneDiagnostics[0].finishReason, "stop");
    assert.equal(standaloneDiagnostics[1].outcome, "success");
    assert.equal(standaloneDiagnostics[1].category, "success");
    assert.equal(standaloneDiagnostics[1].servedModel, "echo-served");
    assert.ok(standaloneDiagnostics[1].latencyMs >= 0);
    assert.equal(result.tournament.status, "selected");
    assert.equal(result.tournament.winnerId, "candidate-standalone-1");
  } finally {
    await repo.cleanup();
  }
});

test("B: malformed JSON then malformed diff stops after two attempts with a clear failure", async () => {
  const repo = await gitFixture();
  try {
    const { evo, calls } = scriptedEvo((kind, call) => {
      if (kind !== "standalone") return { content: refusal };
      if (call === 1) return { content: "{broken json", raw: { choices: [{ finish_reason: "stop" }] } };
      return { content: "SUMMARY: bad\n" + ("not a diff"), raw: { choices: [{ finish_reason: "stop" }] } };
    });
    const run = roundsDeps(repo.dir, repo.base, evo.implement);
    const result = await runOmegaEvolution(run.deps);
    assert.equal(calls.filter((entry) => entry.kind === "standalone").length, 2, "never a third attempt");
    const candidate = run.candidates.find((entry) => entry.id === "candidate-standalone-1");
    assert.ok(candidate);
    assert.equal(candidate.patch, undefined);
    assert.match(candidate.implementationError ?? "", /implementation MALFORMED_DIFF/);
    const attempts = run.events.filter((event) => event.type === "evolution.implement_attempt" && event.data.id === "candidate-standalone-1");
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].data.errorCategory, "invalid_schema");
    assert.equal(attempts[1].data.errorCategory, "invalid_patch");
    assert.equal(result.tournament.status, "blocked");
  } finally {
    await repo.cleanup();
  }
});

test("C: unapplicable diff feeds the actual git apply failure into the second prompt", async () => {
  const repo = await gitFixture();
  try {
    const { evo, calls } = scriptedEvo((kind, call) => {
      if (kind !== "standalone") return { content: refusal };
      if (call === 1) return { content: "SUMMARY: bad anchor\n" + (badAnchorPatch()) };
      return { content: "SUMMARY: bump to 4\n" + (patchB(4)) };
    });
    const run = roundsDeps(repo.dir, repo.base, evo.implement);
    const result = await runOmegaEvolution(run.deps);
    const standalone = calls.filter((entry) => entry.kind === "standalone");
    assert.equal(standalone.length, 2);
    assert.match(standalone[1].prompt, /patch does not apply: error: patch failed: src\/b\.ts/);
    assert.ok(standalone[1].prompt.includes("-export const z = 9;"), "the unapplicable diff is shown back");
    const candidate = run.candidates.find((entry) => entry.id === "candidate-standalone-1");
    assert.ok(candidate);
    assert.equal(candidate.implementationError, undefined);
    assert.deepEqual(candidate.changedPaths, ["src/b.ts"]);
    assert.match(candidate.patch ?? "", /export const b = 4;/);
    const attempts = run.events.filter((event) => event.type === "evolution.implement_attempt" && event.data.id === "candidate-standalone-1");
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].data.errorCategory, "invalid_patch");
    assert.equal(result.tournament.status, "selected");
  } finally {
    await repo.cleanup();
  }
});

test("D: broker hard stop is fatal, not retried, leaves zero reservations, and audits the refusal", async () => {
  const repo = await gitFixture();
  const stateDir = await mkdtemp(join(tmpdir(), "arena-broker-"));
  try {
    const broker = new SafetyBroker({
      maxTokens: 10,
      maxUsd: 1,
      maxRpm: 100,
      stateFile: join(stateDir, "broker.json"),
      killSwitchFile: join(stateDir, "kill"),
    });
    let providerCalls = 0;
    const dispatches: Array<Record<string, unknown>> = [];
    const { evo } = scriptedEvo(
      () => {
        providerCalls += 1;
        return { content: refusal };
      },
      { broker, onDispatch: (dispatch) => { dispatches.push(dispatch); } },
    );
    const run = roundsDeps(repo.dir, repo.base, evo.implement);
    await assert.rejects(() => runOmegaEvolution(run.deps), /budget hard stop/);
    assert.equal(providerCalls, 0, "the broker refuses before any provider call");
    const status = broker.status();
    assert.equal(status.openReservations, 0);
    assert.equal(status.committedTokens, 0);
    const attempts = run.events.filter((event) => event.type === "evolution.implement_attempt");
    assert.equal(attempts.length, 1, "no retry after a hard stop");
    assert.equal(attempts[0].data.errorCategory, "broker_hard_stop");
    assert.equal(attempts[0].data.retryable, false);
    const dispatchError = dispatches.find((entry) => entry.stage === "implement" && entry.outcome === "error");
    assert.ok(dispatchError, "the failed dispatch is audited");
    assert.match(String(dispatchError.error), /budget hard stop/);
  } finally {
    await repo.cleanup();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("E: provider timeout is distinct, earns one fallback attempt, and settled in the broker", async () => {
  const repo = await gitFixture();
  const stateDir = await mkdtemp(join(tmpdir(), "arena-timeout-"));
  try {
    const reconciliations: Array<Record<string, unknown>> = [];
    const broker = new SafetyBroker({
      maxTokens: 1_000_000,
      maxUsd: 100,
      maxRpm: 100,
      stateFile: join(stateDir, "broker.json"),
      killSwitchFile: join(stateDir, "kill"),
      onSettle: (record) => { reconciliations.push(record as unknown as Record<string, unknown>); },
    });
    const { evo, calls, diagnostics } = scriptedEvo(
      (kind, _call) => {
        if (kind !== "standalone") return { content: refusal };
        const error = new Error("The operation was aborted due to timeout: the model call received nothing for 180000 ms (timeoutMs, the idle limit).");
        error.name = "TimeoutError";
        return { error };
      },
      { broker },
    );
    const run = roundsDeps(repo.dir, repo.base, evo.implement);
    const result = await runOmegaEvolution(run.deps);
    assert.equal(calls.filter((entry) => entry.kind === "standalone").length, 1, "fallback refused before dispatch when no implementFallback route configured");
    assert.equal(calls.length, 4, "the other variants still run once");
    const candidate = run.candidates.find((entry) => entry.id === "candidate-standalone-1");
    assert.ok(candidate);
    assert.match(candidate.implementationError ?? "", /fallback requested but no implementFallback route/);
    assert.doesNotMatch(candidate.implementationError ?? "", /JSON|not a unified diff|schema/);
    const attempt = run.events.find((event) => event.type === "evolution.implement_attempt" && event.data.id === "candidate-standalone-1");
    assert.ok(attempt);
    assert.equal(attempt.data.errorCategory, "timeout");
    assert.notEqual(attempt.data.retryable, false, "timeout attempt is fallback-eligible");
    const diag = diagnostics.find((entry) => entry.variantKind === "standalone");
    assert.ok(diag);
    assert.equal(diag.category, "timeout");
    assert.equal(diag.outcome, "error");
    assert.equal(broker.status().openReservations, 0);
    assert.ok(broker.status().committedTokens > 0, "the uncertain provider outcome is charged, not silently dropped");
    const timeoutSettlement = reconciliations.find((entry) => entry.deltaTokens === 0 && entry.agentId === "implement-engineer");
    assert.ok(timeoutSettlement, "the timed-out call is settled at the reservation amount");
    assert.ok((timeoutSettlement.reservedTokens as number) > 1_000, "the charged reservation covers the implementation prompt");
    assert.equal(result.tournament.status, "blocked");
  } finally {
    await repo.cleanup();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("E2: implementation deadline aborts a stalled provider call within the bounded idle window", async () => {
  let sawSignal = false;
  const { evo } = scriptedEvo(
    (_kind, _call, _prompt, req) => new Promise<Reply>((resolve) => {
      const signal = req.signal as AbortSignal | undefined;
      if (signal) {
        sawSignal = true;
        signal.addEventListener("abort", () => {
          const error = new Error("AbortSignal timeout");
          error.name = "TimeoutError";
          resolve({ error });
        });
      }
    }),
    { implementTimeoutMs: 1_000 },
  );
  const variant: SynthesisVariant = {
    kind: "standalone",
    description: "d",
    parentProposalIds: ["p"],
    retained: [],
    discarded: [],
    combined: [],
    rationale: "r",
  };
  const started = Date.now();
  await assert.rejects(
    () => evo.implement("PROMPT", variant),
    (error: Error & { category?: string; retryable?: boolean }) => {
      assert.equal(error.category, "timeout");
      assert.equal(error.retryable, false);
      return true;
    },
  );
  assert.ok(sawSignal, "the implementation request carries an abort signal");
  assert.ok(Date.now() - started < 4_000, "a stalled call is bounded by the implement deadline");
});

test("implementation output failures are classified distinctly (empty/refusal/truncated/invalid JSON/schema/patch)", async () => {
  const variant: SynthesisVariant = {
    kind: "standalone",
    description: "d",
    parentProposalIds: ["p"],
    retained: [],
    discarded: [],
    combined: [],
    rationale: "r",
  };
  const cases: Array<{
    name: string;
    reply: Reply;
    category: string;
    match: RegExp;
    retryable: boolean;
    chars: number;
    finishReason?: string;
    refusal?: string;
  }> = [
    {
      name: "EMPTY_IMPLEMENTATION",
      reply: { content: "", raw: { choices: [{ finish_reason: "stop" }] } },
      category: "EMPTY_IMPLEMENTATION",
      match: /EMPTY_IMPLEMENTATION/,
      retryable: true,
      chars: 0,
      finishReason: "stop",
    },
    {
      name: "refusal",
      reply: { content: "", decline: { kind: "content_blocked", providerReason: "content_filter" } },
      category: "refusal",
      match: /implementation refusal: provider declined \(content_blocked:content_filter/,
      retryable: false,
      chars: 0,
      refusal: "content_blocked:content_filter",
    },
    {
      name: "truncated",
      reply: { content: "{\"patch\":\"--- a/src/b.ts", raw: { choices: [{ finish_reason: "length" }] } },
      category: "truncated",
      match: /implementation truncated: .*finish_reason=length/,
      retryable: true,
      chars: "{\"patch\":\"--- a/src/b.ts".length,
      finishReason: "length",
    },
    {
      name: "invalid_format",
      reply: { content: "prose without json", raw: { choices: [{ finish_reason: "stop" }] } },
      category: "invalid_schema",
      match: /implementation INVALID_FORMAT/,
      retryable: true,
      chars: "prose without json".length,
      finishReason: "stop",
    },
    {
      name: "invalid_format",
      reply: { content: JSON.stringify({ summary: "missing patch" }), raw: { choices: [{ finish_reason: "stop" }] } },
      category: "invalid_schema",
      match: /implementation INVALID_FORMAT/,
      retryable: true,
      chars: JSON.stringify({ summary: "missing patch" }).length,
      finishReason: "stop",
    },
    {
      name: "invalid_patch",
      reply: { content: "SUMMARY: x\n" + ("not a diff"), raw: { choices: [{ finish_reason: "stop" }] } },
      category: "invalid_patch",
      match: /implementation MALFORMED_DIFF/,
      retryable: true,
      chars: ("SUMMARY: x\n" + "not a diff").length,
      finishReason: "stop",
    },
  ];
  for (const entry of cases) {
    const { evo, diagnostics } = scriptedEvo(() => entry.reply);
    await assert.rejects(
      () => evo.implement("PROMPT", variant),
      (error: Error & { category?: string; retryable?: boolean }) => {
        assert.equal(error.category, entry.category, `${entry.name}: category`);
        assert.match(error.message, entry.match, `${entry.name}: message`);
        assert.equal(error.retryable, entry.retryable, `${entry.name}: retryable`);
        return true;
      },
    );
    assert.equal(diagnostics.length, 1, `${entry.name}: one diagnostic recorded`);
    assert.equal(diagnostics[0].category, entry.category);
    assert.equal(diagnostics[0].outcome, "error");
    assert.equal(diagnostics[0].contentChars, entry.chars);
    if (entry.finishReason) assert.equal(diagnostics[0].finishReason, entry.finishReason);
    if (entry.refusal) assert.equal(diagnostics[0].refusal, entry.refusal);
  }
});

test("F: EMPTY_IMPLEMENTATION earns the fallback attempt instead of retrying the same lane", async () => {
  const repo = await gitFixture();
  try {
    const seen: Array<{ kind: string; attempt: number; fallback: boolean }> = [];
    const run = roundsDeps(repo.dir, repo.base, async (_prompt, variant, options) => {
      seen.push({ kind: variant.kind, attempt: options?.attempt ?? 0, fallback: options?.fallback ?? false });
      if (variant.kind !== "standalone") return { patch: "", summary: "declined for test" };
      if (!options?.fallback) {
        const error = new Error(
          "EMPTY_IMPLEMENTATION: reasoning exhausted output cap, zero content (finish_reason=length)",
        ) as Error & { category?: string; retryable?: boolean; fallbackEligible?: boolean };
        error.category = "EMPTY_IMPLEMENTATION";
        error.retryable = true;
        error.fallbackEligible = true;
        throw error;
      }
      return { patch: patchB(2), summary: "bump to 2 via fallback" };
    });
    const result = await runOmegaEvolution(run.deps);
    const standalone = seen.filter((entry) => entry.kind === "standalone");
    assert.deepEqual(
      standalone,
      [
        { kind: "standalone", attempt: 1, fallback: false },
        { kind: "standalone", attempt: 2, fallback: true },
      ],
      "one primary attempt, then exactly one fallback attempt",
    );
    const candidate = run.candidates.find((entry) => entry.id === "candidate-standalone-1");
    assert.ok(candidate);
    assert.equal(candidate.implementationError, undefined);
    assert.deepEqual(candidate.changedPaths, ["src/b.ts"]);
    const attemptEvents = run.events.filter(
      (event) => event.type === "evolution.implement_attempt" && event.data.id === "candidate-standalone-1",
    );
    assert.equal(attemptEvents.length, 2);
    assert.equal(attemptEvents[0].data.errorCategory, "EMPTY_IMPLEMENTATION");
    assert.equal(attemptEvents[1].data.ok, true);
    assert.equal(attemptEvents[1].data.fallback, true);
    assert.equal(result.tournament.status, "selected");
    assert.equal(result.tournament.winnerId, "candidate-standalone-1");
  } finally {
    await repo.cleanup();
  }
});
