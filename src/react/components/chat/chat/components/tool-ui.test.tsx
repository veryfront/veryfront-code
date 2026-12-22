import * as React from "react";
import { renderToString } from "react-dom/server";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { JSDOM } from "npm:jsdom@28.0.0";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd";
import type { ChatDynamicToolPart } from "#veryfront/agent/react";
import { installMockFetch, restoreMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { waitFor } from "#veryfront/testing/deno-compat.ts";
import { unmountReactRoot } from "#veryfront/react/react-root.test-helpers.ts";
import { ToolCall, ToolStatusBadge, useToolCall } from "./tool-ui.tsx";
import { Message } from "../composition/message.tsx";
import { ChatContextProvider, type ChatContextValue } from "../contexts/chat-context.tsx";

/** A fully-populated card tool (input + output) — the composable `card` path. */
const cardTool: ChatDynamicToolPart = {
  type: "dynamic-tool",
  toolCallId: "tool-search-docs",
  toolName: "search_docs",
  state: "output-available",
  input: { query: "agent run persistence" },
  output: [{ title: "Runs" }],
};

const skillTool: ChatDynamicToolPart = {
  type: "dynamic-tool",
  toolCallId: "tool-load-skill",
  toolName: "load_skill",
  state: "output-available",
  input: { skillId: "review" },
  output: { loaded: true },
};

const invokeAgentTool: ChatDynamicToolPart = {
  type: "dynamic-tool",
  toolCallId: "tool-invoke-agent",
  toolName: "invoke_agent",
  state: "input-available",
  input: { agent_id: "case-ingest", description: "Fetch and redact cases" },
};

/** An assistant turn holding one `invoke_agent` child that never resolved. */
const runningInvokeAgentMessage = {
  id: "assistant-message",
  role: "assistant" as const,
  metadata: {},
  parts: [invokeAgentTool],
};

/** Minimal `ChatContext` — only the streaming lifecycle matters to these cards. */
function chatContext(overrides: Partial<ChatContextValue>): ChatContextValue {
  const noop = () => {};
  return {
    messages: [],
    isLoading: false,
    error: null,
    input: "",
    setInput: noop,
    onSubmit: noop,
    models: [],
    attachments: [],
    ...overrides,
  } as ChatContextValue;
}

function installDom(url = "about:blank"): { host: HTMLElement; restore: () => void } {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url });
  const window = dom.window;
  const keys = ["window", "document", "navigator", "Node", "Element", "HTMLElement"] as const;
  const previous: Record<string, unknown> = {};
  for (const key of keys) previous[key] = (globalThis as Record<string, unknown>)[key];
  Object.assign(globalThis, {
    window,
    document: window.document,
    navigator: window.navigator,
    Node: window.Node,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
  });
  return {
    host: window.document.getElementById("root") as unknown as HTMLElement,
    restore: () => {
      Object.assign(globalThis, previous);
      dom.window.close();
    },
  };
}

/**
 * Unit tests run with NODE_ENV=production, where a tool call shows as one plain
 * line. The cards below are the builder's view, so render them as development.
 */
function useBuilderView(): void {
  let previousEnv: string | undefined;
  beforeEach(() => {
    previousEnv = Deno.env.get("VERYFRONT_ENV");
    Deno.env.set("VERYFRONT_ENV", "development");
    (globalThis as { __VERYFRONT_DEV__?: boolean }).__VERYFRONT_DEV__ = true;
  });
  afterEach(() => {
    if (previousEnv === undefined) Deno.env.delete("VERYFRONT_ENV");
    else Deno.env.set("VERYFRONT_ENV", previousEnv);
    delete (globalThis as { __VERYFRONT_DEV__?: boolean }).__VERYFRONT_DEV__;
  });
}

