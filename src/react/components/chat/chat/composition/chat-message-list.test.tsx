import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { JSDOM } from "npm:jsdom@28.0.0";
import { unmountReactRoot } from "#veryfront/react/react-root.test-helpers.ts";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { installComponentDom } from "#veryfront/testing/dom-globals.ts";
import type { ChatMessage } from "#veryfront/agent/react";
import { ChatMessageList } from "./chat-message-list.tsx";

const message: ChatMessage = {
  id: "message-1",
  role: "user",
  parts: [{ type: "text", text: "Compose the transcript." }],
  metadata: {},
};

const toolMessage: ChatMessage = {
  id: "message-2",
  role: "assistant",
  parts: [{
    type: "dynamic-tool",
    toolCallId: "tool-search-docs",
    toolName: "search_docs",
    state: "output-available",
    input: { query: "composition" },
    output: { result: "Found" },
  }],
  metadata: {},
};

const sourceMessage: ChatMessage = {
  id: "message-3",
  role: "assistant",
  parts: [
    { type: "text", text: "See the source." },
    {
      type: "tool-result",
      toolCallId: "tool-search-docs",
      // deno-lint-ignore no-explicit-any
      result: { documents: [{ title: "Composition guide", url: "/guide" }] } as any,
      // deno-lint-ignore no-explicit-any
    } as any,
  ],
  metadata: {},
};

describe("ChatMessageList", () => {
  it("leaves Studio's gutters around the transcript, so the last message never sits against the input", () => {
    const html = renderToString(<ChatMessageList messages={[]} />);
    // Studio: 48px over the first message on desktop, 64px under the last.
    assertStringIncludes(html, "pt-6 pb-12 md:pt-12 md:pb-16");
  });

  it("exposes the inner transcript column as a compound part", () => {
    assert(typeof ChatMessageList.Content === "function");

    const html = renderToString(
      <ChatMessageList messages={[message]}>
        <ChatMessageList.Content className="vf-transcript-column" />
      </ChatMessageList>,
    );

    assertStringIncludes(html, "vf-transcript-column");
    assertStringIncludes(html, 'data-message-id="message-1"');
    assertStringIncludes(html, "Compose the transcript.");
  });

  it("ends the transcript with a failed turn's notice, inside the column, as Studio does", () => {
    const html = renderToString(
      <ChatMessageList
        messages={[message]}
        error={new Error("The agent stopped answering.")}
        onRetry={() => {}}
      />,
    );

    const column = html.indexOf("max-w-[850px] mx-auto px-9 pt-6");
    const lastMessage = html.indexOf("Compose the transcript.");
    const notice = html.indexOf("The agent stopped answering.");
    assert(column >= 0 && lastMessage > column, "the transcript column renders the message");
    assert(notice > lastMessage, "the notice follows the last message");
    assert(
      !html.slice(column, notice).includes("max-w-[850px] mx-auto px-9 pb-6"),
      "no second column wrapper",
    );
    assertStringIncludes(html, 'data-alert-tone="text"');
    assertStringIncludes(html, "Try again");
  });

  it("scrolls each new failure into view once, for a reader who scrolled up", async () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
    const restore = installComponentDom(dom, { windowGlobals: ["Event"] });
    const proto = dom.window.HTMLElement.prototype;
    const originalScrollTo = proto.scrollTo;
    const smoothScrolls: number[] = [];
    proto.scrollTo = function (this: HTMLElement, options?: ScrollToOptions | number) {
      if (typeof options === "object" && options?.behavior === "smooth") {
        smoothScrolls.push(options.top ?? 0);
      }
    } as typeof proto.scrollTo;
    let root: Root | undefined;

    try {
      const rootElement = document.getElementById("root");
      assert(rootElement, "root element exists");
      const createdRoot = createRoot(rootElement);
      root = createdRoot;
      const assistant: ChatMessage = { ...message, id: "message-answer", role: "assistant" };
      const render = (error: Error | null) =>
        flushSync(() => {
          createdRoot.render(<ChatMessageList messages={[assistant]} error={error} />);
        });

      render(null);
      assertEquals(smoothScrolls.length, 0, "no failure, nothing to bring into view");

      const failure = new Error("The agent stopped answering.");
      render(failure);
      assertEquals(smoothScrolls.length, 1, "a new failure scrolls the transcript to its end");

      render(failure);
      assertEquals(smoothScrolls.length, 1, "the same failure does not scroll again");

      render(null);
      render(new Error("It failed again."));
      assertEquals(smoothScrolls.length, 2, "the next failure scrolls again");
    } finally {
      if (root) await unmountReactRoot(root);
      proto.scrollTo = originalScrollTo;
      restore();
    }
  });

  it("says Thinking under the streaming reply's header, above its action row, as Studio does", () => {
    const reply: ChatMessage = { id: "reply-1", role: "assistant", parts: [], metadata: {} };
    const html = renderToString(<ChatMessageList messages={[message, reply]} isLoading />);

    const row = html.indexOf('data-message-id="reply-1"');
    const thinking = html.indexOf("Thinking...");
    const actionRow = html.indexOf("mt-1 flex h-6", row);
    assert(row >= 0 && thinking > row, "the status is inside the reply");
    assert(actionRow > thinking, "the status sits above the reply's action row");
  });

  it("draws no notice without an error", () => {
    const html = renderToString(<ChatMessageList messages={[message]} error={null} />);
    assert(!html.includes('role="alert"'));
  });

  it("lets Content children replace the default transcript anatomy", () => {
    const html = renderToString(
      <ChatMessageList messages={[message]}>
        <ChatMessageList.Content>
          <div className="vf-custom-transcript">Custom transcript</div>
        </ChatMessageList.Content>
      </ChatMessageList>,
    );

    assertStringIncludes(html, "vf-custom-transcript");
    assert(!html.includes("Compose the transcript."));
  });

  it("uses renderMessage to replace a whole transcript row", () => {
    const html = renderToString(
      <ChatMessageList
        messages={[message]}
        renderMessage={(item) => (
          <article className="vf-custom-message" data-message-id={item.id}>
            Custom row
          </article>
        )}
      />,
    );

    assertStringIncludes(html, "vf-custom-message");
    assertStringIncludes(html, 'data-message-id="message-1"');
    assert(!html.includes("Compose the transcript."));
  });

  it("keeps the canonical tool rendering in the default transcript", () => {
    const html = renderToString(<ChatMessageList messages={[toolMessage]} />);

    // Production (the unit-test env) shows each tool call as one plain line.
    assertStringIncludes(html, "Searched docs");
  });

  it("forwards source selection to the default Message anatomy", () => {
    const html = renderToString(
      <ChatMessageList messages={[sourceMessage]} onSourceClick={() => {}} />,
    );

    assertStringIncludes(html, "Composition guide");
    assertStringIncludes(html, "cursor-pointer");
  });
});
