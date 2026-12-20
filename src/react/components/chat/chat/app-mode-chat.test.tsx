/**
 * Characterization safety net for `app-mode-chat.tsx` — the "app mode"
 * (uncontrolled) path. `UncontrolledChat` is internal (not exported), so it's
 * exercised indirectly through the exported `ConversationBoundChat`.
 *
 * `useConversationChat` (wraps `useChat`) and `useAgentMetadata` are both
 * effect-driven: no network call fires synchronously during `renderToString`,
 * so `agent` stays `null`/loading on the very first render. With no
 * `ConversationsProvider` in scope, `ConversationBoundChat` renders
 * `UncontrolledChat` directly (the simple, testable path) — the
 * provider-present branches (waiting for the active thread, or the picked
 * conversation) require a live `ConversationsProvider` wired to a store,
 * which isn't reachable via a bare SSR render without constructing a mock
 * store; they're intentionally left uncharacterized here.
 *
 * These tests describe current behaviour, not desired behaviour. If an
 * intentional change alters an output, update the assertion in the same
 * commit and say why.
 */
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { JSDOM } from "npm:jsdom@28.0.0";
import { unmountReactRoot } from "#veryfront/react/react-root.test-helpers.ts";
import type * as React from "react";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert";
import { describe, it } from "#veryfront/testing/bdd";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { AGENT_CHECK_HEADER } from "#veryfront/agent/ag-ui/agent-check.ts";
import { ConversationBoundChat } from "./app-mode-chat.tsx";

const UNAVAILABLE = "This chat isn't available right now.";

/** Collect `console.warn` messages until `restore()`. */
function captureWarnings(): { messages: string[]; restore: () => void } {
  const original = console.warn;
  const messages: string[] = [];
  console.warn = (...args: unknown[]) => {
    messages.push(args.map(String).join(" "));
  };
  return {
    messages,
    restore: () => {
      console.warn = original;
    },
  };
}

function installDom(): () => void {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
  // jsdom has no layout: the message list's stick-to-bottom scroll is a no-op here.
  dom.window.HTMLElement.prototype.scrollTo = () => {};
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    self: globalThis.self,
    Node: globalThis.Node,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
  };
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    self: dom.window,
    Node: dom.window.Node,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
  });
  return () => {
    Object.assign(globalThis, previous);
    dom.window.close();
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  flushSync(() => {});
}