describe("ToolCall", () => {
  useBuilderView();

  const authRequiredTool: ChatDynamicToolPart = {
    type: "dynamic-tool",
    toolCallId: "tool-salesforce-list-cases",
    toolName: "salesforce__list_cases",
    state: "output-available",
    input: { q: "SELECT Id FROM Case LIMIT 1" },
    output: {
      error: "authentication_required",
      integration: "salesforce",
      connectUrl:
        "https://api.veryfront.org/oauth/connect/salesforce?project_reference=091d662b-f8b7-47a4-8e8a-ee5a81811bee&scope=user&redirect=%2F",
      message: "Authentication required for Salesforce.",
    },
  };

  it("renders an app that is not connected as a Connect card with the command that connects it", () => {
    const html = renderToString(<ToolCall tool={authRequiredTool} />);
    assertStringIncludes(html, "Salesforce");
    assertStringIncludes(html, "Not connected");
    assertStringIncludes(
      html,
      "npx veryfront integration connect salesforce --project 091d662b-f8b7-47a4-8e8a-ee5a81811bee",
    );
    assertEquals(html.includes("Parameters"), false);
    assertEquals(html.includes("connectUrl"), false);
  });

  it("names an expired connection and leaves the project out when the connect URL has none", () => {
    const tool: ChatDynamicToolPart = {
      ...authRequiredTool,
      output: {
        error: "reconnect_required",
        integration: "google_calendar",
        connectUrl: "https://api.veryfront.org/oauth/connect/google_calendar",
        message: "Google Calendar needs to be reconnected before this tool can run.",
      },
    };
    const html = renderToString(<ToolCall tool={tool} />);
    assertStringIncludes(html, "Google Calendar");
    assertStringIncludes(html, "Connection expired");
    assertStringIncludes(html, "npx veryfront integration connect google_calendar</");
  });

  it("keeps an incomplete authentication result on the ordinary tool line", () => {
    const tool: ChatDynamicToolPart = {
      ...authRequiredTool,
      output: { error: "authentication_required", integration: "salesforce" },
    };
    const html = renderToString(<ToolCall tool={tool} />);
    assertStringIncludes(html, "Listed cases");
    assertEquals(html.includes("npx veryfront integration connect"), false);
  });

  for (const outcome of ["confirmed", "denied", "superseded", "updated"] as const) {
    it(`only resumes the current local turn after approval (${outcome})`, async () => {
      const { host, restore } = installDom("http://localhost:3000");
      const root = createRoot(host);
      const consent = Promise.withResolvers<Response>();
      const requests: Request[] = [];
      let reloads = 0;
      let latestReloads = 0;
      installMockFetch((input, init) => {
        requests.push(new Request(new URL(String(input), document.location.href), init));
        return consent.promise;
      });
      try {
        const render = (messages: ChatContextValue["messages"], onReload = () => reloads++) =>
          flushSync(() => {
            root.render(
              <ChatContextProvider value={chatContext({ messages, onReload })}>
                <ToolCall tool={authRequiredTool} />
              </ChatContextProvider>,
            );
          });
        render([{ id: "original", role: "assistant", metadata: {}, parts: [authRequiredTool] }]);
        const connect = [...host.querySelectorAll("button")].find((button) =>
          button.textContent === "Connect"
        );
        assert(connect, "Connect button");
        flushSync(() => connect.click());
        flushSync(() => connect.click());
        assertEquals(requests.length, 1);
        assertStringIncludes(host.textContent ?? "", "Waiting for approval");
        const request = requests[0]!;
        assertEquals(request.url, "http://localhost:3000/_veryfront/integration-connect");
        assertEquals(request.method, "POST");
        assertEquals(request.headers.get("X-Veryfront-Integration"), "salesforce");
        assertEquals(request.headers.get("X-Veryfront-Scope"), "user");
        assertEquals(reloads, 0);
        if (outcome === "updated") {
          render(
            [{ id: "original", role: "assistant", metadata: {}, parts: [authRequiredTool] }],
            () => latestReloads++,
          );
        }
        if (outcome === "superseded") {
          render([{
            id: "new",
            role: "user",
            metadata: {},
            parts: [{ type: "text", text: "Next" }],
          }]);
          assert(request.signal.aborted);
        }
        consent.resolve(new Response(null, { status: outcome === "denied" ? 409 : 204 }));
        await consent.promise;
        assertEquals(reloads, outcome === "confirmed" ? 1 : 0);
        assertEquals(latestReloads, outcome === "updated" ? 1 : 0);
        if (outcome === "denied") {
          await waitFor(() => host.textContent?.includes("Connection not confirmed") === true);
          assertStringIncludes(
            host.textContent ?? "",
            "npx veryfront integration connect salesforce --project",
          );
        }
      } finally {
        restoreMockFetch();
        await unmountReactRoot(root);
        restore();
      }
    });
  }

  it("runs the turn again from the card once the app is connected", async () => {
    const { host, restore } = installDom();
    const root = createRoot(host);
    let reloads = 0;
    try {
      flushSync(() => {
        root.render(
          <ChatContextProvider value={chatContext({ onReload: () => reloads++ })}>
            <ToolCall tool={authRequiredTool} />
          </ChatContextProvider>,
        );
      });
      const button = [...host.querySelectorAll("button")].find((element) =>
        element.textContent === "Try again"
      );
      assert(button, "Try again button");
      flushSync(() => button.click());
      assertEquals(reloads, 1);
    } finally {
      await unmountReactRoot(root);
      restore();
    }
  });

  it("runs a message's own reload override from the card, as its Regenerate action does", async () => {
    const { host, restore } = installDom();
    const root = createRoot(host);
    let chatReloads = 0;
    let messageReloads = 0;
    try {
      flushSync(() => {
        root.render(
          <ChatContextProvider value={chatContext({ onReload: () => chatReloads++ })}>
            <Message.Root
              message={{
                id: "assistant-message",
                role: "assistant",
                metadata: {},
                parts: [authRequiredTool],
              }}
              onReload={() => messageReloads++}
            >
              <ToolCall tool={authRequiredTool} />
            </Message.Root>
          </ChatContextProvider>,
        );
      });
      const button = [...host.querySelectorAll("button")].find((element) =>
        element.textContent === "Try again"
      );
      assert(button, "Try again button");
      flushSync(() => button.click());
      assertEquals(messageReloads, 1);
      assertEquals(chatReloads, 0);
    } finally {
      await unmountReactRoot(root);
      restore();
    }
  });

  it("reads the project from a relative connect URL's projectId", () => {
    const tool: ChatDynamicToolPart = {
      ...authRequiredTool,
      output: {
        error: "authentication_required",
        integration: "linear",
        connectUrl: "/oauth/connect/linear?projectId=project-1",
        message: "Authentication required for Linear.",
      },
    };
    const html = renderToString(<ToolCall tool={tool} />);
    assertStringIncludes(html, "npx veryfront integration connect linear --project project-1</");

    const unsafe = renderToString(
      <ToolCall
        tool={{
          ...tool,
          output: {
            ...(tool.output as Record<string, unknown>),
            connectUrl: "/oauth/connect/linear?projectId=p%3B%20rm%20-rf%20~",
          },
        }}
      />,
    );
    assertStringIncludes(unsafe, "npx veryfront integration connect linear</");
    assertEquals(unsafe.includes("rm -rf"), false);
  });

  it("shows the Connect card for an integration id up to the canonical 125 characters", () => {
    const integration = `a${"b".repeat(124)}`;
    const tool: ChatDynamicToolPart = {
      ...authRequiredTool,
      output: { ...(authRequiredTool.output as Record<string, unknown>), integration },
    };
    const html = renderToString(<ToolCall tool={tool} />);
    assertStringIncludes(html, `npx veryfront integration connect ${integration} --project`);
  });

  it("adds --scope project when the connect URL is for a connection the project shares", () => {
    const tool: ChatDynamicToolPart = {
      ...authRequiredTool,
      output: {
        ...(authRequiredTool.output as Record<string, unknown>),
        error: "reconnect_required",
        connectUrl:
          "https://api.veryfront.org/oauth/connect/salesforce?project_reference=proj_123&scope=project",
      },
    };
    const html = renderToString(<ToolCall tool={tool} />);
    assertStringIncludes(
      html,
      "npx veryfront integration connect salesforce --project proj_123 --scope project",
    );
  });

  it("offers Try again only on the card in the latest message, since reload reruns that turn", () => {
    const olderTool: ChatDynamicToolPart = { ...authRequiredTool, toolCallId: "older-call" };
    const latestTool: ChatDynamicToolPart = { ...authRequiredTool, toolCallId: "latest-call" };
    const older = { id: "older", role: "assistant" as const, metadata: {}, parts: [olderTool] };
    const latest = { id: "latest", role: "assistant" as const, metadata: {}, parts: [latestTool] };
    const messages = [
      older,
      { id: "ask", role: "user" as const, metadata: {}, parts: [{ type: "text", text: "again" }] },
      latest,
    ] as ChatContextValue["messages"];
    const render = (node: React.ReactNode) =>
      renderToString(
        <ChatContextProvider value={chatContext({ messages, onReload: () => {} })}>
          {node}
        </ChatContextProvider>,
      );

    const inOlder = render(
      <Message.Root message={older}>
        <ToolCall tool={olderTool} />
      </Message.Root>,
    );
    assertStringIncludes(inOlder, "Not connected");
    assertEquals(inOlder.includes("Try again"), false);

    const inLatest = render(
      <Message.Root message={latest}>
        <ToolCall tool={latestTool} />
      </Message.Root>,
    );
    assertStringIncludes(inLatest, "Try again");

    // Rendered outside a Message, the tool call id finds its message.
    assertEquals(render(<ToolCall tool={olderTool} />).includes("Try again"), false);
    assertStringIncludes(render(<ToolCall tool={latestTool} />), "Try again");
  });

  it("leaves Try again out when no chat can run the turn again", () => {
    const html = renderToString(<ToolCall tool={authRequiredTool} />);
    assertStringIncludes(html, "Not connected");
    assertEquals(html.includes("Try again"), false);
  });

  it("forwards className and ref to the Connect card", async () => {
    const { host, restore } = installDom();
    const root = createRoot(host);
    const ref = React.createRef<HTMLDivElement>();
    try {
      flushSync(() => root.render(<ToolCall ref={ref} tool={authRequiredTool} className="host" />));
      assert(ref.current, "ref attached");
      assert(ref.current.classList.contains("host"));
      assertStringIncludes(ref.current.textContent ?? "", "Not connected");
    } finally {
      await unmountReactRoot(root);
      restore();
    }
  });

  it("keeps the ordinary card when the integration id is not a plain app id", () => {
    for (
      const integration of ["salesforce; rm -rf ~", "Salesforce", "-salesforce", "x".repeat(126)]
    ) {
      const tool: ChatDynamicToolPart = {
        ...authRequiredTool,
        output: { ...(authRequiredTool.output as Record<string, unknown>), integration },
      };
      const html = renderToString(<ToolCall tool={tool} />);
      assertStringIncludes(html, "Listed cases", integration);
      assertEquals(html.includes("npx veryfront integration connect"), false, integration);
    }
  });

  it("leaves --project out when the connect URL's project is not a plain id", () => {
    for (
      const connectUrl of [
        "https://api.veryfront.org/oauth/connect/salesforce?project_reference=proj%3B%20rm%20-rf%20~",
        "https://api.veryfront.org/oauth/connect/salesforce?project_reference=%24(whoami)",
        `https://api.veryfront.org/oauth/connect/salesforce?project_reference=${"a".repeat(129)}`,
        "https://api.veryfront.org/oauth/connect/salesforce?project_reference=",
        "not a url",
      ]
    ) {
      const tool: ChatDynamicToolPart = {
        ...authRequiredTool,
        output: { ...(authRequiredTool.output as Record<string, unknown>), connectUrl },
      };
      const html = renderToString(<ToolCall tool={tool} />);
      assertStringIncludes(html, "npx veryfront integration connect salesforce</", connectUrl);
      assertEquals(html.includes("--project"), false, connectUrl);
    }
  });

  it("keeps the ordinary card for a blank or non-string integration or connect URL", () => {
    const base = authRequiredTool.output as Record<string, unknown>;
    for (
      const output of [
        { ...base, integration: "  " },
        { ...base, connectUrl: "" },
        { ...base, integration: 42 },
        { ...base, connectUrl: { href: "https://example.com" } },
        { ...base, error: "access_denied" },
        [base],
      ]
    ) {
      const tool = { ...authRequiredTool, output } as ChatDynamicToolPart;
      const html = renderToString(<ToolCall tool={tool} />);
      assertEquals(html.includes("npx veryfront integration connect"), false);
      assertEquals(html.includes("Not connected"), false);
    }
  });

  it("reads the authentication result without invoking accessors", () => {
    let accessorCalls = 0;
    const output: Record<string, unknown> = { ...(authRequiredTool.output as object) };
    delete output.message;
    Object.defineProperty(output, "message", {
      enumerable: true,
      get() {
        accessorCalls += 1;
        return "Authentication required for Injected.";
      },
    });
    const html = renderToString(<ToolCall tool={{ ...authRequiredTool, output }} />);
    assertStringIncludes(html, "Not connected");
    assertStringIncludes(html, "Salesforce");
    assertEquals(html.includes("Injected"), false);
    assertEquals(accessorCalls, 0);
  });

  it("lets a caller's variant or children override the Connect card", () => {
    const asCard = renderToString(<ToolCall tool={authRequiredTool} variant="card" />);
    assertStringIncludes(asCard, "salesforce__list_cases");
    assertEquals(asCard.includes("Not connected"), false);

    const composed = renderToString(
      <ToolCall tool={authRequiredTool}>
        <span>CUSTOM_AUTH_CARD</span>
      </ToolCall>,
    );
    assertStringIncludes(composed, "CUSTOM_AUTH_CARD");
    assertEquals(composed.includes("Not connected"), false);
  });

  it("renders a sub-agent's not-connected tool as a Connect card inside the child-agent card", async () => {
    const { host, restore } = installDom();
    const root = createRoot(host);
    const tool: ChatDynamicToolPart = { ...invokeAgentTool, input: { agent_id: "case-ingest" } };
    const streamPart = (event: Record<string, unknown>) => ({
      type: "data-veryfront.invoke_agent.stream" as const,
      data: { toolCallId: tool.toolCallId, agentId: "case-ingest", event },
    });
    try {
      flushSync(() =>
        root.render(
          <Message.Root
            isStreaming
            message={{
              id: "assistant-message",
              role: "assistant",
              metadata: {},
              parts: [
                tool,
                streamPart({
                  type: "tool-input-available",
                  toolCallId: "child",
                  toolName: "salesforce__list_cases",
                  input: { q: "SELECT Id FROM Case" },
                }),
                streamPart({
                  type: "tool-output-available",
                  toolCallId: "child",
                  output: authRequiredTool.output,
                }),
              ],
            }}
          >
            <ToolCall tool={tool} defaultExpanded />
          </Message.Root>,
        )
      );
      const text = host.textContent ?? "";
      assertStringIncludes(text, "Case Ingest");
      assertStringIncludes(text, "Not connected");
      assertStringIncludes(
        text,
        "npx veryfront integration connect salesforce --project 091d662b-f8b7-47a4-8e8a-ee5a81811bee",
      );
    } finally {
      await unmountReactRoot(root);
      restore();
    }
  });

  for (const name of ["load_skill", "load_skill_reference", "execute_skill_script"]) {
    for (const prefix of ["", "veryfront__"]) {
      it(`renders ${prefix}${name} as a compact skill row`, () => {
        const tool: ChatDynamicToolPart = {
          ...skillTool,
          toolName: `${prefix}${name}`,
          input: { skillId: "review", reference: "assets/spec.md", script: "build.sh" },
        };
        const html = renderToString(<ToolCall tool={tool} defaultExpanded />);
        assertEquals(html.includes("Parameters"), false);
        assertEquals(html.includes('aria-expanded="true"'), false);
        assertStringIncludes(html, "review");
      });
    }
  }

  it("renders provider-safe nested skill load input in the compact skill row", () => {
    const tool: ChatDynamicToolPart = {
      ...skillTool,
      toolName: "veryfront__load_skill",
      input: { load: { skillId: "invoice" } },
    };
    const html = renderToString(<ToolCall tool={tool} defaultExpanded />);
    assertEquals(html.includes("Parameters"), false);
    assertEquals(html.includes("unknown"), false);
    assertStringIncludes(html, "invoice");
  });

  it("renders canonical delegation and streamed child content in the child-agent card", () => {
    const tool: ChatDynamicToolPart = { ...invokeAgentTool, toolName: "veryfront__invoke_agent" };
    const message = {
      ...runningInvokeAgentMessage,
      parts: [tool, {
        type: "data-veryfront.invoke_agent.stream" as const,
        data: {
          toolCallId: tool.toolCallId,
          agentId: "case-ingest",
          event: { type: "text-delta", delta: "Canonical child work in progress." },
        },
      }],
    };
    const html = renderToString(
      <Message.Root message={message} isStreaming>
        <ToolCall tool={tool} defaultExpanded />
      </Message.Root>,
    );
    assertStringIncludes(html, "Case Ingest");
    assertStringIncludes(html, "Running");
    assertStringIncludes(html, "Canonical child work in progress.");
    assertEquals(html.includes("Parameters"), false);
  });

  it("renders invoke_agent as a child-agent card by default", () => {
    const html = renderToString(<ToolCall tool={invokeAgentTool} className="custom-card" />);

    assertStringIncludes(html, "Case Ingest");
    assertStringIncludes(html, "Running");
    assertStringIncludes(html, "custom-card");
    assertStringIncludes(html, 'aria-expanded="true"');
    assertStringIncludes(html, "Fetch and redact cases");
    assertEquals(html.includes("Parameters"), false);
  });

  it("auto-expands a running child and collapses when it completes", async () => {
    const { host, restore } = installDom();
    const root = createRoot(host);
    try {
      flushSync(() => root.render(<ToolCall tool={invokeAgentTool} />));
      assertEquals(host.querySelector("button")?.getAttribute("aria-expanded"), "true");

      flushSync(() =>
        root.render(
          <ToolCall
            tool={{
              ...invokeAgentTool,
              state: "output-available",
              output: { status: "completed", text: "Done" },
            }}
          />,
        )
      );
      assertEquals(host.querySelector("button")?.getAttribute("aria-expanded"), "false");
    } finally {
      await unmountReactRoot(root);
      restore();
    }
  });

  it("advances the open child section from instructions to live reasoning", async () => {
    const { host, restore } = installDom();
    const root = createRoot(host);
    const tool: ChatDynamicToolPart = {
      ...invokeAgentTool,
      input: { agent_id: "case-ingest", prompt: "Fetch the newest cases." },
    };
    const streamPart = (event: Record<string, unknown>) => ({
      type: "data-veryfront.invoke_agent.stream" as const,
      data: { toolCallId: tool.toolCallId, agentId: "case-ingest", event },
    });
    const renderWithEvents = (events: Record<string, unknown>[]) => {
      flushSync(() =>
        root.render(
          <Message.Root
            isStreaming
            message={{
              id: "assistant-message",
              role: "assistant",
              metadata: {},
              parts: [tool, ...events.map(streamPart)],
            }}
          >
            <ToolCall tool={tool} />
          </Message.Root>,
        )
      );
    };
    // The child sections reuse the main-chat `Reasoning` disclosure (a button +
    // conditionally-rendered content), so "open" is detected by whether the
    // section's body text is in the DOM rather than a `<details open>` flag.
    const shows = (text: string) => host.textContent?.includes(text) ?? false;

    try {
      renderWithEvents([]);
      // Instructions phase: its body is visible.
      assertEquals(shows("Fetch the newest cases."), true);

      renderWithEvents([
        { type: "reasoning-start", id: "child-reasoning" },
        { type: "reasoning-delta", id: "child-reasoning", delta: "I should query first." },
      ]);
      // Reasoning began: instructions collapse, the thought process is visible.
      assertEquals(shows("Fetch the newest cases."), false);
      assertEquals(shows("I should query first."), true);

      renderWithEvents([
        { type: "reasoning-start", id: "child-reasoning" },
        { type: "reasoning-delta", id: "child-reasoning", delta: "I should query first." },
        { type: "reasoning-end", id: "child-reasoning" },
        {
          type: "tool-input-available",
          toolCallId: "child-tool-call",
          toolName: "salesforce__list_cases",
          input: { status: "open" },
        },
      ]);
      // Work phase: instructions stay collapsed and the child tool renders.
      assertEquals(shows("Fetch the newest cases."), false);
      // The child's Salesforce call shows as its plain line ("Listing cases" / "Listed cases").
      assertEquals(shows("List"), true);
    } finally {
      await unmountReactRoot(root);
      restore();
    }
  });

  it("recovers streamed child tool input (start → delta → output) into Parameters", async () => {
    const { host, restore } = installDom();
    const root = createRoot(host);
    const tool: ChatDynamicToolPart = { ...invokeAgentTool, input: { agent_id: "case-ingest" } };
    const streamPart = (event: Record<string, unknown>) => ({
      type: "data-veryfront.invoke_agent.stream" as const,
      data: { toolCallId: tool.toolCallId, agentId: "case-ingest", event },
    });
    try {
      // No `tool-input-available` — the input only ever arrives as buffered
      // delta text, so the reducer must parse `inputText` into `input`.
      flushSync(() =>
        root.render(
          <Message.Root
            isStreaming
            message={{
              id: "assistant-message",
              role: "assistant",
              metadata: {},
              parts: [
                tool,
                streamPart({
                  type: "tool-input-start",
                  toolCallId: "child",
                  toolName: "salesforce__list_cases",
                }),
                streamPart({
                  type: "tool-input-delta",
                  toolCallId: "child",
                  inputTextDelta: '{"status":"open"}',
                }),
                streamPart({
                  type: "tool-output-available",
                  toolCallId: "child",
                  output: { ok: true },
                }),
              ],
            }}
          >
            <ToolCall tool={tool} defaultExpanded />
          </Message.Root>,
        )
      );
      const childButton = Array.from(host.querySelectorAll("button")).find((button) =>
        button.textContent?.includes("Listed cases")
      );
      assert(childButton, "expected the child tool row to render");
      flushSync(() => (childButton as HTMLButtonElement).click());
      assert(host.textContent?.includes("status"), "expected the parsed child input key");
      assert(host.textContent?.includes("open"), "expected the parsed child input value");
    } finally {
      await unmountReactRoot(root);
      restore();
    }
  });

  it("freezes a running child as Stopped once the turn stops streaming", () => {
    const skillStreamPart = {
      type: "data-veryfront.invoke_agent.stream" as const,
      data: {
        toolCallId: invokeAgentTool.toolCallId,
        agentId: "case-ingest",
        event: {
          type: "tool-input-available",
          toolCallId: "child-load-skill",
          toolName: "load_skill",
          input: { skillId: "case-normalise-redact" },
        },
      },
    };
    const message = {
      id: "assistant-message",
      role: "assistant" as const,
      metadata: {},
      parts: [invokeAgentTool, skillStreamPart],
    };

    // While the turn streams, the running child reads as Running.
    const streamingHtml = renderToString(
      <Message.Root message={message} isStreaming>
        <ToolCall tool={invokeAgentTool} defaultExpanded />
      </Message.Root>,
    );
    assertStringIncludes(streamingHtml, "Running");

    // Once the turn stops streaming with no terminal output, the card and its
    // still-running child freeze to Stopped instead of a forever-Running card.
    const stoppedHtml = renderToString(
      <Message.Root message={message} isStreaming={false}>
        <ToolCall tool={invokeAgentTool} defaultExpanded />
      </Message.Root>,
    );
    assertStringIncludes(stoppedHtml, "Stopped");
    assertEquals(stoppedHtml.includes("Running"), false);
    // The frozen child row reads terminal, never a static "Loading".
    assertStringIncludes(stoppedHtml, "Stopped loading skill: case-normalise-redact");
  });

  it("keeps an explicitly stopped child Stopped after a later turn errors", () => {
    const tool = {
      ...invokeAgentTool,
      state: "output-error" as const,
      errorText: "Stopped by user",
    };
    const html = renderToString(
      <Message.Root
        message={{ id: "stopped", role: "assistant", parts: [tool] }}
        isStreaming={false}
      >
        <ToolCall tool={tool} defaultExpanded />
      </Message.Root>,
    );
    assertStringIncludes(html, "Stopped");
    assertEquals(html.includes("Failed"), false);
  });

  it("keeps a running child card Running while the chat is still streaming", () => {
    // The message itself stopped streaming because the turn moved on to another
    // message. The chat is still live, so nothing was stopped.
    const html = renderToString(
      <ChatContextProvider value={chatContext({ status: "streaming" })}>
        <Message.Root message={runningInvokeAgentMessage} isStreaming={false}>
          <ToolCall tool={invokeAgentTool} defaultExpanded />
        </Message.Root>
      </ChatContextProvider>,
    );

    assertStringIncludes(html, "Running");
    assertEquals(html.includes("Stopped"), false);
  });

  it("reads a turn that ended in an error as Failed, not Stopped", () => {
    const html = renderToString(
      <ChatContextProvider value={chatContext({ status: "error" })}>
        <Message.Root message={runningInvokeAgentMessage} isStreaming={false}>
          <ToolCall tool={invokeAgentTool} defaultExpanded />
        </Message.Root>
      </ChatContextProvider>,
    );

    assertStringIncludes(html, "Failed");
    assertEquals(html.includes("Stopped"), false);
  });

  it("leaves an approval-gated child card alone when the turn pauses on the user", () => {
    // The stream ends while the tool waits for a person. That is paused, not
    // stopped, so the card keeps its own state.
    const awaitingApproval: ChatDynamicToolPart = {
      ...invokeAgentTool,
      state: "approval-requested" as ChatDynamicToolPart["state"],
    };
    const html = renderToString(
      <ChatContextProvider value={chatContext({ status: "ready" })}>
        <Message.Root
          message={{ ...runningInvokeAgentMessage, parts: [awaitingApproval] }}
          isStreaming={false}
        >
          <ToolCall tool={awaitingApproval} defaultExpanded />
        </Message.Root>
      </ChatContextProvider>,
    );

    assertEquals(html.includes("Stopped"), false);
    assertEquals(html.includes("Failed"), false);
  });

  it("renders the streamed child name and avatar in the card header", () => {
    const message = {
      id: "assistant-message",
      role: "assistant" as const,
      metadata: {},
      parts: [
        invokeAgentTool,
        {
          type: "data-veryfront.invoke_agent.stream" as const,
          data: {
            toolCallId: invokeAgentTool.toolCallId,
            agentId: "case-ingest",
            agentName: "Intake Bot",
            avatarUrl: "https://cdn.example.com/agents/case-ingest.png",
            event: { type: "reasoning-delta", delta: "Starting." },
          },
        },
      ],
    };

    const html = renderToString(
      <Message.Root message={message} isStreaming>
        <ToolCall tool={invokeAgentTool} defaultExpanded />
      </Message.Root>,
    );

    // The streamed name wins over the humanized agent id, and the avatar image
    // renders while the child is still running (not only on completion).
    assertStringIncludes(html, "Intake Bot");
    assertStringIncludes(html, "https://cdn.example.com/agents/case-ingest.png");
    assertEquals(html.includes("Case Ingest"), false);
  });

  it("renders the child prompt in an Instructions disclosure", () => {
    const tool: ChatDynamicToolPart = {
      ...invokeAgentTool,
      input: {
        agent_id: "case-ingest",
        description: "Fetch and redact cases",
        prompt: "Fetch the five newest open cases and redact PII.",
      },
    };

    const html = renderToString(<ToolCall tool={tool} defaultExpanded />);

    assertStringIncludes(html, "Instructions");
    assertStringIncludes(html, "Fetch the five newest open cases and redact PII.");
    // Themed via tokens, like the main-chat disclosure it now reuses (which
    // carries the foreground token, not the softer one the old markup used).
    assertStringIncludes(html, "text-[var(--foreground)]");
    assertEquals(html.includes("text-black"), false);
    assertEquals(html.includes("text-white"), false);
  });

  it("renders streamed child response content before invoke_agent completes", () => {
    const message = {
      id: "assistant-message",
      role: "assistant" as const,
      metadata: {},
      parts: [
        invokeAgentTool,
        {
          type: "data-veryfront.invoke_agent.stream" as const,
          data: {
            toolCallId: "tool-invoke-agent",
            agentId: "case-ingest",
            event: { type: "reasoning-delta", delta: "I should query Salesforce first." },
          },
        },
        {
          type: "data-veryfront.invoke_agent.stream" as const,
          data: {
            toolCallId: "tool-invoke-agent",
            agentId: "case-ingest",
            event: { type: "text-delta", delta: "I will query Salesforce now." },
          },
        },
        {
          type: "data-veryfront.invoke_agent.stream" as const,
          data: {
            toolCallId: "tool-invoke-agent",
            agentId: "case-ingest",
            event: {
              type: "tool-input-available",
              toolCallId: "child-tool-call",
              toolName: "salesforce__list_cases",
              input: { status: "open" },
            },
          },
        },
        {
          type: "data-veryfront.invoke_agent.stream" as const,
          data: {
            toolCallId: "tool-invoke-agent",
            agentId: "case-ingest",
            event: { type: "text-delta", delta: "Fetching the newest cases now." },
          },
        },
      ],
    };

    const html = renderToString(
      <Message.Root message={message}>
        <ToolCall tool={invokeAgentTool} defaultExpanded />
      </Message.Root>,
    );

    // Reasoning is still streaming (no reasoning-end), so the shared Reasoning
    // disclosure shows its "Thinking..." label and stays open.
    assertStringIncludes(html, "Thinking...");
    assertStringIncludes(html, "I should query Salesforce first.");
    assertStringIncludes(html, "Fetching the newest cases now.");
    // The child's stopped Salesforce call shows as its plain line.
    assertStringIncludes(html, "Listing stopped");
    assert(
      html.indexOf("I will query Salesforce now.") < html.indexOf("Listing stopped"),
      "expected child text emitted before a tool to render before that tool",
    );
    assert(
      html.indexOf("Listing stopped") < html.indexOf("Fetching the newest cases now."),
      "expected child text emitted after a tool to render after that tool",
    );
  });

  it("surfaces a failed child run without exposing raw tool JSON", () => {
    const tool: ChatDynamicToolPart = {
      type: "dynamic-tool",
      toolCallId: "tool-invoke-agent-failed",
      toolName: "invoke_agent",
      state: "output-available",
      input: { agent_id: "case-ingest" },
      output: {
        structuredContent: {
          ok: false,
          status: "error",
          terminalErrorMessage: "The child agent run failed before returning a usable result.",
        },
      },
    };

    const html = renderToString(<ToolCall tool={tool} />);

    assertStringIncludes(html, "Case Ingest");
    assertStringIncludes(html, "Failed");
    assertStringIncludes(html, 'aria-expanded="false"');
    assertEquals(
      html.includes("The child agent run failed before returning a usable result."),
      false,
    );
    assertEquals(html.includes("structuredContent"), false);

    const expandedHtml = renderToString(<ToolCall tool={tool} defaultExpanded />);
    assertStringIncludes(
      expandedHtml,
      "The child agent run failed before returning a usable result.",
    );
  });

  it("keeps the child error visible after partial streamed prose", () => {
    const tool: ChatDynamicToolPart = {
      ...invokeAgentTool,
      state: "output-error",
      errorText: "Salesforce credentials expired.",
    };
    const message = {
      id: "assistant-message",
      role: "assistant" as const,
      metadata: {},
      parts: [
        tool,
        {
          type: "data-veryfront.invoke_agent.stream" as const,
          data: {
            toolCallId: tool.toolCallId,
            agentId: "case-ingest",
            event: { type: "text-delta", delta: "I found the first case." },
          },
        },
      ],
    };

    const html = renderToString(
      <Message.Root message={message}>
        <ToolCall tool={tool} defaultExpanded />
      </Message.Root>,
    );

    assertStringIncludes(html, "I found the first case.");
    assertStringIncludes(html, "Salesforce credentials expired.");
  });

  it("renders a completed tool with null output as a line with nothing to show", () => {
    const tool: ChatDynamicToolPart = {
      type: "dynamic-tool",
      toolCallId: "tool-web-search",
      toolName: "web_search",
      state: "output-available",
      input: { query: "Swedish tax residency" },
      output: null,
    };

    const html = renderToString(<ToolCall tool={tool} />);

    assertStringIncludes(html, "Ran web search");
    assertEquals(html.includes("Parameters"), false);
    assertEquals(html.includes("Result"), false);
  });

  it("renders hostile tool values without invoking accessors or custom serializers", () => {
    let accessorCalls = 0;
    let serializerCalls = 0;
    const output: Record<string, unknown> = {
      count: 12n,
      toJSON() {
        serializerCalls += 1;
        return "unsafe";
      },
    };
    Object.defineProperty(output, "secret", {
      enumerable: true,
      get() {
        accessorCalls += 1;
        return "unsafe";
      },
    });
    output.self = output;

    const tool: ChatDynamicToolPart = {
      type: "dynamic-tool",
      toolCallId: "tool-hostile-output",
      toolName: "hostile_output",
      state: "output-available",
      input: undefined,
      output,
    };

    const html = renderToString(<ToolCall tool={tool} defaultExpanded />);

    assertStringIncludes(html, "[Circular]");
    assertStringIncludes(html, "[Accessor omitted]");
    assertStringIncludes(html, "12");
    assertEquals(accessorCalls, 0);
    assertEquals(serializerCalls, 0);
  });

  it("bounds oversized tool output before rendering", () => {
    const tool: ChatDynamicToolPart = {
      type: "dynamic-tool",
      toolCallId: "tool-large-output",
      toolName: "large_output",
      state: "output-available",
      input: undefined,
      output: Array.from({ length: 600 }, (_, index) => index),
    };

    const html = renderToString(<ToolCall tool={tool} defaultExpanded />);

    assertStringIncludes(html, "[Truncated] 100 array items");
  });
});

