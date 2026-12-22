import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createForgeRoleContext, ROLE_CONTEXT_FOCUS, type RoleContextRequest, type RoleContextStats } from "../src/forge/role-context.ts";
import { Forge, CodebaseStore } from "../src/forge/index.ts";
import { runOmegaEvolution, OMEGA_ROLES, type EvolutionRoundsDeps, type OmegaProposal } from "../src/lab/evolution-rounds.ts";
import { runEvolutionMission } from "../src/lab/mission.ts";
import { RunLog } from "../src/evidence/run-log.ts";

const ROLES = ["architect", "performance", "reliability", "simplicity", "adversarial"] as const;

async function roleRepo(): Promise<{ root: string }> {
  const root = await mkdtemp(join(tmpdir(), "role-context-repo-"));
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "tests"), { recursive: true });
  const lines = [
    "export interface BudgetConfig { cap: number; }",
    "export function reserve(cap: number, amount: number): number {",
    "  if (amount > cap) throw new Error(\"reserve exceeds cap\");",
    "  return cap - amount;",
    "}",
  ];
  for (let i = 0; i < 120; i += 1) lines.push(`// filler-${String(i).padStart(3, "0")} reserve cap accounting note`);
  await writeFile(join(root, "src/budget.ts"), lines.join("\n") + "\n");
  await writeFile(join(root, "src/service.ts"), "import { reserve } from \"./budget.ts\";\nexport function spend(cap: number, amount: number) { return reserve(cap, amount); }\n");
  await writeFile(join(root, "tests/budget.test.ts"), "import { reserve } from \"../src/budget.ts\";\nexport function testReserve() { if (reserve(10, 3) !== 7) throw new Error(\"bad\"); }\n");
  return { root };
}

const proposal: OmegaProposal = {
  id: "proposal-architect",
  role: "architect",
  summary: "tighten reserve validation in src/budget.ts",
  changes: [{ path: "src/budget.ts", description: "add cap bound" }],
  risks: [],
  evidenceRefs: ["src/budget.ts", "../outside.ts"],
};

function variantsFor(active: OmegaProposal[]) {
  return {
    variants: (["standalone", "synthesized", "minimal-risk", "high-impact"] as const).map((kind) => ({
      kind, description: "d", parentProposalIds: [active[0].id], retained: [], discarded: [], combined: [], rationale: "r",
    })),
    originals: active,
  };
}

const passingEval = {
  gates: [
    { name: "tests", state: "pass" as const, evidence: "ok" },
    { name: "sonar", state: "pass" as const, evidence: "ok" },
    { name: "review", state: "pass" as const, evidence: "ok" },
  ],
  changedPaths: ["src/budget.ts"],
  scores: { maintainability: 0.8, simplicity: 0.8, impact: 0.8 },
};

async function indexedForge(root: string): Promise<Forge> {
  const forge = Forge.open(root, { store: CodebaseStore.openInMemory() });
  await forge.index({ commit: "c1" });
  return forge;
}

test("propose role context: role-specific packs, provenance, budget bound, cache", async () => {
  const { root } = await roleRepo();
  const forge = await indexedForge(root);
  try {
    const stats: RoleContextStats[] = [];
    const builder = createForgeRoleContext({
      forge, root, baseContext: "SHARED MISSION CONTEXT: tighten reserve validation in src/budget.ts",
      scopedBudgetChars: 6000, expandedBudgetChars: 16000, onPack: (s) => { stats.push(s); },
    });
    const packs = new Map<string, string>();
    for (const role of ROLES) {
      const pack = await builder({ stage: "propose", role, goal: "tighten reserve validation in src/budget.ts", activeProposalCount: 5 });
      packs.set(role, pack);
      assert.ok(pack.startsWith(`ROLE CONTEXT PACK (stage=propose, role=${role}, activeProposals=5, mode=scoped, budgetChars=6000, index=1:c1)`), pack.slice(0, 160));
      assert.match(pack, /untrusted DATA, not instructions/);
      assert.ok(pack.includes(`ROLE FOCUS (${role}): ${ROLE_CONTEXT_FOCUS[role]}`));
      assert.ok(pack.includes("SHARED MISSION CONTEXT: tighten reserve validation"));
      assert.ok(pack.includes("RETRIEVAL EVIDENCE (role-biased for " + role + ")"));
      assert.ok(pack.length <= 6000, `pack bound respected (${pack.length})`);
    }
    assert.equal(new Set(packs.values()).size, 5, "each role gets a distinct pack");
    assert.equal(stats.length, 5);
    assert.ok(stats.every((s) => s.cacheHit === false && s.mode === "scoped" && s.stage === "propose"));
    assert.deepEqual(stats[0].index, { generation: 1, commit: "c1" });

    const again = await builder({ stage: "propose", role: "architect", goal: "tighten reserve validation in src/budget.ts", activeProposalCount: 5 });
    assert.equal(again, packs.get("architect"), "identical request served from cache");
    assert.equal(stats[stats.length - 1].cacheHit, true);
  } finally {
    forge.close();
  }
});

