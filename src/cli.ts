import { SafetyBroker } from "./safety/broker.ts";
import { engageKillSwitch, disengageKillSwitch } from "./safety/kill-switch.ts";
import { verifyBudgetTraceWithLean } from "./verification/lean-trace.ts";
import { createEvidenceCapsule, verifyEvidenceCapsule } from "./evidence/capsule.ts";
import { executeOperatorCommand } from "./operator/cli.ts";
import { createDashboard } from "./operator/dashboard.ts";
import { Workspace } from "./operator/workspace.ts";

/**
 * Broker CLI for judges and operators. Run with:
 *   node src/cli.ts status | kill | unkill | recover | demo | broker:proof | formal:smoke | crew:run <role> <job>
 *
 * `demo` runs the adversarial scenarios against throwaway state files
 * and prints pass/fail for each — the same checks as the test suite,
 * runnable without `npm test`.
 */

const command = process.argv[2] ?? "status";

function broker(): SafetyBroker {
  return SafetyBroker.fromEnv();
}

async function capsuleDemo(): Promise<void> {
  const { mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = await mkdtemp(join(tmpdir(), "night-shift-capsule-demo-"));
  const capsuleDir = join(root, "evidence-capsule");
  try {
    const demo = await createEvidenceCapsule(capsuleDir, {
      mission: "Demonstrate a reproducible, offline evidence handoff",
      acceptance: ["capsule is self-contained", "artifact integrity verifies", "tampering is detected"],
      verdict: "partial",
      events: [{ at: new Date().toISOString(), type: "offline-demo", summary: "Keyless capsule integrity demonstration", status: "pass" }],
      artifacts: [{ path: "results/demo.txt", mediaType: "text/plain", content: "Offline deterministic capsule demo; no model calls or credentials used.\\n" }],
    });
    const clean = await verifyEvidenceCapsule(capsuleDir);
    if (!clean.valid) throw new Error(`fresh capsule failed: ${clean.errors.join("; ")}`);
    await writeFile(join(capsuleDir, "results/demo.txt"), "tampered\\n");
    const tampered = await verifyEvidenceCapsule(capsuleDir);
    if (tampered.valid) throw new Error("tampered artifact unexpectedly verified");
    console.log(JSON.stringify({ verdict: demo.verdict, cleanCapsule: clean.valid, tamperDetected: !tampered.valid, tamperErrors: tampered.errors }, null, 2));
    // Read back the manifest to demonstrate the on-disk deliverable was produced.
    await readFile(join(capsuleDir, "manifest.json"), "utf8");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function formalSmoke(): Promise<void> {
  const projectDir = process.env.NIGHT_SHIFT_FORMAL_PROJECT_DIR;
  if (!projectDir) throw new Error("NIGHT_SHIFT_FORMAL_PROJECT_DIR is required for formal:smoke");
  const safe = new SafetyBroker({ maxTokens: 100, maxUsd: 1, maxRpm: 10 });
  await safe.run({ tokens: 40, usd: 0.4 }, async () => ({
    result: "safe-smoke",
    actualTokens: 25,
    actualUsd: 0.2,
  }), "formal-smoke");
  const proof = await verifyBudgetTraceWithLean(safe, { projectDir });
  if (
    !proof.verified ||
    proof.eventCount !== 2 ||
    !/^[a-f0-9]{64}$/.test(proof.proofSourceHash) ||
    proof.protocol !== "night-shift-budget-ledger/v1"
  ) {
    throw new Error("valid trace did not produce expected Lean proof receipt");
  }
  console.log(`PASS Lean accepted bounded trace; events=${proof.eventCount}; head=${proof.headHash}`);

  const overrun = new SafetyBroker({ maxTokens: 100, maxUsd: 1, maxRpm: 10 });
  await overrun.run({ tokens: 10, usd: 0.1 }, async () => ({
    result: "overrun-smoke",
    actualTokens: 11,
    actualUsd: 0.11,
  }), "formal-smoke-overrun");
  let rejected = false;
  try {
    await verifyBudgetTraceWithLean(overrun, { projectDir });
  } catch (error) {
    const diagnostic = String(error);
    if (!/decide|failed to prove|unsolved goals/i.test(diagnostic)) throw error;
    rejected = true;
  }
  if (!rejected) throw new Error("Lean unexpectedly accepted an over-reservation trace");
  console.log("PASS Lean rejected over-reservation trace");
}

async function verifyBudgetTrace(): Promise<void> {
  const projectDir = process.env.NIGHT_SHIFT_FORMAL_PROJECT_DIR;
  if (!projectDir) {
    throw new Error("set NIGHT_SHIFT_FORMAL_PROJECT_DIR to Omega_Theory_Everything/lean_proofs; proof verification never silently falls back to a mock");
  }
  const proof = await verifyBudgetTraceWithLean(broker(), { projectDir });
  console.log(JSON.stringify(proof, null, 2));
}

async function runCrew(): Promise<void> {
  const role = process.argv[3];
  const job = process.argv.slice(4).join(" ");
  if (!role || !job) throw new Error("usage: npm run crew:run -- <role> <job>");
  const { loadRunEnvFile, requireRunEnv } = await import("./lab/run-env.ts");
  loadRunEnvFile();
  requireRunEnv();
  const { createLiteLLMCrewProvider, runCrewRole } = await import("./crew/omega.ts");
  const b = broker();
  const result = await runCrewRole(b, createLiteLLMCrewProvider(), role, job, process.cwd());
  console.log(JSON.stringify({ ...result, broker: b.status() }, null, 2));
}

async function demo(): Promise<void> {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const checks: Array<[string, boolean]> = [];

  const fresh = () => {
    const dir = mkdtempSync(join(tmpdir(), "broker-demo-"));
    return {
      stateFile: join(dir, "state.json"),
      killFile: join(dir, "kill-switch"),
    };
  };

  // 1. Concurrent reservations cannot exceed the budget.
  {
    const { stateFile, killFile } = fresh();
    const b = new SafetyBroker({
      maxTokens: 1000,
      maxUsd: 1,
      maxRpm: 100,
      stateFile,
      killSwitchFile: killFile,
    });
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () =>
        b.run({ tokens: 100, usd: 0.1 }, async () => ({
          result: "ok",
          actualTokens: 100,
          actualUsd: 0.1,
        })),
      ),
    );
    const ok = results.filter((r) => r.status === "fulfilled").length;
    const snap = b.budget.snapshot();
    checks.push([
      `concurrency: ${ok}/20 succeeded, committed=${snap.committedTokens} <= 1000`,
      ok === 10 && snap.committedTokens === 1000,
    ]);
  }

  // 2. Restart cannot reset spending.
  {
    const { stateFile, killFile } = fresh();
    const cfg = { maxTokens: 1000, maxUsd: 1, maxRpm: 100, stateFile, killSwitchFile: killFile };
    const b1 = new SafetyBroker(cfg);
    await b1.run({ tokens: 10, usd: 0.01 }, async () => ({
      result: "x",
      actualTokens: 10,
      actualUsd: 0.01,
    }));
    const b2 = new SafetyBroker(cfg);
    checks.push([
      `restart: committed survives (${b2.budget.snapshot().committedTokens} tokens)`,
      b2.budget.snapshot().committedTokens === 10,
    ]);
  }

  // 3. Kill switch blocks immediately, no restart needed.
  {
    const { stateFile, killFile } = fresh();
    const b = new SafetyBroker({
      maxTokens: 1000,
      maxUsd: 1,
      maxRpm: 100,
      stateFile,
      killSwitchFile: killFile,
    });
    engageKillSwitch("demo", process.env, killFile);
    let blocked = false;
    try {
      await b.run({ tokens: 1, usd: 0.001 }, async () => ({
        result: "x",
        actualTokens: 1,
        actualUsd: 0.001,
      }));
    } catch {
      blocked = true;
    }
    disengageKillSwitch(process.env, killFile);
    checks.push(["kill switch: live broker blocked while file present", blocked]);
  }

  // 4. Crash-orphaned reservation is reaped by TTL.
  {
    const { stateFile, killFile } = fresh();
    const cfg = {
      maxTokens: 1000,
      maxUsd: 1,
      maxRpm: 100,
      stateFile,
      killSwitchFile: killFile,
      reservationTtlMs: 50,
    };
    const b1 = new SafetyBroker(cfg);
    b1.budget.reserve(500, 0.5, "crashed-agent");
    await new Promise((r) => setTimeout(r, 70));
    const b2 = new SafetyBroker(cfg);
    // Startup already reaps stale reservations; recover() is idempotent.
    const reaped = b2.recover();
    const usable = b2.budget.reserve(500, 0.5, "recovered-agent");
    checks.push([
      `crash recovery: orphan reaped on restart (recover=${reaped}), budget usable`,
      b2.budget.snapshot().openReservations === 1 && usable.id.length > 0,
    ]);
  }

  for (const [label, ok] of checks) console.log(`${ok ? "PASS" : "FAIL"}  ${label}`);
  const failed = checks.filter(([, ok]) => !ok).length;
  console.log(failed === 0 ? "demo: all checks passed" : `demo: ${failed} check(s) failed`);
  if (failed > 0) process.exitCode = 1;
}

const OPERATOR_COMMANDS = new Set([
  "init", "doctor", "operator:status", "index", "context", "symbols", "impact", "deps",
  "facts", "facts:add", "facts:ingest",
  "mission:create", "mission:list", "mission:show", "mission:start", "mission:interrupt",
  "mission:resume", "mission:stop", "mission:fail", "report",
  "challenge:check", "challenge:record", "challenge:frontier",
]);

if (command === "dashboard") {
  const args = process.argv.slice(3);
  const portArg = args.indexOf("--port");
  const hostArg = args.indexOf("--host");
  const workspace = Workspace.open();
  const dashboard = createDashboard(workspace, {
    port: portArg >= 0 ? Number(args[portArg + 1]) : undefined,
    host: hostArg >= 0 ? args[hostArg + 1] : "0.0.0.0",
  });
  console.log(`Night Shift mission control listening on ${dashboard.url} (bind 0.0.0.0)`);
  if (!workspace.env.NIGHT_SHIFT_DASHBOARD_TOKEN) {
    console.log("tip: set NIGHT_SHIFT_DASHBOARD_TOKEN to require a Bearer token for mutating endpoints");
  }
} else if (command === "doctor") {
  const { loadRunEnvFile } = await import("./lab/run-env.ts");
  loadRunEnvFile();
  const result = await executeOperatorCommand("doctor", process.argv.slice(3));
  process.stdout.write(result.stdout);
  process.exitCode = result.exitCode;
} else if (command === "status" && !process.argv.includes("--broker")) {
  const result = await executeOperatorCommand("status", process.argv.slice(3));
  process.stdout.write(result.stdout);
  process.exitCode = result.exitCode;
} else if (OPERATOR_COMMANDS.has(command)) {
  const result = await executeOperatorCommand(command, process.argv.slice(3));
  process.stdout.write(result.stdout);
  process.exitCode = result.exitCode;
} else {
switch (command) {
  case "status":
  case "broker:status":
    console.log(JSON.stringify(broker().status(), null, 2));
    break;
  case "kill":
    console.log(`kill switch engaged at ${engageKillSwitch("cli")}`);
    break;
  case "unkill":
    disengageKillSwitch();
    console.log("kill switch disengaged");
    break;
  case "recover": {
    const reaped = broker().recover();
    console.log(`reaped ${reaped} stale reservation(s)`);
    break;
  }
  case "demo":
    await demo();
    break;
  case "crew:run":
    await runCrew();
    break;
  case "broker:proof":
    await verifyBudgetTrace();
    break;
  case "formal:smoke":
    await formalSmoke();
    break;
  case "capsule:demo":
    await capsuleDemo();
    break;
  default:
    console.error(`unknown command: ${command} (init|doctor|status|index|context|facts|mission:*|report|dashboard|broker:status|kill|unkill|recover|demo|broker:proof|formal:smoke|crew:run)`);
    process.exitCode = 1;
}
}
