import { test } from "node:test";
import assert from "node:assert/strict";
import { morningReport } from "../src/reporting/morning-report.ts";

const legacyInput = {
  runStartedAt: "2026-12-17T00:00:00.000Z",
  runEndedAt: "2026-12-17T06:00:00.000Z",
  completed: ["broker tests"],
  failed: ["sonar gate"],
  budgetTokensUsed: 1200,
  budgetUsdUsed: 0.42,
};

test("legacy input still renders old sections", () => {
  const report = morningReport(legacyInput);
  assert.match(report, /^# Morning report/);
  assert.match(report, /Run: 2026-12-17T00:00:00\.000Z -> 2026-12-17T06:00:00\.000Z/);
  assert.match(report, /Budget used: 1200 tokens, \$0\.42/);
  assert.match(report, /## Completed\n- broker tests/);
  assert.match(report, /## Failed \/ needs attention\n- sonar gate/);
});

test("item with artifactPath prints the path", () => {
  const report = morningReport({
    ...legacyInput,
    evidence: {
      completed: [{ label: "diff captured", artifactPath: "runs/diff.patch", sha256: "abc123" }],
    },
  });
  assert.ok(report.includes("`runs/diff.patch`"));
  assert.ok(report.includes("sha256: abc123"));
});

test("item without evidence prints UNVERIFIED", () => {
  const report = morningReport({
    ...legacyInput,
    evidence: {
      completed: [{ label: "tests ran" }],
      failed: [{ label: "review finding" }],
      budget: [{ label: "ledger" }],
    },
  });
  assert.ok(report.includes("- tests ran: UNVERIFIED"));
  assert.ok(report.includes("- review finding: UNVERIFIED"));
  assert.ok(report.includes("- ledger: UNVERIFIED"));
});

test("gate PASS without evidence renders UNVERIFIED (no artifact)", () => {
  const report = morningReport({
    ...legacyInput,
    gateVerdicts: [{ name: "unit tests", verdict: "PASS" }],
  });
  assert.ok(report.includes("| unit tests | PASS | UNVERIFIED (no artifact) |"));
  assert.ok(!report.includes("| unit tests | PASS | |"));
});

test("gate FAIL renders FAIL with artifact path", () => {
  const report = morningReport({
    ...legacyInput,
    gateVerdicts: [
      {
        name: "sonarqube",
        verdict: "FAIL",
        evidence: { label: "scan log", artifactPath: "runs/sonar.txt" },
      },
    ],
  });
  assert.ok(report.includes("| sonarqube | FAIL | `runs/sonar.txt` |"));
});

test("report includes all sections", () => {
  const report = morningReport(legacyInput);
  for (const section of [
    "## Completed",
    "## Failed / needs attention",
    "## Evidence",
    "### Completed",
    "### Failed",
    "### Budget",
    "### Gates",
  ]) {
    assert.ok(report.includes(section), section);
  }
});
