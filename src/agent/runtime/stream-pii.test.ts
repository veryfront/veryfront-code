import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { cacheMiddleware } from "../middleware/cache/cache.ts";
import { agent } from "../factory.ts";
import { encodeConversationRunEvents } from "../conversation/run-events.ts";
import {
  createStreamingPIIFilter,
  filterOutputPII,
  OutputFilter,
} from "../middleware/security/validator.ts";
import { type AgentResponse, getTextFromParts, type Message } from "../types.ts";
import { AgentRuntime } from "./index.ts";
import { scriptedModel } from "./model-runtime.test-helpers.ts";

function reply(messages: Message[]) {
  return messages.filter((message) => message.role === "assistant")
    .map((message) => getTextFromParts(message.parts)).join("");
}

describe("streamed assistant PII", () => {
  it("releases settled text while holding a possible email across punctuation", () => {
    const filter = createStreamingPIIFilter();
    assertEquals(filter.push("Contact "), "Contact ");
    assertEquals(filter.push("first."), "");
    assertEquals(filter.push("last@example."), "");
    assertEquals(filter.push("org now"), "[EMAIL] ");
    assertEquals(filter.flush(), "now");
    assertEquals(filter.flush(), "");
  });

  it("matches complete output filtering at every split and with single-character tokens", () => {
    const text =
      "Email a.b+c@example.org or call (123) 456 7890. Card 4242 4242 4242 4242, SSN 123-45-6789.";
    const expected = filterOutputPII(text);
    assertEquals(expected, "Email [EMAIL] or call [PHONE]. Card [CREDIT_CARD], SSN [SSN].");
    for (let split = 1; split < text.length; split++) {
      const filter = createStreamingPIIFilter();
      assertEquals(
        filter.push(text.slice(0, split)) + filter.push(text.slice(split)) + filter.flush(),
        expected,
      );
    }
    const filter = createStreamingPIIFilter();
    assertEquals([...text].map(filter.push).join("") + filter.flush(), expected);
  });

  const maskingCases: Array<[text: string, expected: string]> = [
    // Numbers, URLs, decimals and code are not phone numbers.
    ...[
      "1766789012",
      "https://shop.example/item/1234567890",
      "3.1415926535",
      "+3.1415926535",
      "const id = 5551234567;",
      "const next = x+1234567890;",
      "Order 1766789012 shipped at 1766789013.",
    ].map((text): [string, string] => [text, text]),
    // The user@host part of an SSH remote is not an email address.
    ...[
      "git clone git@github.com:org/repo.git",
      "git clone git@github.com:org/repo.git now",
      "git clone ssh://git@github.com/org/repo.git",
      "git clone ssh://git@git.example.com:2222/org/repo.git",
    ].map((text): [string, string] => [text, text]),
    ["+1 555 123 4567", "[PHONE]"],
    ["+15551234567", "[PHONE]"],
    ["+442079460958", "[PHONE]"],
    ["+1 5551234567", "[PHONE]"],
    ["+1 (555) 123-4567", "[PHONE]"],
    ["+1-555-123-4567", "[PHONE]"],
    ["+1.555.123.4567", "[PHONE]"],
    ["(555) 123-4567", "[PHONE]"],
    ["(555)123-4567", "[PHONE]"],
    ["555-123-4567", "[PHONE]"],
    ["555.123.4567", "[PHONE]"],
    ["555 123 4567", "[PHONE]"],
    ["Call (555-123-4567) or +15551234567, ok?", "Call ([PHONE]) or [PHONE], ok?"],
    ["[Call](tel:+15551234567) 1766789012", "[Call](tel:[PHONE]) 1766789012"],
    ["Mail support@example.com: open", "Mail [EMAIL]: open"],
    ["Mail git@example.com: open", "Mail [EMAIL]: open"],
    ["Mail git@example.com:", "Mail [EMAIL]:"],
    ["support@example.com:help", "[EMAIL]:help"],
    ["SSN 123-45-6789, card 4242424242424242", "SSN [SSN], card [CREDIT_CARD]"],
  ];

  for (const [text, expected] of maskingCases) {
    it(`gives whole and streamed text the same masking: ${text}`, () => {
      assertEquals(filterOutputPII(text), expected);
      for (const size of [1, 3]) {
        const filter = createStreamingPIIFilter();
        let streamed = "";
        for (let start = 0; start < text.length; start += size) {
          streamed += filter.push(text.slice(start, start + size));
        }
        assertEquals(streamed + filter.flush(), expected, `${size}-character chunks`);
      }
      for (let split = 1; split < text.length; split++) {
        const filter = createStreamingPIIFilter();
        assertEquals(
          filter.push(text.slice(0, split)) + filter.push(text.slice(split)) + filter.flush(),
          expected,
          `split at ${split}`,
        );
      }
    });
  }

  it("masks partial schema text without replacing the schema validation verdict", async () => {
    const partial = '{"email":"user@example.org';
    const expected = '{"email":"[EMAIL]';
    const filter = createStreamingPIIFilter(true);
    assertEquals(filter.push(partial), "");
    assertEquals(filter.flush(), expected);
    assertEquals(filter.flush(), "");
    assertEquals(
      (await new OutputFilter({ filterPII: true }).filter(partial, true)).filtered,
      expected,
    );
  });

  it("masks text and structured output when a hosted response has no provider stream", async () => {
    const model = scriptedModel([{ text: "unused" }]);
    const email = "user@example.org";
    const runtime = new AgentRuntime("cached-answer", {
      model: model.modelId,
      system: "Answer the question.",
      resolveModelTransport: async () => ({ model }),
      middleware: [async () => ({
        text: email,
        data: email,
        object: email,
        messages: [
          { id: "history", role: "assistant", parts: [{ type: "text", text: email }] },
          { id: "answer", role: "assistant", parts: [{ type: "text", text: email }] },
        ],
        toolCalls: [],
        status: "completed",
      })],
    });
    const chunks: string[] = [];
    const finished: AgentResponse[] = [];
    const stream = await runtime.stream(
      [{ id: "history", role: "assistant", parts: [{ type: "text", text: email }] }, {
        id: "request",
        role: "user",
        parts: [{ type: "text", text: "Contact?" }],
      }],
      {},
      {
        onChunk: (chunk) => chunks.push(chunk),
        onFinish: (response) => finished.push(response),
      },
    );
    const wire = await new Response(stream).text();
    assertEquals(
      finished.map((response) =>
        response.messages.map((message) => getTextFromParts(message.parts))
      ),
      [[email, "[EMAIL]"]],
    );
    assertEquals(model.callCount, 0);
    assertEquals(wire.includes(email), false);
    assertEquals(chunks, ["[EMAIL]"]);
    assertEquals(finished.map(({ text, data, object }) => [text, data, object]), [
      ["[EMAIL]", "[EMAIL]", "[EMAIL]"],
    ]);
  });

  for (const mode of ["factory", "direct"] as const) {
    for (const disabled of [false, true]) {
      it(`${mode} filters cached schema responses with security disabled=${disabled}`, async () => {
        const model = scriptedModel([{
          text: '{"timestamp":1700000000,"email":"user@example.org"}',
        }]);
        Object.defineProperty(model, "runtimeCapabilities", { value: { structuredOutput: true } });
        const cache = cacheMiddleware({ strategy: "memory" });
        try {
          const config = {
            model: model.modelId,
            system: "Answer.",
            ...(disabled ? { security: false as const } : {}),
            outputSchema: defineSchema((v) =>
              v.object({ timestamp: v.number(), email: v.string() })
            )(),
            resolveModelTransport: async () => ({ model }),
            middleware: [cache],
          };
          const factory = agent({ ...config, tools: false, skills: false });
          const runtime = new AgentRuntime("cached-schema", config);
          const generated = mode === "factory"
            ? await factory.generate({ input: [] })
            : await runtime.generate([]);
          assertEquals(generated.text.includes("user@example.org"), mode === "direct" || disabled);
          const chunks: string[] = [];
          const finished: AgentResponse[] = [];
          const callbacks = {
            onChunk: (chunk: string) => chunks.push(chunk),
            onFinish: (response: AgentResponse) => finished.push(response),
          };
          const wire = await (mode === "factory"
            ? (await factory.stream({ messages: [], ...callbacks })).toDataStreamResponse()
            : new Response(await runtime.stream([], {}, callbacks))).text();
          const expected = {
            timestamp: 1700000000,
            email: disabled ? "user@example.org" : "[EMAIL]",
          };
          assertEquals(model.callCount, 1);
          assertEquals(wire.includes("user@example.org"), disabled);
          assertEquals(finished.length, 1);
          assertEquals(JSON.parse(chunks.join("")), expected);
          assertEquals(JSON.parse(finished[0]!.text), expected);
          assertEquals(finished[0]!.object, expected);
          assertEquals(JSON.parse(reply(finished[0]!.messages)), expected);
        } finally {
          cache.destroy();
        }
      });
    }
  }

  for (const mode of ["factory", "legacy", "shadow", "active"] as const) {
    it(`${mode} keeps structured JSON valid while masking string values`, async () => {
      const model = scriptedModel([{
        text: '{"timestamp":1700000000,"email":"user@example.org"}',
      }]);
      Object.defineProperty(model, "runtimeCapabilities", { value: { structuredOutput: true } });
      const assistant = agent({
        model: model.modelId,
        system: "Answer.",
        tools: false,
        skills: false,
        memory: { type: "conversation" },
        outputSchema: defineSchema((v) => v.object({ timestamp: v.number(), email: v.string() }))(),
        resolveModelTransport: async () => ({ model }),
      });
      const finished: AgentResponse[] = [];
      const chunks: string[] = [];
      const callbacks = {
        onChunk: (text: string) => chunks.push(text),
        onFinish: (response: AgentResponse) => finished.push(response),
      };
      const runtime = mode === "factory"
        ? undefined
        : new AgentRuntime(assistant.id, assistant.config, { streamLifecycleMode: mode });
      const response = runtime
        ? new Response(await runtime.stream([], {}, callbacks))
        : (await assistant.stream({ messages: [], ...callbacks })).toDataStreamResponse();
      const wire = await response.text();
      assertEquals(wire.includes("user@example.org"), false);
      assertEquals(finished.length, 1);
      const expected = { timestamp: 1700000000, email: "[EMAIL]" };
      assertEquals(JSON.parse(chunks.join("")), expected);
      assertEquals(JSON.parse(finished[0]!.text), expected);
      assertEquals(finished[0]!.object, expected);
      assertEquals(JSON.parse(reply(finished[0]!.messages)), expected);
      assertEquals(
        JSON.parse(reply(await (runtime ?? assistant).getMemory().getMessages())),
        expected,
      );
    });
  }

  for (
    const [mode, chunks, disabled] of [
      ["factory", ["Contact user@example.org"], false],
      ["factory", ["Contact user", "@example.org"], false],
      ["legacy", ["Contact user.", "name@example.org"], false],
      ["shadow", ["Contact ", "user@", "example.", "org"], false],
      ["active", ["Contact user@exa", "mple.org"], false],
      ["factory", ["Contact user@", "example.org"], true],
    ] as const
  ) {
    it(`${mode} masks=${!disabled} with ${chunks.length} provider chunks`, async () => {
      const model = scriptedModel([{
        parts: [
          ...chunks.map((text) => ({ type: "text-delta" as const, text })),
          { type: "finish", finishReason: "stop" },
        ],
      }]);
      const assistant = agent({
        system: "Answer the question.",
        model: model.modelId,
        tools: false,
        skills: false,
        memory: { type: "conversation" },
        ...(disabled ? { security: false as const } : {}),
        resolveModelTransport: async () => ({ model }),
      });
      const observed: string[] = [];
      const finished: AgentResponse[] = [];
      const callbacks = {
        onChunk: (text: string) => observed.push(text),
        onFinish: (response: AgentResponse) => finished.push(response),
      };
      const messages: Message[] = [{
        id: "request",
        role: "user",
        parts: [{ type: "text", text: "Contact?" }],
      }];
      // Hosted runs construct a runtime from the public agent config.
      const runtime = mode === "factory"
        ? undefined
        : new AgentRuntime(assistant.id, assistant.config, {
          streamLifecycleMode: mode,
        });
      const response = runtime
        ? new Response(await runtime.stream(messages, {}, callbacks))
        : (await assistant.stream({ messages, ...callbacks })).toDataStreamResponse();
      const events = (await response.text()).split("\n")
        .filter((line) => line.startsWith("data: {")).map((line) => JSON.parse(line.slice(6)));
      const expected = disabled ? chunks.join("") : "Contact [EMAIL]";
      const memory = await (runtime ?? assistant).getMemory().getMessages();
      assertEquals({
        stream: events.filter((event) => event.type === "text-delta").map((event) => event.delta)
          .join(""),
        run: encodeConversationRunEvents(events).filter((event) =>
          event.type === "TEXT_MESSAGE_CONTENT"
        ).map((event) => event.delta).join(""),
        chunks: observed.join(""),
        saved: reply(memory),
        final: finished.map((result) => result.text),
        messages: finished.map((result) => reply(result.messages)),
      }, {
        stream: expected,
        run: expected,
        chunks: expected,
        saved: expected,
        final: [expected],
        messages: [expected],
      });
      if (disabled) assertEquals(observed, [...chunks]);
    });
  }
});