describe("ConversationBoundChat — app mode, no ConversationsProvider", () => {
  it("renders the initializing skeleton on first render when agentId is set (agent metadata not yet resolved)", () => {
    const html = renderToString(
      <ConversationBoundChat agentId="test-agent" api="/api/ag-ui" />,
    );
    assertStringIncludes(html, 'aria-busy="true"');
  });

  it("renders the initializing skeleton when agentId is omitted entirely", () => {
    // Changed with the app-agent resolution: without an `agentId`, app mode
    // resolves the app's agent from `GET /api/agents` first, so the skeleton
    // covers that load instead of a composer that cannot name an agent yet.
    const html = renderToString(<ConversationBoundChat api="/api/ag-ui" />);
    assertStringIncludes(html, 'aria-busy="true"');
  });

  it("renders a composer even while agent metadata is still resolving", () => {
    const html = renderToString(
      <ConversationBoundChat agentId="test-agent" api="/api/ag-ui" />,
    );
    assertStringIncludes(html, "Type a message...");
  });

  it("omits agent descriptions but preserves an explicit empty-state description", async () => {
    const restoreDom = installDom();
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify({
          agent: {
            id: "test-agent",
            name: "Test Agent",
            description: "Metadata description",
            avatar_url: null,
          },
        })),
      )) as typeof fetch;
    let root: ReturnType<typeof createRoot> | undefined;
    try {
      const rootElement = document.getElementById("root");
      assert(rootElement, "root element exists");
      const createdRoot = createRoot(rootElement);
      root = createdRoot;
      flushSync(() => createdRoot.render(<ConversationBoundChat agentId="test-agent" />));
      await settle();

      assertStringIncludes(rootElement.textContent ?? "", "Test Agent");
      assert(
        !rootElement.textContent?.includes("Metadata description"),
        "agent metadata description is not rendered",
      );

      flushSync(() =>
        createdRoot.render(
          <ConversationBoundChat
            agentId="test-agent"
            emptyState={{ title: "Custom title", description: "Custom description" }}
          />,
        )
      );
      assertStringIncludes(rootElement.textContent ?? "", "Custom description");
    } finally {
      if (root) await unmountReactRoot(root);
      globalThis.fetch = previousFetch;
      restoreDom();
    }
  });

  const agentNotFound = () =>
    new Response(JSON.stringify({ error: "Agent not found" }), { status: 404 });

  /**
   * Mount `<Chat agentId="assistant">` against one answer from agent metadata
   * (`GET /api/agents/assistant`) and one from the chat route (`POST /api/ag-ui`).
   */
  async function renderWithResponses(
    responses: { metadata: () => Response; chatRoute?: () => Response },
    read: (rootElement: HTMLElement, agentChecks: number) => void,
    props: Partial<React.ComponentProps<typeof ConversationBoundChat>> = {},
  ): Promise<void> {
    const restoreDom = installDom();
    let agentChecks = 0;
    let root: ReturnType<typeof createRoot> | undefined;
    try {
      await withMockFetch((input, init) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.endsWith("/api/agents/assistant")) return Promise.resolve(responses.metadata());
        if (url.endsWith("/api/ag-ui") && responses.chatRoute) {
          assert(new Headers(init?.headers).has(AGENT_CHECK_HEADER), "an agent check");
          assertEquals(init?.body, undefined, "the check carries no message");
          agentChecks++;
          return Promise.resolve(responses.chatRoute());
        }
        return Promise.reject(new Error(`unexpected request: ${url}`));
      }, async () => {
        const rootElement = document.getElementById("root");
        assert(rootElement, "root element exists");
        const createdRoot = createRoot(rootElement);
        root = createdRoot;
        flushSync(() =>
          createdRoot.render(<ConversationBoundChat agentId="assistant" {...props} />)
        );
        await settle();
        await settle();
        read(rootElement, agentChecks);
      });
    } finally {
      if (root) await unmountReactRoot(root);
      restoreDom();
    }
  }

  function assertUsable(rootElement: HTMLElement): void {
    assert(
      !rootElement.textContent?.includes(UNAVAILABLE),
      "the chat is not reported as unavailable",
    );
    const field = rootElement.querySelector("textarea");
    assert(field, "the composer field renders");
    assert(!field.matches(":disabled"), "the composer field stays enabled");
  }

  it("says the chat is unavailable and disables the composer when no agent can answer", async () => {
    const warn = captureWarnings();
    try {
      await renderWithResponses(
        { metadata: agentNotFound, chatRoute: agentNotFound },
        (rootElement, agentChecks) => {
          assertStringIncludes(rootElement.textContent ?? "", UNAVAILABLE);
          const field = rootElement.querySelector("textarea");
          assert(field, "the composer field still renders");
          assert(field.matches(":disabled"), "the composer field is disabled");
          for (const button of rootElement.querySelectorAll("button")) {
            assert(button.matches(":disabled"), "every composer control is disabled");
          }
          assert(
            !rootElement.querySelector('[aria-busy="true"]'),
            "the loading skeleton is gone",
          );
          assertEquals(agentChecks, 1, "the chat route is asked once");
        },
      );
      const named = warn.messages.filter((message) =>
        message.includes('<Chat agentId="assistant">')
      );
      assertEquals(named.length, 1, "the cause is named once for the developer");
    } finally {
      warn.restore();
    }
  });

  it("turns off edit and regenerate on an existing transcript when no agent can answer", async () => {
    const warn = captureWarnings();
    try {
      await renderWithResponses(
        { metadata: agentNotFound, chatRoute: agentNotFound },
        (rootElement) => {
          assertStringIncludes(rootElement.textContent ?? "", "An earlier answer");
          assertStringIncludes(rootElement.textContent ?? "", UNAVAILABLE);
          assert(
            !rootElement.querySelector(
              '[aria-label="Regenerate response"], [aria-label="Edit message"]',
            ),
            "no action that would send to the absent agent is offered",
          );
        },
        {
          initialMessages: [
            { id: "u1", role: "user", parts: [{ type: "text", text: "An earlier question" }] },
            { id: "a1", role: "assistant", parts: [{ type: "text", text: "An earlier answer" }] },
          ],
        },
      );
    } finally {
      warn.restore();
    }
  });

  it("keeps the composer usable when the chat route answers without a registered agent", async () => {
    // `createAgUiHandler({ agent })` with an inline `agent()`: no metadata, a working chat.
    await renderWithResponses(
      {
        metadata: agentNotFound,
        chatRoute: () => new Response(null, { status: 204 }),
      },
      (rootElement, agentChecks) => {
        assertUsable(rootElement);
        assertEquals(agentChecks, 1, "the chat route was asked");
      },
    );
  });

  it("keeps the composer usable when the runtime is unavailable", async () => {
    await renderWithResponses(
      { metadata: () => new Response("unavailable", { status: 503 }) },
      assertUsable,
    );
  });

  it("keeps the composer usable when the host does not serve agent metadata", async () => {
    await renderWithResponses(
      { metadata: () => new Response("<h1>Not found</h1>", { status: 404 }) },
      assertUsable,
    );
  });
});

