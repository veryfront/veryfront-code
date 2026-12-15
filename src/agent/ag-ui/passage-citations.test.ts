import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  createStreamTransformState,
  finalizeRunEvents,
  mapRuntimeEventToAgUi,
} from "#veryfront/internal-agents/ag-ui-sse.ts";
import { createChatUiMessageStreamFromDataStream } from "../streaming/chat-ui-message-stream.ts";
import type { Agent } from "../types.ts";
import { createAgUiHandler } from "./handler.ts";
import { createAgUiRuntimeEventEncoder } from "./runtime-event-encoder.ts";
import { createAgUiRuntimeHandler } from "./runtime-handler.ts";

type RuntimeEvent = Record<string, unknown> & { type: string };
type Frame = { event: string; payload: Record<string, unknown> };

const encoder = new TextEncoder();

// Recorded veryfront__search_knowledge result for "How does Father Mapple get up into his pulpit?"
const SEARCH_RESULT = {
  data: [{
    path: "knowledge/source-01JF8Q2M7Z4K9X3V5N6B8C0D1E.md",
    matched_fields: ["content"],
    frontmatter: [{ key: "title", value: "Moby-Dick" }],
    passages: [{
      text: "he floor, seriously contract the already small area of the chapel, the " +
        "architect, it seemed, had acted upon the hint of Father Mapple, and finished the " +
        "pulpit without a stairs, substituting a perpendicular side ladder, like those used " +
        "in mounting a ship from a boat at sea. The wife of a whaling capt",
      page: 52,
    }],
  }],
};

const CITED_PASSAGE = "…floor, seriously contract the already small area of the chapel, the " +
  "architect, it seemed, had acted upon the hint of Father Mapple, and finished the " +
  "pulpit without a stairs, substituting a perpendicular side ladder, like those used " +
  "in mounting a ship from a boat at sea…";

const SEARCH_EVENTS: RuntimeEvent[] = [
  { type: "message-start", messageId: "assistant-msg-1" },
  {
    type: "tool-input-available",
    toolCallId: "search-1",
    toolName: "veryfront__search_knowledge",
    input: { query: "Father Mapple pulpit ladder" },
  },
  { type: "tool-output-available", toolCallId: "search-1", output: SEARCH_RESULT },
];

/** A run that searches, then quotes the returned passage word for word. */
const QUOTING_RUN: RuntimeEvent[] = [
  ...SEARCH_EVENTS,
  { type: "text-start", id: "text-1" },
  {
    type: "text-delta",
    id: "text-1",
    delta: "Father Mapple climbs a perpendicular side ladder, like those used in ",
  },
  {
    type: "text-delta",
    id: "text-1",
    delta: "mounting a ship from a boat at sea. He then hauls it up after him (p. 52).",
  },
  { type: "text-end", id: "text-1" },
  { type: "message-finish" },
];

const QUOTING_ANSWER = "Father Mapple climbs a perpendicular side ladder, like those used in " +
  "mounting a ship from a boat at sea.[1] He then hauls it up after him (p. 52).";

/** A run that searches, then answers in its own words. */
const PARAPHRASING_RUN: RuntimeEvent[] = [
  ...SEARCH_EVENTS,
  { type: "text-start", id: "text-1" },
  { type: "text-delta", id: "text-1", delta: "He goes up a rope ladder and pulls it in (p. 52)." },
  { type: "text-end", id: "text-1" },
  { type: "message-finish" },
];

function createDataStream(events: RuntimeEvent[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      }
      controller.close();
    },
  });
}

/** An agent whose run streams the given runtime events, as a model and tool run would. */
function createAgent(events: RuntimeEvent[]): Agent {
  return {
    id: "book-agent",
    config: {
      id: "book-agent",
      system: "Answer from the book.",
      model: "anthropic/claude-sonnet-4-6",
    } as Agent["config"],
    generate: () => Promise.reject(new Error("not used")),
    stream: () =>
      Promise.resolve({
        toDataStreamResponse: () =>
          new Response(createDataStream(events), {
            headers: { "Content-Type": "text/event-stream" },
          }),
      }),
    respond: () => Promise.resolve(new Response("not used")),
    getMemory: () => {
      throw new Error("not used");
    },
    getMemoryStats: () =>
      Promise.resolve({ totalMessages: 0, estimatedTokens: 0, type: "conversation" }),
    clearMemory: () => Promise.resolve(),
  };
}

function parseFrames(body: string): Frame[] {
  const frames: Frame[] = [];
  for (const block of body.split("\n\n")) {
    const event = /^event: (.+)$/mu.exec(block)?.[1];
    const data = /^data: (.+)$/mu.exec(block)?.[1];
    if (event && data) frames.push({ event, payload: JSON.parse(data) });
  }
  return frames;
}

