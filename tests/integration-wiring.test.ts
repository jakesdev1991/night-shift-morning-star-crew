import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runEvolutionMission } from "../src/lab/mission.ts";
import { RunLog, verifyRunLog } from "../src/evidence/run-log.ts";
import { createBrokeredEvolution } from "../src/lab/brokered-evolution.ts";
import { verifyCandidateSonar } from "../src/verification/candidate-sonar.ts";
import { bwrapAvailable, resolveSandbox, sandboxCommand } from "../src/execution/sandbox.ts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fourVariants } from "./fixtures.ts";

const sh = promisify(execFile);

const passingEval = async () => ({
  gates: [
    { name: "tests", state: "pass" as const, evidence: "ok" },
    { name: "sonar", state: "pass" as const, evidence: "ok" },
    { name: "review", state: "pass" as const, evidence: "ok" },
  ],
  changedPaths: ["src/b.ts"],
  scores: { maintainability: 0.8, simplicity: 0.8, impact: 0.8 },
});

const canned = {
  propose: async () => ({
    summary: "s",
    changes: [{ path: "src/b.ts", description: "change" }],
    risks: ["r"],
    evidenceRefs: ["src/b.ts"],
  }),
  critique: async () => ({
    weaknesses: ["thin"],
    missingConsiderations: [],
    citations: ["src/b.ts"],
    verdict: "challenge" as const,
  }),
  synthesize: async (proposals: Array<{ id: string }>) => ({
    variants: fourVariants(proposals),
    originals: proposals as never,
  }),
};

test("native evolution path wins over planner and logs every stage", async () => {
  const dir = await mkdtemp(join(tmpdir(), "native-mission-"));
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(join(dir, "src", "b.ts"), "export const b = 1;\n");
  const logPath = join(dir, "run.jsonl");
  const runLog = new RunLog(logPath, "run-native");
  const result = await runEvolutionMission({
    mission: { kind: "evolution", goal: "optimize helper", baseCommit: "abc123" },
    memory: { recall: async () => [] },
    plan: async () => { throw new Error("planner must not be called in native mode"); },
    evaluate: passingEval,
    maxCandidates: 4,
    native: canned,
    repoRoot: dir,
    runLog,
  });
  assert.ok(result.evolution, "evolution result must be present");
  assert.equal(result.tournament.status, "selected");
  const raw = await readFile(logPath, "utf8");
  for (const marker of ["evolution.proposal", "evolution.critique", "evolution.variant", "mission.tournament"]) {
    assert.ok(raw.includes(marker), `missing log marker ${marker}`);
  }
  assert.equal((await verifyRunLog(logPath)).valid, true);
});

test("brokered evolution parses model JSON strictly", async () => {
  const responses: Record<string, string> = {};
  const evo = createBrokeredEvolution({
    broker: null as never, // injected runAgent bypasses broker use
    provider: { id: "fake" } as never,
    cwd: ".",
    directModel: "nvidia/nemotron-3.5-super-vl-120b-a12b",
    runAgent: async (role) => {
      if (role.includes("architect")) return JSON.stringify({ summary: "s", changes: [{ path: "src/b.ts", description: "d" }], risks: [], evidenceRefs: ["src/b.ts"] });
      if (role.includes("performance") || role.includes("reliability") || role.includes("simplicity") || role.includes("adversarial")) {
        return JSON.stringify({ weaknesses: ["w"], missingConsiderations: [], citations: ["src/b.ts"], verdict: "challenge" });
      }
      return "{}";
    },
  });
  void responses;
  const proposal = await evo.propose("architect", "ctx src/b.ts");
  assert.equal(proposal.summary, "s");
  const critique = await evo.critique("performance", { id: "p1", role: "architect", ...proposal }, "ctx");
  assert.equal(critique.verdict, "challenge");

  const bad = createBrokeredEvolution({
    broker: null as never,
    provider: { id: "fake" } as never,
    cwd: ".",
    directModel: "nvidia/nemotron-3.5-super-vl-120b-a12b",
    runAgent: async () => "not json at all",
  });
  await assert.rejects(() => bad.propose("architect", "ctx src/b.ts"));
});

test("candidate sonar verification fails closed", async () => {
  const attestation = { baseCommit: "a".repeat(40), candidateCommit: "b".repeat(40), diffSha256: "c".repeat(64), changedPaths: ["x"] };
  const mkFetch = (body: unknown, ok = true) => (async () => ({ ok, status: ok ? 200 : 500, json: async () => body })) as unknown as typeof fetch;

  const noAnalysis = await verifyCandidateSonar({ projectKey: "k", token: "t", attestation, fetchImpl: mkFetch({ analyses: [] }) });
  assert.equal(noAnalysis.ok, false);
  assert.match(noAnalysis.reason, /no Sonar analysis/);

  const missingRevision = await verifyCandidateSonar({
    projectKey: "k", token: "t", attestation,
    fetchImpl: ((url: string) => {
      if (url.includes("project_analyses")) return Promise.resolve({ ok: true, status: 200, json: async () => ({ analyses: [{ key: "A3" }] }) });
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ projectStatus: { status: "OK" } }) });
    }) as never,
  });
  assert.equal(missingRevision.ok, false);
  assert.match(missingRevision.reason, /revision/);

  const redGate = await verifyCandidateSonar({
    projectKey: "k", token: "t", attestation,
    fetchImpl: ((url: string) => {
      if (url.includes("project_analyses")) return Promise.resolve({ ok: true, status: 200, json: async () => ({ analyses: [{ key: "A1", revision: "b".repeat(40) }] }) });
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ projectStatus: { status: "ERROR" } }) });
    }) as never,
  });
  assert.equal(redGate.ok, false);
  assert.match(redGate.evidence, /gate=ERROR/);

  const green = await verifyCandidateSonar({
    projectKey: "k", token: "t", attestation,
    fetchImpl: ((url: string) => {
      if (url.includes("project_analyses")) return Promise.resolve({ ok: true, status: 200, json: async () => ({ analyses: [{ key: "A2", revision: "b".repeat(40) }] }) });
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ projectStatus: { status: "OK" } }) });
    }) as never,
  });
  assert.equal(green.ok, true);
  assert.match(green.evidence, /A2/);
  assert.match(green.evidence, /b{40}/);
});

