import { assert, assertEquals, assertThrows } from "@std/assert";
import { describe, it } from "@std/testing/bdd";
import { createZodAdapter } from "./adapter.ts";
import { compileNoEvalJsonSchema } from "./no-eval-json-schema.ts";

// Shape of the staging ingestion-agent handoff, with no mailbox data.
const stageReferenceSchema = {
  type: "object",
  additionalProperties: false,
  required: ["path", "version_id", "sha256", "size_bytes"],
  properties: {
    path: { type: "string", minLength: 1 },
    version_id: {
      type: "string",
      pattern: "^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$",
    },
    sha256: { type: "string", pattern: "^[a-f0-9]{64}$" },
    size_bytes: { type: "integer", minimum: 0 },
  },
} as const;
const schema = {
  type: "object",
  oneOf: [
    {
      type: "object",
      additionalProperties: false,
      required: ["scanned", "items", "filing_required"],
      properties: {
        scanned: { type: "integer", minimum: 0 },
        items: { type: "array", maxItems: 10, items: { $ref: "#/$defs/item" } },
        filing_required: { type: "array", maxItems: 10, items: { $ref: "#/$defs/filing" } },
      },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["status", "error"],
      properties: { status: { const: "failed" }, error: { type: "string", minLength: 1 } },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["status", "filing"],
      properties: { status: { const: "filed" }, filing: stageReferenceSchema },
    },
  ],
  $defs: {
    source: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "ref"],
      properties: { kind: { const: "outlook" }, ref: { type: "string", minLength: 1 } },
    },
    item: {
      type: "object",
      additionalProperties: false,
      required: ["intake_id", "artifact_path", "subject", "source", "artifact"],
      properties: {
        intake_id: { type: "string", minLength: 1 },
        artifact_path: { type: "string", minLength: 1 },
        subject: { type: "string" },
        source: { $ref: "#/$defs/source" },
        artifact: stageReferenceSchema,
      },
    },
    filing: {
      type: "object",
      additionalProperties: false,
      required: ["intake_id", "processed_path", "subject", "source", "processed"],
      properties: {
        intake_id: { type: "string", minLength: 1 },
        processed_path: { type: "string", minLength: 1 },
        subject: { type: "string" },
        source: { $ref: "#/$defs/source" },
        processed: stageReferenceSchema,
      },
    },
  },
} as const;

describe("raw schemas without string code generation", () => {
  it("validates ingestion handoffs with the registered adapter", async () => {
    const compile = createZodAdapter().compileJsonSchema;
    assert(compile);
    const validate = compile(schema);
    assertEquals((await validate({ scanned: 0, items: [], filing_required: [] })).success, true);
    for (
      const value of [
        { scanned: -1, items: [], filing_required: [] },
        { scanned: 0, items: [{ path: "", size_bytes: 0 }], filing_required: [] },
        { scanned: 0, items: [], filing_required: [], extra: true },
        { status: "failed", error: "" },
        { status: "filed" },
      ]
    ) assertEquals((await validate(value)).success, false);
  });

  it("counts Unicode code points and preserves ref sibling assertions", () => {
    const validate = compileNoEvalJsonSchema({
      $defs: { text: { type: "string" } },
      $ref: "#/$defs/text",
      minLength: 2,
    });
    assertEquals(validate("😀"), false);
    assertEquals(validate("😀x"), true);
  });

  it("ignores Draft 7 reference sibling assertions during compilation", () => {
    const validate = compileNoEvalJsonSchema({
      $schema: "http://json-schema.org/draft-07/schema#",
      definitions: { text: { type: "string" } },
      $ref: "#/definitions/text",
      format: "email",
      minLength: 100,
    });
    assertEquals(validate("x"), true);
    assertEquals(validate(123), false);
  });

  it("preserves missing-property diagnostics for task contracts", () => {
    const validate = compileNoEvalJsonSchema({ type: "object", required: ["ticketText"] });
    assertEquals(validate({}), false);
    assertEquals(validate.errors?.[0]?.params, { missingProperty: "ticketText" });
    assert(validate.errors?.[0]?.message?.includes("ticketText"));
  });

  it("does not materialize strings without length constraints", () => {
    const validate = compileNoEvalJsonSchema({ anyOf: Array.from({ length: 256 }, () => ({})) });
    const original = Array.from;
    try {
      Array.from = (() => {
        throw new Error("String materialization is unnecessary");
      }) as typeof Array.from;
      assertEquals(validate("x".repeat(1024 * 1024)), true);
    } finally {
      Array.from = original;
    }
  });

  it("enforces primitive types and union type arrays", () => {
    const cases: [string | string[], unknown, unknown][] = [
      ["string", "text", 1],
      ["number", 1.5, "1.5"],
      ["integer", 1, 1.5],
      ["boolean", false, "false"],
      ["null", null, false],
      ["array", [], {}],
      ["object", {}, []],
      [["string", "null"], null, 1],
    ];
    for (const [type, accepted, rejected] of cases) {
      const validate = compileNoEvalJsonSchema({ type } as never);
      assertEquals(validate(accepted), true);
      assertEquals(validate(rejected), false);
    }
  });

  it("resolves pointers through schema arrays and preserves conjunctions", () => {
    const validate = compileNoEvalJsonSchema({
      $ref: "#/allOf/0",
      allOf: [{ type: "string", minLength: 2 }, { maxLength: 3 }],
    });
    assertEquals(validate("ab"), true);
    assertEquals(validate("a"), false);
    assertEquals(validate("abcd"), false);
    assertEquals(validate(12), false);
  });

  it("rejects unsupported assertions during materialization", () => {
    assertThrows(
      () => compileNoEvalJsonSchema({ type: "string", format: "email" }),
      Error,
      "not supported",
    );
    assertThrows(
      () => compileNoEvalJsonSchema({ type: "array", contains: { type: "string" } }),
      Error,
      "not supported",
    );
  });
});
