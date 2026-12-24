import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  implementBudgets, implementEvidence, parseImplementOutput, parseUnifiedDiff,
} from "../src/lab/implement-output.ts";

const VALID = [
  "SUMMARY: bump value",
  "--- a/src/value.ts",
  "+++ b/src/value.ts",
  "@@ -1,3 +1,3 @@",
  " export const a = 1;",
  "-export const value = 1;",
  "+export const value = 2;",
  " export const b = 3;",
].join("\n");

describe("implement output integrity", () => {
  it("budgets reserve deliverable allowance reasoning cannot consume", () => {
    const budgets = implementBudgets(16_384);
    assert.equal(budgets.reasoningTokens, 4_096);
    assert.equal(budgets.deliverableTokens, 8_192);
    assert.equal(budgets.totalOutputTokens, 12_288);
  });

  it("reasoning-heavy empty response is EMPTY_IMPLEMENTATION, never success", () => {
    const parsed = parseImplementOutput("", { reasoningTokens: 16_384, reasoningChars: 60_000 });
    assert.equal(parsed.category, "EMPTY_IMPLEMENTATION");
    assert.equal(parsed.patch, "");
  });

  it("invalid JSON escapes cannot occur: JSON contract rejected", () => {
    const parsed = parseImplementOutput('{"patch":"--- a/x\\q","summary":"s"}');
    assert.equal(parsed.category, "INVALID_FORMAT");
  });

  it("valid plain diff parses with paths", () => {
    const parsed = parseImplementOutput(VALID, { declaredPaths: ["src/value.ts"] });
    assert.equal(parsed.category, "VALID");
    assert.deepEqual(parsed.changedPaths, ["src/value.ts"]);
    assert.equal(parsed.summary, "bump value");
  });

  it("corrupt patch at body line rejected by hunk-count parser", () => {
    const corrupt = VALID.replace(" export const b = 3;", "GARBAGE NOT A DIFF LINE");
    const parsed = parseImplementOutput(corrupt, { declaredPaths: ["src/value.ts"] });
    assert.equal(parsed.category, "MALFORMED_DIFF");
    assert.match(parsed.diagnostics.join(" "), /corrupt|declared|expected ---/);
  });

  it("hunk count mismatch rejected", () => {
    const bad = VALID.replace("@@ -1,3 +1,3 @@", "@@ -1,9 +1,9 @@");
    assert.ok(parseUnifiedDiff(bad.split("\n").slice(1).join("\n")).diagnostics.length > 0);
  });

  it("out-of-scope path rejected", () => {
    const parsed = parseImplementOutput(VALID, { declaredPaths: ["src/other.ts"] });
    assert.equal(parsed.category, "OUT_OF_SCOPE");
  });

  it("prose before diff rejected; decline accepted with reason", () => {
    assert.equal(parseImplementOutput("Here is the patch:\n" + VALID).category, "INVALID_FORMAT");
    const declined = parseImplementOutput("DECLINE: declared file absent at base");
    assert.equal(declined.category, "DECLINED");
    assert.ok(declined.summary.includes("absent"));
  });

  it("evidence preserves original/normalized/candidate hashes and diagnostics", () => {
    const parsed = parseImplementOutput(VALID, { declaredPaths: ["src/value.ts"] });
    const evidence = implementEvidence({ original: VALID, parsed, reasoningTokens: 100, deliverableTokens: 200 });
    assert.equal(evidence.originalSha256.length, 64);
    assert.equal(evidence.normalizedPatchSha256.length, 64);
    assert.equal(evidence.candidateHash, evidence.normalizedPatchSha256);
    assert.equal(evidence.reasoningTokens, 100);
    assert.equal(evidence.deliverableTokens, 200);
  });

  it("failed candidate cannot be valid: empty SUMMARY diff", () => {
    assert.equal(parseImplementOutput("SUMMARY: nothing").category, "EMPTY_IMPLEMENTATION");
  });
});
