import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { JSDOM } from "npm:jsdom@28.0.0";
import type { ChatMessage } from "#veryfront/agent/react";
import { unmountReactRoot } from "#veryfront/react/react-root.test-helpers.ts";
import { installComponentDom } from "#veryfront/testing/dom-globals.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { type MarkdownRendererProps, MarkdownRendererProvider } from "../../markdown.tsx";
import { ChatRoot } from "./chat-root.tsx";
import { ChatMessageList } from "./chat-message-list.tsx";
import {
  ChatContextProvider,
  type ChatContextValue,
  useChatRowContext,
} from "../contexts/chat-context.tsx";
import { useChat } from "#veryfront/agent/react/use-chat/use-chat.ts";

/** Install the browser globals the list needs; jsdom has no scrolling. */
function installListDom(dom: JSDOM): () => void {
  dom.window.HTMLElement.prototype.scrollTo = () => {};
  return installComponentDom(dom, { windowGlobals: ["self"] });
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
    const restore = installListDom(dom);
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
    const restore = installListDom(dom);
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

describe("chat row context", () => {
  it("follows the nearest public chat provider under Chat.Root", async () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      url: "https://example.com/",
    });
    const restore = installListDom(dom);
    let root: Root | undefined;
    function AgentName() {
      return <span id="agent">{useChatRowContext()?.agent?.name}</span>;
    }
    const inner = {
      messages: [],
      isLoading: false,
      error: null,
      input: "",
      setInput: () => {},
      onSubmit: () => {},
      models: [],
      agent: { name: "Inner agent" },
      attachments: [],
      isEmpty: true,
      isAtBottom: true,
      scrollToBottom: () => {},
      theme: {},
    } as unknown as ChatContextValue;

    try {
      const element = document.getElementById("root");
      assert(element);
      root = createRoot(element);
      flushSync(() =>
        root!.render(
          <ChatRoot messages={[]} agent={{ name: "Outer agent" }}>
            <ChatContextProvider value={inner}>
              <AgentName />
            </ChatContextProvider>
          </ChatRoot>,
        )
      );
      assertEquals(document.getElementById("agent")?.textContent, "Inner agent");
    } finally {
      if (root) await unmountReactRoot(root);
      restore();
    }
  });
});

describe("useChat callbacks", () => {
  it("keep their identity when options are passed inline", async () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      url: "https://example.com/",
    });
    const restore = installListDom(dom);
    let root: Root | undefined;
    const seen: Array<Pick<ReturnType<typeof useChat>, "reload" | "editMessage">> = [];
    function Probe({ tick }: { tick: number }) {
      const chat = useChat({ api: `/api/chat`, body: { tick } });
      seen.push({ reload: chat.reload, editMessage: chat.editMessage });
      return null;
    }

    try {
      const element = document.getElementById("root");
      assert(element);
      root = createRoot(element);
      flushSync(() => root!.render(<Probe tick={1} />));
      flushSync(() => root!.render(<Probe tick={2} />));
      assert(seen.length >= 2);
      assertEquals(seen.at(-1)!.reload, seen[0]!.reload, "reload kept its identity");
      assertEquals(seen.at(-1)!.editMessage, seen[0]!.editMessage, "editMessage kept its identity");
    } finally {
      if (root) await unmountReactRoot(root);
      restore();
    }
  });
});

describe("useChat across renders", () => {
  it("posts to the current api and re-reads branches after an edit", async () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      url: "https://example.com/",
    });
    const restore = installListDom(dom);
    const originalFetch = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = ((input: RequestInfo | URL) => {
      urls.push(String(input));
      return Promise.resolve(new Response("unavailable", { status: 503 }));
    }) as typeof fetch;
    let root: Root | undefined;
    let latest: ReturnType<typeof useChat> | undefined;
    function Probe({ api }: { api: string }) {
      latest = useChat({ api, initialMessages: [question("u-1", "Hi"), answer("a-1", "Hello")] });
      return null;
    }

    try {
      const element = document.getElementById("root");
      assert(element);
      root = createRoot(element);
      flushSync(() => root!.render(<Probe api="/api/first" />));
      flushSync(() => root!.render(<Probe api="/api/second" />));
      const getBranchesBefore = latest!.getBranches;
      await latest!.editMessage("u-1", "Hi again");
      await new Promise((resolve) => setTimeout(resolve, 0));
      assertEquals(urls.at(-1), "/api/second", "sent to the api of the latest render");
      assert(latest!.getBranches !== getBranchesBefore, "getBranches changed after the edit");
    } finally {
      globalThis.fetch = originalFetch;
      if (root) await unmountReactRoot(root);
      restore();
    }
  });
});