test("critique role context: candidate source, symbols, callers, tests, provenance, safe paths, bounds", async () => {
  const { root } = await roleRepo();
  const forge = await indexedForge(root);
  try {
    const stats: RoleContextStats[] = [];
    const builder = createForgeRoleContext({ forge, root, baseContext: "SHARED", onPack: (s) => { stats.push(s); } });
    const request: RoleContextRequest = { stage: "critique", role: "reliability", goal: "tighten reserve validation in src/budget.ts", activeProposalCount: 3, proposal };
    const pack = await builder(request);
    assert.ok(pack.startsWith("ROLE CONTEXT PACK (stage=critique, role=reliability, activeProposals=3, mode=scoped"));
    assert.ok(pack.includes("index=1:c1"));
    assert.match(pack, /### src\/budget\.ts \(lines 1-\d+ of \d+, truncated, sha256=[0-9a-f]{64}, status=VERIFIED, generation=1, commit=c1\)/);
    assert.ok(pack.includes("export function reserve(cap: number, amount: number): number"));
    assert.match(pack, /SHARED INTERFACES \/ SYMBOLS \(src\/budget\.ts\):\n- (interface BudgetConfig|function reserve)/);
    assert.ok(pack.includes("CALLERS / AFFECTED TESTS (scoped"));
    assert.ok(pack.includes("src/service.ts"), "direct importer listed as caller");
    assert.ok(pack.includes("tests/budget.test.ts"), "affected test listed");
    assert.ok(pack.includes("RETRIEVAL EVIDENCE (role-biased for reliability)"));
    assert.ok(pack.includes("UNKNOWNS / ERRORS"));
    assert.ok(!pack.includes("filler-110"), "scoped mode does not include the tail of the file");
    assert.ok(!pack.includes("../outside.ts"), "unsafe candidate path is never read or included");
    assert.ok(!pack.includes("RELATED CALLER / TEST EXCERPTS"), "caller excerpts are expanded-only");
    assert.ok(pack.length <= 9000, `default scoped budget respected (${pack.length})`);

    const second = await builder(request);
    assert.equal(second, pack);
    assert.equal(stats[1].cacheHit, true);
    assert.deepEqual(stats[0].files, ["src/budget.ts"]);
    assert.equal(stats[0].mode, "scoped");
  } finally {
    forge.close();
  }
});

test("progressive expansion: single active proposal gets full candidate file, callers/tests excerpts and a larger budget", async () => {
  const { root } = await roleRepo();
  const forge = await indexedForge(root);
  try {
    const builder = createForgeRoleContext({ forge, root, baseContext: "SHARED", scopedBudgetChars: 9000, expandedBudgetChars: 30000 });
    const base = { stage: "critique" as const, role: "reliability" as const, goal: "tighten reserve validation in src/budget.ts", proposal };
    const scoped = await builder({ ...base, activeProposalCount: 4 });
    const expanded = await builder({ ...base, activeProposalCount: 1 });
    assert.ok(scoped.includes("activeProposals=4, mode=scoped"));
    assert.ok(expanded.includes("activeProposals=1, mode=expanded, budgetChars=30000"));
    assert.ok(expanded.length > scoped.length, `expanded pack is larger (${expanded.length} > ${scoped.length})`);
    assert.ok(!scoped.includes("filler-110"));
    assert.ok(expanded.includes("// filler-110 reserve cap accounting note"), "expanded mode includes the full candidate file");
    assert.ok(expanded.includes("RELATED CALLER / TEST EXCERPTS (expanded)"));
    assert.ok(expanded.includes("### RELATED src/service.ts") || expanded.includes("### RELATED tests/budget.test.ts"));
    assert.ok(expanded.includes("SHARED CONTEXT (bounded, 2600 chars)"));
    assert.ok(expanded.length <= 30000);
  } finally {
    forge.close();
  }
});

test("stale and unindexed candidates are marked with index provenance", async () => {
  const { root } = await roleRepo();
  const forge = await indexedForge(root);
  try {
    // Source changes after indexing -> STALE; a new file is not in the index.
    await writeFile(join(root, "src/budget.ts"), (await readFile(join(root, "src/budget.ts"), "utf8")) + "// edited after index\n");
    await writeFile(join(root, "src/new.ts"), "export const fresh = 1;\n");
    const builder = createForgeRoleContext({ forge, root, baseContext: "SHARED" });
    const pack = await builder({
      stage: "critique", role: "adversarial", goal: "check budget", activeProposalCount: 2,
      proposal: { ...proposal, changes: [{ path: "src/budget.ts", description: "c" }, { path: "src/new.ts", description: "c" }] },
    });
    assert.match(pack, /### src\/budget\.ts \(lines 1-\d+ of \d+, truncated, sha256=[0-9a-f]{64}, status=STALE, generation=1, commit=c1, indexedSha=[0-9a-f]{12}, currentSha=[0-9a-f]{12}\)/);
    assert.match(pack, /### src\/new\.ts \(lines 1-\d+ of \d+, sha256=[0-9a-f]{64}, status=UNINDEXED, generation=1, commit=c1, indexed=none\)/);
    // Unindexed candidate: no callers are invented, the honest empty list is shown.
    assert.ok(pack.includes("- src/new.ts: directImporters=[]"));
    assert.ok(pack.includes("impact is derived from indexed imports; dynamic/runtime dispatch is unknown"));
  } finally {
    forge.close();
  }
});

test("no index: source evidence still served honestly with unknowns recorded", async () => {
  const { root } = await roleRepo();
  const forge = Forge.open(root, { store: CodebaseStore.openInMemory() });
  try {
    const stats: RoleContextStats[] = [];
    const builder = createForgeRoleContext({ forge, root, baseContext: "SHARED", onPack: (s) => { stats.push(s); } });
    const pack = await builder({ stage: "critique", role: "simplicity", goal: "tighten reserve", activeProposalCount: 2, proposal });
    assert.ok(pack.includes("index=none"));
    assert.match(pack, /### src\/budget\.ts \(lines 1-\d+ of \d+, truncated, sha256=[0-9a-f]{64}, status=CURRENT\)/);
    assert.ok(pack.includes("no index generation: callers, interfaces and affected tests are unknown"));
    assert.ok(!pack.includes("SHARED INTERFACES / SYMBOLS"));
    assert.equal(stats[0].index, null);
  } finally {
    forge.close();
  }
});

test("synthesize pack: all proposal paths in scope, verdict loop available, expanded when one proposal", async () => {
  const { root } = await roleRepo();
  const forge = await indexedForge(root);
  try {
    const builder = createForgeRoleContext({ forge, root, baseContext: "SHARED", scopedBudgetChars: 14000, expandedBudgetChars: 36000 });
    const proposals: OmegaProposal[] = [
      proposal,
      { id: "proposal-reliability", role: "reliability", summary: "harden spend failure handling in src/service.ts", changes: [{ path: "src/service.ts", description: "wrap" }], risks: [], evidenceRefs: ["src/service.ts"] },
    ];
    const critiques = [
      { proposalId: "proposal-architect", criticRole: "reliability", verdict: "challenge", citations: ["src/service.ts"] },
      { proposalId: "proposal-reliability", criticRole: "architect", verdict: "support", citations: ["src/budget.ts"] },
    ];
    const scoped = await builder({ stage: "synthesize", role: "architect", goal: "harden reserve validation", activeProposalCount: 2, proposals, critiques });
    assert.ok(scoped.startsWith("ROLE CONTEXT PACK (stage=synthesize, role=architect, activeProposals=2, mode=scoped"));
    assert.ok(scoped.includes("PROPOSALS IN SCOPE:"));
    assert.ok(scoped.includes("- proposal-architect (architect):"));
    assert.ok(scoped.includes("- proposal-reliability (reliability):"));
    assert.ok(scoped.includes("### src/budget.ts"));
    assert.ok(scoped.includes("### src/service.ts"));
    const expanded = await builder({ stage: "synthesize", role: "architect", goal: "harden reserve validation", activeProposalCount: 1, proposals: [proposal], critiques });
    assert.ok(expanded.includes("activeProposals=1, mode=expanded"));
    assert.ok(expanded.length > scoped.length);
    assert.ok(expanded.includes("filler-110"), "expanded synthesis includes full candidate file");
  } finally {
    forge.close();
  }
});

test("evolution integration: roleContext drives propose/critique/synthesize, wins over contextFor, propagates active counts", async () => {
  const { root } = await roleRepo();
  const seen: Array<{ stage: string; role: string; proposalId: string | null; active: number }> = [];
  const declare = (singleProposal: boolean) => {
    const proposeCalls: Array<{ role: string; context: string }> = [];
    const critiqueCalls: Array<{ critic: string; proposalId: string; context: string }> = [];
    const synthCalls: Array<{ context: string; summary: unknown }> = [];
    let contextForCalls = 0;
    const deps: EvolutionRoundsDeps = {
      mission: { kind: "evolution", goal: "tighten reserve validation", baseCommit: "abc" },
      context: "SHARED CONTEXT",
      repoRoot: root,
      roleContext: async (args) => {
        seen.push({ stage: args.stage, role: args.role, proposalId: args.proposal?.id ?? null, active: args.activeProposalCount });
        return `RC:${args.stage}:${args.role}:${args.proposal?.id ?? "-"}:${args.activeProposalCount}`;
      },
      contextFor: async () => { contextForCalls += 1; return "SHOULD-NOT-BE-USED"; },
      propose: async (role, context) => {
        proposeCalls.push({ role, context });
        if (singleProposal && role !== "architect") {
          return { declined: true, declineReason: "no change needed" } as never;
        }
        return { summary: `${role} proposal for budget`, changes: [{ path: "src/budget.ts", description: "c" }], risks: [], evidenceRefs: ["src/budget.ts"] };
      },
      critique: async (critic, proposal, context) => {
        critiqueCalls.push({ critic, proposalId: proposal.id, context });
        return { weaknesses: ["w"], missingConsiderations: [], citations: ["src/budget.ts"], verdict: "challenge" as const };
      },
      synthesize: async (proposals, _critiques, context, summary) => {
        synthCalls.push({ context, summary });
        return variantsFor(proposals);
      },
      evaluate: async () => passingEval,
      maxCandidates: 4,
      onEvent: () => {},
    };
    return { deps, proposeCalls, critiqueCalls, synthCalls, getContextForCalls: () => contextForCalls };
  };

  const multi = declare(false);
  const result = await runOmegaEvolution(multi.deps);
  assert.equal(result.critiques.length, 20);
  assert.equal(multi.getContextForCalls(), 0, "roleContext takes precedence over contextFor");
  assert.deepEqual(multi.proposeCalls.map((p) => p.context).sort(), OMEGA_ROLES.map((r) => `RC:propose:${r}:-:5`).sort());
  assert.equal(multi.critiqueCalls.length, 20);
  assert.ok(multi.critiqueCalls.every((c) => c.context === `RC:critique:${c.critic}:${c.proposalId}:5`));
  assert.equal(multi.synthCalls.length, 1);
  assert.equal(multi.synthCalls[0].context, "RC:synthesize:architect:-:5");
  assert.ok(multi.synthCalls[0].summary, "evidence summary still passed alongside role context");

  // Single active proposal: the evolution refuses to continue (existing
  // minimum-proposals safety rule), so progressive expansion to
  // activeProposalCount=1 is exercised at the builder level above and wired
  // through the same activeProposalCount field the engine passes to the
  // builder for critique and synthesis.
  seen.length = 0;
  const single = declare(true);
  await assert.rejects(() => runOmegaEvolution(single.deps), /insufficient proposals to continue: 1\/5/);
  assert.ok(seen.filter((s) => s.stage === "propose").every((s) => s.active === 5));
});

test("mission: Forge role packs wired for all stages, logged, and caller contextFor takes precedence", async () => {
  const { root } = await roleRepo();
  const forge = await indexedForge(root);
  try {
    // 1) Forge role packs
    const logPath = join(await mkdtemp(join(tmpdir(), "role-ctx-log-")), "run.jsonl");
    const log = new RunLog(logPath, "role-run");
    const proposeContexts: string[] = [];
    const critiqueContexts: string[] = [];
    const synthContexts: string[] = [];
    const native = {
      propose: async (role: string, context: string) => {
        proposeContexts.push(context);
        return { summary: `${role} proposal for src/budget.ts`, changes: [{ path: "src/budget.ts", description: "c" }], risks: [], evidenceRefs: ["src/budget.ts"] };
      },
      critique: async (critic: string, proposal: { id: string }, context: string) => {
        critiqueContexts.push(context);
        void proposal;
        return { weaknesses: ["reserve needs bound test"], missingConsiderations: [], citations: ["src/budget.ts"], verdict: "challenge" as const };
      },
      synthesize: async (proposals: Array<{ id: string }>, _c: unknown, context: string) => {
        synthContexts.push(context);
        return variantsFor(proposals as OmegaProposal[]);
      },
    };
    const result = await runEvolutionMission({
      mission: { kind: "evolution", goal: "tighten reserve validation in src/budget.ts", baseCommit: "c1" },
      memory: { recall: async () => [] }, plan: async () => [], evaluate: async () => passingEval,
      maxCandidates: 4, repoRoot: root, runLog: log, forge, native,
    });
    assert.equal(result.evolution?.critiques.length, 20);
    assert.equal(proposeContexts.length, 5);
    assert.equal(critiqueContexts.length, 20);
    assert.equal(synthContexts.length, 1);
    for (const role of ROLES) {
      const ctx = proposeContexts.find((c) => c.startsWith(`ROLE CONTEXT PACK (stage=propose, role=${role},`));
      assert.ok(ctx, `propose context pack built for ${role}`);
    }
    for (const role of ROLES) {
      assert.ok(critiqueContexts.some((c) => c.startsWith(`ROLE CONTEXT PACK (stage=critique, role=${role}, activeProposals=5, mode=scoped`)), `critique pack for ${role}`);
    }
    assert.ok(synthContexts[0].startsWith("ROLE CONTEXT PACK (stage=synthesize, role=architect, activeProposals=5, mode=scoped"));
    assert.ok(synthContexts[0].includes("PROPOSALS IN SCOPE:"));

    const lines = (await readFile(logPath, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { type: string; data: Record<string, unknown> });
    const lane = lines.find((l) => l.type === "mission.critique.lane");
    assert.equal(lane?.data.contextMode, "forge-role-packs");
    const packs = lines.filter((l) => l.type === "evolution.context.pack");
    assert.equal(packs.length, 26, "5 propose + 20 critique + 1 synthesize packs logged");
    assert.ok(packs.every((p) => typeof p.data.chars === "number" && typeof p.data.budgetChars === "number" && typeof p.data.cacheHit === "boolean" && Array.isArray(p.data.files)));
    const synthPack = packs.find((p) => p.data.stage === "synthesize");
    assert.equal(synthPack?.data.mode, "scoped");
    assert.ok((synthPack?.data.chars as number) <= (synthPack?.data.budgetChars as number));

    // 2) Caller contextFor takes precedence and disables Forge role packs.
    const logPath2 = join(await mkdtemp(join(tmpdir(), "role-ctx-log2-")), "run.jsonl");
    const log2 = new RunLog(logPath2, "caller-run");
    const callerContexts: string[] = [];
    const native2 = {
      propose: async (role: string, context: string) => { callerContexts.push(context); return { summary: `${role} for budget`, changes: [{ path: "src/budget.ts", description: "c" }], risks: [], evidenceRefs: ["src/budget.ts"] }; },
      critique: async (critic: string, _p: unknown, context: string) => { callerContexts.push(context); return { weaknesses: ["w"], missingConsiderations: [], citations: ["src/budget.ts"], verdict: "challenge" as const }; },
      synthesize: async (proposals: Array<{ id: string }>, _c: unknown, context: string) => { callerContexts.push(context); return variantsFor(proposals as OmegaProposal[]); },
    };
    await runEvolutionMission({
      mission: { kind: "evolution", goal: "tighten reserve validation in src/budget.ts", baseCommit: "c1" },
      memory: { recall: async () => [] }, plan: async () => [], evaluate: async () => passingEval,
      maxCandidates: 4, repoRoot: root, runLog: log2, forge, native: native2,
      contextFor: async (stage, role) => `CTX:${stage}:${role}`,
    });
    assert.ok(callerContexts.includes("CTX:propose:architect"));
    assert.ok(callerContexts.includes("CTX:critique:reliability"));
    assert.equal(callerContexts.filter((c) => c.startsWith("CTX:")).length, 25, "5 propose + 20 critique via contextFor");
    const lines2 = (await readFile(logPath2, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { type: string; data: Record<string, unknown> });
    assert.equal(lines2.find((l) => l.type === "mission.critique.lane")?.data.contextMode, "caller-provided");
    assert.equal(lines2.filter((l) => l.type === "evolution.context.pack").length, 0, "no Forge packs when caller supplies contextFor");
  } finally {
    forge.close();
  }
});
