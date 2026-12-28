import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { JSDOM } from "npm:jsdom@28.0.0";
import type { ChatMessage } from "#veryfront/agent/react";
import { useChat } from "#veryfront/agent/react/use-chat/use-chat.ts";
import { unmountReactRoot } from "#veryfront/react/react-root.test-helpers.ts";
import { installComponentDom } from "#veryfront/testing/dom-globals.ts";
import { installMockFetch, restoreMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";

const question = (id: string, text: string) =>
  ({ id, role: "user", metadata: {}, parts: [{ type: "text", text }] }) as ChatMessage;
const answer = (id: string, text: string) =>
  ({ id, role: "assistant", metadata: {}, parts: [{ type: "text", text }] }) as ChatMessage;

/** Install the browser globals the hook needs. */
function installListDom(dom: JSDOM): () => void {
  return installComponentDom(dom, { windowGlobals: ["self"] });
}

describe("useChat across renders", () => {
  it("posts to the current api and re-reads branches after an edit", async () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      url: "https://example.com/",
    });
    const restore = installListDom(dom);
    const urls: string[] = [];
    installMockFetch(
      ((input: RequestInfo | URL) => {
        urls.push(input instanceof Request ? input.url : String(input));
        return Promise.resolve(new Response("unavailable", { status: 503 }));
      }) as typeof fetch,
    );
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
      restoreMockFetch();
      if (root) await unmountReactRoot(root);
      restore();
    }
  });
});
