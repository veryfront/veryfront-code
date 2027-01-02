import fc from "npm:fast-check@4.11.1";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { byteStream, dataLines, sseCases } from "#veryfront/testing/sse.test-helpers.ts";
import { streamAnthropicCompatibleParts } from "../../../extensions/ext-llm-anthropic/src/anthropic-stream.ts";
import { streamGoogleCompatibleParts } from "../../../extensions/ext-llm-google/src/google-stream.ts";
import { streamOpenAICompatibleParts } from "../../../extensions/ext-llm-openai/src/openai-chat-stream.ts";
import { streamOpenAIResponsesParts } from "../../../extensions/ext-llm-openai/src/openai-responses-stream.ts";
import { ProviderStreamProtocolError } from "veryfront/internal/provider/shared";

function anthropic(values: string[]) {
  return [
    { type: "message_start", message: { usage: { input_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    ...values.map((text) => ({
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text },
    })),
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
}

function google(values: string[]) {
  return values.map((text, i) => ({
    candidates: [{
      content: { parts: [{ text }] },
      ...(i === values.length - 1 ? { finishReason: "STOP" } : {}),
    }],
  }));
}

function chat(values: string[]) {
  return [...values.map((content) => ({ choices: [{ delta: { content } }] })), {
    choices: [{ delta: {}, finish_reason: "stop" }],
  }];
}

function responses(values: string[]) {
  const item = { id: "msg_1", type: "message", role: "assistant" };
  return [
    { type: "response.output_item.added", item: { ...item, content: [] } },
    ...values.map((delta) => ({ type: "response.output_text.delta", item_id: item.id, delta })),
    {
      type: "response.output_item.done",
      item: { ...item, content: [{ type: "output_text", text: values.join("") }] },
    },
    { type: "response.completed", response: { status: "completed" } },
  ];
}

describe("provider SSE byte readers", () => {
  for (
    const [name, records, read] of [
      ["Anthropic", anthropic, streamAnthropicCompatibleParts],
      ["Google", google, streamGoogleCompatibleParts],
      ["OpenAI Chat", chat, streamOpenAICompatibleParts],
      ["OpenAI Responses", responses, streamOpenAIResponsesParts],
    ] as const
  ) {
    it(`${name} yields each delta and a single finish across byte cuts`, async () => {
      await fc.assert(
        fc.asyncProperty(sseCases, async ({ values, eol, multiline, terminated, cuts }) => {
          const frames = records(values).map((event) => dataLines(event, multiline, eol));
          const text = [": ping", "", ...frames].join(eol.repeat(2)) +
            (terminated ? eol.repeat(2) : "");
          const parts = await Array.fromAsync(read(byteStream(text, cuts)));
          assertEquals(parts.slice(0, -1), values.map((delta) => ({ type: "text-delta", delta })));
          assertEquals((parts.at(-1) as { type: string }).type, "finish");
        }),
        { numRuns: 40 },
      );
    });

    it(`${name} rejects malformed trailing data`, async () => {
      await assertRejects(
        () => Array.fromAsync(read(byteStream("data: {", [3]))),
        ProviderStreamProtocolError,
      );
    });
  }
});
