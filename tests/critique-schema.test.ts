import test from "node:test";
import assert from "node:assert/strict";
import { buildCritiqueJsonSchema, buildCritiqueResponseFormat, critiqueSchemaCitationCount, sanitizeAllowedCitations, CRITIQUE_SCHEMA_NAME, FINDING_TYPE_VALUES, VERDICT_VALUES } from "../src/lab/critique-schema.ts";
import { createLocalOpenAIProvider } from "../src/routing/local-openai.ts";
import { DEFAULT_ROUTES, type RoutePolicy } from "../src/routing/model-routing.ts";

function localRoute(overrides: Partial<RoutePolicy> = {}): RoutePolicy {
  const policy = {
    ...DEFAULT_ROUTES.proposal,
    ...overrides,
  } as RoutePolicy;
  return policy;
}

function jsonResponse(content: unknown): Response {
  return new Response(JSON.stringify({
    id: "cmpl-1", object: "chat.completion", created: 1, model: "qwen3.5-2b-heretic-q6_k",
    choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify(content) }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  }), { status: 200, headers: { "content-type": "application/json" } });
}

const critiqueBody = {
  verdict: "challenge", weaknesses: ["w"], missingConsiderations: [], citations: ["src/a.ts"],
  suggestedVerification: [], confidence: 0.5, speculative: false, findings: [],
};

test("critique schema: flat strict schema matching the parser contract with verdict/type enums and additionalProperties false", () => {
  const schema = buildCritiqueJsonSchema();
  assert.equal(schema.type, "object");
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ["verdict", "weaknesses", "missingConsiderations", "citations", "suggestedVerification", "confidence", "speculative", "findings"]);
  const props = schema.properties as Record<string, Record<string, unknown>>;
  assert.deepEqual((props.verdict.enum as string[]), [...VERDICT_VALUES]);
  assert.equal(props.confidence.minimum, 0);
  assert.equal(props.confidence.maximum, 1);
  assert.equal(props.speculative.type, "boolean");
  const findingsItems = (props.findings.items as { type: string; additionalProperties: boolean; required: string[]; properties: Record<string, Record<string, unknown>> });
  assert.equal(findingsItems.additionalProperties, false);
  assert.deepEqual(findingsItems.required, ["description", "type", "citations", "suggestedVerification"]);
  assert.deepEqual((findingsItems.properties.type.enum as string[]), [...FINDING_TYPE_VALUES]);
  // No enum constraint when no allowed citations are supplied.
  assert.deepEqual(props.citations.items, { type: "string" });
  assert.deepEqual(findingsItems.properties.citations.items, { type: "string" });
  // No $ref/$defs anywhere (llama.cpp GBNF guidance).
  assert.ok(!JSON.stringify(schema).includes("$ref"));
  assert.ok(!JSON.stringify(schema).includes("$defs"));

  const format = buildCritiqueResponseFormat();
  assert.equal(format.type, "json_schema");
  assert.equal(format.json_schema.name, CRITIQUE_SCHEMA_NAME);
  assert.equal(format.json_schema.strict, true);
  assert.deepEqual(format.json_schema.schema, schema);
});

test("critique schema: dynamic citation enum sanitizes unsafe paths, dedupes and sorts", () => {
  const allowed = sanitizeAllowedCitations(["src/b.ts", "src/a.ts", "src/a.ts#L1-L2", "../outside.ts", "/etc/passwd", "src/../x.ts", "", "src\\win.ts", "src/c.ts"]);
  assert.deepEqual(allowed, ["src/a.ts", "src/b.ts", "src/c.ts"]);
  assert.equal(critiqueSchemaCitationCount({ allowedCitations: ["src/a.ts", "src/b.ts"] }), 2);
  const schema = buildCritiqueJsonSchema({ allowedCitations: ["src/cache.ts", "src/budget.ts", "src/scheduler.ts"] });
  const props = schema.properties as Record<string, Record<string, unknown>>;
  assert.deepEqual(props.citations.items, { type: "string", enum: ["src/budget.ts", "src/cache.ts", "src/scheduler.ts"] });
  const findingsItems = (props.findings.items as { properties: Record<string, Record<string, unknown>> });
  assert.deepEqual(findingsItems.properties.citations.items, { type: "string", enum: ["src/budget.ts", "src/cache.ts", "src/scheduler.ts"] });
  const format = buildCritiqueResponseFormat({ allowedCitations: ["src/x.ts", "../escape"] });
  assert.deepEqual((format.json_schema.schema.properties as Record<string, Record<string, unknown>>).citations.items, { type: "string", enum: ["src/x.ts"] });
});

test("local provider: responseFormat override sends strict json_schema; default remains json_object; jsonMode false omits it", async () => {
  const route = localRoute({
    backend: "local", model: "qwen3.5-2b-heretic-q6_k", account: "default", maxOutputTokens: 1024,
    reason: "schema test", pricing: { inputUsdPerToken: 0, outputUsdPerToken: 0 },
    local: { baseUrl: "http://127.0.0.1:9999/v1", timeoutMs: 3000, jsonMode: true },
  });
  const request = {
    agent: { id: "critique-test" },
    messages: [{ role: "user", content: "critique this" }],
    maxOutputTokens: 256,
  } as never;
  const format = buildCritiqueResponseFormat({ allowedCitations: ["src/budget.ts", "src/scheduler.ts"] });

  const bodies: Array<Record<string, unknown>> = [];
  const schemaProvider = createLocalOpenAIProvider({
    route,
    responseFormat: format as unknown as Record<string, unknown>,
    fetch: (async (_url: unknown, init?: { body?: string }) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return jsonResponse(critiqueBody);
    }) as typeof fetch,
  });
  const response = await schemaProvider.generate(request);
  assert.match(String(response.content), /"verdict":"challenge"/);
  assert.equal(bodies.length, 1);
  const rf = bodies[0].response_format as { type: string; json_schema: { name: string; strict: boolean; schema: Record<string, unknown> } };
  assert.equal(rf.type, "json_schema");
  assert.equal(rf.json_schema.name, "critique_verdict");
  assert.equal(rf.json_schema.strict, true);
  assert.deepEqual((rf.json_schema.schema.properties as Record<string, Record<string, unknown>>).citations.items, { type: "string", enum: ["src/budget.ts", "src/scheduler.ts"] });

  // No override -> existing json_object behavior preserved.
  const defaultProvider = createLocalOpenAIProvider({
    route,
    fetch: (async (_url: unknown, init?: { body?: string }) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return jsonResponse(critiqueBody);
    }) as typeof fetch,
  });
  await defaultProvider.generate(request);
  assert.deepEqual(bodies[1].response_format, { type: "json_object" });

  // jsonMode false + no override -> no response_format at all.
  const plainRoute = localRoute({
    ...route, backend: "local", model: "qwen3.5-2b-heretic-q6_k",
    local: { baseUrl: "http://127.0.0.1:9999/v1", timeoutMs: 3000, jsonMode: false },
  });
  const plainProvider = createLocalOpenAIProvider({
    route: plainRoute,
    fetch: (async (_url: unknown, init?: { body?: string }) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return jsonResponse(critiqueBody);
    }) as typeof fetch,
  });
  await plainProvider.generate(request);
  assert.equal("response_format" in bodies[2], false);
});
