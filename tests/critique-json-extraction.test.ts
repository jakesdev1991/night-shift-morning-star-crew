import { test } from "node:test";
import assert from "node:assert/strict";
import { createBrokeredEvolution } from "../src/lab/brokered-evolution.ts";

function evolutionWith(output: string) {
  return createBrokeredEvolution({
    broker: null as never,
    provider: { id: "fake" } as never,
    cwd: ".",
    directModel: "nvidia/nemotron-3.5-super-vl-120b-a12b",
    runAgent: async () => output,
  });
}

const proposal = {
  id: "proposal-architect",
  role: "architect" as const,
  summary: "s",
  changes: [{ path: "src/a.ts", description: "d" }],
  risks: [],
  evidenceRefs: ["src/a.ts"],
};

test("extracts the first of two concatenated JSON objects", async () => {
  const first = { weaknesses: ["first"], missingConsiderations: [], citations: ["src/a.ts"], verdict: "support" };
  const second = { weaknesses: ["second"], missingConsiderations: [], citations: [], verdict: "reject" };
  const evo = evolutionWith(`${JSON.stringify(first)}${JSON.stringify(second)}`);
  const critique = await evo.critique("security", proposal, "ctx");
  assert.equal(critique.verdict, "support");
  assert.deepEqual(critique.weaknesses, ["first"]);
});

test("ignores trailing prose containing a closing brace", async () => {
  const first = { weaknesses: ["w"], missingConsiderations: [], citations: ["src/a.ts"], verdict: "challenge" };
  const evo = evolutionWith(`${JSON.stringify(first)}\nNote: this replaces the old {placeholder} block and ends with }`);
  const critique = await evo.critique("security", proposal, "ctx");
  assert.equal(critique.verdict, "challenge");
  assert.deepEqual(critique.weaknesses, ["w"]);
});

test("handles braces and escapes inside strings and nested objects", async () => {
  const text = "Here is the critique:\n" + JSON.stringify({
    weaknesses: ["literal } brace and { brace", 'escaped quote " then } brace', "trailing backslash \\"],
    missingConsiderations: [],
    citations: ["src/a.ts"],
    verdict: "reject",
    findings: [
      { description: "nested { braces } and \"quoted } text\"", type: "security", citations: ["src/a.ts"] },
    ],
  });
  const evo = evolutionWith(text);
  const critique = await evo.critique("security", proposal, "ctx");
  assert.equal(critique.verdict, "reject");
  assert.deepEqual(critique.weaknesses, [
    "literal } brace and { brace",
    'escaped quote " then } brace',
    "trailing backslash \\",
  ]);
  assert.equal(critique.findings?.[0]?.description, 'nested { braces } and "quoted } text"');
});

test("strict validation still rejects an invalid first object instead of using a later valid one", async () => {
  let calls = 0;
  const evo = createBrokeredEvolution({
    broker: null as never,
    provider: { id: "fake" } as never,
    cwd: ".",
    directModel: "nvidia/nemotron-3.5-super-vl-120b-a12b",
    runAgent: async () => {
      calls += 1;
      if (calls === 1) {
        return `${JSON.stringify({ weaknesses: [], missingConsiderations: [], citations: [], verdict: "invalid" })}${JSON.stringify({
          weaknesses: [],
          missingConsiderations: [],
          citations: [],
          verdict: "support",
        })}`;
      }
      return JSON.stringify({ weaknesses: [], missingConsiderations: [], citations: [], verdict: "support" });
    },
  });
  const critique = await evo.critique("security", proposal, "ctx");
  assert.equal(calls, 2, "invalid first object triggers repair");
  assert.equal(critique.verdict, "support");
});
