import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafetyBroker } from "../src/safety/broker.ts";
import { BudgetController, type Reconciliation } from "../src/safety/budget.ts";
import { RateLimiter } from "../src/safety/rate-limiter.ts";
import {
  engageKillSwitch,
  disengageKillSwitch,
  killSwitchEngaged,
} from "../src/safety/kill-switch.ts";
import { scrubEnv, runTirion, PROVIDER_ENV_KEYS } from "../src/execution/tirion.ts";
import { CheckpointStore } from "../src/persistence/checkpoints.ts";

async function stateDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "night-shift-broker-"));
}

test("adversarial: concurrent agents cannot jointly exceed the budget", async () => {
  const dir = await stateDir();
  const broker = new SafetyBroker({
    maxTokens: 1000,
    maxUsd: 1,
    maxRpm: 1000,
    stateFile: join(dir, "state.json"),
  });
  const results = await Promise.allSettled(
    Array.from({ length: 20 }, (_, i) =>
      broker.run(
        { tokens: 100, usd: 0.1 },
        async () => ({ result: i, actualTokens: 100, actualUsd: 0.1 }),
        `agent-${i}`,
      ),
    ),
  );
  const fulfilled = results.filter((r) => r.status === "fulfilled").length;
  const rejected = results.filter((r) => r.status === "rejected").length;
  assert.equal(fulfilled, 10);
  assert.equal(rejected, 10);
  const snap = broker.budget.snapshot();
  assert.equal(snap.committedTokens, 1000);
  assert.ok(Math.abs(snap.committedUsd - 1) < 1e-9);
  assert.ok(snap.committedTokens <= 1000);
});

test("adversarial: a request cannot exceed its per-agent allocation", () => {
  const budget = new BudgetController({
    maxTokens: 100_000,
    maxUsd: 100,
    perAgentMaxTokens: 500,
    perAgentMaxUsd: 1,
  });
  assert.throws(() => budget.reserve(501, 0.1, "greedy"), /allocation exceeded/);
  budget.reserve(500, 0.5, "greedy");
  assert.throws(() => budget.reserve(1, 0.1, "greedy"), /allocation exceeded/);
  // A different agent still has its own allocation.
  const other = budget.reserve(500, 0.5, "other");
  assert.ok(other.id);
});

test("adversarial: actuals are reconciled against the reservation", async () => {
  const broker = new SafetyBroker({ maxTokens: 1000, maxUsd: 1, maxRpm: 10 });
  await broker.run({ tokens: 100, usd: 0.1 }, async () => ({
    result: "ok",
    actualTokens: 900,
    actualUsd: 0.9,
  }));
  const snap = broker.budget.snapshot();
  assert.equal(snap.committedTokens, 900);
  assert.equal(broker.lastReconciliation?.overage, true);
  assert.equal(broker.lastReconciliation?.deltaTokens, 800);
  // Truthful actuals leave almost no room: the next big request must stop.
  await assert.rejects(
    broker.run({ tokens: 200, usd: 0.2 }, async () => ({
      result: "x",
      actualTokens: 1,
      actualUsd: 0.01,
    })),
    /hard stop/,
  );
});

test("adversarial: restart cannot reset spending, RPM, or completed work", async () => {
  const dir = await stateDir();
  const stateFile = join(dir, "state.json");
  const b1 = new SafetyBroker({ maxTokens: 1000, maxUsd: 1, maxRpm: 2, stateFile });
  await b1.run({ tokens: 400, usd: 0.4 }, async () => ({
    result: "a",
    actualTokens: 400,
    actualUsd: 0.4,
  }));
  await b1.run({ tokens: 100, usd: 0.1 }, async () => ({
    result: "b",
    actualTokens: 100,
    actualUsd: 0.1,
  }));

  const store = new CheckpointStore<{ completedSteps: string[] }>(join(dir, "checkpoint.json"));
  await store.save("investigate", { completedSteps: ["triage", "investigate"] });

  // Simulate restart: brand-new instances on the same files.
  const b2 = new SafetyBroker({ maxTokens: 1000, maxUsd: 1, maxRpm: 2, stateFile, maxRateQueueLength: 0 });
  assert.equal(b2.budget.snapshot().committedTokens, 500);
  // RPM window survived. This operator configured no waiting queue, so the next call blocks immediately.
  await assert.rejects(
    b2.run({ tokens: 10, usd: 0.01 }, async () => ({
      result: "c",
      actualTokens: 10,
      actualUsd: 0.01,
    })),
    /queue full/,
  );
  const checkpoint = await store.load();
  assert.deepEqual(checkpoint?.state.completedSteps, ["triage", "investigate"]);
});

