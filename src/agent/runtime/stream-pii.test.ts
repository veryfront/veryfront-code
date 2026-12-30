import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { agent } from "../factory.ts";
import { encodeConversationRunEvents } from "../conversation/run-events.ts";
import { createStreamingPIIFilter, filterOutputPII } from "../middleware/security/validator.ts";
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
    assertEquals(expected, "Email [EMAIL] or call ([PHONE]. Card [CREDIT_CARD], SSN [SSN].");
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
        messages: [],
        toolCalls: [],
        status: "completed",
      })],
    });
    const chunks: string[] = [];
    const finished: AgentResponse[] = [];
    const stream = await runtime.stream(
      [{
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
    assertEquals(model.callCount, 0);
    assertEquals(wire.includes(email), false);
    assertEquals(chunks, ["[EMAIL]"]);
    assertEquals(finished.map(({ text, data, object }) => [text, data, object]), [
      ["[EMAIL]", "[EMAIL]", "[EMAIL]"],
    ]);
  });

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
