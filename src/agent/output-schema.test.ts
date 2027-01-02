import { parseExecutorDataEvent } from "./streaming/executor-data-schema.ts";
import { readStructuredAgentOutput } from "./output-schema.ts";
import "#veryfront/schemas/_test-setup.ts";
import {
  assert,
  assertEquals,
  assertExists,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { register, reset } from "#veryfront/extensions/contracts.ts";
import type { SchemaValidator } from "#veryfront/extensions/schema/index.ts";
import { createZodAdapter } from "../../extensions/ext-schema-zod/src/adapter.ts";
import { JSON_VALUE_MAX_DEPTH, JSON_VALUE_MAX_NODES } from "#veryfront/schemas/json-value.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import type {
  ModelRuntime,
  ModelRuntimeCallOptions,
  RuntimeResponseFormat,
} from "#veryfront/provider/types.ts";
import { toolRegistryInternal } from "#veryfront/tool/registry.ts";
import { skillRegistryInternal } from "#veryfront/skill/registry.ts";
import type { BaseAgentResponse } from "./types.ts";
import { agentRegistry } from "./composition/index.ts";
import { agent } from "./factory.ts";
import {
  bindOutputSchemaCacheKey,
  createExternalOutputSchema,
  outputSchemaCacheKey,
  resolveAgentOutputSchema,
} from "./output-schema.ts";
import { UncompilableOutputSchemaValidationError } from "#veryfront/schemas/validation-errors.ts";

const getTemperatureSchema = defineSchema((v) => v.object({ city: v.string(), tempC: v.number() }));

const getHeadlineSchema = defineSchema((v) => v.object({ headline: v.string() }));

function createRecordingModel(
  text: string,
  calls: ModelRuntimeCallOptions[],
  advertiseStructuredOutput = true,
): ModelRuntime<ModelRuntimeCallOptions> {
  return {
    provider: "test",
    modelId: "test/recording",
    executionMode: "remote",
    // A runtime that never advertises the capability is the "omitted" case the
    // bridge has to reject, so the property is left off entirely.
    ...(advertiseStructuredOutput ? { runtimeCapabilities: { structuredOutput: true } } : {}),
    doGenerate(options: ModelRuntimeCallOptions) {
      calls.push(options);
      return Promise.resolve({
        content: [{ type: "text", text }],
        finishReason: "stop",
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      });
    },
    doStream(options: ModelRuntimeCallOptions) {
      calls.push(options);
      return Promise.resolve({
        stream: new ReadableStream<unknown>({
          start(controller) {
            controller.enqueue({ type: "text-delta", delta: text });
            controller.enqueue({
              type: "finish",
              finishReason: "stop",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            });
            controller.close();
          },
        }),
      });
    },
  };
}

function onlyRequestedFormat(
  calls: ModelRuntimeCallOptions[],
): RuntimeResponseFormat | undefined {
  assertEquals(calls.length, 1);
  return calls[0]?.responseFormat;
}