test("adversarial: a crash cannot leave reservations permanently inconsistent", async () => {
  const dir = await stateDir();
  const stateFile = join(dir, "state.json");
  const b1 = new SafetyBroker({
    maxTokens: 1000,
    maxUsd: 1,
    maxRpm: 100,
    stateFile,
    reservationTtlMs: 50,
  });
  await b1.run({ tokens: 100, usd: 0.1 }, async () => ({
    result: "done",
    actualTokens: 100,
    actualUsd: 0.1,
  }));
  // Reserve and "crash" (abandon the instance mid-call).
  b1.budget.reserve(800, 0.8, "crashed-agent");
  await new Promise((r) => setTimeout(r, 70));

  const b2 = new SafetyBroker({
    maxTokens: 1000,
    maxUsd: 1,
    maxRpm: 100,
    stateFile,
    reservationTtlMs: 50,
  });
  // Startup reaped the orphan; committed spend is intact, budget usable.
  assert.equal(b2.budget.snapshot().openReservations, 0);
  assert.equal(b2.budget.snapshot().committedTokens, 100);
  const r = b2.budget.reserve(800, 0.8, "recovered-agent");
  assert.ok(r.id);
});

test("adversarial: kill switch blocks new work immediately, no restart needed", async () => {
  const dir = await stateDir();
  const killFile = join(dir, "kill-switch");
  const broker = new SafetyBroker({
    maxTokens: 1000,
    maxUsd: 1,
    maxRpm: 100,
    killSwitchFile: killFile,
  });
  await broker.run({ tokens: 10, usd: 0.01 }, async () => ({
    result: "before",
    actualTokens: 10,
    actualUsd: 0.01,
  }));
  engageKillSwitch("adversarial test", process.env, killFile);
  assert.equal(killSwitchEngaged(process.env, killFile), true);
  await assert.rejects(
    broker.run({ tokens: 10, usd: 0.01 }, async () => ({
      result: "during",
      actualTokens: 10,
      actualUsd: 0.01,
    })),
    /kill switch/,
  );
  // The kill switch also survives a restart.
  const restarted = new SafetyBroker({
    maxTokens: 1000,
    maxUsd: 1,
    maxRpm: 100,
    killSwitchFile: killFile,
  });
  assert.equal(restarted.status().killEngaged, true);
  disengageKillSwitch(process.env, killFile);
  await restarted.run({ tokens: 10, usd: 0.01 }, async () => ({
    result: "after",
    actualTokens: 10,
    actualUsd: 0.01,
  }));
});

test("adversarial: tirion cannot spawn without the broker and gets no raw keys", async () => {
  await assert.rejects(runTirion("fix the thing", process.cwd(), { stage: "implement" }), /SafetyBroker/);
  const scrubbed = scrubEnv({
    PATH: "/usr/bin",
    NVIDIA_API_KEY: "nvapi-secret",
    OPENAI_API_KEY: "sk-secret",
    SONAR_TOKEN: "sonar-secret",
    OMEGA_MODEL_API_KEY: "omega-secret",
    GH_TOKEN: "github-secret",
    TIRION_ACCESS_TOKEN: "tirion-secret",
  });
  assert.equal(scrubbed.PATH, "/usr/bin");
  for (const key of PROVIDER_ENV_KEYS) assert.equal(scrubbed[key], undefined, key);
  assert.equal(scrubbed.GH_TOKEN, undefined);
  assert.equal(scrubbed.TIRION_ACCESS_TOKEN, undefined);
});

test("adversarial: no source file calls a provider directly outside the broker", async () => {
  const srcDir = join(process.cwd(), "src");
  const files: string[] = [];
  async function walk(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.name.endsWith(".ts")) files.push(full);
    }
  }
  await walk(srcDir);
  const forbidden = [/from\s+["']openai["']/, /from\s+["']@anthropic/, /fetch\(.*api\.openai/];
  for (const file of files) {
    const body = await readFile(file, "utf8");
    for (const pattern of forbidden) {
      assert.ok(!pattern.test(body), `${file} must not call a provider directly`);
    }
  }
});

test("adversarial: corrupt state fails closed instead of resetting the budget", async () => {
  const dir = await stateDir();
  const stateFile = join(dir, "state.json");
  await writeFile(stateFile, "{ not json", "utf8");
  assert.throws(
    () => new BudgetController({ maxTokens: 1000, maxUsd: 1, stateFile }),
    /refusing to reset/,
  );
});