// The composability contract: a consuming developer must be able to recompose
// the card, inject a slot, and restyle a part. If these fail, `ToolCall` is not
// composable — these tests ARE the definition.
describe("ToolCall on a deployed page", () => {
  const knowledgeSearch: ChatDynamicToolPart = {
    type: "dynamic-tool",
    toolCallId: "tool-search-knowledge",
    toolName: "veryfront__search_knowledge",
    state: "output-available",
    input: { query: "Bildad lay offer Ishmael" },
    output: {
      data: [{ path: "knowledge/source-c2b8937d.md", frontmatter: { title: "Moby-Dick" } }],
      total_matches: 1,
    },
  };

  async function renderInBrowser(
    element: React.ReactElement,
    dev: boolean,
  ): Promise<{ text: string; buttons: number; html: string; opensRegion: boolean }> {
    const { host, restore } = installDom();
    const runtime = globalThis as { __VERYFRONT_DEV__?: boolean };
    const previousDev = runtime.__VERYFRONT_DEV__;
    runtime.__VERYFRONT_DEV__ = dev;
    const root = createRoot(host);
    try {
      flushSync(() => root.render(element));
      const controls = host.querySelector("button")?.getAttribute("aria-controls");
      return {
        text: host.textContent ?? "",
        buttons: host.querySelectorAll("button").length,
        html: host.innerHTML,
        opensRegion: Boolean(controls) && host.ownerDocument.getElementById(controls!) !== null,
      };
    } finally {
      await unmountReactRoot(root);
      runtime.__VERYFRONT_DEV__ = previousDev;
      restore();
    }
  }

  it("shows a search as one plain line, with no tool id, JSON or knowledge path", async () => {
    const { text, buttons } = await renderInBrowser(<ToolCall tool={knowledgeSearch} />, false);
    assertEquals(text, "Searched knowledge");
    assertEquals(buttons, 0);
  });

  it("shows a running search as it runs", async () => {
    const tool: ChatDynamicToolPart = {
      ...knowledgeSearch,
      state: "input-available",
      output: undefined,
    };
    const { text } = await renderInBrowser(<ToolCall tool={tool} />, false);
    assertEquals(text, "Searching knowledge");
  });

  it("names a failed search in words and keeps the error text out", async () => {
    const tool: ChatDynamicToolPart = {
      ...knowledgeSearch,
      state: "output-error",
      output: undefined,
      errorText: "upstream 502 from knowledge/source-c2b8937d.md",
    };
    const { text } = await renderInBrowser(<ToolCall tool={tool} />, false);
    assertEquals(text, "Error searching knowledge");
  });

  it("says a call waiting for approval needs it, not that it is running", async () => {
    const tool: ChatDynamicToolPart = {
      type: "dynamic-tool",
      toolCallId: "tool-delete-records",
      toolName: "crm__delete_records",
      state: "approval-requested" as ChatDynamicToolPart["state"],
      input: { ids: ["r1"] },
    };
    const { text, html } = await renderInBrowser(<ToolCall tool={tool} />, false);
    assertEquals(text, "Delete records needs approval");
    assert(!html.includes("animate-pulse"), "a paused call must not pulse as if running");
  });

  it("names a denied call as stopped", async () => {
    const tool: ChatDynamicToolPart = {
      type: "dynamic-tool",
      toolCallId: "tool-delete-records",
      toolName: "crm__delete_records",
      state: "output-denied" as ChatDynamicToolPart["state"],
      input: { ids: ["r1"] },
    };
    const { text } = await renderInBrowser(<ToolCall tool={tool} />, false);
    assertEquals(text, "Delete stopped");
  });

  it("tells running from done in words for a tool outside the verb table", async () => {
    const lookup: ChatDynamicToolPart = {
      type: "dynamic-tool",
      toolCallId: "tool-lookup-order",
      toolName: "lookup_order",
      state: "input-available",
      input: { id: "o1" },
    };
    const running = await renderInBrowser(<ToolCall tool={lookup} />, false);
    assertEquals(running.text, "Running lookup order");
    const done = await renderInBrowser(
      <ToolCall tool={{ ...lookup, state: "output-available", output: { ok: true } }} />,
      false,
    );
    assertEquals(done.text, "Ran lookup order");
  });

  it("keeps the development row's button valid and tied to the region it opens", async () => {
    const closed = await renderInBrowser(<ToolCall tool={knowledgeSearch} />, true);
    assert(!/<button[^>]*>(?:(?!<\/button>).)*<p[\s>]/s.test(closed.html), closed.html);
    assertEquals(closed.opensRegion, false);
    const open = await renderInBrowser(<ToolCall tool={knowledgeSearch} defaultExpanded />, true);
    assertEquals(open.opensRegion, true);
  });

  it("shows the same line in development, which opens to the parameters and result", async () => {
    const closed = await renderInBrowser(<ToolCall tool={knowledgeSearch} />, true);
    assertEquals(closed.text, "Searched knowledge");
    assertEquals(closed.buttons, 1);
    const open = await renderInBrowser(<ToolCall tool={knowledgeSearch} defaultExpanded />, true);
    assertStringIncludes(open.text, "Searched knowledge");
    assertStringIncludes(open.text, "Parameters");
    assertStringIncludes(open.text, "Bildad lay offer Ishmael");
  });

  it("keeps the full card when the app asks for it", async () => {
    const { text } = await renderInBrowser(
      <ToolCall tool={knowledgeSearch} variant="card" />,
      false,
    );
    assertStringIncludes(text, "veryfront__search_knowledge");
  });
});

