import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyEvidenceRef, verifyEvidenceRefs } from "../src/evidence/verify.ts";
import { renderMorningReportVerified } from "../src/reporting/morning-report.ts";

const sha256 = (content: string): string => createHash("sha256").update(content, "utf8").digest("hex");

test("missing artifact path is unverified", async () => {
  const result = await verifyEvidenceRef({ label: "no path" });
  assert.equal(result.verdict, "unverified");
  assert.equal(result.reason, "no artifact path supplied");
});

test("path escapes run root via .. or absolute path are rejected", async () => {
  const root = await mkdtemp(join(tmpdir(), "night-shift-verify-escape-"));
  try {
    const traversal = await verifyEvidenceRef({ label: "traversal", artifactPath: "../outside.txt" }, { rootDir: root });
    assert.equal(traversal.verdict, "unverified");
    assert.equal(traversal.reason, "path outside run root");
    const absolute = await verifyEvidenceRef({ label: "absolute", artifactPath: "/etc/passwd" }, { rootDir: root });
    assert.equal(absolute.verdict, "unverified");
    assert.equal(absolute.reason, "path outside run root");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("missing file is unverified", async () => {
  const root = await mkdtemp(join(tmpdir(), "night-shift-verify-missing-"));
  try {
    const result = await verifyEvidenceRef({ label: "missing", artifactPath: "missing.txt" }, { rootDir: root });
    assert.equal(result.verdict, "unverified");
    assert.equal(result.reason, "artifact missing");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("unreadable artifact (directory) is unverified", async () => {
  const root = await mkdtemp(join(tmpdir(), "night-shift-verify-unreadable-"));
  try {
    await mkdir(join(root, "adir"));
    const result = await verifyEvidenceRef({ label: "dir", artifactPath: "adir" }, { rootDir: root });
    assert.equal(result.verdict, "unverified");
    assert.equal(result.reason, "artifact unreadable");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("sha256 match verifies artifact", async () => {
  const root = await mkdtemp(join(tmpdir(), "night-shift-verify-match-"));
  try {
    const content = "test results: pass\n";
    await writeFile(join(root, "results.txt"), content);
    const result = await verifyEvidenceRef(
      { label: "results", artifactPath: "results.txt", sha256: sha256(content) },
      { rootDir: root },
    );
    assert.equal(result.verdict, "verified");
    assert.equal(result.reason, "sha256 match");
    assert.equal(result.sha256, sha256(content));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("sha256 mismatch is unverified", async () => {
  const root = await mkdtemp(join(tmpdir(), "night-shift-verify-mismatch-"));
  try {
    await writeFile(join(root, "results.txt"), "tampered\n");
    const result = await verifyEvidenceRef(
      { label: "results", artifactPath: "results.txt", sha256: sha256("original\n") },
      { rootDir: root },
    );
    assert.equal(result.verdict, "unverified");
    assert.equal(result.reason, "sha256 mismatch");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("artifact without sha256 is verified but flagged existence-only", async () => {
  const root = await mkdtemp(join(tmpdir(), "night-shift-verify-weak-"));
  try {
    await writeFile(join(root, "note.txt"), "just exists\n");
    const result = await verifyEvidenceRef({ label: "note", artifactPath: "note.txt" }, { rootDir: root });
    assert.equal(result.verdict, "verified");
    assert.match(result.reason, /existence-only \(no sha256 supplied\)/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("run id mismatch is unverified", async () => {
  const root = await mkdtemp(join(tmpdir(), "night-shift-verify-run-"));
  try {
    const content = "ok\n";
    await writeFile(join(root, "results.txt"), content);
    const result = await verifyEvidenceRef(
      { label: "results", artifactPath: "results.txt", sha256: sha256(content), runId: "run-b" },
      { rootDir: root, runId: "run-a" },
    );
    assert.equal(result.verdict, "unverified");
    assert.equal(result.reason, "run id mismatch");

    const listed = await verifyEvidenceRefs(
      [{ label: "results", artifactPath: "results.txt", sha256: sha256(content), runId: "run-a" }],
      { rootDir: root, runId: "run-a" },
    );
    assert.equal(listed.length, 1);
    assert.equal(listed[0].verdict, "verified");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("renderMorningReportVerified marks forged ref UNVERIFIED and real hashed file VERIFIED", async () => {
  const root = await mkdtemp(join(tmpdir(), "night-shift-verify-report-"));
  try {
    const content = "real proof\n";
    await writeFile(join(root, "proof.txt"), content);
    const report = await renderMorningReportVerified(
      {
        runStartedAt: "2026-12-17T00:00:00.000Z",
        runEndedAt: "2026-12-17T06:00:00.000Z",
        completed: ["real task"],
        failed: ["forged task"],
        budgetTokensUsed: 10,
        budgetUsdUsed: 0.01,
        evidence: {
          completed: [{ label: "real proof", artifactPath: "proof.txt", sha256: sha256(content) }],
          failed: [{ label: "forged proof", artifactPath: "proof.txt", sha256: sha256("fabricated\n") }],
        },
        gateVerdicts: [
          { name: "tests", verdict: "PASS", evidence: { label: "test log", artifactPath: "proof.txt", sha256: sha256(content) } },
        ],
      },
      { rootDir: root, runId: "run-1" },
    );
    assert.match(report, /- real proof: VERIFIED sha256:[0-9a-f]{12}\.\./);
    assert.match(report, /- forged proof: UNVERIFIED \(sha256 mismatch\)/);
    assert.match(report, /\| tests \| PASS \| VERIFIED sha256:[0-9a-f]{12}\.\. \|/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
