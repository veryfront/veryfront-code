import "#veryfront/schemas/_test-setup.ts";
import { knowledgeDocumentSourceId } from "../../chat/knowledge-source-document.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { ChatUiMessageChunk } from "../../chat/types.ts";
import {
  type ChatUiMessageStreamFinish,
  type ChatUiMessageStreamFinishPart,
  createChatUiMessageStreamFromDataStream,
} from "./chat-ui-message-stream.ts";
import { getRuntimeObservation } from "#veryfront/runtime/runtime-observation-carrier.ts";
import {
  getToolResultSequence,
  isSyntheticToolResultRecovery,
} from "#veryfront/runtime/tool-result-sequence.ts";

const encoder = new TextEncoder();

function createSseStream(events: Array<Record<string, unknown>>): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      }
      controller.close();
    },
  });
}

async function collectChunks(
  stream: AsyncIterable<ChatUiMessageChunk>,
): Promise<ChatUiMessageChunk[]> {
  const chunks: ChatUiMessageChunk[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  return chunks;
}

describe("createChatUiMessageStreamFromDataStream", () => {
  it("deduplicates admitted starts by occurrence and keeps each input separate", async () => {
    const first = {
      type: "tool-input-start",
      toolCallId: "reused",
      toolName: "reader",
      privateToolCallOccurrenceId: crypto.randomUUID(),
    };
    const second = {
      ...first,
      toolName: "writer",
      privateToolCallOccurrenceId: crypto.randomUUID(),
    };
    const events = [
      first,
      { type: "tool-input-available", toolCallId: "reused", toolName: "reader", input: { n: 1 } },
      { type: "tool-output-available", toolCallId: "reused", output: "read" },
      second,
      { ...first, privateToolCallOccurrenceId: first.privateToolCallOccurrenceId.toUpperCase() },
      { type: "tool-input-available", toolCallId: "reused", toolName: "writer", input: {} },
    ];
    let finish: ChatUiMessageStreamFinish | undefined;
    const chunks = await collectChunks(
      createChatUiMessageStreamFromDataStream({ stream: createSseStream(events) }, {
        privateToolCallAdmissions: true,
        onFinish(value) {
          finish = value;
        },
      }),
    );
    assertEquals(chunks.filter((chunk) => chunk.type === "tool-input-start"), [
      { type: "tool-input-start", toolCallId: "reused", toolName: "reader" },
      { type: "tool-input-start", toolCallId: "reused", toolName: "writer" },
    ]);
    assertEquals(chunks.filter((chunk) => chunk.type === "tool-input-available").at(-1)?.input, {});
    assertEquals(finish?.responseMessage.parts, [{
      type: "dynamic-tool",
      toolCallId: "reused",
      toolName: "writer",
      input: {},
      state: "input-available",
    }]);

    const shared = await collectChunks(
      createChatUiMessageStreamFromDataStream({ stream: createSseStream(events) }),
    );
    assertEquals(shared.filter((chunk) => chunk.type === "tool-input-start").length, 1);
  });

  it("keeps a denied terminal tool result in the finished response", async () => {
    let finish: ChatUiMessageStreamFinish | undefined;
    const chunks = await collectChunks(
      createChatUiMessageStreamFromDataStream({
        stream: createSseStream([
          { type: "message-start", messageId: "denial-message" },
          {
            type: "tool-input-available",
            toolCallId: "denied",
            toolName: "reader",
            input: { query: "docs" },
          },
          { type: "tool-output-denied", toolCallId: "denied" },
          { type: "message-finish" },
        ]),
      }, {
        onFinish(value) {
          finish = value;
        },
      }),
    );
    assertEquals(chunks.some((chunk) => chunk.type === "tool-output-denied"), true);
    assertEquals(finish?.responseMessage.parts, [{
      type: "dynamic-tool",
      toolCallId: "denied",
      toolName: "reader",
      input: { query: "docs" },
      state: "output-denied",
    }]);
  });
  it("preserves trusted terminal positions while keeping preliminary output provisional", async () => {
    const sessionId = crypto.randomUUID();
    const chunks = await collectChunks(
      createChatUiMessageStreamFromDataStream({
        stream: createSseStream([
          { type: "message-start", messageId: "framework-message" },
          { type: "tool-input-start", toolCallId: "invalid", toolName: "reader" },
          {
            type: "tool-input-error",
            toolCallId: "invalid",
            errorText: "Invalid arguments",
            privateToolResultSequence: { sessionId, ordinal: 1 },
          },
          {
            type: "tool-output-available",
            toolCallId: "progress",
            output: { progress: 1 },
            preliminary: true,
          },
          {
            type: "tool-output-denied",
            toolCallId: "denied",
            privateToolResultSequence: { sessionId, ordinal: 2 },
          },
          { type: "message-finish" },
        ]),
      }, { privateToolResultSequences: true }),
    );
    const invalid = chunks.find((chunk) => chunk.type === "tool-input-error");
    const progress = chunks.find((chunk) => chunk.type === "tool-output-available");
    const denied = chunks.find((chunk) => chunk.type === "tool-output-denied");
    assertEquals(getToolResultSequence(invalid!), { sessionId, ordinal: 1 });
    assertEquals(progress && "preliminary" in progress ? progress.preliminary : undefined, true);
    assertEquals(getToolResultSequence(progress!), undefined);
    assertEquals(getToolResultSequence(denied!), { sessionId, ordinal: 2 });
    assertEquals(JSON.stringify(chunks).includes("privateToolResultSequence"), false);
  });

  it("strips and rebinds trusted runtime observations to exact public chunks", async () => {
    const stepId = "11111111-1111-4111-8111-111111111111";
    const messageSpanId = "22222222-2222-4222-8222-222222222222";
    const occurrenceId = "33333333-3333-4333-8333-333333333333";
    let finish: unknown;
    const chunks = await collectChunks(
      createChatUiMessageStreamFromDataStream(
        {
          stream: createSseStream([
            { type: "message-start", messageId: "framework-message" },
            {
              type: "data-veryfront.runtime_context",
              data: { runStartedAtUtc: "2026-01-01T00:00:00.000Z" },
              privateRuntimeObservation: {
                version: 1,
                kind: "execution_entry",
                occurrenceId,
              },
            },
            {
              type: "step-start",
              privateRuntimeObservation: { version: 1, kind: "step_started", stepId },
            },
            {
              type: "text-delta",
              id: "text-1",
              delta: "hello",
              privateRuntimeObservation: {
                version: 1,
                kind: "step_message",
                stepId,
                messageSpanId,
              },
            },
            {
              type: "step-end",
              privateRuntimeObservation: { version: 1, kind: "step_ended", stepId },
            },
            { type: "message-finish" },
          ]),
        },
        {
          generateMessageId: () => "assistant-message",
          privateRuntimeObservations: true,
          onFinish(value) {
            finish = value;
          },
        },
      ),
    );

    const observations = chunks.map((chunk) => getRuntimeObservation(chunk)).filter((value) =>
      value !== undefined
    );
    assertEquals(observations.find((observation) => observation.kind === "execution_entry"), {
      version: 1,
      kind: "execution_entry",
      occurrenceId,
    });
    assertEquals(observations.find((observation) => observation.kind === "step_started"), {
      version: 1,
      kind: "step_started",
      stepId,
    });
    assertEquals(observations.find((observation) => observation.kind === "step_message"), {
      version: 1,
      kind: "step_message",
      stepId,
      messageSpanId,
    });
    assertEquals(observations.find((observation) => observation.kind === "step_ended"), {
      version: 1,
      kind: "step_ended",
      stepId,
    });
    assertEquals(JSON.stringify({ chunks, finish }).includes("privateRuntimeObservation"), false);
    assertEquals(JSON.stringify({ chunks, finish }).includes(messageSpanId), false);
  });

  it("ignores private runtime observations unless the trusted carrier option is enabled", async () => {
    const stepId = "11111111-1111-4111-8111-111111111111";
    const chunks = await collectChunks(
      createChatUiMessageStreamFromDataStream(
        {
          stream: createSseStream([
            {
              type: "step-start",
              privateRuntimeObservation: { version: 1, kind: "step_started", stepId },
            },
            { type: "message-finish" },
          ]),
        },
        { generateMessageId: () => "assistant-message" },
      ),
    );

    assertEquals(chunks.every((chunk) => getRuntimeObservation(chunk) === undefined), true);
    assertEquals(JSON.stringify(chunks).includes("privateRuntimeObservation"), false);
    assertEquals(JSON.stringify(chunks).includes(stepId), false);
  });

  it("rejects malformed trusted runtime observations instead of dropping provenance", async () => {
    const stepId = "11111111-1111-4111-8111-111111111111";
    const messageSpanId = "22222222-2222-4222-8222-222222222222";
    const cases: Array<{ name: string; event: Record<string, unknown>; message: string }> = [
      {
        name: "invalid version",
        event: {
          type: "step-start",
          privateRuntimeObservation: { version: 2, kind: "step_started", stepId },
        },
        message: "Invalid private runtime observation",
      },
      {
        name: "invalid UUID",
        event: {
          type: "step-start",
          privateRuntimeObservation: {
            version: 1,
            kind: "step_started",
            stepId: "not-a-uuid",
          },
        },
        message: "Invalid private runtime observation",
      },
      {
        name: "unknown field",
        event: {
          type: "step-start",
          privateRuntimeObservation: {
            version: 1,
            kind: "step_started",
            stepId,
            extra: true,
          },
        },
        message: "Invalid private runtime observation",
      },
      {
        name: "incompatible attachment",
        event: {
          type: "step-start",
          privateRuntimeObservation: {
            version: 1,
            kind: "step_message",
            stepId,
            messageSpanId,
          },
        },
        message: "Private runtime observation is attached to an incompatible event",
      },
    ];

    for (const entry of cases) {
      await assertRejects(
        () =>
          collectChunks(
            createChatUiMessageStreamFromDataStream(
              { stream: createSseStream([entry.event, { type: "message-finish" }]) },
              {
                generateMessageId: () => `assistant-message-${entry.name}`,
                privateRuntimeObservations: true,
              },
            ),
          ),
        TypeError,
        entry.message,
      );
    }
  });

  it("accepts trusted observations on valid raw events that emit no UI chunk", async () => {
    const stepId = "11111111-1111-4111-8111-111111111111";
    const messageSpanId = "22222222-2222-4222-8222-222222222222";
    const chunks = await collectChunks(
      createChatUiMessageStreamFromDataStream(
        {
          stream: createSseStream([
            {
              type: "reasoning-delta",
              id: "reasoning-1",
              delta: "hidden reasoning",
              privateRuntimeObservation: {
                version: 1,
                kind: "step_message",
                stepId,
                messageSpanId,
              },
            },
            {
              type: "text-delta",
              id: "text-1",
              delta: "",
              privateRuntimeObservation: {
                version: 1,
                kind: "step_message",
                stepId,
                messageSpanId,
              },
            },
            { type: "message-finish" },
          ]),
        },
        {
          generateMessageId: () => "assistant-message",
          privateRuntimeObservations: true,
          sendReasoning: false,
        },
      ),
    );

    assertEquals(chunks[0], { type: "start", messageId: "assistant-message" });
    assertEquals(JSON.stringify(chunks).includes("privateRuntimeObservation"), false);
    assertEquals(JSON.stringify(chunks).includes(messageSpanId), false);
  });

  it("rejects an incompatible trusted observation before yielding that raw event's chunks", async () => {
    const stream = createChatUiMessageStreamFromDataStream(
      {
        stream: createSseStream([
          {
            type: "step-start",
            privateRuntimeObservation: {
              version: 1,
              kind: "step_message",
              stepId: "11111111-1111-4111-8111-111111111111",
              messageSpanId: "22222222-2222-4222-8222-222222222222",
            },
          },
          { type: "message-finish" },
        ]),
      },
      {
        generateMessageId: () => "assistant-message",
        privateRuntimeObservations: true,
      },
    );
    const iterator = stream[Symbol.asyncIterator]();

    assertEquals(await iterator.next(), {
      done: false,
      value: { type: "start", messageId: "assistant-message" },
    });
    await assertRejects(
      () => iterator.next(),
      TypeError,
      "Private runtime observation is attached to an incompatible event",
    );
  });

  it("maps data stream events into UI chunks and finalizes a response message", async () => {
    let finish: ChatUiMessageStreamFinish<{ modelId: string }> | undefined;
    const stream = createSseStream([
      { type: "message-start", messageId: "framework-message" },
      { type: "step-start" },
      { type: "text-start", id: "text-1" },
      { type: "text-delta", id: "text-1", delta: "Hello from framework" },
      { type: "tool-input-start", toolCallId: "tool-1", toolName: "search_files" },
      { type: "tool-input-delta", toolCallId: "tool-1", inputTextDelta: '{"query":"' },
      {
        type: "tool-input-available",
        toolCallId: "tool-1",
        toolName: "search_files",
        input: { query: "chat runtime" },
      },
      { type: "tool-output-available", toolCallId: "tool-1", output: { matches: 2 } },
      { type: "step-end" },
      { type: "text-end", id: "text-1" },
      { type: "message-finish" },
    ]);

    const chunks = await collectChunks(
      createChatUiMessageStreamFromDataStream(
        { stream },
        {
          generateMessageId: () => "assistant-message",
          messageMetadata: () => ({ modelId: "anthropic/claude" }),
          onFinish: (value) => {
            finish = value;
          },
        },
      ),
    );

    assertEquals(chunks, [
      { type: "start", messageId: "assistant-message" },
      { type: "start-step" },
      { type: "text-start", id: "assistant-message", contentId: "text-1" },
      {
        type: "text-delta",
        id: "assistant-message",
        contentId: "text-1",
        delta: "Hello from framework",
      },
      { type: "tool-input-start", toolCallId: "tool-1", toolName: "search_files" },
      { type: "tool-input-delta", toolCallId: "tool-1", inputTextDelta: '{"query":"' },
      {
        type: "tool-input-available",
        toolCallId: "tool-1",
        toolName: "search_files",
        input: { query: "chat runtime" },
      },
      { type: "tool-output-available", toolCallId: "tool-1", output: { matches: 2 } },
      { type: "finish-step" },
      { type: "text-end", id: "assistant-message", contentId: "text-1" },
      { type: "finish", finishReason: "stop", messageMetadata: { modelId: "anthropic/claude" } },
    ]);

    assertEquals(finish, {
      messages: [
        {
          id: "assistant-message",
          role: "assistant",
          parts: [
            { type: "text", text: "Hello from framework" },
            {
              type: "dynamic-tool",
              toolName: "search_files",
              toolCallId: "tool-1",
              input: { query: "chat runtime" },
              state: "output-available",
              output: { matches: 2 },
            },
          ],
          metadata: { modelId: "anthropic/claude" },
        },
      ],
      isContinuation: false,
      responseMessage: {
        id: "assistant-message",
        role: "assistant",
        parts: [
          { type: "text", text: "Hello from framework" },
          {
            type: "dynamic-tool",
            toolName: "search_files",
            toolCallId: "tool-1",
            input: { query: "chat runtime" },
            state: "output-available",
            output: { matches: 2 },
          },
        ],
        metadata: { modelId: "anthropic/claude" },
      },
      isAborted: false,
      finishReason: "stop",
    });
  });

  it("persists one exact source document for repeated successful knowledge reads", async () => {
    const path = "knowledge/knowledge-ingest-exact.md";
    const output = { path, type: "file", content: "# Exact source" };
    let finish: ChatUiMessageStreamFinish | undefined;
    const stream = createSseStream([
      { type: "message-start", messageId: "framework-message" },
      {
        type: "tool-input-available",
        toolCallId: "tool-1",
        toolName: "get_file",
        input: { path },
      },
      { type: "tool-output-available", toolCallId: "tool-1", output },
      {
        type: "tool-input-available",
        toolCallId: "tool-2",
        toolName: "get_file",
        input: { path },
      },
      { type: "tool-output-available", toolCallId: "tool-2", output },
      { type: "message-finish" },
    ]);

    const chunks = await collectChunks(
      createChatUiMessageStreamFromDataStream(
        { stream },
        {
          generateMessageId: () => "assistant-message",
          onFinish: (value) => {
            finish = value;
          },
        },
      ),
    );
    const expectedSource = {
      type: "source-document" as const,
      sourceId: knowledgeDocumentSourceId(path),
      mediaType: "text/markdown",
      title: "Exact source",
    };

    assertEquals(
      chunks.filter((chunk) => chunk.type === "source-document"),
      [expectedSource],
    );
    assertEquals(
      finish?.responseMessage.parts.filter((part) => part.type === "source-document"),
      [expectedSource],
    );
  });

  it("cites the search passage an answer quotes and persists it with the message", async () => {
    const bookPath = "knowledge/source-01JF8Q2M7Z4K9X3V5N6B8C0D1E.md";
    const uploadId = "01JF8Q2M7Z4K9X3V5N6B8C0D1E";
    // Recorded veryfront__search_knowledge result for "How does Father Mapple get up into his pulpit?"
    const searchResult = {
      data: [{
        path: bookPath,
        matched_fields: ["content"],
        frontmatter: [
          { key: "title", value: "Moby-Dick" },
          { key: "source_upload_id", value: uploadId },
        ],
        passages: [{
          text: "he floor, seriously contract the already small area of the chapel, the " +
            "architect, it seemed, had acted upon the hint of Father Mapple, and finished the " +
            "pulpit without a stairs, substituting a perpendicular side ladder, like those used " +
            "in mounting a ship from a boat at sea. The wife of a whaling capt",
          page: 52,
        }],
      }],
    };
    let finish: ChatUiMessageStreamFinish | undefined;
    const stream = createSseStream([
      { type: "message-start", messageId: "framework-message" },
      {
        type: "tool-input-available",
        toolCallId: "search-1",
        toolName: "veryfront__search_knowledge",
        input: { query: "Father Mapple pulpit ladder" },
      },
      { type: "tool-output-available", toolCallId: "search-1", output: searchResult },
      { type: "text-start", id: "text-1" },
      {
        type: "text-delta",
        id: "text-1",
        delta: "Father Mapple climbs a perpendicular side ladder, like those used in ",
      },
      {
        type: "text-delta",
        id: "text-1",
        delta: "mounting a ship from a boat at sea. He then hauls it up after him.",
      },
      { type: "text-end", id: "text-1" },
      { type: "message-finish" },
    ]);

    const chunks = await collectChunks(
      createChatUiMessageStreamFromDataStream(
        { stream },
        {
          generateMessageId: () => "assistant-message",
          onFinish: (value) => {
            finish = value;
          },
        },
      ),
    );

    const sources = chunks.filter((chunk) => chunk.type === "source-document");
    assertEquals(sources.length, 1);
    const [source] = sources;
    assertEquals(source && { ...source, sourceId: "<opaque>" }, {
      type: "source-document",
      sourceId: "<opaque>",
      mediaType: "text/markdown",
      title: "Moby-Dick",
      page: 52,
      passage: "…floor, seriously contract the already small area of the chapel, the " +
        "architect, it seemed, had acted upon the hint of Father Mapple, and finished the " +
        "pulpit without a stairs, substituting a perpendicular side ladder, like those used " +
        "in mounting a ship from a boat at sea…",
    });
    const answer = "Father Mapple climbs a perpendicular side ladder, like those used in " +
      "mounting a ship from a boat at sea.[1] He then hauls it up after him.";
    assertEquals(
      chunks.map((chunk) => chunk.type === "text-delta" ? chunk.delta : "").join(""),
      answer,
    );
    assertEquals(
      finish?.responseMessage.parts.filter((part) =>
        part.type === "text" || part.type === "source-document"
      ),
      [{ type: "text", text: answer }, source!],
    );
    const citationParts = JSON.stringify([
      ...sources,
      ...(finish?.responseMessage.parts.filter((part) => part.type === "source-document") ?? []),
    ]);
    assertEquals(citationParts.includes("knowledge/"), false);
    assertEquals(citationParts.includes(uploadId), false);
  });

  it("finalizes passage citations when the stream finishes without text-end", async () => {
    const searchResult = {
      data: [{
        path: "knowledge/moby-dick.md",
        frontmatter: [{ key: "title", value: "Moby-Dick" }],
        passages: [{
          text: "and finished the pulpit without a stairs, substituting a perpendicular side " +
            "ladder, like those used in mounting a ship from a boat at sea.",
        }],
      }],
    };
    const quoted = "He used a perpendicular side ladder, like those used in mounting a ship.";
    const runWithoutTextEnd = async (deltas: string[]) => {
      let finish: ChatUiMessageStreamFinish | undefined;
      const stream = createSseStream([
        { type: "message-start", messageId: "framework-message" },
        {
          type: "tool-input-available",
          toolCallId: "search-1",
          toolName: "veryfront__search_knowledge",
          input: { query: "pulpit ladder" },
        },
        { type: "tool-output-available", toolCallId: "search-1", output: searchResult },
        { type: "text-start", id: "text-1" },
        ...deltas.map((delta) => ({ type: "text-delta", id: "text-1", delta })),
        { type: "message-finish" },
      ]);
      const chunks = await collectChunks(
        createChatUiMessageStreamFromDataStream(
          { stream },
          {
            generateMessageId: () => "assistant-message",
            onFinish: (value) => {
              finish = value;
            },
          },
        ),
      );
      return {
        text: chunks.map((chunk) => chunk.type === "text-delta" ? chunk.delta : "").join(""),
        titles: chunks.filter((chunk) => chunk.type === "source-document").map((chunk) =>
          chunk.title
        ),
        persisted: finish?.responseMessage.parts.filter((part) => part.type === "source-document")
          .length,
        lastChunk: chunks.at(-1)?.type,
      };
    };

    assertEquals(await runWithoutTextEnd([quoted, " Next."]), {
      text: quoted + "[1] Next.",
      titles: ["Moby-Dick"],
      persisted: 1,
      lastChunk: "finish",
    });
    assertEquals(await runWithoutTextEnd([quoted]), {
      text: quoted + "[1]",
      titles: ["Moby-Dick"],
      persisted: 1,
      lastChunk: "finish",
    });
  });

  it("numbers a quoted passage after a document the answer already lists", async () => {
    const searchResult = {
      data: [{
        path: "knowledge/moby-dick.md",
        frontmatter: [{ key: "title", value: "Moby-Dick" }],
        passages: [{
          text: "and finished the pulpit without a stairs, substituting a perpendicular side " +
            "ladder, like those used in mounting a ship from a boat at sea.",
        }],
      }],
    };
    const stream = createSseStream([
      { type: "message-start", messageId: "framework-message" },
      {
        type: "tool-input-available",
        toolCallId: "tool-1",
        toolName: "get_file",
        input: { path: "knowledge/limits.md" },
      },
      {
        type: "tool-output-available",
        toolCallId: "tool-1",
        output: { path: "knowledge/limits.md", type: "file", content: "# Limits" },
      },
      {
        type: "tool-input-available",
        toolCallId: "search-1",
        toolName: "veryfront__search_knowledge",
        input: { query: "pulpit ladder" },
      },
      { type: "tool-output-available", toolCallId: "search-1", output: searchResult },
      { type: "text-start", id: "text-1" },
      {
        type: "text-delta",
        id: "text-1",
        delta: "He used a perpendicular side ladder, like those used in mounting a ship.",
      },
      { type: "text-end", id: "text-1" },
      { type: "message-finish" },
    ]);

    const chunks = await collectChunks(
      createChatUiMessageStreamFromDataStream(
        { stream },
        { generateMessageId: () => "assistant-message" },
      ),
    );

    assertEquals(
      chunks.filter((chunk) => chunk.type === "source-document").map((chunk) => chunk.title),
      ["Limits", "Moby-Dick"],
    );
    assertEquals(
      chunks.map((chunk) => chunk.type === "text-delta" ? chunk.delta : "").join(""),
      "He used a perpendicular side ladder, like those used in mounting a ship.[2]",
    );
  });

  it("marks quoted text without text-end before the reasoning or tool call that follows it", async () => {
    const searchResult = {
      data: [{
        path: "knowledge/moby-dick.md",
        frontmatter: [{ key: "title", value: "Moby-Dick" }],
        passages: [{
          text: "and finished the pulpit without a stairs, substituting a perpendicular side " +
            "ladder, like those used in mounting a ship from a boat at sea.",
        }],
      }],
    };
    const quoted = "He used a perpendicular side ladder, like those used in mounting a ship";
    const runFollowedBy = async (next: Array<Record<string, unknown>>) => {
      const stream = createSseStream([
        { type: "message-start", messageId: "framework-message" },
        {
          type: "tool-input-available",
          toolCallId: "search-1",
          toolName: "veryfront__search_knowledge",
          input: { query: "pulpit ladder" },
        },
        { type: "tool-output-available", toolCallId: "search-1", output: searchResult },
        { type: "text-start", id: "text-1" },
        { type: "text-delta", id: "text-1", delta: quoted },
        ...next,
        { type: "message-finish" },
      ]);
      const chunks = await collectChunks(
        createChatUiMessageStreamFromDataStream(
          { stream },
          { generateMessageId: () => "assistant-message" },
        ),
      );
      return chunks.flatMap((chunk) => {
        if (chunk.type === "text-delta") return [chunk.delta];
        if (chunk.type === "reasoning-start") return [chunk.type];
        if (chunk.type === "tool-input-available" && chunk.toolCallId === "tool-2") {
          return [chunk.type];
        }
        return [];
      });
    };

    assertEquals(
      await runFollowedBy([
        { type: "reasoning-start", id: "reasoning-1" },
        { type: "reasoning-delta", id: "reasoning-1", delta: "Checking more." },
        { type: "reasoning-end", id: "reasoning-1" },
      ]),
      [quoted, "[1]", "reasoning-start"],
    );
    assertEquals(
      await runFollowedBy([{
        type: "tool-input-available",
        toolCallId: "tool-2",
        toolName: "get_file",
        input: { path: "knowledge/other.md" },
      }]),
      [quoted, "[1]", "tool-input-available"],
    );
  });

  it("numbers a quoted passage after a data-source event the stream already sent", async () => {
    const searchResult = {
      data: [{
        path: "knowledge/moby-dick.md",
        frontmatter: [{ key: "title", value: "Moby-Dick" }],
        passages: [{
          text: "and finished the pulpit without a stairs, substituting a perpendicular side " +
            "ladder, like those used in mounting a ship from a boat at sea.",
        }],
      }],
    };
    const runAfterSource = async (source: Record<string, unknown>) => {
      const stream = createSseStream([
        { type: "message-start", messageId: "framework-message" },
        source,
        {
          type: "tool-input-available",
          toolCallId: "search-1",
          toolName: "veryfront__search_knowledge",
          input: { query: "pulpit ladder" },
        },
        { type: "tool-output-available", toolCallId: "search-1", output: searchResult },
        { type: "text-start", id: "text-1" },
        {
          type: "text-delta",
          id: "text-1",
          delta: "He used a perpendicular side ladder, like those used in mounting a ship.",
        },
        { type: "text-end", id: "text-1" },
        { type: "message-finish" },
      ]);
      const chunks = await collectChunks(
        createChatUiMessageStreamFromDataStream(
          { stream },
          { generateMessageId: () => "assistant-message" },
        ),
      );
      return {
        text: chunks.map((chunk) => chunk.type === "text-delta" ? chunk.delta : "").join(""),
        // The sources the message lists, in order; a passage source is named by its page.
        sources: chunks.flatMap((chunk) => {
          if (chunk.type === "source-url") return [chunk.sourceId];
          if (chunk.type === "source-document") {
            return [chunk.sourceId.startsWith("kp_") ? "<passage>" : chunk.sourceId];
          }
          return chunk.type.startsWith("data-source-") ? [chunk.type] : [];
        }),
      };
    };
    const answer = "He used a perpendicular side ladder, like those used in mounting a ship.[2]";

    const url = "https://example.com/first";
    for (
      const [source, sourceId] of [
        [{ type: "data-source-url", data: { sourceId: "web-1", url } }, "web-1"],
        [{ type: "data-source-url", data: { url } }, url],
        [{
          type: "data-source-document",
          data: { sourceId: "doc-1", mediaType: "text/markdown", title: "First document" },
        }, "doc-1"],
        [
          { type: "data-source-document", data: { mediaType: "text/markdown", title: "Doc" } },
          "text/markdown",
        ],
      ] as const
    ) {
      // The message lists the data source as a source part, so `[2]` names the passage.
      assertEquals(
        await runAfterSource(source),
        { text: answer, sources: [sourceId, "<passage>"] },
        source.type,
      );
    }
    // A data event without the field its source needs is no source the client lists.
    assertEquals(
      await runAfterSource({ type: "data-source-url", data: { sourceId: "web-1" } }),
      { text: answer.replace("[2]", "[1]"), sources: ["data-source-url", "<passage>"] },
    );
  });

  it("replaces a derived source with richer upstream metadata", async () => {
    const path = "knowledge/product/limits.md";
    const fallbackSource = {
      type: "source-document" as const,
      sourceId: knowledgeDocumentSourceId(path),
      mediaType: "text/markdown",
      title: "Limits",
    };
    const upstreamSource = {
      type: "source-document" as const,
      sourceId: knowledgeDocumentSourceId(path),
      mediaType: "text/x-markdown",
      title: "Curated product limits",
      filename: "limits.md",
    };
    let finish: ChatUiMessageStreamFinish | undefined;
    const stream = createSseStream([
      { type: "message-start", messageId: "framework-message" },
      {
        type: "tool-input-available",
        toolCallId: "tool-1",
        toolName: "get_file",
        input: { path },
      },
      {
        type: "tool-output-available",
        toolCallId: "tool-1",
        output: { path, type: "file", content: "# Limits" },
      },
      { type: "text-start", id: "text-1" },
      { type: "text-delta", id: "text-1", delta: "The annual limit is 300 KEUR." },
      { type: "text-end", id: "text-1" },
      {
        type: "data",
        data: {
          name: "source-document",
          value: upstreamSource,
        },
      },
      { type: "message-finish" },
    ]);

    const chunks = await collectChunks(
      createChatUiMessageStreamFromDataStream(
        { stream },
        {
          generateMessageId: () => "assistant-message",
          onFinish: (value) => {
            finish = value;
          },
        },
      ),
    );

    assertEquals(
      chunks.filter((chunk) => chunk.type === "source-document"),
      [fallbackSource, upstreamSource],
    );
    assertEquals(
      finish?.responseMessage.parts.filter((part) => part.type === "source-document"),
      [upstreamSource],
    );
  });

  it("persists ordered source urls once by source id in the final response message", async () => {
    let finish: ChatUiMessageStreamFinish | undefined;
    const stream = createSseStream([
      { type: "message-start", messageId: "framework-message" },
      { type: "text-start", id: "text-1" },
      { type: "text-delta", id: "text-1", delta: "Before source" },
      {
        type: "data",
        data: {
          name: "source-url",
          value: {
            type: "source-url",
            sourceId: "web-1",
            url: "https://example.com/first",
            title: "First reference",
          },
        },
      },
      {
        type: "data",
        data: {
          name: "source-url",
          value: {
            type: "source-url",
            sourceId: "web-1",
            url: "https://example.com/duplicate",
            title: "Duplicate reference",
          },
        },
      },
      { type: "text-start", id: "text-2" },
      { type: "text-delta", id: "text-2", delta: "After source" },
      {
        type: "data",
        data: {
          name: "source-url",
          value: {
            type: "source-url",
            sourceId: "web-2",
            url: "https://example.com/second",
            title: "Second reference",
          },
        },
      },
      { type: "message-finish" },
    ]);

    const chunks = await collectChunks(
      createChatUiMessageStreamFromDataStream(
        { stream },
        {
          generateMessageId: () => "assistant-message",
          onFinish: (value) => {
            finish = value;
          },
        },
      ),
    );
    const firstSource = {
      type: "source-url" as const,
      sourceId: "web-1",
      url: "https://example.com/first",
      title: "First reference",
    };
    const secondSource = {
      type: "source-url" as const,
      sourceId: "web-2",
      url: "https://example.com/second",
      title: "Second reference",
    };

    assertEquals(
      chunks.filter((chunk) => chunk.type === "source-url"),
      [firstSource, secondSource],
    );
    assertEquals(finish?.responseMessage.parts, [
      { type: "text", text: "Before source" },
      firstSource,
      { type: "text", text: "After source" },
      secondSource,
    ]);
  });

  it("preserves providerExecuted from data stream tool events into final dynamic tool parts", async () => {
    let finish: ChatUiMessageStreamFinish | undefined;
    const chunks = await collectChunks(
      createChatUiMessageStreamFromDataStream(
        {
          stream: createSseStream([
            { type: "message-start", messageId: "framework-message" },
            {
              type: "tool-input-start",
              toolCallId: "tool-provider-fetch",
              toolName: "web_fetch",
              providerExecuted: true,
            },
            {
              type: "tool-input-available",
              toolCallId: "tool-provider-fetch",
              toolName: "web_fetch",
              input: { url: "https://example.com/docs" },
              providerExecuted: true,
            },
            { type: "message-finish" },
          ]),
        },
        {
          generateMessageId: () => "assistant-message",
          onFinish: (value) => {
            finish = value;
          },
        },
      ),
    );

    assertEquals(chunks, [
      { type: "start", messageId: "assistant-message" },
      { type: "start-step" },
      {
        type: "tool-input-start",
        toolCallId: "tool-provider-fetch",
        toolName: "web_fetch",
        providerExecuted: true,
      },
      {
        type: "tool-input-available",
        toolCallId: "tool-provider-fetch",
        toolName: "web_fetch",
        input: { url: "https://example.com/docs" },
        providerExecuted: true,
      },
      { type: "finish", finishReason: "stop" },
    ]);
    assertEquals(finish?.responseMessage.parts, [
      {
        type: "dynamic-tool",
        toolName: "web_fetch",
        toolCallId: "tool-provider-fetch",
        input: { url: "https://example.com/docs" },
        providerExecuted: true,
        state: "input-available",
      },
    ]);
  });

  it("carries runtime finish usage into final message metadata", async () => {
    let finish:
      | ChatUiMessageStreamFinish<{
        modelId: string;
        usage: {
          inputTokens: number;
          outputTokens: number;
          cachedInputTokens?: number;
          cacheCreationInputTokens?: number;
          cacheCreation1hInputTokens?: number;
          cacheReadInputTokens?: number;
          reasoningTokens?: number;
        };
        costCredits?: number;
      }>
      | undefined;
    let observedFinishPart: ChatUiMessageStreamFinishPart | undefined;

    const chunks = await collectChunks(
      createChatUiMessageStreamFromDataStream(
        {
          stream: createSseStream([
            { type: "message-start", messageId: "framework-message" },
            { type: "text-start", id: "text-1" },
            { type: "text-delta", id: "text-1", delta: "Hello" },
            { type: "text-end", id: "text-1" },
            {
              type: "message-finish",
              finishReason: "stop",
              totalUsage: {
                inputTokens: 123,
                outputTokens: 45,
                totalTokens: 170,
                inputTokenDetails: {
                  cacheReadTokens: 20,
                  cacheWriteTokens: 7,
                },
                cacheCreation1hInputTokens: 3,
                outputTokenDetails: {
                  reasoningTokens: 2,
                },
                costCredits: 0.098,
              },
            },
          ]),
        },
        {
          generateMessageId: () => "assistant-message",
          messageMetadata: ({ part }) => {
            observedFinishPart = part;
            return {
              modelId: "veryfront-cloud/moonshotai/kimi-k2.6",
              usage: {
                inputTokens: part.totalUsage.inputTokens,
                outputTokens: part.totalUsage.outputTokens,
                cachedInputTokens: part.totalUsage.inputTokenDetails.cacheReadTokens,
                cacheCreationInputTokens: part.totalUsage.inputTokenDetails.cacheWriteTokens,
                cacheCreation1hInputTokens: part.totalUsage.cacheCreation1hInputTokens,
                cacheReadInputTokens: part.totalUsage.inputTokenDetails.cacheReadTokens,
                reasoningTokens: part.totalUsage.outputTokenDetails.reasoningTokens,
              },
              costCredits: part.totalUsage.costCredits,
            };
          },
          onFinish: (value) => {
            finish = value;
          },
        },
      ),
    );

    const expectedMetadata = {
      modelId: "veryfront-cloud/moonshotai/kimi-k2.6",
      usage: {
        inputTokens: 123,
        outputTokens: 45,
        cachedInputTokens: 20,
        cacheCreationInputTokens: 7,
        cacheCreation1hInputTokens: 3,
        cacheReadInputTokens: 20,
        reasoningTokens: 2,
      },
      costCredits: 0.098,
    };

    assertEquals(observedFinishPart?.totalUsage, {
      inputTokens: 123,
      outputTokens: 45,
      totalTokens: 170,
      inputTokenDetails: {
        cacheReadTokens: 20,
        cacheWriteTokens: 7,
      },
      cacheCreation1hInputTokens: 3,
      outputTokenDetails: {
        reasoningTokens: 2,
      },
      costCredits: 0.098,
    });
    assertEquals(chunks.at(-1), {
      type: "finish",
      finishReason: "stop",
      messageMetadata: expectedMetadata,
    });
    assertEquals(finish?.responseMessage.metadata, expectedMetadata);
  });

  it("surfaces orphaned tool input deltas as tool input errors", async () => {
    const orphaned: Array<{ toolCallId: string; inputText: string }> = [];
    const chunks = await collectChunks(
      createChatUiMessageStreamFromDataStream(
        {
          stream: createSseStream([
            { type: "message-start", messageId: "framework-message" },
            { type: "step-start" },
            { type: "tool-input-delta", toolCallId: "tool-orphan", inputTextDelta: '{"path":"' },
            {
              type: "tool-input-delta",
              toolCallId: "tool-orphan",
              inputTextDelta: 'docs/research.md"',
            },
            { type: "message-finish" },
          ]),
        },
        {
          generateMessageId: () => "assistant-message",
          onOrphanedToolInput: (value) => orphaned.push(value),
        },
      ),
    );

    assertEquals(orphaned, [
      { toolCallId: "tool-orphan", inputText: '{"path":"docs/research.md"' },
    ]);
    assertEquals(chunks, [
      { type: "start", messageId: "assistant-message" },
      { type: "start-step" },
      {
        type: "tool-input-error",
        toolCallId: "tool-orphan",
        toolName: "unknown",
        input: { __rawInputText: '{"path":"docs/research.md"' },
        errorText:
          'Tool input started streaming before the tool lifecycle was established and never materialized into an executable tool call. Buffered args: {"path":"docs/research.md"',
      },
      { type: "finish", finishReason: "stop" },
    ]);
    assertEquals(isSyntheticToolResultRecovery(chunks[2]!), true);
  });

  it("streams provisional tool activity without treating it as an answer", async () => {
    let finish: ChatUiMessageStreamFinish | undefined;
    const activity = [true, false].map((active) => ({
      type: "data-veryfront.tool_input_activity" as const,
      data: { active },
    }));
    const chunks = await collectChunks(
      createChatUiMessageStreamFromDataStream(
        {
          stream: createSseStream([
            { type: "message-start", messageId: "framework-message" },
            ...activity,
            { type: "message-finish" },
          ]),
        },
        {
          generateMessageId: () => "assistant-message",
          onFinish: (value) => {
            finish = value;
          },
        },
      ),
    );
    assertEquals(chunks.slice(1, -1), activity);
    assertEquals(finish?.responseMessage.parts, []);
  });

  it("includes data parts in the final response message", async () => {
    let finish: ChatUiMessageStreamFinish | undefined;
    const lifecycle = {
      action: "created",
      inputRequest: { id: "input-request-1", toolCallId: "tool-1" },
    };

    const chunks = await collectChunks(
      createChatUiMessageStreamFromDataStream(
        {
          stream: createSseStream([
            { type: "message-start", messageId: "framework-message" },
            { type: "data", data: { name: "veryfront.input_request.lifecycle", value: lifecycle } },
            { type: "message-finish" },
          ]),
        },
        {
          generateMessageId: () => "assistant-message",
          onFinish: (value) => {
            finish = value;
          },
        },
      ),
    );

    assertEquals(chunks, [
      { type: "start", messageId: "assistant-message" },
      { type: "data-veryfront.input_request.lifecycle", data: lifecycle },
      { type: "finish", finishReason: "stop" },
    ]);
    assertEquals(finish?.responseMessage.parts, [
      { type: "data-veryfront.input_request.lifecycle", data: lifecycle },
    ]);
  });
  it("carries declared tool display labels to the chunk and the finished message", async () => {
    let finish: ChatUiMessageStreamFinish | undefined;
    const chunks = await collectChunks(
      createChatUiMessageStreamFromDataStream({
        stream: createSseStream([
          { type: "message-start", messageId: "display-message" },
          {
            type: "tool-input-start",
            toolCallId: "search-1",
            toolName: "search",
            display: { running: "Searching the book", done: "Searched the book" },
          },
          {
            type: "tool-input-available",
            toolCallId: "search-1",
            toolName: "search",
            input: { query: "pulpit" },
          },
          { type: "tool-output-available", toolCallId: "search-1", output: { hits: 2 } },
          { type: "message-finish" },
        ]),
      }, {
        onFinish(value) {
          finish = value;
        },
      }),
    );

    const start = chunks.find((chunk) => chunk.type === "tool-input-start");
    assertEquals(start && "display" in start ? start.display : undefined, {
      running: "Searching the book",
      done: "Searched the book",
    });
    assertEquals(finish?.responseMessage.parts, [{
      type: "dynamic-tool",
      toolCallId: "search-1",
      toolName: "search",
      input: { query: "pulpit" },
      display: { running: "Searching the book", done: "Searched the book" },
      state: "output-available",
      output: { hits: 2 },
    }]);
  });
});
