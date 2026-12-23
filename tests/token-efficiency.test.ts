import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafetyBroker } from "../src/safety/broker.ts";
import { createEchoProvider } from "../src/crew/omega.ts";
import { createBrokeredEvolution, compactCritiquesForSynthesis } from "../src/lab/brokered-evolution.ts";
import { DEFAULT_ROUTES } from "../src/routing/model-routing.ts";
import { Forge } from "../src/forge/forge.ts";
import { CodebaseStore } from "../src/forge/store.ts";
import { createForgeRoleContext } from "../src/forge/role-context.ts";
import type { PeerCritique } from "../src/lab/evolution-rounds.ts";
import type { CritiqueFinding } from "../src/lab/critique-evidence.ts";
import { CRITIQUE_JSON_CONTRACT } from "../src/lab/evolution-roles.ts";

const evidenceHash = "a".repeat(64);

const finding: CritiqueFinding = {
  id: "f-deadbeef",
  description: "failure handling under-specified",
  sourceCritic: "reliability",
  source: "weakness",
  type: "reliability",
  citations: ["src/a.ts"],
  classification: "SUPPORTED",
  evidence: [{ citation: "src/a.ts", file: "src/a.ts", startLine: 1, endLine: 5, contentHash: evidenceHash, status: "VERIFIED", generation: 1, commit: "abc" }],
  suggestedVerification: ["run npm test"],
  proposalId: "p1",
  independentVerification: { outcome: "confirmed", evidence: "test x failed" },
};

const critique: PeerCritique = {
  proposalId: "p1",
  criticRole: "reliability",
  verdict: "challenge",
  weaknesses: ["weakness one"],
  missingConsiderations: ["missing one"],
  citations: ["src/a.ts"],
  suggestedVerification: ["npm test"],
  confidence: 0.4,
  speculative: true,
  findings: [finding],
};

test("compactCritiquesForSynthesis keeps semantic fields and drops internal evidence bookkeeping", () => {
  const [compact] = compactCritiquesForSynthesis([critique]) as Array<Record<string, unknown>>;
  assert.equal(compact.proposalId, "p1");
  assert.equal(compact.criticRole, "reliability");
  assert.equal(compact.verdict, "challenge");
  assert.deepEqual(compact.weaknesses, ["weakness one"]);
  assert.deepEqual(compact.missingConsiderations, ["missing one"]);
  assert.deepEqual(compact.citations, ["src/a.ts"]);
  assert.deepEqual(compact.suggestedVerification, ["npm test"]);
  assert.equal(compact.confidence, 0.4);
  assert.equal(compact.speculative, true);
  const findings = compact.findings as Array<Record<string, unknown>>;
  assert.deepEqual(findings[0], {
    description: "failure handling under-specified",
    source: "weakness",
    type: "reliability",
    classification: "SUPPORTED",
    citations: ["src/a.ts"],
    suggestedVerification: ["run npm test"],
    independentVerification: { outcome: "confirmed", evidence: "test x failed" },
  });
  assert.equal("id" in findings[0], false);
  assert.equal("evidence" in findings[0], false);
  assert.equal("sourceCritic" in findings[0], false);
  assert.equal("proposalId" in findings[0], false);
  assert.ok(!JSON.stringify(compact).includes(evidenceHash), "content hashes are not sent to synthesis");
});

test("compactCritiquesForSynthesis drops weakness/missing list copies already carried as findings", () => {
  const duplicated: PeerCritique = {
    ...critique,
    weaknesses: ["failure handling under-specified", "extra weakness not in findings"],
    missingConsiderations: ["failure handling under-specified"],
    findings: [finding],
  };
  const [compact] = compactCritiquesForSynthesis([duplicated]) as Array<Record<string, unknown>>;
  assert.deepEqual(compact.weaknesses, ["extra weakness not in findings"], "duplicate weakness dropped from the list copy");
  assert.equal("missingConsiderations" in compact, false, "duplicate missing consideration dropped from the list copy");
  const findings = compact.findings as Array<Record<string, unknown>>;
  assert.equal(findings.length, 1);
  assert.equal(findings[0].description, "failure handling under-specified");
  assert.equal(findings[0].source, "weakness");
});

