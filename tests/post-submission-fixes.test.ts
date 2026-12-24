import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOmegaEvolution, type EvolutionRoundsDeps } from "../src/lab/evolution-rounds.ts";
import { fourVariants } from "./fixtures.ts";
import { buildImplementContext } from "../src/lab/candidate-implementer.ts";
import { parseRoutes, DEFAULT_ROUTES } from "../src/routing/model-routing.ts";
import { requireRunEnv } from "../src/lab/run-env.ts";

const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8" });

test("implement timeout earns one fallback attempt on a different model, bounded", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ns-fallback-"));
  try {
    git(dir, "init", "-q"); git(dir, "config", "user.email", "t@example.invalid"); git(dir, "config", "user.name", "T");
    await mkdir(join(dir, "src"), { recursive: true });
    await writeFile(join(dir, "src", "b.ts"), "export const b = 1;\n");
    git(dir, "add", "src/b.ts"); git(dir, "commit", "-qm", "base");
    const base = git(dir, "rev-parse", "HEAD").trim();
    const calls: Array<{ fallback: boolean }> = [];
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    const patch = ["diff --git a/src/b.ts b/src/b.ts", "--- a/src/b.ts", "+++ b/src/b.ts", "@@ -1 +1 @@", "-export const b = 1;", "+export const b = 2;", ""].join("\n");
    const deps: EvolutionRoundsDeps = {
      mission: { kind: "evolution", goal: "improve src/b.ts", baseCommit: base },
      context: "ctx", repoRoot: dir,
      onEvent: (type, data) => { events.push({ type, data }); },
      propose: async (role) => ({ summary: role, changes: [{ path: "src/b.ts", description: "x" }], risks: [], evidenceRefs: ["src/b.ts"] }),
      critique: async () => ({ weaknesses: [], missingConsiderations: [], citations: ["src/b.ts"], verdict: "challenge" as const }),
      synthesize: async (proposals) => ({ variants: fourVariants(proposals), originals: proposals }),
      implement: async (_prompt, _variant, options) => {
        calls.push({ fallback: options?.fallback === true });
        if (!options?.fallback) {
          const err = new Error("implementation timeout: idle limit") as Error & { category?: string; retryable?: boolean };
          err.category = "timeout"; err.retryable = false;
          throw err;
        }
        return { patch, summary: "fallback ok" };
      },
      implementContextFor: async () => "--- src/b.ts ---\nexport const b = 1;\n",
      evaluate: async (candidate) => ({
        changedPaths: candidate.changedPaths,
        scores: { maintainability: 0.5, simplicity: 0.5, impact: 0.5 },
        gates: [
          { name: "tests", state: candidate.patch ? "pass" : "fail", evidence: "t" },
          { name: "sonar", state: candidate.patch ? "pass" : "fail", evidence: "s" },
          { name: "review", state: candidate.patch ? "pass" : "fail", evidence: "r" },
        ] as never,
      }),
    };
    const result = await runOmegaEvolution(deps);
    assert.equal(result.tournament.status, "selected");
    assert.equal(calls.filter((c) => c.fallback).length, 4, "one fallback per variant");
    assert.equal(calls.length, 8, "bounded: timeout + fallback per variant");
    assert.ok(events.some((e) => e.type === "evolution.implement_attempt" && e.data.fallback === true && e.data.ok === true));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("implement truncated empty answer earns one fallback attempt on a different model, bounded", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ns-fallback-"));
  try {
    git(dir, "init", "-q"); git(dir, "config", "user.email", "t@example.invalid"); git(dir, "config", "user.name", "T");
    await mkdir(join(dir, "src"), { recursive: true });
    await writeFile(join(dir, "src", "b.ts"), "export const b = 1;\n");
    git(dir, "add", "src/b.ts"); git(dir, "commit", "-qm", "base");
    const base = git(dir, "rev-parse", "HEAD").trim();
    const calls: Array<{ fallback: boolean }> = [];
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    const patch = ["diff --git a/src/b.ts b/src/b.ts", "--- a/src/b.ts", "+++ b/src/b.ts", "@@ -1 +1 @@", "-export const b = 1;", "+export const b = 2;", ""].join("\n");
    const deps: EvolutionRoundsDeps = {
      mission: { kind: "evolution", goal: "improve src/b.ts", baseCommit: base },
      context: "ctx", repoRoot: dir,
      onEvent: (type, data) => { events.push({ type, data }); },
      propose: async (role) => ({ summary: role, changes: [{ path: "src/b.ts", description: "x" }], risks: [], evidenceRefs: ["src/b.ts"] }),
      critique: async () => ({ weaknesses: [], missingConsiderations: [], citations: ["src/b.ts"], verdict: "challenge" as const }),
      synthesize: async (proposals) => ({ variants: fourVariants(proposals), originals: proposals }),
      implement: async (_prompt, _variant, options) => {
        calls.push({ fallback: options?.fallback === true });
        if (!options?.fallback) {
          const err = new Error("implementation truncated: model returned no content (finish_reason=length, chars=0)") as Error & { category?: string; retryable?: boolean };
          err.category = "truncated"; err.retryable = false;
          throw err;
        }
        return { patch, summary: "fallback ok" };
      },
      implementContextFor: async () => "--- src/b.ts ---\nexport const b = 1;\n",
      evaluate: async (candidate) => ({
        changedPaths: candidate.changedPaths,
        scores: { maintainability: 0.5, simplicity: 0.5, impact: 0.5 },
        gates: [
          { name: "tests", state: candidate.patch ? "pass" : "fail", evidence: "t" },
          { name: "sonar", state: candidate.patch ? "pass" : "fail", evidence: "s" },
          { name: "review", state: candidate.patch ? "pass" : "fail", evidence: "r" },
        ] as never,
      }),
    };
    const result = await runOmegaEvolution(deps);
    assert.equal(result.tournament.status, "selected");
    assert.equal(calls.filter((c) => c.fallback).length, 4, "one fallback per variant");
    assert.equal(calls.length, 8, "bounded: truncated + fallback per variant");
    assert.ok(events.some((e) => e.type === "evolution.implement_attempt" && e.data.fallback === true && e.data.ok === true));
  } finally { await rm(dir, { recursive: true, force: true }); }
});


test("multi-file declared implement context includes every declared file complete", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ns-multifile-"));
  try {
    git(dir, "init", "-q"); git(dir, "config", "user.email", "t@example.invalid"); git(dir, "config", "user.name", "T");
    await mkdir(join(dir, "src"), { recursive: true });
    await writeFile(join(dir, "src", "a.ts"), "export const a = 1;\n");
    await writeFile(join(dir, "src", "b.ts"), "export const b = 2;\n");
    git(dir, "add", "src/a.ts", "src/b.ts"); git(dir, "commit", "-qm", "base");
    const base = git(dir, "rev-parse", "HEAD").trim();
    const proposals = [{ id: "p1", role: "architect" as never, summary: "s", changes: [
      { path: "src/a.ts", description: "a" }, { path: "src/b.ts", description: "b" },
    ], risks: [], evidenceRefs: ["src/a.ts"] }];
    const variant = { kind: "standalone" as const, description: "d", parentProposalIds: ["p1"], retained: [], discarded: [], combined: [], rationale: "r" };
    const context = await buildImplementContext({ repoRoot: dir, baseCommit: base, variant, proposals: proposals as never });
    assert.match(context, /export const a = 1;/);
    assert.match(context, /export const b = 2;/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("fallback route is same-pool, different model, priced by default", () => {
  assert.ok(DEFAULT_ROUTES.implementFallback);
  assert.equal(DEFAULT_ROUTES.implementFallback!.account, DEFAULT_ROUTES.synthesis.account);
  assert.notEqual(DEFAULT_ROUTES.implementFallback!.model, DEFAULT_ROUTES.synthesis.model);
  const base = {
    proposal: { backend: "litellm", model: "echo", account: "default", maxOutputTokens: 100, reason: "t", pricing: { inputUsdPerToken: 1e-9, outputUsdPerToken: 1e-9 } },
    critique: { backend: "litellm", model: "echo", account: "default", maxOutputTokens: 100, reason: "t", pricing: { inputUsdPerToken: 1e-9, outputUsdPerToken: 1e-9 } },
    synthesis: { backend: "litellm", model: "echo", account: "default", maxOutputTokens: 100, reason: "t", pricing: { inputUsdPerToken: 1e-9, outputUsdPerToken: 1e-9 } },
  };
  assert.throws(() => parseRoutes(JSON.stringify({ ...base, implementFallback: { ...base.synthesis } })), /must differ/);
});

test("run env fails closed when LiteLLM proxy env is missing, loads env file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ns-env-"));
  try {
    const envFile = join(dir, "ns6.env");
    await writeFile(envFile, [
      "LITELLM_BASE_URL=http://127.0.0.1:4000",
      "LITELLM_API_KEY=test-proxy-key",
      "",
    ].join("\n"));
    const env: NodeJS.ProcessEnv = { NIGHT_SHIFT_ENV_FILE: envFile };
    requireRunEnv(env);
    assert.equal(env.LITELLM_BASE_URL, "http://127.0.0.1:4000");
    assert.throws(
      () => requireRunEnv({ NIGHT_SHIFT_ENV_FILE: join(dir, "missing.env") }),
      /refusing to start cycle: LITELLM_BASE_URL is not set/,
    );
    // A config path that does not exist also fails closed.
    assert.throws(
      () => requireRunEnv({
        NIGHT_SHIFT_ENV_FILE: join(dir, "missing.env"),
        LITELLM_BASE_URL: "http://127.0.0.1:4000",
        LITELLM_API_KEY: "test-proxy-key",
        LITELLM_CONFIG_PATH: join(dir, "nope.yaml"),
      }),
      /proxy config not found/,
    );
  } finally { await rm(dir, { recursive: true, force: true }); }
});