describe("agent output schema", () => {
  beforeEach(() => {
    agentRegistry.clearAll();
    skillRegistryInternal.clearAll();
    toolRegistryInternal.clearAll();
  });

  describe("resolveAgentOutputSchema", () => {
    for (const limit of ["node", "depth"]) {
      it(`accepts schemas at the ${limit} limit in cache keys`, () => {
        let value: unknown = 0;
        if (limit === "node") {
          // The root, type and default array each occupy one node.
          value = Array(JSON_VALUE_MAX_NODES - 3).fill(0);
        } else {
          for (let i = 0; i < JSON_VALUE_MAX_DEPTH - 1; i++) value = [value];
        }
        const external = createExternalOutputSchema(
          { type: "number", default: value },
          (data) => Promise.resolve({ success: true, data }),
        );
        const schema = resolveAgentOutputSchema(external, "report");
        const context = {};
        bindOutputSchemaCacheKey(context, schema);
        assertStringIncludes(outputSchemaCacheKey(context), "default");
      });
    }

    it("should emit a json_schema response format for a contract schema", () => {
      const resolved = resolveAgentOutputSchema(getTemperatureSchema(), "weather");
      assertEquals(resolved?.responseFormat.type, "json_schema");
      assertEquals(
        resolved?.responseFormat.type === "json_schema" ? resolved.responseFormat.name : undefined,
        "response",
      );
    });

    it("should emit a json_schema response format for a raw JSON Schema", () => {
      const resolved = resolveAgentOutputSchema(
        { type: "object", properties: { headline: { type: "string" } } },
        "news",
      );
      assertEquals(
        resolved?.responseFormat.type === "json_schema"
          ? resolved.responseFormat.schema
          : undefined,
        { type: "object", properties: { headline: { type: "string" } } },
      );
    });

    it("should parse a conforming payload against a raw JSON Schema", async () => {
      const resolved = resolveAgentOutputSchema(
        { type: "object", properties: { headline: { type: "string" } }, required: ["headline"] },
        "news",
      );
      assertEquals(
        await resolved!.parseOutput('{"headline":"ok"}'),
        { headline: "ok" },
        "a conforming raw JSON Schema payload round-trips",
      );
    });

    it("should reject a payload that violates a raw JSON Schema", async () => {
      const resolved = resolveAgentOutputSchema(
        { type: "object", properties: { headline: { type: "string" } }, required: ["headline"] },
        "news",
      );
      const error = (await assertRejects(
        () => resolved!.parseOutput('{"headline":42}'),
        Error,
      )) as Error;
      assertStringIncludes(
        error.message,
        "failed outputSchema validation",
        "a raw JSON Schema violation is reported, not passed through",
      );
      assertStringIncludes(
        error.message,
        "/headline",
        "the issue path from formatValidationIssues survives",
      );
    });

    for (const compiler of ["missing", "throws"] as const) {
      it(`fails closed when the raw output schema compiler ${compiler} (#2112)`, () => {
        reset();
        const { compileJsonSchema: _unsupported, ...legacyAdapter } = createZodAdapter();
        register<SchemaValidator>("SchemaValidator", {
          ...legacyAdapter,
          ...(compiler === "throws"
            ? {
              compileJsonSchema() {
                throw new Error("unsupported schema");
              },
            }
            : {}),
        });
        try {
          const error = assertThrows(() =>
            resolveAgentOutputSchema(
              {
                type: "object",
                properties: { headline: { type: "string" } },
                required: ["headline"],
              },
              "news",
            ), UncompilableOutputSchemaValidationError);
          assert(error instanceof UncompilableOutputSchemaValidationError);
          assertEquals(error.code, "OUTPUT_VALIDATION_FAILED");
          assertEquals(error.detail, {
            reason: "schema_uncompilable",
            errors: [],
          });
          if (compiler === "throws") {
            assert(error.cause instanceof Error);
            assertEquals(
              error.cause.message,
              "The registered SchemaValidator failed to compile JSON Schema",
            );
            assert(error.cause.cause instanceof Error);
            assertEquals(error.cause.cause.message, "unsupported schema");
          } else {
            assertStringIncludes(error.message, "no JSON Schema compiler");
          }
        } finally {
          reset();
          register<SchemaValidator>("SchemaValidator", createZodAdapter());
        }
      });
    }

    it("reports compiled raw and contract schemas as enforced (#2108)", () => {
      assertEquals(
        resolveAgentOutputSchema(getTemperatureSchema(), "weather")?.enforcement,
        "enforced",
      );
      assertEquals(
        resolveAgentOutputSchema({ type: "object" }, "news")?.enforcement,
        "enforced",
      );
    });

    it("should return undefined when no schema was requested", () => {
      assertEquals(resolveAgentOutputSchema(undefined, "plain"), undefined);
    });

    it("should reject a value that is neither a schema nor a JSON Schema", () => {
      const error = assertThrows(() => resolveAgentOutputSchema({ nope: true }, "broken"));
      assertStringIncludes(
        (error as Error).message,
        "outputSchema is not a valid Veryfront schema",
      );
    });
  });

  for (const method of ["generate", "stream"] as const) {
    it(`rejects ${method} before calling a model without a raw schema compiler`, async () => {
      reset();
      const { compileJsonSchema: _unsupported, ...legacyAdapter } = createZodAdapter();
      register<SchemaValidator>("SchemaValidator", legacyAdapter);
      try {
        const calls: ModelRuntimeCallOptions[] = [];
        const model = createRecordingModel('{"headline":42}', calls);
        const news = agent({
          id: `uncompilable-${method}`,
          system: "Report a headline.",
          outputSchema: { type: "object", properties: { headline: { type: "string" } } },
          resolveModelTransport: () => Promise.resolve({ model }),
        });
        const error = await assertRejects(() => news[method]({ input: "Headline?" }));
        assert(error instanceof UncompilableOutputSchemaValidationError);
        assertEquals(error.code, "OUTPUT_VALIDATION_FAILED");
        assertEquals(error.detail, {
          reason: "schema_uncompilable",
          errors: [],
        });
        assertEquals(calls, []);
      } finally {
        reset();
        register<SchemaValidator>("SchemaValidator", createZodAdapter());
      }
    });
  }

  describe("generate", () => {
    it("should map the configured schema onto the model request", async () => {
      const calls: ModelRuntimeCallOptions[] = [];
      const model = createRecordingModel('{"city":"Berlin","tempC":12}', calls);
      const weather = agent({
        id: "weather-generate",
        system: "You report weather.",
        outputSchema: getTemperatureSchema(),
        resolveModelTransport: () => Promise.resolve({ model }),
      });

      const response = await weather.generate({ input: "Berlin?" });

      assertEquals(onlyRequestedFormat(calls)?.type, "json_schema");
      // Inference is checked here without an annotation on `response`.
      assertEquals(response.data, response.object);
      assertExists(response.object);
      assertEquals(response.object.city, "Berlin");
      assertEquals(response.object.tempC, 12);
    });

    it("should apply default output filtering to structured objects", async () => {
      const calls: ModelRuntimeCallOptions[] = [];
      const model = createRecordingModel(
        '{"city":"john@example.com","tempC":12}',
        calls,
      );
      const weather = agent({
        id: "weather-generate-filtered-object",
        system: "You report weather.",
        outputSchema: getTemperatureSchema(),
        resolveModelTransport: () => Promise.resolve({ model }),
      });

      const response = await weather.generate({ input: "Berlin?" });

      assertEquals(response.text, '{"city":"[EMAIL]","tempC":12}');
      assertEquals(response.object, { city: "[EMAIL]", tempC: 12 });
      assertEquals(response.data, response.object);
    });

    for (const value of [false, 0, "", null]) {
      it(`preserves structured ${JSON.stringify(value)} in both aliases`, async () => {
        const model = createRecordingModel(JSON.stringify(value), []);
        const structured = agent({
          id: "falsy-structured-output",
          system: "Return the requested value.",
          outputSchema: {
            type: value === null
              ? "null"
              : typeof value === "boolean"
              ? "boolean"
              : typeof value === "number"
              ? "number"
              : "string",
          },
          resolveModelTransport: () => Promise.resolve({ model }),
        });
        const response = await structured.generate({ input: "Return the value." });
        assertEquals(response.data, value);
        assertEquals(response.object, value);
      });
    }

    it("should leave an agent without a schema unchanged", async () => {
      const calls: ModelRuntimeCallOptions[] = [];
      const model = createRecordingModel("Twelve degrees.", calls);
      const plain = agent({
        id: "weather-plain",
        system: "You report weather.",
        resolveModelTransport: () => Promise.resolve({ model }),
      });

      const response = await plain.generate({ input: "Berlin?" });

      assertEquals(onlyRequestedFormat(calls), undefined);
      assertEquals(response.text, "Twelve degrees.");
      assertEquals(response.object, undefined);
    });

    it("should let a per-call schema override the configured one", async () => {
      const calls: ModelRuntimeCallOptions[] = [];
      const model = createRecordingModel('{"headline":"Snow in Berlin"}', calls);
      const weather = agent({
        id: "weather-override",
        system: "You report weather.",
        outputSchema: getTemperatureSchema(),
        resolveModelTransport: () => Promise.resolve({ model }),
      });

      // The response type follows the configured schema, so the overridden
      // value is read through the erased base response.
      const response: BaseAgentResponse = await weather.generate({
        input: "Berlin?",
        outputSchema: getHeadlineSchema(),
      });

      const requested = onlyRequestedFormat(calls);
      assertEquals(
        requested?.type === "json_schema" ? requested.schema : undefined,
        {
          type: "object",
          properties: { headline: { type: "string" } },
          required: ["headline"],
        },
      );
      assertEquals(response.object, { headline: "Snow in Berlin" });
    });

    it("should raise when the model's output does not parse as JSON", async () => {
      const calls: ModelRuntimeCallOptions[] = [];
      const model = createRecordingModel("Twelve degrees in Berlin.", calls);
      const weather = agent({
        id: "weather-unparsable",
        system: "You report weather.",
        outputSchema: getTemperatureSchema(),
        resolveModelTransport: () => Promise.resolve({ model }),
      });

      const error = await assertRejects(() => weather.generate({ input: "Berlin?" }));
      assertStringIncludes((error as Error).message, "is not valid JSON for its outputSchema");
    });

    it("should raise when the model's output fails schema validation", async () => {
      const calls: ModelRuntimeCallOptions[] = [];
      const model = createRecordingModel('{"city":"Berlin"}', calls);
      const weather = agent({
        id: "weather-invalid",
        system: "You report weather.",
        outputSchema: getTemperatureSchema(),
        resolveModelTransport: () => Promise.resolve({ model }),
      });

      const error = await assertRejects(() => weather.generate({ input: "Berlin?" }));
      assertStringIncludes((error as Error).message, "failed outputSchema validation");
    });

    it("should refuse a runtime that does not advertise structured output", async () => {
      const calls: ModelRuntimeCallOptions[] = [];
      const model = createRecordingModel('{"city":"Berlin","tempC":12}', calls, false);
      const weather = agent({
        id: "weather-unsupported",
        system: "You report weather.",
        outputSchema: getTemperatureSchema(),
        resolveModelTransport: () => Promise.resolve({ model }),
      });

      const error = await assertRejects(() => weather.generate({ input: "Berlin?" }));
      assertStringIncludes((error as Error).message, "does not support structured output");
      assertEquals(calls.length, 0);
    });
  });

  describe("stream", () => {
    it("should expose the parsed object on completion", async () => {
      const calls: ModelRuntimeCallOptions[] = [];
      const model = createRecordingModel('{"city":"Berlin","tempC":12}', calls);
      const weather = agent({
        id: "weather-stream",
        system: "You report weather.",
        outputSchema: getTemperatureSchema(),
        resolveModelTransport: () => Promise.resolve({ model }),
      });

      let finished: unknown;
      const result = await weather.stream({
        input: "Berlin?",
        onFinish: (response) => {
          finished = response.data;
          assertEquals(response.data, response.object);
        },
      });
      const body = await result.toDataStreamResponse().text();

      assertEquals(onlyRequestedFormat(calls)?.type, "json_schema");
      assertEquals(finished, { city: "Berlin", tempC: 12 });
      assertStringIncludes(body, '"type":"message-finish"');
      assertStringIncludes(body, '"data":{"city":"Berlin","tempC":12}');
      assertEquals(body.includes('"object":{"city":"Berlin","tempC":12}'), false);
      const finishLine = body.split("\n").find((line) =>
        line.startsWith("data: ") && line.includes('"type":"message-finish"')
      );
      assertEquals(Boolean(finishLine), true);
      const finish = parseExecutorDataEvent(JSON.parse(finishLine!.slice(6)));
      assertEquals("data" in finish ? finish.data : undefined, { city: "Berlin", tempC: 12 });
      assertEquals(
        "object" in finish ? finish.object : undefined,
        "data" in finish ? finish.data : undefined,
      );
    });

    it("should emit an error event when streamed output is not parseable", async () => {
      const calls: ModelRuntimeCallOptions[] = [];
      const model = createRecordingModel("Twelve degrees in Berlin.", calls);
      const weather = agent({
        id: "weather-stream-unparsable",
        system: "You report weather.",
        outputSchema: getTemperatureSchema(),
        resolveModelTransport: () => Promise.resolve({ model }),
      });

      let onFinishCalled = false;
      const result = await weather.stream({
        input: "Berlin?",
        onFinish: () => {
          onFinishCalled = true;
        },
      });
      const body = await result.toDataStreamResponse().text();

      assertEquals(onlyRequestedFormat(calls)?.type, "json_schema");
      assertStringIncludes(body, '"type":"text-delta"');
      assertStringIncludes(body, '"type":"error"');
      assertStringIncludes(body, "is not valid JSON for its outputSchema");
      assertEquals(onFinishCalled, false);
    });
  });
});

describe("structured output aliases", () => {
  it("accepts equivalent aliases with different key order", () => {
    assertEquals(readStructuredAgentOutput({ data: { a: 1, b: 2 }, object: { b: 2, a: 1 } }), {
      data: { a: 1, b: 2 },
      object: { a: 1, b: 2 },
    });
  });
  it("rejects conflicting aliases", () => {
    assertThrows(() => readStructuredAgentOutput({ data: false, object: true }));
  });
  it("does not invoke getters or inherit aliases", () => {
    assertThrows(() =>
      readStructuredAgentOutput({
        get data() {
          throw new Error("getter invoked");
        },
      })
    );
    assertEquals(readStructuredAgentOutput(Object.create({ data: 1 })), undefined);
  });
});
