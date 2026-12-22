import * as React from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { JSDOM } from "npm:jsdom@28.0.0";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd";
import type { ChatDynamicToolPart } from "#veryfront/agent/react";
import { installMockFetch, restoreMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { waitFor } from "#veryfront/testing/deno-compat.ts";
import { unmountReactRoot } from "#veryfront/react/react-root.test-helpers.ts";
import { ToolCall } from "#veryfront/react/components/chat/chat/components/tool-ui.tsx";
import {
  ChatContextProvider,
  type ChatContextValue,
} from "#veryfront/react/components/chat/chat/contexts/chat-context.tsx";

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

describe("local integration consent", () => {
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
});
