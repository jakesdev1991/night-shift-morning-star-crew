import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildImplementPrompt,
  boundedExcerpt,
  implementRepairDirective,
  MAX_REPAIR_EXCERPT_CHARS,
} from "../src/lab/candidate-implementer.ts";
import { createBrokeredEvolution } from "../src/lab/brokered-evolution.ts";
import { parseRoutes } from "../src/routing/model-routing.ts";
import { runOmegaEvolution, type EvolutionRoundsDeps, type SynthesisVariant } from "../src/lab/evolution-rounds.ts";
import { fourVariants } from "./fixtures.ts";
import type { CandidateEvaluation, LabCandidate } from "../src/lab/tournament.ts";

const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8" });

async function gitFixture(): Promise<{ dir: string; base: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "arena-repair-"));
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

/** A patch whose context line does not exist in the base file. */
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

const echoRoutes = parseRoutes(JSON.stringify({
  proposal: { backend: "direct", model: "echo", account: "default", maxOutputTokens: 1500, reason: "test double", pricing: { inputUsdPerToken: 1e-9, outputUsdPerToken: 1e-9 } },
  critique: { backend: "direct", model: "echo", account: "default", maxOutputTokens: 700, reason: "test double", pricing: { inputUsdPerToken: 1e-9, outputUsdPerToken: 1e-9 } },
  synthesis: { backend: "direct", model: "echo", account: "default", maxOutputTokens: 2048, reason: "test double", pricing: { inputUsdPerToken: 1e-9, outputUsdPerToken: 1e-9 } },
}));

const variant: SynthesisVariant = {
  kind: "standalone",
  description: "d",
  parentProposalIds: ["p1"],
  retained: [],
  discarded: [],
  combined: [],
  rationale: "r",
};

test("implement repair prompt carries the exact error, a bounded excerpt, and an explicit directive", () => {
  const mission = { goal: "improve b", baseCommit: "a".repeat(40) };
  const raw = `${"prose-start ".repeat(400)}TAIL-MARKER`;
  const prompt = buildImplementPrompt({
    mission,
    variant,
    proposals: [],
    sourceContext: "--- src/b.ts ---\nexport const b = 1;\n",
    repair: "implementation invalid: no JSON object in model output",
    repairExcerpt: raw,
  });
  assert.match(prompt, /Your previous attempt failed or was invalid: implementation invalid: no JSON object in model output/);
  assert.match(prompt, /EXCERPT OF YOUR PREVIOUS OUTPUT/);
  assert.match(prompt, /starting with \{ and ending with \}/, "no-JSON directive names the JSON boundaries");
  assert.ok(prompt.includes("prose-start prose-start"), "the head of the offending output is shown");
  assert.ok(prompt.includes("TAIL-MARKER"), "the tail of the offending output is shown");
  assert.match(prompt, /chars omitted/, "truncation is stated, not silent");
  assert.ok(prompt.includes(boundedExcerpt(raw)));
  const excerpt = boundedExcerpt(raw);
  assert.ok(excerpt.length <= MAX_REPAIR_EXCERPT_CHARS, "excerpt is bounded to 2000 chars");
  assert.ok(prompt.length < raw.length + 4_000, "the repair prompt does not embed the whole output");
});

test("repair directives name the failure class: timeout shrinks output, apply failure fixes anchors", () => {
  const mission = { goal: "improve b", baseCommit: "a".repeat(40) };
  const base = { mission, variant, proposals: [], sourceContext: "src" };

  const timeout = buildImplementPrompt({
    ...base,
    repair: "The operation was aborted due to timeout: the model call received nothing for 300000 ms (timeoutMs, the idle limit).",
  });
  assert.match(timeout, /SMALLER diff/);
  assert.match(timeout, /fewer hunks/);
  assert.match(timeout, /starting with \{ and ending with \}/);
  assert.match(timeout, /JSON only/i);

  const apply = buildImplementPrompt({
    ...base,
    repair: "patch does not apply: error: patch failed: src/b.ts:1",
  });
  assert.match(apply, /character-for-character/);
  assert.match(apply, /unique/);
  assert.match(apply, /declared paths/);

  assert.equal(
    implementRepairDirective("implementation invalid: implementation.patch is not a unified diff (missing ---/+++/@@ markers)"),
    implementRepairDirective("patch does not apply: error: patch failed: src/b.ts:1"),
    "both diff-shape failures share the anchor directive",
  );
});

