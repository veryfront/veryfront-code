import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { JSDOM } from "npm:jsdom@28.0.0";
import type { ChatMessage } from "#veryfront/agent/react";
import { unmountReactRoot } from "#veryfront/react/react-root.test-helpers.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { type MarkdownRendererProps, MarkdownRendererProvider } from "../../markdown.tsx";
import { ChatRoot } from "./chat-root.tsx";
import { ChatMessageList } from "./chat-message-list.tsx";

function installDomGlobals(dom: JSDOM): () => void {
  const window = dom.window;
  // jsdom has no scrolling; the list scrolls to the newest message.
  window.HTMLElement.prototype.scrollTo = () => {};
  const keys = ["window", "document", "navigator", "self", "Node", "Element", "HTMLElement"];
  const previous = Object.fromEntries(
    keys.map((key) => [key, (globalThis as Record<string, unknown>)[key]]),
  );
  Object.assign(globalThis, {
    window,
    document: window.document,
    navigator: window.navigator,
    self: window,
    Node: window.Node,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
  });
  return () => Object.assign(globalThis, previous);
}

/** Counts how often each answer's markdown renders, keyed by its first word. */
function countingRenderer(renders: Map<string, number>) {
  return function CountingMarkdown({ source }: MarkdownRendererProps) {
    const key = source.split(" ")[0]!;
    renders.set(key, (renders.get(key) ?? 0) + 1);
    return <p>{source}</p>;
  };
}

const question = (id: string, text: string) =>
  ({ id, role: "user", metadata: {}, parts: [{ type: "text", text }] }) as ChatMessage;
const answer = (id: string, text: string) =>
  ({ id, role: "assistant", metadata: {}, parts: [{ type: "text", text }] }) as ChatMessage;

describe("ChatMessageList while a message streams", () => {
  it("doesn't re-render finished messages on each new token", async () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      url: "https://example.com/",
    });
    const restore = installDomGlobals(dom);
    const renders = new Map<string, number>();
    const Renderer = countingRenderer(renders);
    let root: Root | undefined;
    const finished = [question("u-1", "What lay?"), answer("a-1", "Finished answer.")];
    const render = (streamed: string) => {
      const messages = [...finished, question("u-2", "And Peleg?"), answer("a-2", streamed)];
      root!.render(
        <MarkdownRendererProvider renderer={Renderer}>
          <ChatRoot
            messages={messages}
            isLoading
            status="streaming"
            streamingMessageId="a-2"
            agent={{ name: "Book agent" }}
          >
            <ChatMessageList messages={messages} isLoading />
          </ChatRoot>
        </MarkdownRendererProvider>,
      );
    };

    try {
      const element = document.getElementById("root");
      assert(element);
      root = createRoot(element);
      flushSync(() => render("Streaming"));
      const firstPaint = renders.get("Finished") ?? 0;
      assert(firstPaint > 0, "the finished answer renders");

      for (const token of ["Streaming a", "Streaming a few", "Streaming a few tokens"]) {
        flushSync(() => render(token));
      }

      assertEquals(renders.get("Finished"), firstPaint, "the finished answer didn't re-render");
      assert((renders.get("Streaming") ?? 0) > firstPaint, "the streaming answer re-rendered");
    } finally {
      if (root) await unmountReactRoot(root);
      restore();
    }
  });

  it("doesn't re-render messages while the person types", async () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      url: "https://example.com/",
    });
    const restore = installDomGlobals(dom);
    const renders = new Map<string, number>();
    const Renderer = countingRenderer(renders);
    let root: Root | undefined;
    const messages = [question("u-1", "What lay?"), answer("a-1", "Finished answer.")];
    const render = (input: string) =>
      root!.render(
        <MarkdownRendererProvider renderer={Renderer}>
          <ChatRoot messages={messages} input={input} setInput={() => {}}>
            <ChatMessageList messages={messages} />
          </ChatRoot>
        </MarkdownRendererProvider>,
      );

    try {
      const element = document.getElementById("root");
      assert(element);
      root = createRoot(element);
      flushSync(() => render(""));
      const firstPaint = renders.get("Finished") ?? 0;
      for (const input of ["A", "An", "And"]) flushSync(() => render(input));
      assertEquals(renders.get("Finished"), firstPaint, "typing didn't re-render the answer");
    } finally {
      if (root) await unmountReactRoot(root);
      restore();
    }
  });
});
