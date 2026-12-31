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
import { Buffer } from "node:buffer";
import { unmountReactRoot } from "#veryfront/react/react-root.test-helpers.ts";
import type * as React from "react";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert";
import { describe, it } from "#veryfront/testing/bdd";
import {
  installMockFetch,
  observeFetchRequestInit,
  restoreMockFetch,
  withMockFetch,
} from "#veryfront/testing/mock-fetch.ts";
import { getTemplate } from "#veryfront/templates/index.ts";
import { AGENT_CHECK_HEADER } from "#veryfront/agent/ag-ui/agent-check.ts";
import { CsrfHandler } from "#veryfront/security/http/csrf/csrf-handler.ts";
import { applyCsrfCookie } from "#veryfront/security/csrf/helpers.ts";
import type { HandlerContext } from "#veryfront/types";
import { waitFor } from "#veryfront/testing/deno-compat.ts";
import { captureFormAnswer, formLifecyclePart } from "#veryfront/chat/form-answer.ts";
import { useAppModeAgent } from "./hooks/use-app-mode-agent.ts";
import { requestAgentCheck } from "./hooks/use-chat-agent.ts";
import { VisitorForms } from "./components/visitor-forms.tsx";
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
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "https://chat.example.test/",
  });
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
    responses: {
      metadata: () => Response;
      chatRoute?: (init?: RequestInit) => Response | Promise<Response>;
    },
    read: (rootElement: HTMLElement, agentChecks: number) => void,
    props: Partial<React.ComponentProps<typeof ConversationBoundChat>> = {},
  ): Promise<void> {
    const restoreDom = installDom();
    let agentChecks = 0;
    let root: ReturnType<typeof createRoot> | undefined;
    try {
      await withMockFetch((input, init) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.endsWith("/api/agents/assistant") || url.endsWith("/api/agents")) {
          return Promise.resolve(responses.metadata());
        }
        if (url.endsWith("/api/ag-ui") && responses.chatRoute) {
          assert(new Headers(init?.headers).has(AGENT_CHECK_HEADER), "an agent check");
          assertEquals(init?.body, undefined, "the check carries no message");
          agentChecks++;
          return Promise.resolve(responses.chatRoute(init));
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

  it("shows the listed agent when its implicit route check requires CSRF", async () => {
    await renderWithResponses(
      {
        metadata: () => {
          document.cookie = "__Host-vf_csrf=fixture; Path=/; Secure";
          return Response.json({ agents: [{ id: "book-buddy", name: "Book Buddy" }] });
        },
        chatRoute: (init) => {
          if (new Headers(init?.headers).get("x-csrf-token") !== "fixture") {
            return new Response(null, { status: 403 });
          }
          return new Response(null, { status: 204, headers: { "x-agent-id": "book-buddy" } });
        },
      },
      (root, checks) => {
        assertEquals(checks, 1);
        assertEquals(root.querySelector("h2")?.textContent, "Book Buddy");
        assert(root.querySelector("[data-agent-face]"));
      },
      { agentId: undefined },
    );
  });

  it("shows unavailable when the agent check passes through CSRF protection", async () => {
    const warn = captureWarnings();
    const handler = new CsrfHandler();
    try {
      await renderWithResponses(
        {
          metadata: () => {
            const headers = new Headers();
            applyCsrfCookie(
              new Request(document.baseURI, { headers: { accept: "text/html" } }),
              headers,
              true,
            );
            for (const cookie of headers.getSetCookie()) document.cookie = cookie;
            assert(document.cookie.includes("__Host-vf_csrf="), "document receives CSRF cookie");
            return agentNotFound();
          },
          chatRoute: async (init) => {
            const headers = new Headers(init?.headers);
            headers.set("cookie", document.cookie);
            const request = new Request(new URL("/api/ag-ui", document.baseURI), {
              ...init,
              headers,
            });
            const result = await handler.handle(request, {
              projectDir: "/tmp/test",
              adapter: { env: { get: () => undefined } },
              securityConfig: { csrf: true },
            } as unknown as HandlerContext);
            return result.response ?? agentNotFound();
          },
        },
        (rootElement, checks) => {
          assertEquals(checks, 1);
          assertStringIncludes(rootElement.textContent ?? "", UNAVAILABLE);
          assert(rootElement.querySelector("textarea")?.matches(":disabled"));
        },
      );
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

describe("ConversationBoundChat — app agent resolution", () => {
  it("requests a cancellable route check without submitting a turn", async () => {
    const controller = new AbortController();
    await withMockFetch((url, options) => {
      const init = observeFetchRequestInit(options);
      assertEquals(String(url), "/support");
      assertEquals(init.method, "POST");
      assertEquals(new Headers(init.headers).get("x-agent-check"), "1");
      assertEquals(init.body, undefined);
      assertEquals(init.signal === controller.signal, true);
      return Promise.resolve(new Response(null, { status: 204 }));
    }, async () => {
      await requestAgentCheck("/support", controller.signal);
    });
  });

  it("drops a confirmed identity while switching routes and cancels superseded checks", async () => {
    function Label({ api }: { api: string }) {
      const { agent, agentInitializing, unavailable } = useAppModeAgent(api, undefined);
      return (
        <span>{agentInitializing ? "loading" : unavailable ?? agent?.name ?? "anonymous"}</span>
      );
    }
    const restore = installDom();
    const host = document.getElementById("root")!;
    const root = createRoot(host);
    const show = (api: string) => flushSync(() => root.render(<Label api={api} />));
    const pending = Promise.withResolvers<Response>();
    let signal: AbortSignal | null | undefined;
    try {
      await withMockFetch((url, options) => {
        if (String(url) === "/api/agents") {
          return Promise.resolve(Response.json({ agents: [{ id: "a/b", name: "Support" }] }));
        }
        if (String(url) === "/pending") {
          signal = observeFetchRequestInit(options).signal;
          return pending.promise;
        }
        return Promise.resolve(
          new Response(null, {
            status: 204,
            headers: { "x-agent-id": String(url) === "/support" ? "a%2Fb" : "other" },
          }),
        );
      }, async () => {
        show("/support");
        await waitFor(() => host.textContent === "Support");
        show("/pending");
        assertEquals(host.textContent, "loading");
        show("/other");
        assertEquals(signal?.aborted, true);
        pending.resolve(Response.json({ error: "Agent not found" }, { status: 404 }));
        await waitFor(() => host.textContent === "anonymous");
      });
    } finally {
      await unmountReactRoot(root);
      restore();
    }
  });

  interface ListedAgent {
    id: string;
    name: string;
    avatar_url?: string;
    suggestions?: { suggestions: Array<{ type: "prompt"; title: string; prompt: string }> };
  }

  /** One request the chat made. */
  interface RecordedRequest {
    url: string;
    method: string;
    body: Record<string, unknown> | null;
  }

  /**
   * Answer `GET /api/agents` with `agents`, and `GET /api/agents/:id` with the
   * matching entry. The AG-UI route answers the agent check as a route with no
   * agent, so the unavailable path is reachable. Every request is recorded.
   */
  function installAgentsFetch(
    agents: ListedAgent[],
  ): { requests: RecordedRequest[]; restore: () => void } {
    const requests: RecordedRequest[] = [];
    installMockFetch((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      let body: Record<string, unknown> | null = null;
      try {
        body = typeof init?.body === "string"
          ? JSON.parse(init.body) as Record<string, unknown>
          : null;
      } catch {
        body = null;
      }
      requests.push({ url, method: init?.method ?? "GET", body });
      const wire = agents.map((agent) => ({ description: null, avatar_url: null, ...agent }));
      const notFound = () =>
        Promise.resolve(
          new Response(JSON.stringify({ error: "Agent not found" }), { status: 404 }),
        );
      if (url === "/api/agents") {
        return Promise.resolve(new Response(JSON.stringify({ agents: wire })));
      }
      if (url === "/api/ag-ui" && body) {
        return Promise.resolve(
          new Response("", { headers: { "content-type": "text/event-stream" } }),
        );
      }
      if (url === "/api/ag-ui" && agents.length) {
        return Promise.resolve(
          new Response(null, {
            status: 204,
            headers: { "x-agent-id": encodeURIComponent(agents[0]!.id) },
          }),
        );
      }
      if (url === "/api/support" || url === "/api/other") {
        return Promise.resolve(
          new Response(null, {
            status: 204,
            headers: url === "/api/other" ? { "x-agent-id": "private-agent" } : {},
          }),
        );
      }
      if (!url.startsWith("/api/agents/")) return notFound();
      const id = decodeURIComponent(url.slice("/api/agents/".length));
      const agent = wire.find((candidate) => candidate.id === id);
      return agent ? Promise.resolve(new Response(JSON.stringify({ agent }))) : notFound();
    });
    return { requests, restore: restoreMockFetch };
  }

  async function renderChat(
    agents: ListedAgent[],
    element: React.ReactElement,
    inspect?: (root: HTMLElement) => void,
  ): Promise<{ text: string; requests: RecordedRequest[]; urls: string[] }> {
    const restoreDom = installDom();
    const fetchStub = installAgentsFetch(agents);
    let root: ReturnType<typeof createRoot> | undefined;
    try {
      const rootElement = document.getElementById("root");
      assert(rootElement, "root element exists");
      const createdRoot = createRoot(rootElement);
      root = createdRoot;
      flushSync(() => createdRoot.render(element));
      // Twice: the agents list, then the route check it can lead to.
      await settle();
      await settle();
      inspect?.(rootElement);
      return {
        text: rootElement.textContent ?? "",
        requests: fetchStub.requests,
        urls: fetchStub.requests.map((request) => request.url),
      };
    } finally {
      if (root) await unmountReactRoot(root);
      fetchStub.restore();
      restoreDom();
    }
  }

  async function loadAgentChat(): Promise<React.ComponentType> {
    const files = await getTemplate("ai-agent");
    const page = files?.find((file) => file.path === "app/page.tsx");
    assert(page);
    // Render the shipped page. Only the starter's Markdown parser dependencies
    // are absent here, and an empty thread has no Markdown to render.
    const source = page.content.replace(
      'import { MarkdownRenderer } from "./markdown-renderer.tsx";',
      "const MarkdownRenderer = () => null;",
    );
    // Base64 keeps source dots out of the URL path, so Bun does not infer an
    // asset loader from the encoded page's contents.
    const module = await import(`data:text/tsx;base64,${Buffer.from(source).toString("base64")}`);
    assertEquals(typeof module.default, "function", "the generated page loads as a component");
    return module.default;
  }

  it("holds the AI agent starter on a skeleton through discovery and metadata loading", async () => {
    const AgentChat = await loadAgentChat();
    const agent = {
      id: "book-buddy",
      name: "Book Buddy",
      avatar_url: "/book.svg",
      description: null,
      suggestions: {
        suggestions: [{ type: "prompt", title: "Who is Ishmael?", prompt: "Describe Ishmael." }],
      },
    };
    const list = Promise.withResolvers<Response>();
    const metadata = Promise.withResolvers<Response>();
    const restoreDom = installDom();
    const element = document.getElementById("root")!;
    const root = createRoot(element);
    const assertPending = () => {
      assert(element.querySelector('[aria-busy="true"]'));
      assert(
        !element.querySelector('textarea[placeholder="Type a message..."]'),
        "the generic composer must not flash before the agent resolves",
      );
      assert(!element.querySelector("h2"));
    };
    try {
      await withMockFetch((input) => {
        if (String(input) === "/api/agents") return list.promise;
        if (String(input) === "/api/agents/book-buddy") return metadata.promise;
        return Promise.resolve(new Response(null, { status: 404 }));
      }, async () => {
        flushSync(() => root.render(<AgentChat />));
        assertPending();
        assert(!element.querySelector("textarea"));

        list.resolve(Response.json({ agents: [agent] }));
        await settle();
        assertPending();
        assertEquals(element.querySelector("textarea")?.placeholder, "Ask Book Buddy…");

        metadata.resolve(Response.json({ agent }));
        await settle();
        assert(!element.querySelector('[aria-busy="true"]'));
        const heading = element.querySelector("h2");
        assertEquals(heading?.textContent, agent.name);
        const hero = heading?.parentElement;
        assert(hero);
        assertEquals(hero.querySelector("img")?.getAttribute("src"), agent.avatar_url);
        assertStringIncludes(hero.textContent ?? "", "Who is Ishmael?");
      });
    } finally {
      await unmountReactRoot(root);
      restoreDom();
    }
  });

  it("shows the resolved agent on an empty thread and sends the selected prompt", async () => {
    const AgentChat = await loadAgentChat();
    const titles = ["Who is Ishmael?", "What is Queequeg like?", "What happens in chapter 1?"];
    const suggestions = titles.map((title) => ({
      type: "prompt" as const,
      title,
      prompt: `In Moby-Dick, ${title}`,
    }));
    const agent = {
      id: "book-buddy",
      name: "Book Buddy",
      avatar_url: "/book.svg",
      suggestions: { suggestions },
    };
    const { requests } = await renderChat([agent], <AgentChat />, (root) => {
      const heading = root.querySelector("h2");
      assertEquals(heading?.textContent, agent.name);
      const hero = heading?.parentElement;
      assert(hero);
      assertEquals(hero.querySelector("img")?.getAttribute("src"), agent.avatar_url);
      assertEquals(root.querySelector("textarea")?.placeholder, "Ask Book Buddy…");
      const starters = Array.from(hero.querySelectorAll("button"));
      assertEquals(starters.map((button) => button.textContent), titles);
      starters[1]!.click();
    });
    const sent = requests.filter((request) => request.url === "/api/ag-ui" && request.body);
    assertEquals(sent.length, 1);
    assertEquals(sent[0]?.method, "POST");
    assertEquals(sent[0]?.body?.agentId, agent.id);
    const messages = sent[0]?.body?.messages;
    assert(Array.isArray(messages));
    assertEquals(messages.length, 1);
    assertEquals(messages[0].role, "user");
    assertEquals(messages[0].parts, [{ type: "text", text: suggestions[1]!.prompt }]);
  });

  it("keeps the default composer placeholder when no app agent resolves", async () => {
    const AgentChat = await loadAgentChat();
    await renderChat([], <AgentChat />, (root) => {
      assertEquals(root.querySelector("textarea")?.placeholder, "Type a message...");
      assertStringIncludes(root.textContent ?? "", UNAVAILABLE);
    });
  });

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

  it("leaves identity unset when a custom route does not confirm the listed agent", async () => {
    // A legacy or inline route can answer as a different agent. Without an
    // identity attestation, a listed agent is no proof of who answers.
    const { text, urls } = await renderChat(
      [{ id: "house_sitter_helper", name: "House Sitter Helper" }],
      <ConversationBoundChat api="/api/support" />,
    );

    assert(!text.includes("House Sitter Helper"), "an unrelated listed agent is never shown");
    assertEquals(urls.filter((url) => url === "/api/support").length, 1);
  });

  it("never borrows listed metadata for a route bound to an unlisted agent", async () => {
    const { text } = await renderChat(
      [{ id: "house_sitter_helper", name: "House Sitter Helper" }],
      <ConversationBoundChat api="/api/other" />,
    );
    assert(!text.includes("House Sitter Helper"));
  });

  it("shows no identity and no switcher when the app exposes several agents", async () => {
    // Several agents are a choice, not a resolution. Guessing one would show
    // an identity the route need not answer as, so the chat shows none and the
    // composer still works — exactly as it did before resolution existed.
    const { text } = await renderChat(
      [{ id: "book-club", name: "Book Club" }, { id: "house-sitter", name: "House Sitter" }],
      <ConversationBoundChat />,
      (root) => {
        assert(
          !(root.textContent ?? "").includes("Book Club"),
          "no agent identity is claimed when the app offers several",
        );
        assert(
          root.querySelector("textarea"),
          "the composer still accepts input",
        );
      },
    );

    assert(!text.includes("House Sitter"), "no switcher is rendered");
  });

  it("says the chat is unavailable when the app exposes no agent", async () => {
    // `agents/` is empty and the route confirms it has no agent: say so rather
    // than offer a composer whose every submission answers 404.
    const warn = captureWarnings();
    try {
      const { text, requests } = await renderChat([], <ConversationBoundChat />);

      assertStringIncludes(text, UNAVAILABLE);
      const checks = requests.filter((request) => request.url === "/api/ag-ui");
      assertEquals(checks.length, 1, "the route is asked once whether it has an agent");
      assertEquals(checks[0]?.method, "POST");
    } finally {
      warn.restore();
    }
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

it("answers a live form through the configured chat route and retires it on update", async () => {
  const restore = installDom();
  const element = document.getElementById("root")!;
  const root = createRoot(element);
  const api = "/support/chat";
  const request = {
    id: "11111111-1111-4111-a111-111111111111",
    conversationId: "22222222-2222-4222-a222-222222222222",
    runId: "33333333-3333-4333-a333-333333333333",
    kind: "form",
    status: "open",
    requestedResponderType: "human",
    title: "Book seats",
    fields: [
      { type: "number", name: "seats", label: "Seats", required: true },
      { type: "checkbox", name: "aisle", label: "Aisle seat", required: true },
      {
        type: "radio",
        name: "meals",
        label: "Meals",
        multiple: true,
        allowOther: true,
        options: [{ value: "tea", label: "Tea" }, { value: "coffee", label: "Coffee" }],
        defaultValue: ["tea"],
      },
      {
        type: "confirm",
        name: "return",
        label: "Return journey?",
        details: [{ label: "Day", value: "Friday" }],
      },
    ],
    answerToken: "visitor-fixture",
  };
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const send = (event: string, data: unknown) =>
    stream.enqueue(new TextEncoder().encode(
      "event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n",
    ));
  const answers: unknown[] = [];
  const snapshots: unknown[] = [];
  try {
    await withMockFetch((input, init) => {
      if (String(input) !== api) {
        return Promise.resolve(Response.json({ agent: { id: "assistant", name: "Assistant" } }));
      }
      if (new Headers(init?.headers).get("x-agent-form-answer") === "1") {
        answers.push(JSON.parse(String(init?.body)));
        return Promise.resolve(Response.json({ accepted: true }));
      }
      return Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              stream = controller;
              send("InputRequestCreated", { inputRequest: request });
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
      );
    }, async () => {
      flushSync(() =>
        root.render(
          <ConversationBoundChat
            api={api}
            agentId="assistant"
            emptyState={{ title: "Welcome" }}
            suggestions={["Book"]}
            onUpdate={(value) => snapshots.push(value)}
          />,
        )
      );
      await settle();
      const book = Array.from(element.querySelectorAll("button")).find((b) =>
        b.textContent === "Book"
      );
      assert(book);
      book.click();
      await settle();
      const field = element.querySelector<HTMLInputElement>("input[type=number]");
      assert(field, "live form is actionable");
      assert(!element.innerHTML.includes("visitor-fixture"));
      // An unchecked checkbox supplies false, a valid required boolean.
      assert(!element.textContent?.includes("Aisle seat *"));
      field.value = "2";
      const other = element.querySelector<HTMLInputElement>('input[placeholder="Other"]');
      const confirmation = element.querySelector<HTMLSelectElement>(
        'select[aria-label="Return journey?"]',
      );
      assert(other && confirmation);
      other.value = "fruit";
      confirmation.value = "no";
      field.form!.requestSubmit();
      field.form!.requestSubmit();
      await settle();
      assertEquals(answers, [{
        input_request_id: request.id,
        conversation_id: request.conversationId,
        run_id: request.runId,
        answer_token: "visitor-fixture",
        values: { seats: 2, aisle: false, meals: ["tea", "fruit"], return: false },
      }]);
      assert(snapshots.length > 0);
      assert(!JSON.stringify(snapshots).includes("visitor-fixture"));
      send("InputRequestUpdated", { inputRequest: { id: request.id, status: "submitted" } });
      await settle();
      assertEquals(element.querySelector("input[type=number]"), null);
      stream.close();
      await settle();
    });
  } finally {
    await unmountReactRoot(root);
    restore();
  }
});

it("keeps edits after rejection and sends one corrected answer without exposing the response", async () => {
  const restore = installDom();
  const host = document.getElementById("root")!;
  const root = createRoot(host);
  const answers: unknown[] = [];
  const data = captureFormAnswer({
    action: "created",
    inputRequest: {
      id: "request",
      runId: "run",
      conversationId: "thread",
      title: "Destination",
      kind: "form",
      status: "open",
      requestedResponderType: "human",
      answerToken: "fixture",
      fields: [{
        name: "city",
        label: "City",
        type: "select",
        required: true,
        allowOther: true,
        options: [{ label: "Paris", value: "paris" }],
      }],
    },
  });
  const state: React.ComponentProps<typeof VisitorForms>["chat"] = {
    messages: [{
      id: "reply",
      role: "assistant",
      parts: [{ type: formLifecyclePart, data }],
    }],
    streamingMessageId: "reply",
    isLoading: true,
  };
  try {
    await withMockFetch((_url, init) => {
      answers.push(JSON.parse(String(observeFetchRequestInit(init).body)).values);
      return Promise.resolve(
        Response.json({ accepted: answers.length === 2, detail: "private detail" }),
      );
    }, async () => {
      flushSync(() => root.render(<VisitorForms api="/chat" chat={state} />));
      const other = host.querySelector("input")!;
      const form = host.querySelector("form")!;
      const alert = () => host.querySelector('[role="alert"]')?.textContent;
      other.value = "   ";
      flushSync(() => form.requestSubmit());
      assertEquals(alert(), "Complete the required fields.");
      assertEquals(answers, []);
      other.value = " York ";
      form.requestSubmit();
      form.requestSubmit();
      await waitFor(() => alert()?.includes("Could not send") === true);
      assertEquals(answers, [{ city: "York" }]);
      assert(!host.textContent?.includes("private detail"));
      assertEquals(other.value, " York ");
      assert(!other.matches(":disabled"));
      other.value = "New York";
      form.requestSubmit();
      await waitFor(() => host.querySelector("button")?.textContent === "Sent");
      assertEquals(answers, [{ city: "York" }, { city: "New York" }]);
      assert(other.matches(":disabled"));
      assertEquals(alert(), undefined);
    });
  } finally {
    await unmountReactRoot(root);
    restore();
  }
});
