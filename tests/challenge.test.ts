import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RECURSION_FAST, parseContract, checkEntry, timeVerifier, compareReplay, checkOutputSizes,
  paretoFrontier, dominates, scoreOf, CandidateLedger, median, type Candidate, type ChallengeContract,
} from "../src/challenge/index.ts";
import { executeOperatorCommand } from "../src/operator/cli.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "ns-challenge-"));
const ENV = { PATH: process.env.PATH ?? "/usr/bin:/bin" } as NodeJS.ProcessEnv;

function makeEntry(root: string, { claim = true, lean = true, prover = true } = {}): string {
  const dir = join(root, "entry");
  mkdirSync(join(dir, "lean"), { recursive: true });
  mkdirSync(join(dir, "prover"), { recursive: true });
  if (claim) writeFileSync(join(dir, "claim.json"), JSON.stringify({ error: "2^-128" }));
  if (lean) writeFileSync(join(dir, "lean", "Solution.lean"), "-- cert\n");
  if (prover) writeFileSync(join(dir, "prover", "prover.s"), "ret\n");
  return dir;
}

test("contract: built-in recursion-fast contract is self-consistent", () => {
  const c = parseContract(RECURSION_FAST);
  assert.equal(c.outputsTotal, 4_194_288);
  assert.equal(c.steps, 16);
  assert.equal(c.caps.outputBytes, 1024 * 1024);
  assert.equal(c.caps.verifyMsMedian, 64);
  assert.equal(c.caps.verifyRuns, 3);
  assert.deepEqual(c.tracks.map((t) => t.entryDir), ["submissions/final", "submissions/every"]);
});

test("contract: rejects malformed, traversing, or unscored definitions", () => {
  const base = JSON.parse(JSON.stringify(RECURSION_FAST)) as ChallengeContract;
  assert.throws(() => parseContract({ ...base, steps: 0 }), /steps/);
  assert.throws(() => parseContract({ ...base, caps: { ...base.caps, verifyRuns: 0 } }), /caps/);
  assert.throws(() => parseContract({ ...base, requiredEntryFiles: ["../secrets"] }), /unsafe/);
  assert.throws(() => parseContract({ ...base, tracks: [{ id: "final-proof-size", entryDir: "../x", scoring: "final" }] }), /unsafe/);
  assert.throws(() => parseContract({ ...base, tracks: [{ id: "final-proof-size", entryDir: "submissions/final", scoring: "median" }] }), /scoring/);
});