test("run log rejects appends after external tampering", async () => {
  const dir = await mkdtemp(join(tmpdir(), "runlog-tamper-"));
  const logPath = join(dir, "run.jsonl");
  const log = new RunLog(logPath, "run-tamper");
  await log.append("a", {});
  const raw = await readFile(logPath, "utf8");
  await writeFile(logPath, raw.replace('"a"', '"b"'));
  // A fresh handle must refuse to extend a corrupted history.
  const reopened = new RunLog(logPath, "run-tamper");
  await assert.rejects(() => reopened.append("b", {}), /integrity/);
});

test("concurrent appends keep the chain valid", async () => {
  const dir = await mkdtemp(join(tmpdir(), "runlog-conc-"));
  const logPath = join(dir, "run.jsonl");
  const log = new RunLog(logPath, "run-conc");
  await Promise.all(Array.from({ length: 20 }, (_, i) => log.append("tick", { i })));
  const verification = await verifyRunLog(logPath);
  assert.equal(verification.valid, true);
  assert.equal(verification.events, 20);
});

test("sandbox: candidate worktree is writable, host root is not", async (t) => {
  if (!bwrapAvailable()) {
    t.skip("bwrap not available");
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), "sandbox-test-"));
  const worktree = join(dir, "wt");
  await mkdir(worktree, { recursive: true });
  const cmd = sandboxCommand(worktree, "/bin/sh", ["-c", "echo ok > inside.txt && (echo no > /usr/should-not-exist 2>/dev/null && exit 1 || echo root-readonly)"]);
  const { stdout } = await sh(cmd.file, cmd.args);
  assert.match(stdout, /root-readonly/);
  assert.equal((await readFile(join(worktree, "inside.txt"), "utf8")).trim(), "ok");
  assert.throws(() => resolveSandbox("none", {}), /NIGHT_SHIFT_ALLOW_UNSANDBOXED/);
});

test("brokered synthesize parses valid model output and preserves originals", async () => {
  const proposal = { summary: "s", changes: [{ path: "src/b.ts", description: "d" }], risks: [], evidenceRefs: ["src/b.ts"] };
  const originals = [
    { id: "proposal-architect", role: "architect" as const, ...proposal },
    { id: "proposal-performance", role: "performance" as const, ...proposal },
  ];
  const evo = createBrokeredEvolution({
    broker: null as never,
    provider: { id: "fake" } as never,
    cwd: ".",
    directModel: "nvidia/nemotron-3.5-super-vl-120b-a12b",
    runAgent: async () => JSON.stringify({
      variants: [
        { kind: "synthesized", description: "combo", parentProposalIds: ["proposal-architect"], retained: ["a"], discarded: [], combined: ["a"], rationale: "why" },
        { kind: "minimal-risk", description: "small", parentProposalIds: ["proposal-performance"], retained: [], discarded: ["b"], combined: [], rationale: "why" },
      ],
    }),
  });
  const critiques = originals.map((p) => ({
    proposalId: p.id,
    criticRole: "adversarial" as const,
    weaknesses: ["w"],
    missingConsiderations: [],
    citations: ["src/b.ts"],
    verdict: "challenge" as const,
  }));
  const out = await evo.synthesize(originals, critiques, "ctx");
  assert.equal(out.variants.length, 2);
  assert.equal(out.originals, originals);
});

test("brokered synthesize rejects invalid variant kind", async () => {
  const evo = createBrokeredEvolution({
    broker: null as never,
    provider: { id: "fake" } as never,
    cwd: ".",
    directModel: "nvidia/nemotron-3.5-super-vl-120b-a12b",
    runAgent: async () => JSON.stringify({
      variants: [{ kind: "bogus", description: "d", parentProposalIds: [], retained: [], discarded: [], combined: [], rationale: "r" }],
    }),
  });
  await assert.rejects(() => evo.synthesize([], [], "ctx"), /invalid variant kind/);
});

test("brokered critique rejects invalid verdict", async () => {
  const evo = createBrokeredEvolution({
    broker: null as never,
    provider: { id: "fake" } as never,
    cwd: ".",
    directModel: "nvidia/nemotron-3.5-super-vl-120b-a12b",
    runAgent: async () => JSON.stringify({ weaknesses: [], missingConsiderations: [], citations: ["src/b.ts"], verdict: "meh" }),
  });
  await assert.rejects(
    () => evo.critique("performance", { id: "p", role: "architect", summary: "s", changes: [{ path: "x", description: "d" }], risks: [], evidenceRefs: [] }, "ctx"),
    /verdict/,
  );
});

test("brokered propose rejects missing changes array", async () => {
  const evo = createBrokeredEvolution({
    broker: null as never,
    provider: { id: "fake" } as never,
    cwd: ".",
    directModel: "nvidia/nemotron-3.5-super-vl-120b-a12b",
    runAgent: async () => JSON.stringify({ summary: "s" }),
  });
  await assert.rejects(() => evo.propose("architect", "ctx src/b.ts"), /changes/);
});