/** What a client reads from a stream: the answer text and its document citations. */
function readAnswer(frames: Frame[]): { text: string; citations: Record<string, unknown>[] } {
  return {
    text: frames
      .filter((frame) => frame.event === "TextMessageContent")
      .map((frame) => frame.payload.delta)
      .join(""),
    citations: frames
      .filter((frame) => frame.event === "DocumentCited")
      .map(({ payload }) => {
        const { elapsedMs: _elapsedMs, emittedAt: _emittedAt, ...citation } = payload;
        return citation;
      }),
  };
}

/** A deployed app's `app/api/ag-ui/route.ts`: `createAgUiHandler` over the agent. */
async function runAgUiHandler(events: RuntimeEvent[]): Promise<Frame[]> {
  const handler = createAgUiHandler({ agent: createAgent(events) });
  const response = await handler(
    new Request("http://localhost/api/ag-ui", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        messages: [{ id: "user-1", role: "user", parts: [{ type: "text", text: "How?" }] }],
      }),
    }),
  );
  assertEquals(response.status, 200);
  return parseFrames(await response.text());
}

async function runAgUiRuntimeHandler(events: RuntimeEvent[]): Promise<Frame[]> {
  const handler = createAgUiRuntimeHandler({ agent: createAgent(events) });
  const response = await handler(
    new Request("http://localhost/api/ag-ui", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        threadId: crypto.randomUUID(),
        runId: "run_citations_1",
        messages: [{ id: "user-1", role: "user", content: "How?" }],
      }),
    }),
  );
  assertEquals(response.status, 200);
  return parseFrames(await response.text());
}

/** The hosted path: the chat UI message stream, encoded to AG-UI for the client. */
async function runHostedPath(events: RuntimeEvent[]): Promise<Frame[]> {
  const agUi = createAgUiRuntimeEventEncoder();
  const frames: Frame[] = [];
  const chunks = createChatUiMessageStreamFromDataStream(
    { stream: createDataStream(events) },
    { generateMessageId: () => "assistant-msg-1" },
  );
  for await (const chunk of chunks) frames.push(...agUi.encode(chunk as RuntimeEvent));
  return frames;
}

/** The internal agent run stream: runtime events mapped one by one, then finalized. */
function runMappedRuntimeEvents(events: RuntimeEvent[]): Frame[] {
  const state = createStreamTransformState();
  return [
    ...events.flatMap((event) => mapRuntimeEventToAgUi(state, event)),
    ...finalizeRunEvents(state, null),
  ];
}

