import { renderToString } from "react-dom/server";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert";
import { describe, it } from "#veryfront/testing/bdd";
import type { ChatMessage, ChatToolPart } from "#veryfront/agent/react";
import { getWorkingStatus, WorkingStatus } from "./working-status.tsx";
import { ChatRoot } from "../composition/chat-root.tsx";
import { ChatMessageList } from "../composition/chat-message-list.tsx";

const question = {
  id: "u-1",
  role: "user",
  metadata: {},
  parts: [{ type: "text", text: "What lay does Bildad offer?" }],
} as ChatMessage;

function answer(parts: ChatMessage["parts"]): ChatMessage {
  return { id: "a-1", role: "assistant", metadata: {}, parts } as ChatMessage;
}

const searching: ChatToolPart = {
  type: "tool-search_knowledge",
  toolName: "search_knowledge",
  toolCallId: "call-1",
  state: "input-available",
  input: { query: "Bildad lay" },
};

describe("WorkingStatus", () => {
  it("says it is thinking, and has still working ready for later, with no count", () => {
    const html = renderToString(<WorkingStatus phase="waiting" />);
    assertStringIncludes(html, 'role="status"');
    assertStringIncludes(html, "Thinking...");
    assertStringIncludes(html, "Still working...");
    const text = html.replace(/<[^>]+>/g, "");
    assertEquals(text, "Thinking...Still working...");
  });

  it("only has still working ready while a step is on screen", () => {
    const html = renderToString(<WorkingStatus phase="quiet" />);
    assertEquals(html.includes("Thinking..."), false);
    assertStringIncludes(html, "Still working...");
  });
});

describe("getWorkingStatus", () => {
  it("follows a non-last streaming message and resumes after its text ends", () => {
    const streaming = answer([{ type: "text", text: "Hello", state: "streaming" }]);
    const later = { ...answer([searching]), id: "a-2" };
    assertEquals(getWorkingStatus([question, streaming, later], streaming.id), null);
    const finished = answer([{ type: "text", text: "Hello", state: "done" }]);
    assertEquals(getWorkingStatus([question, finished, later], finished.id)?.phase, "quiet");
  });

  it("keeps last-message behavior without a matching streaming assistant", () => {
    const turn = answer([searching]);
    const messages = [question, turn];
    for (const id of [undefined, null, "missing", question.id]) {
      assertEquals(getWorkingStatus(messages, id), getWorkingStatus(messages));
    }
  });

  it("waits before the agent shows anything", () => {
    assertEquals(getWorkingStatus([question])?.phase, "waiting");
    assertEquals(
      getWorkingStatus([question, answer([{ type: "step-start" } as ChatMessage["parts"][number]])])
        ?.phase,
      "waiting",
    );
  });

  it("keeps thinking through parts that show nothing", () => {
    // The built-in agent sends its runtime context before the model runs, and a
    // finished reasoning part can be empty: neither puts anything on screen.
    const runtimeContext = {
      type: "data-veryfront.runtime_context",
      data: {},
    } as unknown as ChatMessage["parts"][number];
    const emptyThought = {
      type: "reasoning",
      text: "",
      state: "done",
    } as ChatMessage["parts"][number];
    assertEquals(getWorkingStatus([question, answer([runtimeContext])])?.phase, "waiting");
    assertEquals(
      getWorkingStatus([question, answer([runtimeContext, emptyThought])])?.phase,
      "waiting",
    );
  });

  it("stays out of the way while words stream", () => {
    assertEquals(getWorkingStatus([question, answer([{ type: "text", text: "Bildad" }])]), null);
    assertEquals(
      getWorkingStatus([question, answer([{ type: "reasoning", text: "Looking" }])]),
      null,
    );
  });

  it("reads streaming from the words, not from which part came last", () => {
    const emptyThought = {
      type: "reasoning",
      text: "",
      state: "done",
    } as ChatMessage["parts"][number];
    assertEquals(getWorkingStatus([question, answer([searching, emptyThought])])?.phase, "quiet");
    const streamingText = {
      type: "text",
      text: "Bildad",
      state: "streaming",
    } as ChatMessage["parts"][number];
    const source = {
      type: "source-url",
      sourceId: "s-1",
      url: "https://example.com/moby-dick",
    } as ChatMessage["parts"][number];
    assertEquals(getWorkingStatus([question, answer([streamingText, source])]), null);
  });

  it("restarts its 15 seconds on any progress in the turn, not only the last part", () => {
    const other = { ...searching, toolCallId: "call-2" };
    const bothRunning = getWorkingStatus([question, answer([searching, other])]);
    const firstDone = getWorkingStatus([
      question,
      answer([{ ...searching, state: "output-available", output: [] }, other]),
    ]);
    assert(bothRunning && firstDone);
    assert(
      bothRunning.key !== firstDone.key,
      "an earlier call finishing restarts the quiet period",
    );

    const turn = answer([searching]);
    assertEquals(
      getWorkingStatus([question, turn])?.key,
      getWorkingStatus([question, turn])?.key,
      "re-reading the same turn keeps its quiet period",
    );
  });

  it("stays quiet while a call waits on the user's approval", () => {
    const waiting = { ...searching, state: "approval-requested" } as unknown as ChatToolPart;
    assertEquals(getWorkingStatus([question, answer([waiting])]), null);
  });

  it("restarts its 15 seconds whenever a step starts or changes", () => {
    const running = getWorkingStatus([question, answer([searching])]);
    const done = getWorkingStatus([
      question,
      answer([
        { ...searching, state: "output-available", output: [] },
      ]),
    ]);
    const next = getWorkingStatus([
      question,
      answer([searching, { ...searching, toolCallId: "call-2" }]),
    ]);
    assertEquals(running?.phase, "quiet");
    assertEquals(new Set([running?.key, done?.key, next?.key]).size, 3);
  });
});

describe("ChatMessageList working status", () => {
  it("uses the controlled session's streaming message id", () => {
    const streaming = answer([{ type: "text", text: "Hello", state: "streaming" }]);
    const messages = [question, streaming, { ...answer([searching]), id: "a-2" }];
    const html = renderToString(
      <ChatRoot messages={messages} isLoading streamingMessageId={streaming.id}>
        <ChatMessageList messages={messages} isLoading />
      </ChatRoot>,
    );
    assertEquals(html.includes("Still working..."), false);
  });

  it("shows at the foot of the transcript while the chat works, and not after", () => {
    const working = renderToString(<ChatMessageList messages={[question]} isLoading />);
    assertStringIncludes(working, "Thinking...");
    const done = renderToString(<ChatMessageList messages={[question]} isLoading={false} />);
    assertEquals(done.includes("Thinking..."), false);
    assertEquals(done.includes("Still working..."), false);
  });

  it("is the turn's one status row: the streaming message adds no Continuing row", () => {
    const html = renderToString(
      <ChatMessageList messages={[question, answer([searching])]} isLoading />,
    );
    assertStringIncludes(html, "Still working...");
    assertEquals(html.includes("Continuing..."), false);
  });
});
