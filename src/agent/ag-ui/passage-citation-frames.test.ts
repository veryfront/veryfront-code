import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  createStreamTransformState,
  finalizeRunEvents,
  mapRuntimeEventToClient,
} from "#veryfront/internal-agents/ag-ui-sse.ts";
import { createChatUiMessageStreamFromDataStream } from "../streaming/chat-ui-message-stream.ts";
import type { Agent } from "../types.ts";
import { datasets, evalAgent, metrics, runEval } from "veryfront/eval";
import { createAgentServiceEvalAdapter } from "veryfront/eval/agent-service";
import { createAgUiHandler, createLocalEvalHandler } from "./handler.ts";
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

const HANDLER_RUN_ID = "run_citations_handler";

/** The id of the answer, which on the handler is hosted chat's `<runId>:assistant`. */
function withAnswerMessageId(
  answer: ReturnType<typeof readAnswer>,
  messageId: string,
): ReturnType<typeof readAnswer> {
  return {
    ...answer,
    citations: answer.citations.map((citation) => ({ ...citation, parentMessageId: messageId })),
  };
}

/**
 * A deployed app's `app/api/ag-ui/route.ts`: `createAgUiHandler` over the agent.
 * It streams through hosted chat's message stream, so it cites as the hosted path does.
 */
/** The app route also describes each frame to AG-UI clients. Undo that to compare the paths. */
function withoutStandardFields({ event, payload }: Frame): Frame {
  const { type, ...fields } = payload;
  if (event === "ToolCallResult") {
    const { messageId: _messageId, role: _role, content, ...rest } = fields;
    return { event, payload: { ...rest, content: JSON.parse(content as string) } };
  }
  if (type === "CUSTOM" && event !== "Custom" && event !== "RuntimeEventRecorded") {
    const { name: _name, value, ...rest } = fields;
    assertEquals(value, null, "a native event must not repeat its fields in `value`");
    return { event, payload: rest };
  }
  return { event, payload: fields };
}

async function runAgUiHandler(events: RuntimeEvent[]): Promise<Frame[]> {
  const handler = createAgUiHandler({ agent: createAgent(events) });
  const response = await handler(
    new Request("http://localhost/api/ag-ui", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        runId: HANDLER_RUN_ID,
        // A public caller cannot select the server-side eval transport.
        forwardedProps: { audience: "eval", veryfront: { audience: "eval" } },
        messages: [{ id: "user-1", role: "user", parts: [{ type: "text", text: "How?" }] }],
      }),
    }),
  );
  assertEquals(response.status, 200);
  return parseFrames(await response.text()).map(withoutStandardFields);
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
    ...events.flatMap((event) => mapRuntimeEventToClient(state, event)),
    ...finalizeRunEvents(state, null),
  ];
}

