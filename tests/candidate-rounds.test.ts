import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOmegaEvolution, type EvolutionRoundsDeps } from "../src/lab/evolution-rounds.ts";
import { fourVariants } from "./fixtures.ts";
import type { CandidateEvaluation, LabCandidate } from "../src/lab/tournament.ts";
import type { SynthesisVariant } from "../src/lab/evolution-rounds.ts";
import { buildImplementContext } from "../src/lab/candidate-implementer.ts";

const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8" });

async function gitFixture(): Promise<{ dir: string; base: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "arena-rounds-"));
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

function roundsDeps(repoDir: string, base: string, options: {
  implement: (prompt: string, variant: SynthesisVariant) => Promise<{ patch: string; summary: string }>;
  checkpointDir?: string;
}): { deps: EvolutionRoundsDeps; candidates: LabCandidate[]; events: Array<{ type: string; data: Record<string, unknown> }>; counts: { implement: number; evaluate: number } } {
  const candidates: LabCandidate[] = [];
  const events: Array<{ type: string; data: Record<string, unknown> }> = [];
  const counts = { implement: 0, evaluate: 0 };
  const deps: EvolutionRoundsDeps = {
    mission: { kind: "evolution", goal: "improve b in src/b.ts", baseCommit: base },
    context: "ctx",
    repoRoot: repoDir,
    checkpointDir: options.checkpointDir,
    onEvent: (type, data) => { events.push({ type, data }); },
    propose: async (role) => ({ summary: `${role} summary`, changes: [{ path: "src/b.ts", description: `${role} change` }], risks: [], evidenceRefs: ["src/b.ts"] }),
    critique: async () => ({ weaknesses: ["w"], missingConsiderations: [], citations: ["src/b.ts"], verdict: "challenge" as const }),
    synthesize: async (proposals) => ({ variants: fourVariants(proposals), originals: proposals }),
    implement: async (prompt, variant) => {
      counts.implement += 1;
      return options.implement(prompt, variant);
    },
    implementContextFor: async () => "--- src/b.ts ---\nexport const b = 1;\n",
    evaluate: async (candidate): Promise<CandidateEvaluation> => {
      counts.evaluate += 1;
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
  return { deps, candidates, events, counts };
}

test("implementation stage turns variants into verified patches and blocks failed implementations", async () => {
  const repo = await gitFixture();
  try {
    const prompts: string[] = [];
    const run = roundsDeps(repo.dir, repo.base, {
      implement: async (prompt, variant) => {
        prompts.push(prompt);
        if (variant.kind === "standalone") return { patch: patchB(2), summary: "bump to 2" };
        if (variant.kind === "synthesized") return { patch: patchB(3), summary: "bump to 3" };
        if (variant.kind === "minimal-risk") throw new Error("model unavailable");
        return { patch: "not a diff", summary: "garbage" };
      },
    });
    const result = await runOmegaEvolution(run.deps);
    assert.equal(run.counts.implement, 6, "one repair attempt per failing variant");
    assert.equal(run.candidates.length, 4);
    const implemented = run.candidates.filter((candidate) => candidate.patch);
    const failed = run.candidates.filter((candidate) => !candidate.patch);
    assert.equal(implemented.length, 2);
    assert.equal(failed.length, 2);
    for (const candidate of implemented) assert.deepEqual(candidate.changedPaths, ["src/b.ts"]);
    for (const candidate of failed) {
      assert.deepEqual(candidate.changedPaths, []);
      assert.match(candidate.implementationError ?? "", /model unavailable|not a unified diff|patch does not apply|non-empty unified diff/);
    }
    assert.equal(result.tournament.status, "selected");
    assert.ok(result.tournament.winnerId?.startsWith("candidate-"));
    assert.equal(run.events.filter((event) => event.type === "evolution.implemented").length, 2);
    assert.equal(run.events.filter((event) => event.type === "evolution.implement_failed").length, 2);
    assert.equal(run.events.filter((event) => event.type === "evolution.implement_attempt").length, 6);
    const attempts = run.events.filter((event) => event.type === "evolution.implement_attempt");
    assert.ok(attempts.every((event) => typeof event.data.promptChars === "number" && (event.data.promptChars as number) > 0));
    assert.ok(attempts.every((event) => typeof event.data.contextChars === "number"));
    assert.ok(prompts.every((prompt) => prompt.includes("IMPLEMENTATION TASK")));
    assert.ok(prompts.some((prompt) => prompt.includes("previous attempt failed")));
  } finally {
    await repo.cleanup();
  }
});

test("an explicit implementation refusal is recorded once per variant with the model's reason", async () => {
  const repo = await gitFixture();
  try {
    const run = roundsDeps(repo.dir, repo.base, {
      implement: async () => ({ patch: "", summary: "sources incomplete: second file missing" }),
    });
    const result = await runOmegaEvolution(run.deps);
    assert.equal(run.counts.implement, 4, "one call per variant; a stated refusal is not retried");
    assert.equal(result.tournament.status, "blocked");
    for (const candidate of run.candidates) {
      assert.match(candidate.implementationError ?? "", /model declined to implement: sources incomplete/);
    }
    assert.equal(run.events.filter((event) => event.type === "evolution.implement_failed").length, 4);
  } finally {
    await repo.cleanup();
  }
});

test("resumed runs reuse checkpointed implementations instead of re-calling the model", async () => {
  const repo = await gitFixture();
  const checkpointDir = await mkdtemp(join(tmpdir(), "arena-impl-ckpt-"));
  try {
    let kills = 0;
    const killed = roundsDeps(repo.dir, repo.base, {
      checkpointDir,
      implement: async (_prompt, variant) => {
        if (variant.kind === "synthesized") {
          kills += 1;
          throw new Error("killed during implementation");
        }
        return { patch: patchB(2), summary: "bump to 2" };
      },
    });
    const originalOnEvent = killed.deps.onEvent!;
    killed.deps.onEvent = (type, data) => {
      if (type === "evolution.implement_attempt" && data.ok === false) throw new Error("process killed");
      originalOnEvent(type, data);
    };
    await assert.rejects(() => runOmegaEvolution(killed.deps), /process killed/);
    assert.equal(killed.counts.implement, 2, "first variant done, second variant attempted once before the kill");

    const resumed = roundsDeps(repo.dir, repo.base, {
      checkpointDir,
      implement: async (_prompt, variant) => ({ patch: patchB(variant.kind === "synthesized" ? 3 : 4), summary: `bump ${variant.kind}` }),
    });
    const result = await runOmegaEvolution(resumed.deps);
    assert.equal(resumed.counts.implement, 3, "standalone is reused; the other three variants are implemented once each");
    const reused = resumed.events.filter((event) => event.type === "evolution.implementation_reused");
    assert.equal(reused.length, 1);
    assert.equal(reused[0].data.kind, "standalone");
    assert.equal(result.tournament.status, "selected");
    const standalone = resumed.candidates.find((candidate) => candidate.id === "candidate-standalone-1");
    assert.ok(standalone?.patch?.includes("export const b = 2;"), "reused patch text is carried into the candidate");
  } finally {
    await repo.cleanup();
    await rm(checkpointDir, { recursive: true, force: true });
  }
});

test("declared scope exceeding the context budget fails closed before dispatch and is recorded", async () => {
  const repo = await gitFixture();
  try {
    const run = roundsDeps(repo.dir, repo.base, {
      implement: async () => { throw new Error("provider must not be called"); },
    });
    run.deps.implementContextFor = (variant, proposals) => buildImplementContext({
      repoRoot: repo.dir, baseCommit: repo.base, variant, proposals, maxTotalChars: 10,
    });
    const result = await runOmegaEvolution(run.deps);
    assert.equal(run.counts.implement, 0, "no provider dispatch when declared contents exceed the budget");
    assert.equal(result.tournament.status, "blocked");
    assert.equal(run.candidates.length, 4);
    for (const candidate of run.candidates) {
      assert.equal(candidate.patch, undefined);
      assert.match(candidate.implementationError ?? "", /implement scope refused before dispatch: declared implement scope exceeds the context budget/);
      assert.match(candidate.implementationError ?? "", /src\/b\.ts/);
    }
    const scopeEvents = run.events.filter((event) => event.type === "evolution.implement_scope_failed");
    assert.equal(scopeEvents.length, 4);
    for (const event of scopeEvents) {
      assert.deepEqual(event.data.declaredPaths, ["src/b.ts"]);
      assert.equal(event.data.budgetChars, 10);
      assert.ok((event.data.requiredChars as number) > 10);
      assert.match(String(event.data.reason), /budget is 10/);
    }
    assert.equal(run.events.filter((event) => event.type === "evolution.implement_attempt").length, 0, "nothing was dispatched");
    assert.equal(run.events.filter((event) => event.type === "evolution.implement_failed").length, 4);
  } finally {
    await repo.cleanup();
  }
});

test("a patch editing an undeclared path is rejected and never retried", async () => {
  const repo = await gitFixture();
  try {
    const undeclaredPatch = [
      "diff --git a/src/other.ts b/src/other.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/src/other.ts",
      "@@ -0,0 +1 @@",
      "+export const other = 1;",
      "",
    ].join("\n");
    const run = roundsDeps(repo.dir, repo.base, {
      implement: async () => ({ patch: undeclaredPatch, summary: "edit an undeclared file" }),
    });
    const result = await runOmegaEvolution(run.deps);
    assert.equal(run.counts.implement, 4, "one call per variant: an out-of-scope edit is not repaired by a second billed call");
    assert.equal(result.tournament.status, "blocked");
    for (const candidate of run.candidates) {
      assert.equal(candidate.patch, undefined);
      assert.match(candidate.implementationError ?? "", /rejected out-of-scope edit: patch edits undeclared path\(s\) src\/other\.ts \(declared: src\/b\.ts\)/);
    }
    const scopeAttempts = run.events.filter((event) => event.type === "evolution.implement_attempt" && event.data.errorCategory === "out_of_scope");
    assert.equal(scopeAttempts.length, 4);
    assert.ok(scopeAttempts.every((event) => event.data.retryable === false));
  } finally {
    await repo.cleanup();
  }
});

test("off-by-one hunk counts reach evaluator and tournament via canonical normalized patch", async () => {
  const repo = await gitFixture();
  try {
    const run = roundsDeps(repo.dir, repo.base, {
      implement: async () => ({ patch: patchB(2).replace("@@ -1 +1 @@", "@@ -1,2 +1,1 @@"), summary: "bump" }),
    });
    const result = await runOmegaEvolution(run.deps);
    assert.equal(result.tournament.status, "selected");
    assert.ok(run.candidates.every((c) => c.patch?.includes("@@ -1,1 +1,1 @@")), "canonical recount reaches evaluator");
  } finally { await repo.cleanup(); }
});