test("brokered implement attaches the offending model output to the parse error", async () => {
  const raw = "I will now change src/b.ts to bump b, here is my plan without any JSON.";
  const evo = createBrokeredEvolution({
    broker: { run: async (_e: unknown, fn: () => Promise<{ result: unknown }>) => (await fn()).result } as never,
    provider: {
      id: "echo",
      supports: ["text"],
      honorsMaxOutputTokens: true,
      generate: async () => ({ content: raw, usage: { totalTokens: 10 } }),
    } as never,
    cwd: ".",
    directModel: "echo",
    routes: echoRoutes,
  });
  await assert.rejects(
    () => evo.implement("PROMPT TEXT", variant),
    (error: Error & { excerpt?: string }) => {
      assert.match(error.message, /implementation invalid JSON: no JSON object in model output/);
      assert.equal(error.excerpt, raw, "the raw output is carried for the repair prompt");
      assert.equal((error as Error & { category?: string }).category, "invalid_json");
      return true;
    },
  );
});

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
    implement: async (prompt, v) => {
      prompts.push({ prompt, kind: v.kind });
      return implement(prompt, v);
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

test("bad-then-good through the brokered model: the repair prompt shows the model its own bad output and succeeds", async () => {
  const repo = await gitFixture();
  try {
    const seen: string[] = [];
    const evo = createBrokeredEvolution({
      broker: { run: async (_e: unknown, fn: () => Promise<{ result: unknown }>) => (await fn()).result } as never,
      provider: {
        id: "echo",
        supports: ["text"],
        honorsMaxOutputTokens: true,
        generate: async (req: { messages?: Array<{ role?: string; content?: string }> }) => {
          const prompt = String(req.messages?.[1]?.content ?? "");
          seen.push(prompt);
          if (!prompt.includes("EXCERPT OF YOUR PREVIOUS OUTPUT")) {
            return { content: "here is my plan, no JSON yet", usage: { totalTokens: 10 } };
          }
          return { content: JSON.stringify({ patch: patchB(2), summary: "bump to 2" }), usage: { totalTokens: 10 } };
        },
      } as never,
      cwd: ".",
      directModel: "echo",
      routes: echoRoutes,
    });
    const run = roundsDeps(repo.dir, repo.base, evo.implement);
    const result = await runOmegaEvolution(run.deps);
    assert.equal(result.tournament.status, "selected");
    assert.equal(run.candidates.length, 4);
    assert.ok(run.candidates.every((candidate) => candidate.patch?.includes("export const b = 2;")), "every variant repaired from bad to good");
    const repairs = run.prompts.filter((entry) => entry.prompt.includes("EXCERPT OF YOUR PREVIOUS OUTPUT"));
    assert.equal(repairs.length, 4, "each variant got exactly one repair prompt");
    for (const entry of repairs) {
      assert.match(entry.prompt, /Your previous attempt failed or was invalid: implementation invalid JSON: no JSON object in model output/);
      assert.ok(entry.prompt.includes("here is my plan, no JSON yet"), "the offending output is echoed back");
      assert.match(entry.prompt, /starting with \{ and ending with \}/);
    }
    const failedAttempts = run.events.filter((event) => event.type === "evolution.implement_attempt" && event.data.ok === false);
    assert.equal(failedAttempts.length, 4);
    assert.ok(failedAttempts.every((event) => (event.data.excerptChars as number) > 0), "the event records the excerpt size");
    assert.equal(seen.length, 8, "one initial call plus one repair call per variant");
  } finally {
    await repo.cleanup();
  }
});

test("timeout on attempt 1 is recorded distinctly and earns one fallback attempt", async () => {
  const repo = await gitFixture();
  try {
    let calls = 0;
    const run = roundsDeps(repo.dir, repo.base, async () => {
      calls += 1;
      throw new Error("The operation was aborted due to timeout: the model call received nothing for 300000 ms (timeoutMs, the idle limit).");
    });
    const result = await runOmegaEvolution(run.deps);
    assert.equal(calls, 8, "timeout plus one fallback attempt per variant, then terminal");
    assert.equal(run.prompts.filter((entry) => entry.prompt.includes("previous attempt failed")).length, 4);
    for (const candidate of run.candidates) {
      assert.match(candidate.implementationError ?? "", /aborted due to timeout/);
      assert.doesNotMatch(candidate.implementationError ?? "", /JSON|not a unified diff|schema/);
    }
    const attempts = run.events.filter((event) => event.type === "evolution.implement_attempt");
    assert.equal(attempts.length, 8);
    for (const event of attempts) {
      assert.equal(event.data.ok, false);
      assert.equal(event.data.errorCategory, "timeout");
      if (event.data.attempt === 2) assert.equal(event.data.retryable, false);
    }
    assert.equal(result.tournament.status, "blocked");
  } finally {
    await repo.cleanup();
  }
});

test("a diff whose anchor does not apply is repaired with the emitted diff shown back", async () => {
  const repo = await gitFixture();
  try {
    let calls = 0;
    const run = roundsDeps(repo.dir, repo.base, async (prompt) => {
      calls += 1;
      if (!prompt.includes("previous attempt failed")) return { patch: badAnchorPatch(), summary: "bad anchor" };
      return { patch: patchB(2), summary: "bump to 2" };
    });
    const result = await runOmegaEvolution(run.deps);
    assert.equal(calls, 8, "one repair attempt per variant with an unapplicable diff");
    const repairs = run.prompts.filter((entry) => entry.prompt.includes("previous attempt failed"));
    assert.equal(repairs.length, 4);
    for (const entry of repairs) {
      assert.match(entry.prompt, /patch does not apply/);
      assert.ok(entry.prompt.includes("-export const z = 9;"), "the model's own bad diff is shown back");
      assert.match(entry.prompt, /character-for-character/);
    }
    assert.equal(result.tournament.status, "selected");
    assert.ok(run.candidates.every((candidate) => candidate.patch?.includes("export const b = 2;")));
  } finally {
    await repo.cleanup();
  }
});

test("a fatal broker error is not repaired", async () => {
  const repo = await gitFixture();
  try {
    let calls = 0;
    const run = roundsDeps(repo.dir, repo.base, async () => {
      calls += 1;
      throw new Error("budget reservation refused: spend cap reached");
    });
    await assert.rejects(() => runOmegaEvolution(run.deps), /budget reservation refused/);
    assert.equal(calls, 1, "a fatal error stops after the first call, with no repair attempt");

    let flaggedCalls = 0;
    const flagged = roundsDeps(repo.dir, repo.base, async () => {
      flaggedCalls += 1;
      const error = new Error("provider refused") as Error & { fatal?: boolean };
      error.fatal = true;
      throw error;
    });
    await assert.rejects(() => runOmegaEvolution(flagged.deps), /provider refused/);
    assert.equal(flaggedCalls, 1, "an error flagged fatal is not repaired");
  } finally {
    await repo.cleanup();
  }
});