test("critique contract requires array field types and bounds critique verbosity", () => {
  assert.match(CRITIQUE_JSON_CONTRACT, /"weaknesses", "missingConsiderations" and "suggestedVerification" MUST be JSON arrays of strings/);
  assert.match(CRITIQUE_JSON_CONTRACT, /every finding's "suggestedVerification" is also a JSON array of strings/);
  assert.match(CRITIQUE_JSON_CONTRACT, /at most 5 weaknesses, 5 missingConsiderations and 5 findings; every string item at most 240 characters/);
  assert.match(CRITIQUE_JSON_CONTRACT, /Do not repeat a weakness verbatim inside "findings"/);
});

test("compactCritiquesForSynthesis omits empty optional fields", () => {
  const minimal: PeerCritique = {
    proposalId: "p2",
    criticRole: "simplicity",
    verdict: "support",
    weaknesses: [],
    missingConsiderations: [],
    citations: ["src/a.ts"],
  };
  const [compact] = compactCritiquesForSynthesis([minimal]) as Array<Record<string, unknown>>;
  assert.equal("suggestedVerification" in compact, false);
  assert.equal("confidence" in compact, false);
  assert.equal("speculative" in compact, false);
  assert.equal("findings" in compact, false);
});

test("synthesis prompt carries compact critiques: classifications present, ledger hashes and finding ids absent", async () => {
  let captured = "";
  const evolution = createBrokeredEvolution({
    broker: new SafetyBroker({ maxTokens: 100_000, maxUsd: 10, maxRpm: 100 }),
    provider: createEchoProvider(),
    cwd: process.cwd(),
    routes: DEFAULT_ROUTES,
    directModel: "nvidia/nemotron-3.5-super-vl-120b-a12b",
    runAgent: async (_role, input) => {
      captured = input;
      const variants = ["standalone", "synthesized", "minimal-risk", "high-impact"].map((kind) => ({
        kind, description: "d", parentProposalIds: ["p1"], retained: ["r"], discarded: [], combined: [], rationale: "why",
      }));
      return JSON.stringify({ variants });
    },
  });
  const proposals = [{ id: "p1", role: "architect" as const, summary: "s", changes: [{ path: "src/a.ts", description: "c" }], risks: [], evidenceRefs: ["src/a.ts"] }];
  await evolution.synthesize(proposals, [critique], "CTX");
  assert.match(captured, /CRITIQUES \(compact; classifications are orchestrator-assigned\)/);
  assert.match(captured, /"classification":"SUPPORTED"/);
  assert.match(captured, /"source":"weakness"/);
  assert.match(captured, /"weaknesses":\["weakness one"\]/);
  assert.match(captured, /parentProposalIds MUST be drawn from: p1/);
  assert.match(captured, /"independentVerification":\{"outcome":"confirmed","evidence":"test x failed"\}/);
  assert.ok(!captured.includes(evidenceHash), "evidence ledger hash not sent");
  assert.ok(!captured.includes("f-deadbeef"), "finding id not sent");
  assert.ok(!captured.includes("sourceCritic"), "redundant sourceCritic not sent");
});

test("role context defaults to 7000-char scoped packs, deduplicates symbols and keeps heuristic provenance", async () => {
  const root = await mkdtemp(join(tmpdir(), "token-eff-repo-"));
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "src/a.ts"), [
    "export class Foo {",
    "  run(x: number): number {",
    "    return x + 1;",
    "  }",
    "}",
    "export function helper(): number { return 1; }",
  ].join("\n") + "\n");
  await writeFile(join(root, "src/b.py"), "def compute(value):\n    return value * 2\n");
  const forge = Forge.open(root, { store: CodebaseStore.openInMemory() });
  await forge.index({ commit: "c1" });
  try {
    const stats: Array<{ budgetChars: number; mode: string }> = [];
    const builder = createForgeRoleContext({
      forge, root, baseContext: "SHARED",
      onPack: (s) => { stats.push({ budgetChars: s.budgetChars, mode: s.mode }); },
    });
    const pack = await builder({
      stage: "critique", role: "reliability", goal: "improve src/a.ts and src/b.py",
      activeProposalCount: 3,
      proposal: {
        id: "proposal-architect", role: "architect", summary: "s",
        changes: [{ path: "src/a.ts", description: "c" }, { path: "src/b.py", description: "d" }],
        evidenceRefs: ["src/a.ts"],
      },
    });
    assert.equal(stats[0].budgetChars, 7000, "default scoped budget");
    assert.equal(stats[0].mode, "scoped");
    assert.ok(pack.length <= 7000, `pack respects default budget (${pack.length})`);
    assert.equal(pack.split("\n").filter((line) => line.startsWith("- method run ")).length, 1, "duplicate symbol rows collapsed");
    assert.match(pack, /- class Foo \(L1-5\)/);
    assert.match(pack, /- function helper \(L6-6\)/);
    assert.ok(!pack.includes("typescript-ast, confidence=1"), "full-confidence parser suffix omitted");
    assert.match(pack, /- \w+ \w+ \(L\d+-\d+, heuristic, confidence=[\d.]+\)/, "heuristic symbol keeps parser provenance");
  } finally {
    forge.close();
  }
});