test("structure: complete entry passes and yields a sha256 manifest", () => {
  const root = tmp();
  try {
    const result = checkEntry(RECURSION_FAST, makeEntry(root));
    assert.equal(result.ok, true, result.problems.join("; "));
    assert.equal(result.proverFiles.length, 1);
    assert.match(result.manifest["claim.json"], /^[0-9a-f]{64}$/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("structure: missing claim, Lean file, or prover assembly each fail", () => {
  const root = tmp();
  try {
    const noClaim = checkEntry(RECURSION_FAST, makeEntry(join(root, "a"), { claim: false }));
    const noLean = checkEntry(RECURSION_FAST, makeEntry(join(root, "b"), { lean: false }));
    const noProver = checkEntry(RECURSION_FAST, makeEntry(join(root, "c"), { prover: false }));
    assert.ok(noClaim.problems.some((p) => p.includes("claim.json")));
    assert.ok(noLean.problems.some((p) => p.includes("lean/Solution.lean")));
    assert.ok(noProver.problems.some((p) => p.includes("prover/*.s")));
    assert.equal(checkEntry(RECURSION_FAST, join(root, "missing")).ok, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("structure: claim.json that is not a JSON object is rejected", () => {
  const root = tmp();
  try {
    const dir = makeEntry(root);
    writeFileSync(join(dir, "claim.json"), "[1,2]");
    assert.ok(checkEntry(RECURSION_FAST, dir).problems.some((p) => p.includes("JSON object")));
    writeFileSync(join(dir, "claim.json"), "{not json");
    assert.ok(checkEntry(RECURSION_FAST, dir).problems.some((p) => p.includes("not valid JSON")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("verifier timing: unconfigured verifier is not-run, never a silent pass", () => {
  const gate = timeVerifier([], RECURSION_FAST);
  assert.equal(gate.status, "not-run");
  assert.equal(gate.medianMs, null);
});

test("verifier timing: failing verifier exit fails the gate", () => {
  const gate = timeVerifier([process.execPath, "-e", "process.exit(3)"], RECURSION_FAST, { runs: 1 });
  assert.equal(gate.status, "fail");
});

test("verifier timing: median is compared against the cap", () => {
  const generous: ChallengeContract = { ...RECURSION_FAST, caps: { ...RECURSION_FAST.caps, verifyMsMedian: 60_000 } };
  const strict: ChallengeContract = { ...RECURSION_FAST, caps: { ...RECURSION_FAST.caps, verifyMsMedian: 0.000001 } };
  const argv = [process.execPath, "-e", "0"];
  assert.equal(timeVerifier(argv, generous, { runs: 3 }).status, "pass");
  assert.equal(timeVerifier(argv, strict, { runs: 3 }).status, "fail");
});

test("median: odd, even, and empty samples", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.throws(() => median([]));
});

test("replay: byte-identical trees pass; one changed byte fails with the path", () => {
  const a = tmp();
  const b = tmp();
  try {
    for (const dir of [a, b]) {
      mkdirSync(join(dir, "sub"), { recursive: true });
      writeFileSync(join(dir, "final.bin"), "proof-bytes");
      writeFileSync(join(dir, "sub", "step.bin"), "step");
    }
    assert.equal(compareReplay(a, b).status, "pass");
    writeFileSync(join(b, "sub", "step.bin"), "stem");
    const diff = compareReplay(a, b);
    assert.equal(diff.status, "fail");
    assert.ok(diff.differences.some((d) => d.includes("sub/step.bin")));
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  }
});

test("output size: any output over 1 MiB fails, the final proof included", () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, "small.bin"), "x");
    assert.equal(checkOutputSizes(dir, RECURSION_FAST).status, "pass");
    writeFileSync(join(dir, "final.proof"), Buffer.alloc(1024 * 1024 + 1));
    const gate = checkOutputSizes(dir, RECURSION_FAST);
    assert.equal(gate.status, "fail");
    assert.deepEqual(gate.oversized, ["final.proof"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const cand = (id: string, proveSeconds: number, proofBytes: number, valid = true, track: Candidate["track"] = "final-proof-size"): Candidate =>
  ({ id, track, proveSeconds, proofBytes, verifyMedianMs: 50, valid, recordedAt: "t" });

test("frontier: dominated points drop, trade-offs are kept independently", () => {
  const a = cand("fast-big", 10, 900_000);
  const b = cand("slow-small", 40, 100_000);
  const c = cand("dominated", 50, 950_000);
  const mid = cand("mid", 20, 300_000);
  assert.equal(dominates(a, c), true);
  const front = paretoFrontier([a, b, c, mid], "final-proof-size").map((x) => x.id);
  assert.deepEqual(front, ["fast-big", "mid", "slow-small"]);
});

test("frontier: invalid candidates and other tracks never enter the frontier", () => {
  const invalid = cand("cheat", 1, 1, false);
  const other = cand("every-only", 1, 1, true, "max-proof-size");
  const real = cand("real", 10, 10);
  assert.deepEqual(paretoFrontier([invalid, other, real], "final-proof-size").map((x) => x.id), ["real"]);
});

test("score: product of prover seconds and proof bytes", () => {
  assert.equal(scoreOf({ proveSeconds: 2, proofBytes: 50 }), 100);
});

test("ledger: records persist and duplicate ids are refused", () => {
  const dir = tmp();
  try {
    const ledger = new CandidateLedger(join(dir, "c", "candidates.json"));
    assert.equal(ledger.load().length, 0);
    ledger.record(cand("one", 1, 1));
    assert.throws(() => ledger.record(cand("one", 2, 2)), /already recorded/);
    assert.equal(new CandidateLedger(ledger.path).load().length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: check reports gates honestly and record requires official validity", async () => {
  const repo = tmp();
  try {
    const { execFileSync } = await import("node:child_process");
    execFileSync("git", ["init", "-q"], { cwd: repo });
    await executeOperatorCommand("init", ["--name", "chal", "--goal", "g"], ENV, repo);
    makeEntry(join(repo, "submissions"));
    const check = await executeOperatorCommand(
      "challenge:check",
      ["submissions/entry", "--track", "final-proof-size", "--out", "report.json"],
      ENV,
      repo,
    );
    assert.equal(check.exitCode, 1, "no verifier configured, so the local pre-flight must not pass");
    assert.match(check.stdout, /\[NOT-RUN\] verify-time/);
    assert.match(check.stdout, /not an official result/);
    assert.equal(JSON.parse(readFileSync(join(repo, "report.json"), "utf8")).localPassed, false);

    const rec = await executeOperatorCommand(
      "challenge:record",
      ["--id", "cand-a", "--prove-seconds", "12.5", "--proof-bytes", "114640", "--verify-ms", "58.8"],
      ENV,
      repo,
    );
    assert.equal(rec.exitCode, 0);
    assert.match(rec.stdout, /provisional/);
    const front = await executeOperatorCommand("challenge:frontier", [], ENV, repo);
    assert.match(front.stdout, /no officially valid candidates/);

    await executeOperatorCommand(
      "challenge:record",
      ["--id", "cand-b", "--prove-seconds", "20", "--proof-bytes", "100000", "--verify-ms", "50", "--official-valid"],
      ENV,
      repo,
    );
    const front2 = await executeOperatorCommand("challenge:frontier", [], ENV, repo);
    assert.match(front2.stdout, /cand-b/);
    assert.equal(existsSync(join(repo, ".nightshift", "challenges", "recursion-fast", "candidates.json")), true);

    const bad = await executeOperatorCommand("challenge:record", ["--id", "x", "--prove-seconds", "1", "--proof-bytes", "1"], ENV, repo);
    assert.equal(bad.exitCode, 1);
    assert.match(bad.stdout, /--verify-ms is required/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
