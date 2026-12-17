import { test } from "node:test";
import assert from "node:assert/strict";
import { CREW_ROLES } from "../src/crew/roles.ts";
import { canHandOff } from "../src/crew/delegation.ts";
import { mergeGate } from "../src/verification/merge-gate.ts";
import { redact } from "../src/reporting/events.ts";

test("crew has five roles with valid handoff targets", () => {
  assert.equal(CREW_ROLES.length, 5);
  const names = new Set(CREW_ROLES.map((r) => r.name));
  for (const role of CREW_ROLES) {
    for (const target of role.handsOffTo) assert.ok(names.has(target), target);
  }
  assert.equal(canHandOff("investigator", "architect"), true);
  assert.equal(canHandOff("investigator", "adversarial-reviewer"), false);
});

test("merge gate: failed SonarQube gate blocks merge", () => {
  const verdict = mergeGate({ testsPassed: true, sonarGatePassed: false, reviewerApproved: true });
  assert.equal(verdict.mergeable, false);
  assert.match(verdict.reasons.join(" "), /SonarQube/);
});

test("redact strips credential-looking strings from logs", () => {
  const line = redact("key nvapi-abc123XYZ and Bearer token.value-1");
  assert.ok(!line.includes("nvapi-abc123XYZ"));
  assert.ok(!line.includes("token.value-1"));
});