describe("agent/ag-ui passage citations", () => {
  it("cites a quoted search passage on the AG-UI handler stream", async () => {
    const answer = readAnswer(await runAgUiHandler(QUOTING_RUN));

    assertEquals(answer.text, QUOTING_ANSWER);
    assertEquals(answer.citations.length, 1);
    const [citation] = answer.citations;
    const expected: Record<string, unknown> = {
      sourceId: "<opaque>",
      mediaType: "text/markdown",
      title: "Moby-Dick",
      page: 52,
      passage: CITED_PASSAGE,
      parentMessageId: "assistant-msg-1",
    };
    assertEquals({ ...citation, sourceId: "<opaque>" }, expected);
    assertEquals(JSON.stringify(citation).includes("knowledge/"), false);
  });

  it("emits the citation the hosted path emits, once on each path", async () => {
    const hosted = readAnswer(await runHostedPath(QUOTING_RUN));

    assertEquals(hosted.citations.length, 1);
    assertEquals(readAnswer(await runAgUiHandler(QUOTING_RUN)), hosted);
    assertEquals(readAnswer(await runAgUiRuntimeHandler(QUOTING_RUN)), hosted);
    assertEquals(readAnswer(runMappedRuntimeEvents(QUOTING_RUN)), hosted);
  });

  it("emits no citation when the answer does not quote a passage", async () => {
    const expected = {
      text: "He goes up a rope ladder and pulls it in (p. 52).",
      citations: [],
    };

    assertEquals(readAnswer(await runAgUiHandler(PARAPHRASING_RUN)), expected);
    assertEquals(readAnswer(await runAgUiRuntimeHandler(PARAPHRASING_RUN)), expected);
    assertEquals(readAnswer(await runHostedPath(PARAPHRASING_RUN)), expected);
  });

  it("cites the last quoted sentence when the stream ends without text-end", async () => {
    const run = QUOTING_RUN
      .filter((event) => event.type !== "text-end" && event.type !== "message-finish")
      .map((event) =>
        typeof event.delta === "string" && event.delta.startsWith("mounting")
          ? { ...event, delta: "mounting a ship from a boat at sea" }
          : event
      );
    const frames = await runAgUiHandler(run);
    const answer = readAnswer(frames);

    assertEquals(
      answer.text,
      "Father Mapple climbs a perpendicular side ladder, like those used in " +
        "mounting a ship from a boat at sea[1]",
    );
    assertEquals(answer.citations.map((citation) => citation.page), [52]);
    const names = frames.map((frame) => frame.event);
    assertEquals(names.indexOf("DocumentCited") < names.indexOf("RunFinished"), true);
  });

  for (
    const [transition, events] of [
      ["reasoning", [{ type: "reasoning-start", id: "reasoning-1" }, {
        type: "reasoning-delta",
        id: "reasoning-1",
        delta: "Check the ladder.",
      }, { type: "reasoning-end", id: "reasoning-1" }]],
      ["a tool call", [{ type: "tool-input-start", toolCallId: "tool-2", toolName: "get_time" }, {
        type: "tool-input-available",
        toolCallId: "tool-2",
        toolName: "get_time",
        input: {},
      }, { type: "tool-output-available", toolCallId: "tool-2", output: { now: "noon" } }]],
      ["another text block", []],
    ] as Array<[string, RuntimeEvent[]]>
  ) {
    it(`cites an unended quoted text block before ${transition} closes it`, async () => {
      const run: RuntimeEvent[] = [
        ...SEARCH_EVENTS,
        {
          type: "text-delta",
          id: "text-1",
          delta: "Father Mapple climbs a perpendicular side ladder, like those used in " +
            "mounting a ship from a boat at sea",
        },
        ...events,
        { type: "text-delta", id: "text-2", delta: "He then hauls it up after him." },
        { type: "text-end", id: "text-2" },
        { type: "message-finish" },
      ];
      const expected = [
        "TextMessageStart text-1",
        "TextMessageContent text-1 Father Mapple climbs a perpendicular side ladder, like " +
        "those used in mounting a ship from a boat at sea",
        "TextMessageContent text-1 [1]",
        "TextMessageEnd text-1",
        "TextMessageStart text-2",
        "TextMessageContent text-2 He then hauls it up after him.",
        "TextMessageEnd text-2",
      ];
      const textFrames = (frames: Frame[]) =>
        frames
          .filter((frame) => frame.event.startsWith("TextMessage"))
          .map(({ event, payload }) =>
            [event, payload.contentId, payload.delta].filter(Boolean).join(" ")
          );

      for (const frames of [await runAgUiHandler(run), runMappedRuntimeEvents(run)]) {
        assertEquals(textFrames(frames), expected);
        assertEquals(readAnswer(frames).citations.map((citation) => citation.page), [52]);
      }
    });
  }

  it("numbers a quoted passage after a source a data event already cited", async () => {
    const run: RuntimeEvent[] = [
      ...SEARCH_EVENTS,
      {
        type: "data-source-url",
        data: { sourceId: "web-1", url: "https://example.com/whaling", title: "Whaling" },
      },
      ...QUOTING_RUN.slice(SEARCH_EVENTS.length),
    ];

    for (const frames of [await runAgUiHandler(run), runMappedRuntimeEvents(run)]) {
      assertEquals(readAnswer(frames).text, QUOTING_ANSWER.replace("[1]", "[2]"));
      assertEquals(
        frames
          .filter((frame) => frame.event === "UrlCited" || frame.event === "DocumentCited")
          .map((frame) => `${frame.event} ${frame.payload.sourceId === "web-1"}`),
        ["UrlCited true", "DocumentCited false"],
      );
    }
  });

  it("flushes a cited passage before a later source a data event cites", async () => {
    const run: RuntimeEvent[] = [
      ...QUOTING_RUN.filter((event) => event.type !== "text-end"),
      {
        type: "data-source-document",
        data: { sourceId: "doc-2", mediaType: "application/pdf", title: "Appendix" },
      },
      { type: "text-end", id: "text-1" },
    ];

    for (const frames of [await runAgUiHandler(run), runMappedRuntimeEvents(run)]) {
      assertEquals(readAnswer(frames).text, QUOTING_ANSWER);
      assertEquals(readAnswer(frames).citations.map((citation) => citation.title), [
        "Moby-Dick",
        "Appendix",
      ]);
    }
  });

  it("leaves the stream unchanged for a run without a knowledge search", async () => {
    const run: RuntimeEvent[] = [
      { type: "message-start", messageId: "assistant-msg-1" },
      { type: "text-delta", delta: "Call me Ishmael. Some years ago, never mind how long." },
      { type: "message-finish" },
    ];

    assertEquals(readAnswer(await runAgUiHandler(run)), {
      text: "Call me Ishmael. Some years ago, never mind how long.",
      citations: [],
    });
  });
});
