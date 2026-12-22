import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SafetyBroker } from "../src/safety/broker.ts";
import { createEchoProvider, runCrewRole, createCrewApp, runCrewWorkflow } from "../src/crew/omega.ts";
import { createCrewAgents } from "../src/crew/agents.ts";
import { brokeredProvider, estimateRequestTokens } from "../src/crew/brokered-provider.ts";
import { CREW_ROLES } from "../src/crew/roles.ts";

async function withBroker<T>(fn: (broker: SafetyBroker) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "omega-brokered-test-"));
  try {
    const broker = new SafetyBroker({
      maxTokens: 200_000,
      maxUsd: 1,
      maxRpm: 100,
      stateFile: join(dir, "broker.json"),
      killSwitchFile: join(dir, "kill"),
    });
    return await fn(broker);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("Omega crew roles are real agent definitions with explicit handoffs", async () => {
  const app = createCrewApp(
    new SafetyBroker({ maxTokens: 100, maxUsd: 1, maxRpm: 10 }),
    createEchoProvider(),
    process.cwd(),
  );
  assert.equal(typeof app.run, "function");
  const agents = createCrewAgents("echo", process.cwd(), new SafetyBroker({ maxTokens: 100, maxUsd: 1, maxRpm: 10 }));
  const implementer = agents.find((a) => a.spec.id === "implementer-coordinator");
  assert.deepEqual(implementer?.tools.map((t) => t.name), ["run_tirion", "capture_diff"]);
  const tirionTool = implementer?.tools.find((t) => t.name === "run_tirion");
  assert.equal(tirionTool?.annotations?.approval?.mode, "always");
  assert.equal(tirionTool?.annotations?.risk, "critical");
  assert.equal(tirionTool?.mutating, true);
  assert.deepEqual(CREW_ROLES.map((r) => r.name), [
    "architect",
    "investigator",
    "implementer-coordinator",
    "adversarial-reviewer",
    "recovery-supervisor",
  ]);
});

test("runCrewRole executes Omega and meters its provider call through broker", async () => {
  await withBroker(async (broker) => {
    const result = await runCrewRole(
      broker,
      createEchoProvider(),
      "architect",
      "Plan a minimal fix for a failing test.",
      process.cwd(),
    );
    assert.equal(result.role, "architect");
    assert.match(result.content, /Plan a minimal fix/);
    assert.ok(broker.status().committedTokens > 0);
    assert.ok(broker.lastReconciliation);
  });
});

test("checkpointed Omega workflow resumes completed roles without repeating them", async () => {
  await withBroker(async (broker) => {
    const dir = await mkdtemp(join(tmpdir(), "omega-checkpoint-test-"));
    try {
      const options = {
        checkpointPath: join(dir, "checkpoint.json"),
        eventLogPath: join(dir, "events.log"),
      };
      const first = await runCrewWorkflow(
        broker,
        createEchoProvider(),
        "Investigate a minimal test failure.",
        process.cwd(),
        options,
      );
      const committed = broker.status().committedTokens;
      const resumed = await runCrewWorkflow(
        broker,
        createEchoProvider(),
        "Investigate a minimal test failure.",
        process.cwd(),
        options,
      );
      assert.equal(first.steps.length, 5);
      assert.deepEqual(resumed.completedSteps, first.completedSteps);
      assert.equal(broker.status().committedTokens, committed);
      await assert.rejects(
        runCrewWorkflow(
          broker,
          createEchoProvider(),
          "A different repair job.",
          process.cwd(),
          options,
        ),
        /different job or workspace/,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("Omega provider call is blocked by the broker kill switch", async () => {
  await withBroker(async (broker) => {
    process.env.NIGHT_SHIFT_KILL_SWITCH = "1";
    try {
      await assert.rejects(
        runCrewRole(broker, createEchoProvider(), "architect", "Do work.", process.cwd()),
        /kill switch engaged/,
      );
      assert.equal(broker.status().committedTokens, 0);
    } finally {
      delete process.env.NIGHT_SHIFT_KILL_SWITCH;
    }
  });
});

test("brokered provider omits inner stream so live calls cannot bypass meter", async () => {
  await withBroker(async (broker) => {
    let streamCalls = 0;
    const inner: any = {
      id: "fake",
      honorsMaxOutputTokens: true,
      async generate() { return { content: "ok", usage: { totalTokens: 10 } }; },
      async *stream() { streamCalls++; yield { type: "text", text: "bypass" }; },
    };
    const wrapped: any = brokeredProvider(inner, broker, "test");
    assert.equal(wrapped.stream, undefined);
    const response = await wrapped.generate({ messages: [{ role: "user", content: "hi" }], tools: [], agent: { id: "test" } });
    assert.equal(response.content, "ok");
    assert.equal(streamCalls, 0);
    assert.equal(broker.status().committedTokens, 10);
  });
});

test("partial or malformed provider usage retains the reservation as the accounting fallback", async () => {
  const request: any = { messages: [{ role: "user", content: "hi" }], tools: [], agent: { id: "test" } };
  const reserved = estimateRequestTokens(request) + 100;
  for (const usage of [
    { inputTokens: 2 },
    { outputTokens: 2 },
    { totalTokens: -1, inputTokens: 2 },
    { totalTokens: NaN },
    { totalTokens: 0 },
    { totalTokens: 0, inputTokens: 0, outputTokens: 0 },
  ]) {
    await withBroker(async (broker) => {
      const inner: any = { id: "fake", honorsMaxOutputTokens: true, async generate() { return { content: "ok", usage }; } };
      const wrapped = brokeredProvider(inner, broker, "test", { maxOutputTokens: 100 });
      await wrapped.generate(request);
      assert.equal(broker.status().committedTokens, reserved);
      assert.equal(broker.status().committedUsd, reserved * 2.4e-6);
    });
  }
});

test("input token reservation is a byte-level upper bound, not a 4-chars-per-token guess", () => {
  const ascii: any = { messages: [{ role: "user", content: "x".repeat(400) }], tools: [], agent: { id: "test" } };
  assert.ok(estimateRequestTokens(ascii) >= 400, "every ASCII byte can be its own token");
  // Four-byte emoji: a char count would undercount fourfold.
  const multibyte: any = { messages: [{ role: "user", content: "😀".repeat(100) }], tools: [], agent: { id: "test" } };
  assert.ok(estimateRequestTokens(multibyte) >= 400, "UTF-8 byte length, not JS string length");
  const withTools: any = {
    messages: [{ role: "user", content: "hi" }],
    tools: [{ name: "t", description: "d", parameters: { type: "object" } }],
    agent: { id: "test" },
  };
  assert.ok(estimateRequestTokens(withTools) > estimateRequestTokens({ ...withTools, tools: [] }));
  const parts: any = {
    messages: [{ role: "user", content: [{ type: "text", text: "abcd" }, { type: "image", data: "x".repeat(50) }] }],
    tools: [],
    agent: { id: "test" },
  };
  assert.ok(estimateRequestTokens(parts) >= 50);
  const withCall: any = {
    messages: [{ role: "assistant", content: "", toolCalls: [{ id: "1", name: "lookup", arguments: { q: "x".repeat(100) } }] }],
    tools: [],
    agent: { id: "test" },
  };
  assert.ok(estimateRequestTokens(withCall) >= 100);
});

test("invalid cost falls back to token pricing and invalid caps never reach provider", async () => {
  await withBroker(async (broker) => {
    let calls = 0;
    const inner: any = { id: "fake", honorsMaxOutputTokens: true, async generate() { calls++; return { content: "ok", usage: { totalTokens: 10, costUsd: NaN } }; } };
    assert.throws(() => brokeredProvider(inner, broker, "test", { usdPerToken: NaN }), /usdPerToken/);
    const wrapped = brokeredProvider(inner, broker, "test");
    const request: any = { messages: [{ role: "user", content: "hi" }], tools: [], agent: { id: "test" } };
    for (const cap of [0, -1, 1.5, NaN, Infinity]) {
      await assert.rejects(wrapped.generate({ ...request, maxOutputTokens: cap }), /maxOutputTokens/);
    }
    assert.equal(calls, 0);
    await wrapped.generate(request);
    assert.equal(broker.status().committedUsd, 10 * 2.4e-6);
  });
});


test("partial usage above the estimate is not discarded", async () => {
  await withBroker(async (broker) => {
    const inner: any = { id: "fake", honorsMaxOutputTokens: true, async generate() { return { content: "ok", usage: { inputTokens: 200 } }; } };
    const wrapped = brokeredProvider(inner, broker, "test", { maxOutputTokens: 100 });
    await wrapped.generate({ messages: [{ role: "user", content: "hi" }], tools: [], agent: { id: "test" } } as any);
    assert.equal(broker.status().committedTokens, 200);
  });
});

test("priced provider reserves conservatively and reconciles at split rates", async () => {
  await withBroker(async (broker) => {
    const inner: any = {
      id: "fake",
      honorsMaxOutputTokens: true,
      async generate() {
        return {
          content: "ok",
          usage: { inputTokens: 100, outputTokens: 50, reasoningTokens: 25, totalTokens: 175 },
        };
      },
    };
    const wrapped: any = brokeredProvider(inner, broker, "test", {
      model: "nvidia/nemotron-3-ultra-550b-a55b",
      maxOutputTokens: 100,
    });
    await wrapped.generate({ messages: [{ role: "user", content: "x".repeat(400) }], tools: [], agent: { id: "test" } });
    const expectedUsd = 100 * 0.60e-6 + 50 * 2.40e-6 + 25 * 2.40e-6;
    assert.ok(Math.abs(broker.status().committedUsd - expectedUsd) < 1e-12);
    assert.equal(broker.status().committedTokens, 175);
    assert.ok(broker.lastReconciliation);
    assert.ok(broker.lastReconciliation!.reservedUsd >= expectedUsd);
  });
});

test("unpriced model is refused before dispatch", async () => {
  await withBroker(async (broker) => {
    const inner: any = {
      id: "fake",
      honorsMaxOutputTokens: true,
      async generate() { return { content: "ok", usage: { totalTokens: 1 } }; },
    };
    assert.throws(
      () => brokeredProvider(inner, broker, "test", { model: "unknown/model" }),
      /no provider pricing/,
    );
    assert.equal(broker.status().committedTokens, 0);
  });
});

test("priced provider does not undercharge incomplete or invalid usage", async () => {
  const request: any = { messages: [{ role: "user", content: "hi" }], tools: [], agent: { id: "test" } };
  const reserved = estimateRequestTokens(request) + 100;
  for (const usage of [{ inputTokens: 2 }, { inputTokens: NaN, outputTokens: 2 }, { totalTokens: 200 }, { totalTokens: 0, inputTokens: 0, outputTokens: 0 }]) {
    await withBroker(async (broker) => {
      const inner: any = { id: "fake", honorsMaxOutputTokens: true, async generate() { return { content: "ok", usage }; } };
      const wrapped = brokeredProvider(inner, broker, "test", {
        maxOutputTokens: 100,
        pricing: { inputUsdPerToken: 0.00001, outputUsdPerToken: 0.00003, reasoningUsdPerToken: 0.00003 },
      });
      await wrapped.generate(request);
      assert.ok(broker.status().committedUsd >= (usage.totalTokens === 200 ? 200 : reserved) * 0.00003);
    });
  }
});

import { classifyHandoff } from "../src/crew/handoffs.ts";

test("handoff semantics classify accepted, missing, and conflicting", () => {
  assert.equal(classifyHandoff("architect", "architect"), "accepted");
  assert.equal(classifyHandoff(null, null), "accepted");
  assert.equal(classifyHandoff(null, "architect"), "missing");
  assert.equal(classifyHandoff("recovery-supervisor", "architect"), "conflicting");
  assert.equal(classifyHandoff("architect", null), "conflicting");
});
