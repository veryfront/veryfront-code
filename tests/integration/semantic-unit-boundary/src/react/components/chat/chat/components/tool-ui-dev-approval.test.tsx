/**
 * The local chat's Approve and Deny buttons under `veryfront dev`. They post the decision, so these
 * tests stub `fetch` and live with the other component tests that touch the network.
 */
import * as React from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { JSDOM } from "npm:jsdom@28.0.0";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert";
import { describe, it } from "#veryfront/testing/bdd";
import { installComponentDom } from "#veryfront/testing/dom-globals.ts";
import { installMockFetch, restoreMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { unmountReactRoot } from "#veryfront/react/react-root.test-helpers.ts";
import type { ChatDynamicToolPart } from "#veryfront/agent/react";
import { Message } from "#veryfront/react/components/chat/chat/composition/message.tsx";

const tool: ChatDynamicToolPart = {
  type: "dynamic-tool",
  toolCallId: "transfer-1",
  toolName: "transfer_funds",
  state: "input-available",
  input: { amount: 25, currency: "EUR", recipient: "Alex" },
};

function openApproval(id: string, url: string) {
  return {
    type: "data-veryfront.input_request.lifecycle" as const,
    data: {
      action: "created",
      inputRequest: {
        id,
        toolCallId: tool.toolCallId,
        kind: "form",
        status: "open",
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
        metadata: { dev_decision_url: url },
      },
    },
  };
}

describe("dev approval buttons", () => {
  it("decide a call once, stay off once saved, and start fresh for the call's next approval", async () => {
    const url = "/_veryfront/dev/tool-approvals/6f1c2a52-6d36-4d0f-9f0f-6b5a1c0e2d11";
    const nextUrl = "/_veryfront/dev/tool-approvals/9a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d";
    const posts: Array<{ url: string; body: string }> = [];
    installMockFetch(
      ((input: string, init?: RequestInit) => {
        posts.push({ url: String(input), body: String(init?.body) });
        return Promise.resolve(new Response('{"ok":true}', { status: 200 }));
      }) as typeof fetch,
    );
    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
    const restore = installComponentDom(dom);
    const host = dom.window.document.getElementById("root") as unknown as HTMLElement;
    const root = createRoot(host);
    const buttons = () =>
      [...host.querySelectorAll("button")].filter((element) =>
        element.textContent === "Approve" || element.textContent === "Deny"
      ) as HTMLButtonElement[];
    try {
      const first = openApproval("approval-1", url);
      flushSync(() => {
        root.render(<Message message={{ id: "a", role: "assistant", parts: [tool, first] }} />);
      });
      assertEquals(buttons().length, 2);
      flushSync(() => buttons()[0]!.click());
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
      assertEquals(posts, [{ url, body: '{"decision":"approve"}' }]);
      // Saved: a second press would find nothing waiting, so the buttons stay off until the card updates.
      assert(buttons().every((button) => button.disabled));
      assertStringIncludes(host.textContent ?? "", "Decision saved.");

      // A host tool can open a second approval for the same call; its buttons start fresh.
      flushSync(() => {
        root.render(
          <Message
            message={{
              id: "a",
              role: "assistant",
              parts: [tool, first, openApproval("approval-2", nextUrl)],
            }}
          />,
        );
      });
      assertEquals(buttons().length, 2);
      assert(buttons().every((button) => !button.disabled));
    } finally {
      await unmountReactRoot(root);
      restore();
      restoreMockFetch();
    }
  });
});
