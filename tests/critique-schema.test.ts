import test from "node:test";
import assert from "node:assert/strict";
import { buildCritiqueJsonSchema, buildCritiqueResponseFormat, critiqueSchemaCitationCount, sanitizeAllowedCitations, CRITIQUE_SCHEMA_NAME, FINDING_TYPE_VALUES, VERDICT_VALUES } from "../src/lab/critique-schema.ts";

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
