import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import type { ToolDefinition } from "#veryfront/tool";
import { createProviderNativeToolExposureDefinitions } from "./provider-native-tool-inventory.ts";
import { withToolSignatures } from "./tool-signature.ts";

function signature(parameters: ToolDefinition["parameters"]) {
  const match = { name: "lookup", description: "Find a record", status: "loaded" as const };
  return withToolSignatures([match], [], [{ ...match, parameters }])[0]!.signature;
}

it("summarizes the project member contracts without copying values or parameter prose", () => {
  const project: ToolDefinition["parameters"] = {
    type: "string",
    description: "Project name",
    default: "sample",
  };
  assertEquals(
    signature({
      type: "object",
      properties: { project_reference: project, user_id: { type: "string" } },
      required: ["user_id"],
    }),
    "(user_id: string, project_reference?: string)",
  );
  assertEquals(
    signature({
      type: "object",
      properties: {
        limit: { type: "integer" },
        cursor: { type: "string" },
        project_reference: project,
      },
    }),
    "(limit?: integer, cursor?: string, project_reference?: string)",
  );
  assertEquals(
    signature({
      type: "object",
      properties: {
        flags: { type: "array", items: { type: "boolean" } },
        mode: { enum: ["A", "B"] },
      },
    }),
    "(flags?: array, mode?: unknown)",
  );
});

it("shows the range of a number, so a refused value can be corrected", () => {
  const field = (schema: Record<string, unknown>) =>
    signature({ type: "object", properties: { n: schema } } as ToolDefinition["parameters"]);
  assertEquals(field({ type: "integer", minimum: 1, maximum: 55 }), "(n?: integer 1..55)");
  assertEquals(field({ type: "number", minimum: 0 }), "(n?: number >=0)");
  assertEquals(field({ type: "number", exclusiveMinimum: 0, maximum: 1 }), "(n?: number >0 <=1)");
  assertEquals(field({ type: "integer", exclusiveMaximum: 9 }), "(n?: integer <9)");
  assertEquals(
    field({
      type: "integer",
      minimum: Number.MIN_SAFE_INTEGER,
      maximum: Number.MAX_SAFE_INTEGER,
    }),
    "(n?: integer)",
  );
  assertEquals(field({ type: "string", minimum: 1, maximum: 2 }), "(n?: string)");
  const wide = `n${"x".repeat(240)}`;
  assertEquals(
    signature({
      type: "object",
      properties: { [wide]: { type: "integer", minimum: 1, maximum: 55 } },
    }),
    `(${wide}?: integer)`,
  );
});

it("omits signatures for open keys and conditional requirements", () => {
  const schema = {
    type: "object" as const,
    properties: { a: { type: "string" as const }, b: { type: "string" as const } },
  };
  assertEquals(signature({ ...schema, additionalProperties: false }), "(a?: string, b?: string)");
  assertEquals(signature({ ...schema, properties: {}, additionalProperties: true }), undefined);
  const constraints = [
    { additionalProperties: { type: "string" } },
    { unevaluatedProperties: true },
    { patternProperties: { "^x": { type: "number" } } },
    { minProperties: 1 },
    { not: { required: ["a"] } },
    { dependencies: { a: ["b"] } },
    { dependentRequired: { a: ["b"] } },
    { dependentSchemas: { a: { required: ["b"] } } },
  ] as const;
  for (const constraint of constraints) {
    assertEquals(signature({ ...schema, ...constraint }), undefined);
  }
});

it("omits unrepresentable or over-budget hints instead of dropping required fields", () => {
  const schema: ToolDefinition["parameters"] = {
    type: "object",
    properties: { a: { type: "string" } },
  };
  assertEquals(signature({ ...schema, required: ["b"] }), undefined);
  assertEquals(signature({ ...schema, oneOf: [schema] }), undefined);
  assertEquals(signature({ ...schema, description: "x".repeat(65_536) }), undefined);
  assertEquals(signature({ ...schema, properties: { "a, b": {} } }), undefined);
  const wide = (length: number) =>
    signature({
      type: "object",
      properties: { ["k".repeat(length)]: { type: "string" } },
    });
  assertEquals(wide(245)?.length, 256);
  assertEquals(wide(246), undefined);
});

it("ignores accessors and provider-native entries without losing other matches", () => {
  let reads = 0;
  const unsafe = () => {
    reads++;
    throw new Error("unexpected getter");
  };
  const [native] = createProviderNativeToolExposureDefinitions({
    provider: "anthropic",
    toolNames: ["web_search"],
  });
  const clean: ToolDefinition = {
    name: "clean",
    description: "Safe",
    parameters: { type: "object", properties: {} },
  };
  const accessor = Object.defineProperty({ ...clean, name: "accessor" }, "parameters", {
    get: unsafe,
  });
  const badName = Object.defineProperty({ ...clean }, "name", { get: unsafe });
  const matches = ["accessor", "web_search", "clean"].map((name) => ({
    name,
    description: "Match",
    status: "loaded" as const,
  }));
  const result = withToolSignatures(matches, [], [badName, accessor, native!, clean]);
  assertEquals(result.map((match) => match.signature), [undefined, undefined, "()"]);
  assertEquals(reads, 0);
});