describe("ToolCall — composability contract", () => {
  it("draws every status badge icon in the text colour, as Studio does", () => {
    for (const state of ["output-available", "output-error", "output-denied", "result", "error"]) {
      const html = renderToString(<ToolStatusBadge state={state} />);
      assert(!/text-(red|green|orange)-\d/.test(html), `${state} badge icon should not be tinted`);
    }
  });
  it("draws a failed tool's badge icon in the text colour, not red, as Studio does", () => {
    const tool: ChatDynamicToolPart = {
      ...cardTool,
      state: "output-error",
      output: undefined,
      errorText: "Missing deploy token",
    };
    const html = renderToString(<ToolCall tool={tool} defaultExpanded />);
    assertStringIncludes(html, "Error");
    assertEquals(html.includes("text-red-600"), false);
  });
  it("replaces invoke_agent anatomy with custom children", () => {
    const html = renderToString(
      <ToolCall tool={invokeAgentTool}>
        <span>CUSTOM_AGENT_CARD</span>
      </ToolCall>,
    );

    assertStringIncludes(html, "CUSTOM_AGENT_CARD");
    assertEquals(html.includes("Case Ingest"), false);
  });

  it("replaces compact anatomy with context-aware children", () => {
    function CustomSkill() {
      const { tool } = useToolCall();
      return <span>{`CUSTOM_SKILL ${tool.toolName}`}</span>;
    }

    const html = renderToString(
      <ToolCall tool={skillTool}>
        <CustomSkill />
      </ToolCall>,
    );

    assertStringIncludes(html, "CUSTOM_SKILL load_skill");
    assertEquals(html.includes("Loaded skill: review"), false);
  });

  it("recomposes: a caller can reorder the body parts", () => {
    const html = renderToString(
      <ToolCall tool={cardTool} defaultExpanded>
        <ToolCall.Body>
          <ToolCall.Output />
          <ToolCall.Input />
        </ToolCall.Body>
      </ToolCall>,
    );
    // Custom order: Result must render before Parameters.
    assert(
      html.indexOf("Result") < html.indexOf("Parameters"),
      "expected Result to render before Parameters in the recomposed body",
    );
  });

  it("injects a slot: Output children replace the default rendering", () => {
    const html = renderToString(
      <ToolCall tool={cardTool} defaultExpanded>
        <ToolCall.Body>
          <ToolCall.Output>
            <span>CUSTOM_OUTPUT_NODE</span>
          </ToolCall.Output>
        </ToolCall.Body>
      </ToolCall>,
    );
    assertStringIncludes(html, "CUSTOM_OUTPUT_NODE");
    // The default JSON highlighter is bypassed when children are provided.
    assertEquals(html.includes("text-green-600"), false);
  });

  it("injects a slot: Trigger accepts a custom icon", () => {
    const html = renderToString(
      <ToolCall tool={cardTool}>
        <ToolCall.Trigger>
          <span>MY_ICON</span>
        </ToolCall.Trigger>
      </ToolCall>,
    );
    assertStringIncludes(html, "MY_ICON");
  });

  it("restyles: className on a sub-part is merged onto its wrapper", () => {
    const html = renderToString(
      <ToolCall tool={cardTool} defaultExpanded>
        <ToolCall.Body>
          <ToolCall.Output className="vf-custom-output-class" />
        </ToolCall.Body>
      </ToolCall>,
    );
    assertStringIncludes(html, "vf-custom-output-class");
  });

  it("useToolCall throws outside a ToolCall", () => {
    function Orphan() {
      useToolCall();
      return null;
    }
    let threw = false;
    try {
      renderToString(<Orphan />);
    } catch {
      threw = true;
    }
    assertEquals(threw, true);
  });
});