test("adversarial: invalid actuals cannot leak or corrupt the reservation", async () => {
  const broker = new SafetyBroker({ maxTokens: 1000, maxUsd: 1, maxRpm: 10 });
  await assert.rejects(
    broker.run({ tokens: 100, usd: 0.1 }, async () => ({
      result: "x",
      actualTokens: Number.NaN,
      actualUsd: 0.1,
    })),
    /finite/,
  );
  assert.equal(broker.budget.snapshot().openReservations, 0);
  assert.equal(broker.budget.snapshot().committedTokens, 0);
});

test("adversarial: rate limiter state persists across instances", async () => {
  const dir = await stateDir();
  const file = join(dir, "rate.json");
  let now = 1_000_000;
  const l1 = new RateLimiter(1, () => now, file);
  assert.equal(l1.tryAcquire(), true);
  const l2 = new RateLimiter(1, () => now, file);
  assert.equal(l2.tryAcquire(), false);
  now += 61_000;
  const l3 = new RateLimiter(1, () => now, file);
  assert.equal(l3.tryAcquire(), true);
});

test("adversarial: overage settlement is delivered to the audit hook", async () => {
  const settled: Reconciliation[] = [];
  const broker = new SafetyBroker({
    maxTokens: 1000,
    maxUsd: 1,
    maxRpm: 10,
    onSettle: (r) => { settled.push(r); },
  });
  await broker.run({ tokens: 100, usd: 0.1 }, async () => ({ result: "ok", actualTokens: 150, actualUsd: 0.15 }));
  assert.equal(settled.length, 1);
  assert.equal(settled[0].overage, true);
  assert.equal(settled[0].deltaTokens, 50);
  assert.equal(settled[0].actualTokens, 150);
});

test("adversarial: a failing settle hook is fatal, not silent", async () => {
  const settled: Reconciliation[] = [];
  const broker = new SafetyBroker({
    maxTokens: 1000,
    maxUsd: 1,
    maxRpm: 10,
    onSettle: (r) => {
      settled.push(r);
      throw new Error("audit disk unavailable");
    },
  });
  await assert.rejects(
    broker.run({ tokens: 10, usd: 0.01 }, async () => ({ result: "ok", actualTokens: 10, actualUsd: 0.01 })),
    /audit settle hook failed: audit disk unavailable; spend was committed but not recorded/,
  );
  // Spend is committed and no reservation leaks even though the hook failed.
  assert.equal(broker.status().committedTokens, 10);
  assert.equal(broker.status().openReservations, 0);
  // On the uncertain-outcome path the provider error is preserved too.
  await assert.rejects(
    broker.run({ tokens: 5, usd: 0.01 }, async () => { throw new Error("provider down"); }),
    /audit settle hook failed: audit disk unavailable \(after call failure: provider down\)/,
  );
  assert.equal(broker.status().committedTokens, 15);
});

test("adversarial: kill switch engaged while a call is queued stops it before reservation", async () => {
  const dir = await stateDir();
  const killFile = join(dir, "kill-queued");
  const broker = new SafetyBroker({ maxTokens: 1000, maxUsd: 1, maxRpm: 10, killSwitchFile: killFile });
  // Simulate a call that waited in the rate-limit queue until the kill switch engaged.
  (broker as unknown as { limiter: { acquire: () => Promise<void> } }).limiter = {
    acquire: async () => { engageKillSwitch("engaged while queued", process.env, killFile); },
  };
  await assert.rejects(
    broker.run({ tokens: 10, usd: 0.01 }, async () => ({ result: "x", actualTokens: 10, actualUsd: 0.01 })),
    /kill switch engaged while queued/,
  );
  assert.equal(broker.budget.snapshot().openReservations, 0);
  assert.equal(broker.budget.snapshot().committedTokens, 0);
  disengageKillSwitch(process.env, killFile);
});

test("fromEnv applies explicit overrides without losing env-derived limits", async () => {
  const dir = await stateDir();
  const settled: Reconciliation[] = [];
  const broker = SafetyBroker.fromEnv(
    {
      NIGHT_SHIFT_BUDGET_TOKENS: "1234",
      NIGHT_SHIFT_BUDGET_USD: "2",
      NIGHT_SHIFT_MAX_RPM: "7",
      NIGHT_SHIFT_STATE_FILE: join(dir, "state.json"),
    },
    { onSettle: (r) => { settled.push(r); } },
  );
  assert.equal(broker.budget.limitsSnapshot().maxTokens, 1234);
  assert.equal(broker.budget.limitsSnapshot().maxUsd, 2);
  assert.equal(broker.status().killEngaged, false);
  assert.equal(broker.status().stateFile, join(dir, "state.json"));
  await broker.run({ tokens: 10, usd: 0.01 }, async () => ({ result: "x", actualTokens: 10, actualUsd: 0.01 }));
  assert.equal(settled.length, 1, "override hook is wired into env-built brokers");
});