describe("ConversationBoundChat — app mode without an agentId", () => {
  /**
   * Answer `GET /api/agents` with `agents`, and `GET /api/agents/:id` with the
   * matching entry, recording every request the chat makes.
   */
  function installAgentsFetch(
    agents: Array<{ id: string; name: string }>,
  ): { urls: string[]; restore: () => void } {
    const urls: string[] = [];
    const previousFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      urls.push(url);
      const wire = agents.map((agent) => ({ ...agent, description: null, avatar_url: null }));
      if (url === "/api/agents") {
        return Promise.resolve(new Response(JSON.stringify({ agents: wire })));
      }
      const id = decodeURIComponent(url.slice("/api/agents/".length));
      const agent = wire.find((candidate) => candidate.id === id);
      return agent ? Promise.resolve(new Response(JSON.stringify({ agent }))) : Promise.resolve(
        new Response(JSON.stringify({ error: "Agent not found" }), {
          status: 404,
        }),
      );
    }) as typeof fetch;
    return { urls, restore: () => void (globalThis.fetch = previousFetch) };
  }

  async function renderChat(
    agents: Array<{ id: string; name: string }>,
    element: React.ReactElement,
    inspect?: (root: HTMLElement) => void,
  ): Promise<{ text: string; urls: string[] }> {
    const restoreDom = installDom();
    const fetchStub = installAgentsFetch(agents);
    let root: ReturnType<typeof createRoot> | undefined;
    try {
      const rootElement = document.getElementById("root");
      assert(rootElement, "root element exists");
      const createdRoot = createRoot(rootElement);
      root = createdRoot;
      flushSync(() => createdRoot.render(element));
      await settle();
      inspect?.(rootElement);
      return { text: rootElement.textContent ?? "", urls: fetchStub.urls };
    } finally {
      if (root) await unmountReactRoot(root);
      fetchStub.restore();
      restoreDom();
    }
  }

  it("chats with the project's only agent whatever its id", async () => {
    const { text, urls } = await renderChat(
      [{ id: "house_sitter_helper", name: "House Sitter Helper" }],
      <ConversationBoundChat />,
    );

    assertStringIncludes(text, "House Sitter Helper");
    assert(urls.includes("/api/agents"), "resolves the app's agent from the agents list");
    assert(
      !urls.includes("/api/agents/house_sitter_helper"),
      `the list already carries the agent's metadata, got ${urls.join(", ")}`,
    );
  });

  it("offers a switcher when the app exposes several agents", async () => {
    const { text } = await renderChat(
      [{ id: "book-club", name: "Book Club" }, { id: "house-sitter", name: "House Sitter" }],
      <ConversationBoundChat />,
      (root) => {
        assertStringIncludes(root.textContent ?? "", "Book Club");
        const trigger = Array.from(root.querySelectorAll<HTMLElement>("[aria-haspopup]"))
          .find((element) => element.textContent?.includes("Book Club"));
        assert(trigger, "the composer offers an agent picker");
        flushSync(() => trigger.click());
        const options = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
        assertEquals(
          options.map((option) => option.querySelector("span.min-w-0.flex-1")?.textContent?.trim()),
          [
            "Book Club",
            "House Sitter",
          ],
        );
        const sitter = options.find((option) => option.textContent?.includes("House Sitter"));
        assert(sitter, "the other app agent is offered");
        flushSync(() => sitter.click());
      },
    );
    assertStringIncludes(text, "House Sitter");
  });

  it("keeps an explicit agentId and skips resolution", async () => {
    const { text, urls } = await renderChat(
      [{ id: "book-club", name: "Book Club" }, { id: "house-sitter", name: "House Sitter" }],
      <ConversationBoundChat agentId="house-sitter" />,
    );

    assertStringIncludes(text, "House Sitter");
    assert(!urls.includes("/api/agents"), "an explicit agentId needs no agents list");
  });
});