describe("approval lifecycle cards", () => {
  const tool: ChatDynamicToolPart = {
    type: "dynamic-tool",
    toolCallId: "transfer-1",
    toolName: "transfer_funds",
    state: "input-available",
    input: { amount: 25, currency: "EUR", recipient: "Alex" },
  };
  function lifecycle(status = "open", decision?: string) {
    return {
      type: "data-veryfront.input_request.lifecycle" as const,
      data: {
        action: status === "open" ? "created" : "updated",
        inputRequest: {
          id: "approval-1",
          toolCallId: tool.toolCallId,
          kind: "form",
          status,
          title: "Transfer 25 EUR to Alex",
          expiresAt: "2026-12-21T12:00:00Z",
          fields: [{
            name: "decision",
            type: "radio",
            options: [
              { value: "approve", label: "Approve" },
              { value: "deny", label: "Deny" },
            ],
          }],
          metadata: decision ? { decision } : null,
        },
      },
    };
  }
  for (
    const [status, decision, label] of [
      ["open", undefined, "Waiting for approval"],
      ["submitted", "approved", "Approved"],
      ["submitted", "denied", "Denied"],
      ["cancelled", undefined, "Cancelled"],
      ["expired", undefined, "Expired"],
    ] as const
  ) {
    it(`shows ${label} and the request details in the default message`, () => {
      const html = renderToString(
        <Message
          message={{
            id: "a",
            role: "assistant",
            parts: [tool, lifecycle(), ...(status === "open" ? [] : [lifecycle(status, decision)])],
          }}
        />,
      );
      assertStringIncludes(html, label);
      assertStringIncludes(html, "Transfer 25 EUR to Alex");
      assertStringIncludes(html, "2026-12-21T12:00:00Z");
      assertStringIncludes(html, "recipient");
      assertEquals(html.includes("animate-pulse"), false);
    });
  }

  it("shows no decision buttons for an approval decided elsewhere", () => {
    const html = renderToString(
      <Message message={{ id: "a", role: "assistant", parts: [tool, lifecycle()] }} />,
    );
    assertEquals(html.includes("you approve your own calls"), false);
  });

  // These tests run in the reader view (NODE_ENV=production), where a tool call
  // is one plain line and its result never reaches the page. The approval card
  // names what is being decided, so it keeps the summary and the arguments; the
  // result and error stay behind the same guard the plain line applies.
  const decided: ChatDynamicToolPart = {
    ...tool,
    state: "output-available",
    output: { balance: "iban-secret" },
  };
  it("withholds the tool result from a reader even after the call is approved", () => {
    const html = renderToString(
      <Message
        message={{
          id: "a",
          role: "assistant",
          parts: [decided, lifecycle("submitted", "approved")],
        }}
      />,
    );
    assertStringIncludes(html, "Approved");
    assertStringIncludes(html, "recipient");
    assertEquals(html.includes("iban-secret"), false);
  });

  describe("in the builder's view", () => {
    useBuilderView();
    it("shows the tool result next to the decision", () => {
      const html = renderToString(
        <Message
          message={{
            id: "a",
            role: "assistant",
            parts: [decided, lifecycle("submitted", "approved")],
          }}
        />,
      );
      assertStringIncludes(html, "Approved");
      assertStringIncludes(html, "iban-secret");
    });
  });
});
