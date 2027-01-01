import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { NATIVE_RUN_EVENTS } from "./native-run-events.ts";
import { parseAgUiSseResponse } from "./sse-parser.ts";
import { formatStandardAgUiEvent, toStandardAgUiPayload } from "./standard-event.ts";

const RUN = { threadId: "my-thread", runId: "run-1" };

describe("agent/ag-ui/standard-event", () => {
  it("names the AG-UI type and keeps the Veryfront fields", () => {
    assertEquals(
      toStandardAgUiPayload("TextMessageContent", {
        messageId: "m",
        contentId: "c",
        delta: "hi",
        emittedAt: 1,
      }, RUN),
      { type: "TEXT_MESSAGE_CONTENT", messageId: "m", contentId: "c", delta: "hi", emittedAt: 1 },
    );
  });

  it("adds the run identity to RunFinished", () => {
    assertEquals(toStandardAgUiPayload("RunFinished", { metadata: {} }, RUN), {
      type: "RUN_FINISHED",
      metadata: {},
      ...RUN,
    });
  });

  it("serializes tool results, including null and legacy results", () => {
    const content = (payload: Record<string, unknown>) =>
      toStandardAgUiPayload("ToolCallResult", { toolCallId: "call", ...payload }, RUN).content;
    assertEquals(content({ content: { sum: 3 } }), '{"sum":3}');
    assertEquals(content({ content: "done" }), "done");
    assertEquals(content({ content: null, result: "ignored" }), "null");
    assertEquals(content({ result: [1] }), "[1]");
  });

  it("describes messages with AG-UI fields beside their parts", () => {
    const user = { id: "1", role: "user", parts: [{ type: "text", text: "hi" }] };
    const call = {
      id: "2",
      role: "assistant",
      parts: [{ type: "tool-call", toolCallId: "c", toolName: "add", args: { a: 1 } }],
    };
    const result = {
      id: "3",
      role: "tool",
      parts: [{ type: "tool-result", toolCallId: "c", result: { sum: 3 } }],
    };
    assertEquals(
      toStandardAgUiPayload("MessagesSnapshot", { messages: [user, call, result] }, RUN).messages,
      [
        { ...user, content: "hi" },
        {
          ...call,
          content: "",
          toolCalls: [{
            id: "c",
            type: "function",
            function: { name: "add", arguments: '{"a":1}' },
          }],
        },
        { ...result, toolCallId: "c", content: '{"sum":3}' },
      ],
    );
  });

  it("keeps user attachments in the AG-UI content", () => {
    const parts = [
      { type: "text", text: "See" },
      { type: "image", url: "data:image/png;base64,AA==", mediaType: "image/png" },
      { type: "image", url: "https://example.com/i" },
      { type: "file", url: "https://example.com/a.wav", mediaType: "audio/wav" },
      { type: "file", url: "https://example.com/a.pdf", mediaType: "application/pdf" },
    ];
    const project = (role: string, messageParts: unknown[]) =>
      (toStandardAgUiPayload("MessagesSnapshot", {
        messages: [{ id: "1", role, parts: messageParts }],
      }, RUN).messages as { content: unknown }[])[0]?.content;
    const blocks = [
      { type: "text", text: "See" },
      { type: "image", source: { type: "data", value: "AA==", mimeType: "image/png" } },
      { type: "image", source: { type: "url", value: "https://example.com/i" } },
      {
        type: "audio",
        source: { type: "url", value: "https://example.com/a.wav", mimeType: "audio/wav" },
      },
      {
        type: "document",
        source: { type: "url", value: "https://example.com/a.pdf", mimeType: "application/pdf" },
      },
    ];
    assertEquals(project("user", parts), blocks);
    assertEquals(project("user", parts.slice(1, 2)), blocks.slice(1, 2));
    assertEquals(project("assistant", parts), "See");
  });

  it("does not advertise a tool call whose result only lives in the part", () => {
    const message = {
      id: "1",
      role: "assistant",
      parts: [{ type: "tool-add", toolCallId: "c", toolName: "add", input: {}, output: 3 }],
    };
    assertEquals(
      toStandardAgUiPayload("MessagesSnapshot", { messages: [message] }, RUN).messages,
      [{ ...message, content: "" }],
    );
  });

  it("carries every native run event as CUSTOM, and the SSE parser restores it", async () => {
    for (const { wireName, storedType } of NATIVE_RUN_EVENTS) {
      const native = {
        ...(wireName === "RuntimeEventRecorded"
          ? { runtime: "veryfront", kind: "k", value: { a: 1 } }
          : {
            toolCallId: "c",
            status: "running",
            childRunId: "child",
            inputRequest: { id: "i" },
            sourceId: "s",
            url: "https://example.com",
            mediaType: "text/plain",
          }),
        emittedAt: 1,
      };
      const projected = toStandardAgUiPayload(wireName, native, RUN);
      assertEquals([projected.type, projected.name], ["CUSTOM", storedType]);

      const run = await parseAgUiSseResponse(
        new Response(formatStandardAgUiEvent(wireName, native, RUN) as BodyInit),
      );
      assertEquals(run.events, [{ ...native, type: storedType }]);
    }
  });
});
