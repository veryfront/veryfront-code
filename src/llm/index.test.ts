import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { agentRegistry } from "#veryfront/agent/composition/index.ts";
import { VeryfrontError } from "#veryfront/errors";
import { registerModelProvider } from "#veryfront/provider";
import type { JsonSchema } from "#veryfront/extensions/schema/index.ts";
import type { ModelRuntime } from "#veryfront/provider";
import { fileFromBytes, generate } from "./index.ts";

const SCHEMA: JsonSchema = {
  type: "object",
  properties: { city: { type: "string" } },
  required: ["city"],
  additionalProperties: false,
};

function stubProvider(text: string) {
  const calls: Record<string, unknown>[] = [];
  const runtime: ModelRuntime = {
    specificationVersion: "v2",
    provider: "stub",
    modelId: "stub",
    runtimeCapabilities: { toolCalling: true, structuredOutput: true },
    doGenerate(options: unknown) {
      calls.push(options as Record<string, unknown>);
      return Promise.resolve({
        content: [{ type: "text", text }],
        finishReason: "stop",
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      });
    },
    doStream() {
      throw new Error("unused");
    },
  };
  const dispose = registerModelProvider("stub", () => runtime);
  return { calls, dispose };
}

describe("llm/generate", () => {
  beforeEach(() => {
    agentRegistry.clearAll();
  });

  it("returns text through a one-shot agent facade", async () => {
    const stub = stubProvider("hello");
    try {
      const result = await generate({ input: "hi", model: "stub/stub" });
      assertEquals(result.text, "hello");
    } finally {
      stub.dispose();
    }
  });

  it("preserves helper file parts through the public generate facade", async () => {
    const stub = stubProvider("summary");
    const file = fileFromBytes({
      bytes: new Uint8Array([0, 255, 128]),
      filename: "report.pdf",
      mediaType: "application/pdf",
    });
    try {
      await generate({
        model: "stub/stub",
        input: [{
          id: "file-request",
          role: "user",
          parts: [{ type: "text", text: "Summarize" }, file],
        }],
      });
      const prompt = stub.calls[0]?.prompt as Array<
        { role: string; content: Array<{ type: string }> }
      >;
      const files = prompt.find((message) => message.role === "user")?.content.filter((part) =>
        part.type === "file"
      );
      assertEquals(JSON.parse(JSON.stringify(files)), [file]);
    } finally {
      stub.dispose();
    }
  });

  it("does not register temporary agents", async () => {
    const stub = stubProvider("hello");
    try {
      await generate({ input: "hi", model: "stub/stub" });
      await generate({ input: "again", model: "stub/stub" });

      assertEquals(agentRegistry.getAllIds(), []);
    } finally {
      stub.dispose();
    }
  });

  it("sends the caller's system prompt and no tools", async () => {
    const stub = stubProvider("hello");
    try {
      await generate({ input: "hi", system: "You are terse.", model: "stub/stub" });
      const [call] = stub.calls;
      assertEquals(call?.tools, undefined);
      const prompt = call?.prompt as Array<{ role: string; content: unknown }>;
      assertEquals(prompt[0]?.role, "system");
      assertEquals(prompt[0]?.content, "You are terse.");
    } finally {
      stub.dispose();
    }
  });

  it("forwards sampling settings to the model call", async () => {
    const stub = stubProvider("hello");
    try {
      await generate({ input: "hi", model: "stub/stub", temperature: 0.9, maxOutputTokens: 77 });
      const [call] = stub.calls;
      assertEquals(
        call?.temperature,
        0.9,
        "generate must lift temperature into the ephemeral agent config and reach the model call",
      );
      assertEquals(
        call?.maxOutputTokens,
        77,
        "generate must forward maxOutputTokens through the request",
      );
    } finally {
      stub.dispose();
    }
  });

  it("parses a schema-constrained response into object", async () => {
    const stub = stubProvider('{"city":"Berlin"}');
    try {
      const result = await generate({
        input: "where",
        model: "stub/stub",
        outputSchema: SCHEMA,
      });
      assertEquals(result.object, { city: "Berlin" });
    } finally {
      stub.dispose();
    }
  });

  it("sends the schema as a response format", async () => {
    const stub = stubProvider('{"city":"Berlin"}');
    try {
      await generate({ input: "where", model: "stub/stub", outputSchema: SCHEMA });
      const [call] = stub.calls;
      assertEquals((call?.responseFormat as { type?: string })?.type, "json_schema");
      assertEquals((call?.responseFormat as { schema?: unknown })?.schema, SCHEMA);
    } finally {
      stub.dispose();
    }
  });

  it("rejects a response that does not satisfy the schema", async () => {
    const stub = stubProvider('{"city":42}');
    try {
      await assertRejects(
        () => generate({ input: "where", model: "stub/stub", outputSchema: SCHEMA }),
        VeryfrontError,
        "failed outputSchema validation: /city: must be string",
        "a schema mismatch must reject as a classified VeryfrontError naming the failing property",
      );
      assertEquals(
        agentRegistry.getAllIds(),
        [],
        "the ephemeral agent must be unregistered even when validation fails",
      );
    } finally {
      stub.dispose();
    }
  });

  it("redacts a blocked value in both text and object when enabled", async () => {
    const stub = stubProvider('{"city":"ada@example.com"}');
    try {
      const result = await generate({
        input: "where",
        model: "stub/stub",
        outputSchema: SCHEMA,
        security: { pii: true },
      });
      assertEquals(result.text, '{"city":"[EMAIL]"}');
      assertEquals(result.object, { city: "[EMAIL]" });
    } finally {
      stub.dispose();
    }
  });

  for (const security of [undefined, {}, { pii: false }, false] as const) {
    it(`keeps contact values with security=${JSON.stringify(security)}`, async () => {
      const stub = stubProvider('{"city":"ada@example.com"}');
      try {
        const result = await generate({
          input: "where",
          model: "stub/stub",
          outputSchema: SCHEMA,
          security,
        });
        assertEquals(result.text, '{"city":"ada@example.com"}');
        assertEquals(result.object, { city: "ada@example.com" });
        assertEquals(
          "security" in (stub.calls[0] ?? {}),
          false,
          "security configures the agent and must not reach the provider call",
        );
        assertEquals(
          agentRegistry.getAllIds(),
          [],
          "the ephemeral agent must stay unregistered when security is false",
        );
      } finally {
        stub.dispose();
      }
    });
  }

  it("rejects true as a security value", () => {
    // Compile-time only: deno check fails if the @ts-expect-error goes unused.
    // The function is never called, so no model request is made.
    const typeCheckOnly = () =>
      generate({
        input: "hi",
        // @ts-expect-error security accepts false or an options object.
        security: true,
      });
    assertEquals(typeof typeCheckOnly, "function");
  });

  it("omits object when no schema is requested", async () => {
    const stub = stubProvider("plain");
    try {
      const result = await generate({ input: "hi", model: "stub/stub" });
      assertEquals("object" in result && result.object !== undefined, false);
    } finally {
      stub.dispose();
    }
  });
});
