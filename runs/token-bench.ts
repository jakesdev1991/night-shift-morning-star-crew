/**
 * Offline token-efficiency benchmark.
 *
 * Runs the REAL mission wiring (Forge role context packs, proposal/critique/
 * synthesis prompt builders, validation, tournament) against a deterministic
 * in-process agent stub that echoes the prompt size it received. No network,
 * no provider calls, no broker spend: it measures prompt characters per stage
 * so context/prompt reductions can be compared before/after without model
 * variance. Token estimates use the documented 4-chars-per-token heuristic
 * only as an indicator; real token counts come from live smoke runs.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafetyBroker } from "../src/safety/broker.ts";
import { createEchoProvider } from "../src/crew/omega.ts";
import { createBrokeredEvolution } from "../src/lab/brokered-evolution.ts";
import { runEvolutionMission } from "../src/lab/mission.ts";
import { RunLog } from "../src/evidence/run-log.ts";
import { buildCodeIntelligence } from "../src/intelligence/index-manager.ts";
import { Forge } from "../src/forge/forge.ts";
import { CodebaseStore } from "../src/forge/store.ts";
import { DEFAULT_ROUTES } from "../src/routing/model-routing.ts";

const root = process.cwd();
const intelligence = await buildCodeIntelligence(root);
const forge = Forge.open(root, { store: CodebaseStore.openInMemory() });
await forge.index({ commit: "bench", embed: false });

const stageCalls: Array<{ stage: string; prodChars: number; promptChars: number }> = [];
const roleCounts: Record<string, number> = {};
const sectionTotals: Record<string, Record<string, number>> = {};
function section(stage: string, name: string, chars: number): void {
  const row = sectionTotals[stage] ?? {};
  row[name] = (row[name] ?? 0) + chars;
  sectionTotals[stage] = row;
}
function splitSections(stage: string, input: string): void {
  if (stage === "proposal") {
    const i = input.indexOf("MISSION CONTEXT:");
    const j = input.indexOf("\n\nPropose your solution");
    if (i >= 0 && j > i) {
      section(stage, "prefix", i);
      section(stage, "context", j - i);
      section(stage, "suffix", input.length - j);
    }
  } else if (stage === "critique") {
    const c = input.indexOf("\n\nCONTEXT:\n");
    const p = input.indexOf("\n\nPROPOSAL (");
    const r = input.indexOf("\n\nRespond with ONLY a JSON object matching");
    if (c >= 0 && p > c && r > p) {
      section(stage, "rubric_brief", c);
      section(stage, "context", p - c);
      section(stage, "proposal", r - p);
      section(stage, "contract", input.length - r);
    }
  } else {
    const c = input.indexOf("\n\nCONTEXT:\n");
    const e = input.indexOf("\nEVIDENCE SUMMARY", c + 1);
    const p = input.indexOf("\n\nPROPOSALS:\n", c + 1);
    const k = input.indexOf("\n\nCRITIQUES", p + 1);
    const s = input.indexOf("\n\nRespond as JSON:", k + 1);
    if (c >= 0 && p > c) {
      section(stage, "brief", c);
      section(stage, "context", (e > c ? e : p) - c);
      if (e > c) section(stage, "evidence_summary", p - e);
      if (k > p) section(stage, "proposals", k - p);
      if (s > k) section(stage, "critiques", s - k);
      if (s > 0) section(stage, "suffix", input.length - s);
    }
  }
}

const evolution = createBrokeredEvolution({
  broker: new SafetyBroker({ maxTokens: 10_000_000, maxUsd: 10_000, maxRpm: 10_000 }),
  provider: createEchoProvider(),
  cwd: root,
  routes: DEFAULT_ROUTES,
  directModel: "nvidia/nemotron-3.5-super-vl-120b-a12b",
  runAgent: async (role: string, input: string) => {
    const stage = role.split(":", 2)[0];
    roleCounts[role] = (roleCounts[role] ?? 0) + 1;
    const prodChars = stage === "proposal" ? 1 : 0;
    stageCalls.push({ stage, prodChars, promptChars: input.length });
    splitSections(stage, input);
    if (stage === "proposal") {
      return JSON.stringify({
        summary: "Tighten run-log verification and report evidence attribution",
        changes: [
          { path: "src/evidence/run-log.ts", description: "validate seq continuity" },
          { path: "src/reporting/run-report.ts", description: "surface verification errors" },
        ],
        risks: ["none"],
        evidenceRefs: ["src/evidence/run-log.ts", "src/reporting/run-report.ts"],
      });
    }
    if (stage === "critique") {
      return JSON.stringify({
        verdict: "challenge",
        weaknesses: ["proposal under-specifies failure handling in src/evidence/run-log.ts"],
        missingConsiderations: ["no regression test named for src/reporting/run-report.ts"],
        citations: ["src/evidence/run-log.ts", "src/reporting/run-report.ts"],
        suggestedVerification: ["run npm test"],
        confidence: 0.5,
        speculative: false,
        findings: [
          {
            description: "proposal under-specifies failure handling in src/evidence/run-log.ts",
            type: "reliability",
            citations: ["src/evidence/run-log.ts"],
            suggestedVerification: ["run npm test"],
          },
        ],
      });
    }
    const parent = "proposal-architect";
    const kinds = ["standalone", "synthesized", "minimal-risk", "high-impact"] as const;
    return JSON.stringify({
      variants: kinds.map((kind) => ({
        kind,
        description: `${kind} variant for run-log evidence`,
        parentProposalIds: [parent],
        retained: ["seq continuity"],
        discarded: [],
        combined: [],
        rationale: "keeps the smallest coherent change",
      })),
    });
  },
});

const checkpointDir = await mkdtemp(join(tmpdir(), "token-bench-"));
const logPath = join(checkpointDir, "run.jsonl");
const runLog = new RunLog(logPath, "token-bench");
const lines = 0;
try {
  await runEvolutionMission({
    mission: {
      kind: "evolution",
      goal: "Improve run-log evidence quality in src/evidence/run-log.ts and src/reporting/run-report.ts without changing public APIs",
      baseCommit: "bench",
    },
    memory: { recall: async () => [] },
    plan: async () => [],
    evaluate: async () => ({ gates: [{ name: "tests", state: "unknown" }, { name: "sonar", state: "unknown" }, { name: "review", state: "unknown" }], changedPaths: [], scores: { maintainability: 0, simplicity: 0, impact: 0 } }),
    maxCandidates: 4,
    intelligence,
    forge,
    repoRoot: root,
    checkpointDir: undefined,
    runLog,
    native: evolution,
  });
} finally {
  forge.close();
  await rm(checkpointDir, { recursive: true, force: true });
}

const byStage: Record<string, { calls: number; total: number; max: number; avg: number }> = {};
for (const call of stageCalls) {
  const entry = byStage[call.stage] ?? { calls: 0, total: 0, max: 0, avg: 0 };
  entry.calls += 1;
  entry.total += call.promptChars;
  entry.max = Math.max(entry.max, call.promptChars);
  byStage[call.stage] = entry;
}
for (const entry of Object.values(byStage)) entry.avg = Math.round(entry.total / Math.max(1, entry.calls));
const totalChars = stageCalls.reduce((sum, c) => sum + c.promptChars, 0);
console.log(JSON.stringify({ lines, totalPromptChars: totalChars, approxInputTokensAt4Chars: Math.round(totalChars / 4), byStage, sectionTotals, roleCounts }, null, 2));