describe("agent/ag-ui passage citations", () => {
  it("preserves recall and the original search trace for an in-process eval", async () => {
    const handler = createLocalEvalHandler({ agent: createAgent(QUOTING_RUN) });
    const adapter = createAgentServiceEvalAdapter({
      endpoint: "http://127.0.0.1/api/ag-ui",
      authToken: "fixture",
      fetch: (url, init) => handler(new Request(url, init)),
    });
    const definition = evalAgent({
      id: "eval:book",
      target: "agent:book-agent",
      dataset: datasets.inline([{ id: "q1", input: "How?" }]),
    });
    const report = await runEval(definition, { adapters: { agent: adapter } });
    const record = report.records[0]!;
    assertEquals(record.completed, true);
    const recall = metrics.knowledge.recallAtK({
      k: 5,
      expected: [SEARCH_RESULT.data[0]!.path],
    }).gate({ min: 1 });
    assertEquals((await recall.evaluate(record)).score, 1);
    assertEquals(record.trace.toolCalls[0]?.input, SEARCH_EVENTS[1]!.input);
    assertEquals(record.trace.toolCalls[0]?.output, SEARCH_RESULT);
  });

  it("withholds unidentifiable results when resuming without the tool start", async () => {
    const resumed = [SEARCH_EVENTS[0]!, SEARCH_EVENTS[2]!, { type: "message-finish" }];
    for (const frames of [...await runAllPaths(resumed), await runAgUiRuntimeHandler(resumed)]) {
      assertEquals(JSON.stringify(frames).includes("knowledge/"), false);
    }
  });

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
      parentMessageId: `${HANDLER_RUN_ID}:assistant`,
    };
    assertEquals({ ...citation, sourceId: "<opaque>" }, expected);
    assertEquals(JSON.stringify(citation).includes("knowledge/"), false);
  });

  it("keeps raw knowledge hits out of the entire client stream while citing the quote", async () => {
    const output = {
      data: [
        SEARCH_RESULT.data[0],
        {
          path: "knowledge/other.md",
          frontmatter: [{ key: "source_upload_id", value: "private-upload" }],
          passages: [{ text: "An uncited passage" }],
        },
      ],
    };
    const run = QUOTING_RUN.map((event) =>
      event.type === "tool-output-available" ? { ...event, output } : event
    );
    for (const frames of [...await runAllPaths(run), await runAgUiRuntimeHandler(run)]) {
      assertEquals(readAnswer(frames).citations.map((item) => item.passage), [CITED_PASSAGE]);
      const wire = JSON.stringify(frames);
      assertEquals(wire.includes("knowledge/"), false);
      assertEquals(wire.includes("private-upload"), false);
      assertEquals(wire.includes("An uncited passage"), false);
      const results = frames.filter((frame) => frame.event === "ToolCallResult");
      assertEquals(results.map((frame) => frame.payload.content), [{ count: 2 }]);
    }
  });

  it("reports zero matches when a knowledge search falls back to a nonempty browse page", async () => {
    const output = {
      mode: "browse",
      data: [{ path: "knowledge/unrelated.md", matched_fields: [], frontmatter: [] }],
      returned: 1,
      total_matches: 1,
    };
    const run = [
      SEARCH_EVENTS[0]!,
      SEARCH_EVENTS[1]!,
      { ...SEARCH_EVENTS[2]!, output },
      { type: "message-finish" },
    ];
    for (const frames of [...await runAllPaths(run), await runAgUiRuntimeHandler(run)]) {
      const results = frames.filter((frame) => frame.event === "ToolCallResult");
      assertEquals(results.map((frame) => frame.payload.content), [{ count: 0 }]);
      assertEquals(JSON.stringify(frames).includes("knowledge/unrelated.md"), false);
    }
  });

  it("keeps knowledge lookup targets and errors out of client frames", async () => {
    const path = "knowledge/private.md";
    const tool = { toolCallId: "lookup", toolName: "veryfront__search_knowledge" };
    const run = [
      SEARCH_EVENTS[0]!,
      { type: "tool-input-start", ...tool },
      { type: "tool-input-delta", toolCallId: "lookup", inputTextDelta: '{"lookup_target":' },
      {
        type: "tool-input-delta",
        toolCallId: "lookup",
        inputTextDelta: JSON.stringify({ path }) + "}",
      },
      { type: "tool-input-available", ...tool, input: { lookup_target: { path } } },
      { type: "tool-output-error", toolCallId: "lookup", errorText: "No match for " + path },
      { type: "message-finish" },
    ];
    for (const frames of await runAllPaths(run)) {
      assertEquals(JSON.stringify(frames).includes(path), false);
      const results = frames.filter((frame) => frame.event === "ToolCallResult");
      assertEquals(results.map((frame) => frame.payload.isError), [true]);
    }
  });

  it("cites the quoted document returned by an exact path on hosted and runtime streams", async () => {
    const path = "knowledge/reef-log.md";
    const quote = "The field station code is TIDE-428.";
    const output = {
      mode: "search",
      query: path,
      data: [{ path, matched_fields: ["path"], content: "Private notes.\n\n" + quote }],
    };
    const events = [
      SEARCH_EVENTS[0]!,
      { ...SEARCH_EVENTS[1]!, input: { query: path } },
      { ...SEARCH_EVENTS[2]!, output },
      QUOTING_RUN[3]!,
      { type: "text-delta", id: "text-1", delta: quote },
      ...QUOTING_RUN.slice(-2),
    ];
    for (const frames of await runAllPaths(events)) {
      const { text, citations } = readAnswer(frames);
      assertEquals(text, quote + "[1]");
      assertEquals(citations.length, 1);
      assertEquals(JSON.stringify(citations).includes("Private notes"), false);
      assertEquals(JSON.stringify(citations).includes(path), false);
    }
  });

  it("emits the citation the hosted path emits, once on each path", async () => {
    const hosted = readAnswer(await runHostedPath(QUOTING_RUN));

    assertEquals(hosted.citations.length, 1);
    assertEquals(
      withAnswerMessageId(readAnswer(await runAgUiHandler(QUOTING_RUN)), "assistant-msg-1"),
      hosted,
    );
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

  // The rows below follow the contract, not single cases: `getExecutorDataEventSchema`
  // makes the id of every text event optional, the encoder closes or switches a text
  // span on the listed transitions, and it turns the listed source shapes into
  // `UrlCited` or `DocumentCited`.
  const UNENDED_QUOTE = "Father Mapple climbs a perpendicular side ladder, like those used in " +
    "mounting a ship from a boat at sea";
  const withId = (id: string | undefined) => (id === undefined ? {} : { id });
  const quoteDelta = (id?: string): RuntimeEvent => ({
    type: "text-delta",
    ...withId(id),
    delta: UNENDED_QUOTE,
  });
  const tool = { toolCallId: "tool-2", toolName: "get_time" };

  /** The frames of the raw runtime path for one run. */
  // deno-lint-ignore require-await
  async function runRawPaths(run: RuntimeEvent[]): Promise<Frame[][]> {
    return [runMappedRuntimeEvents(run)];
  }

  /** The frames of the raw runtime path, the deployed handler and the hosted path for one run. */
  async function runAllPaths(run: RuntimeEvent[]): Promise<Frame[][]> {
    return [...await runRawPaths(run), await runAgUiHandler(run), await runHostedPath(run)];
  }

  /**
   * The quoted span is cited inside itself: one start, its marker and its source
   * before its end, under the message its text went to, and no frame for the span
   * after that end. The encoder's end frame can name another message than the span's
   * start, so the end is found by the span's content id.
   */
  function assertCitedInsideQuotedSpan(frames: Frame[], marker: string): void {
    const first = frames.findIndex((frame) => frame.event === "TextMessageContent");
    const { messageId, contentId } = frames[first]!.payload;
    const ofSpan = ({ event, payload }: Frame) =>
      event.startsWith("TextMessage") && payload.messageId === messageId &&
      payload.contentId === contentId;
    const start = frames.findIndex((frame) => frame.event === "TextMessageStart" && ofSpan(frame));
    const end = frames.findIndex((frame, index) =>
      index > first && frame.event === "TextMessageEnd" && frame.payload.contentId === contentId
    );
    assertEquals(start >= 0 && start < first && first < end, true, "the span starts and ends");

    const inside = frames.slice(start, end);
    const content = inside.filter((frame) => frame.event === "TextMessageContent");
    assertEquals(content.map((frame) => frame.payload.delta).join(""), UNENDED_QUOTE + marker);
    assertEquals(content.every(ofSpan), true, "the marker goes where the span's text went");
    const isPassage = (frame: Frame) =>
      frame.event === "DocumentCited" && frame.payload.page === 52;
    assertEquals(inside.filter(isPassage).length, 1, "the source is inside the span");
    assertEquals(
      inside.filter(isPassage).map((frame) => frame.payload.parentMessageId),
      [messageId],
      "the source names the span's message",
    );
    assertEquals(frames.filter(isPassage).length, 1, "the source is sent once");
    assertEquals(frames.slice(end + 1).filter(ofSpan), [], "nothing follows the closed span");
    assertEquals(
      frames.filter((frame) =>
        frame.event === "TextMessageContent" && /\[\d+\]/u.test(String(frame.payload.delta))
      ).length,
      1,
      "the marker is sent once",
    );
  }

  const TEXT_SHAPES: Array<[string, RuntimeEvent[]]> = [
    ["start, delta and end with an id", [
      { type: "text-start", id: "text-1" },
      quoteDelta("text-1"),
      { type: "text-end", id: "text-1" },
    ]],
    ["start, delta and end without an id", [
      { type: "text-start" },
      quoteDelta(),
      { type: "text-end" },
    ]],
    ["delta with an id, end without", [quoteDelta("text-1"), { type: "text-end" }]],
    ["delta without an id, end with one", [quoteDelta(), { type: "text-end", id: "text-1" }]],
    ["start with an id, delta and end without", [
      { type: "text-start", id: "text-1" },
      quoteDelta(),
      { type: "text-end" },
    ]],
    ["start without an id, delta and end with one", [
      { type: "text-start" },
      quoteDelta("text-1"),
      { type: "text-end", id: "text-1" },
    ]],
    ["delta and end with different ids", [quoteDelta("text-1"), { type: "text-end", id: "x" }]],
    ["a delta with an id and no end", [quoteDelta("text-1")]],
    ["a delta without an id and no end", [quoteDelta()]],
  ];

  for (const [shape, events] of TEXT_SHAPES) {
    for (const messageStart of [true, false]) {
      const name = `${shape}${messageStart ? "" : ", no message-start"}`;
      it(`cites a quoted span inside itself: ${name}`, async () => {
        const run = [
          ...SEARCH_EVENTS.slice(messageStart ? 0 : 1),
          ...events,
          { type: "message-finish" },
        ];
        for (const frames of await runRawPaths(run)) assertCitedInsideQuotedSpan(frames, "[1]");
      });
    }
  }

  const TEXT_CLOSING_TRANSITIONS: Array<[string, RuntimeEvent[]]> = [
    ["text-start of another block", [{ type: "text-start", id: "text-2" }]],
    ["text-delta of another block", [{ type: "text-delta", id: "text-2", delta: "Next." }]],
    ["text-delta naming another message", [
      { type: "text-delta", id: "text-1", messageId: "assistant-msg-2", delta: "Next." },
    ]],
    ["text-delta naming another message, without an id", [
      { type: "text-delta", messageId: "assistant-msg-2", delta: "Next." },
    ]],
    ["text-start naming another message", [
      { type: "text-start", id: "text-2", messageId: "assistant-msg-2" },
    ]],
    ["text-end naming another message", [
      { type: "text-end", id: "text-1", messageId: "assistant-msg-2" },
    ]],
    // `message-start` switches the encoder's message without closing the span; the
    // next text-delta closes it under the new message.
    ["message-start of another message", [
      { type: "message-start", messageId: "assistant-msg-2" },
    ]],
    ["reasoning-start", [{ type: "reasoning-start", id: "reasoning-1" }]],
    ["reasoning-delta", [{ type: "reasoning-delta", id: "reasoning-1", delta: "Hm." }]],
    ["tool-input-start", [{ type: "tool-input-start", ...tool }]],
    ["tool-input-delta", [{ type: "tool-input-delta", ...tool, inputTextDelta: "{" }]],
    ["tool-input-available", [{ type: "tool-input-available", ...tool, input: {} }]],
    ["tool-input-error", [{ type: "tool-input-error", ...tool, input: {}, errorText: "bad" }]],
    ["tool-output-available", [{ type: "tool-output-available", ...tool, output: {} }]],
    ["tool-output-error", [{ type: "tool-output-error", ...tool, errorText: "failed" }]],
    ["tool-output-denied", [{ type: "tool-output-denied", ...tool }]],
    ["step-start", [{ type: "step-start" }]],
    ["start-step", [{ type: "start-step" }]],
    ["step-end", [{ type: "step-end" }]],
    ["finish-step", [{ type: "finish-step" }]],
    ["error", [{ type: "error", error: "boom" }]],
    ["the end of the run", []],
  ];

  /**
   * The hosted stream writes one response message, so a message id on a text event of
   * the open block does not end it there, and it sends a block's sources after its
   * explicit `text-end`.
   */
  const RAW_PATH_ONLY_TRANSITIONS = new Set([
    "text-delta naming another message",
    "text-end naming another message",
  ]);

  for (const [transition, events] of TEXT_CLOSING_TRANSITIONS) {
    it(`cites an unended quoted span before it closes on ${transition}`, async () => {
      const run = [
        ...SEARCH_EVENTS,
        quoteDelta("text-1"),
        ...events,
        { type: "text-delta", id: "text-3", delta: "He then hauls it up after him." },
        { type: "text-end", id: "text-3" },
        { type: "message-finish" },
      ];
      const paths = RAW_PATH_ONLY_TRANSITIONS.has(transition)
        ? await runRawPaths(run)
        : await runAllPaths(run);
      for (const frames of paths) assertCitedInsideQuotedSpan(frames, "[1]");
    });
  }

  it("cites a quoted sentence once at its end across a preliminary tool output", async () => {
    const run = [
      ...SEARCH_EVENTS,
      { type: "text-start", id: "text-1" },
      {
        type: "text-delta",
        id: "text-1",
        delta: "He climbs a perpendicular side ladder, like those used",
      },
      { type: "tool-output-available", ...tool, output: { progress: 1 }, preliminary: true },
      { type: "text-delta", id: "text-1", delta: " in mounting a ship." },
      { type: "text-end", id: "text-1" },
      { type: "message-finish" },
    ];
    for (const frames of await runAllPaths(run)) {
      assertEquals(
        readAnswer(frames).text,
        "He climbs a perpendicular side ladder, like those used in mounting a ship.[1]",
      );
      assertEquals(readAnswer(frames).citations.length, 1);
    }
  });

  const url = "https://example.com/whaling";
  /** Source events, each with the id the encoder gives its frame, or null for no frame. */
  const SOURCE_SHAPES: Array<[string, RuntimeEvent, string | null]> = [
    ["source-url with a sourceId", { type: "source-url", sourceId: "web-1", url }, "web-1"],
    ["source-url without a sourceId", { type: "source-url", url }, url],
    ["source-document", {
      type: "source-document",
      sourceId: "doc-2",
      mediaType: "application/pdf",
      title: "Appendix",
    }, "doc-2"],
    ["data-source-url with a sourceId", {
      type: "data-source-url",
      data: { sourceId: "web-1", url },
    }, "web-1"],
    ["data-source-url without a sourceId", { type: "data-source-url", data: { url } }, url],
    ["data-source-url without a url", { type: "data-source-url", data: { sourceId: "x" } }, null],
    ["data-source-document with a sourceId", {
      type: "data-source-document",
      data: { sourceId: "doc-2", mediaType: "application/pdf", title: "Appendix" },
    }, "doc-2"],
    ["data-source-document without a sourceId", {
      type: "data-source-document",
      data: { mediaType: "application/pdf", title: "Appendix" },
    }, "application/pdf"],
    ["data-source-document without a media type", {
      type: "data-source-document",
      data: { sourceId: "doc-2", title: "Appendix" },
    }, null],
  ];
  const citedSourceIds = (frames: Frame[]) =>
    frames
      .filter((frame) => frame.event === "UrlCited" || frame.event === "DocumentCited")
      .map((frame) => frame.payload.page === 52 ? "<passage>" : frame.payload.sourceId);

  for (const [shape, source, sourceId] of SOURCE_SHAPES) {
    it(`numbers a quoted passage after an earlier source: ${shape}`, async () => {
      const run = [...SEARCH_EVENTS, source, quoteDelta("text-1"), { type: "message-finish" }];
      const marker = sourceId === null ? "[1]" : "[2]";
      const cited = sourceId === null ? ["<passage>"] : [sourceId, "<passage>"];
      for (const frames of await runRawPaths(run)) {
        assertCitedInsideQuotedSpan(frames, marker);
        assertEquals(citedSourceIds(frames), cited);
      }
      // The hosted stream leaves an unended block open at the end of the run.
      const hosted = await runHostedPath(run);
      assertEquals(readAnswer(hosted).text, UNENDED_QUOTE + marker);
      assertEquals(citedSourceIds(hosted), cited);
    });

    it(`sends a cited passage before a later source: ${shape}`, async () => {
      const run = [
        ...QUOTING_RUN.filter((event) => event.type !== "text-end"),
        source,
        { type: "text-end", id: "text-1" },
      ];
      for (const frames of await runAllPaths(run)) {
        assertEquals(readAnswer(frames).text, QUOTING_ANSWER);
        assertEquals(
          citedSourceIds(frames),
          sourceId === null ? ["<passage>"] : ["<passage>", sourceId],
        );
      }
    });
  }

  it("names the span's message on a passage a later source sends after a message switch", async () => {
    const run = [
      ...QUOTING_RUN.filter((event) =>
        event.type !== "text-end" && event.type !== "message-finish"
      ),
      { type: "message-start", messageId: "assistant-msg-2" },
      { type: "source-url", sourceId: "web-1", url },
      { type: "text-end", id: "text-1" },
      { type: "message-finish" },
    ];
    for (const frames of await runRawPaths(run)) {
      assertEquals(readAnswer(frames).text, QUOTING_ANSWER);
      assertEquals(
        frames.filter((frame) => frame.event === "DocumentCited" && frame.payload.page === 52)
          .map((frame) => frame.payload.parentMessageId),
        ["assistant-msg-1"],
      );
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
