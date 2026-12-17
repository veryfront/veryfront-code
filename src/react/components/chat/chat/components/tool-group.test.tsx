import { renderToString } from "react-dom/server";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { JSDOM } from "npm:jsdom@28.0.0";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert";
import { describe, it } from "#veryfront/testing/bdd";
import type { ChatDynamicToolPart, ChatMessage } from "#veryfront/agent/react";
import { unmountReactRoot } from "#veryfront/react/react-root.test-helpers.ts";
import { Message } from "../composition/message.tsx";
import { combineToolRuns } from "./tool-group.tsx";
import type { PartGroup } from "../utils/message-parts.ts";

function toolPart(id: string, toolName: string, state = "output-available"): ChatDynamicToolPart {
  return {
    type: "dynamic-tool",
    toolCallId: id,
    toolName,
    state: state as ChatDynamicToolPart["state"],
    input: { query: "Bildad" },
    output: state === "output-available"
      ? { data: [{ path: "knowledge/source-c2b8937d.md" }] }
      : undefined,
  };
}

function assistant(parts: ChatMessage["parts"]): ChatMessage {
  return { id: "m-1", role: "assistant", metadata: {}, parts } as ChatMessage;
}

function installDom(): { host: HTMLElement; restore: () => void } {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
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

describe("combined tool calls", () => {
  it("folds consecutive calls into one row and opens to each call", async () => {
    const { host, restore } = installDom();
    const root = createRoot(host);
    try {
      flushSync(() =>
        root.render(
          <Message.Root
            message={assistant([
              toolPart("t1", "veryfront__search_knowledge"),
              toolPart("t2", "veryfront__get_file"),
              { type: "text", text: "Bildad offers the 777th lay." },
            ])}
          >
            <Message.Content />
          </Message.Root>,
        )
      );
      const toggle = host.querySelector("button[aria-expanded]");
      assert(toggle, "the combined row is a button");
      assertEquals(toggle.textContent, "Searched knowledge, read file · 2");
      assertEquals(toggle.getAttribute("aria-expanded"), "false");
      assertEquals(toggle.querySelector("div, p"), null, "the row's line is phrasing content");
      assertEquals(host.textContent?.includes("knowledge/source"), false);

      flushSync(() => (toggle as unknown as { click: () => void }).click());
      assertEquals(toggle.getAttribute("aria-expanded"), "true");
      const regionId = toggle.getAttribute("aria-controls");
      assert(regionId, "the open row points at the calls it shows");
      assert(host.querySelector(`[id="${regionId}"]`), "the controlled region exists");
      assertStringIncludes(host.textContent ?? "", "Searched knowledge");
      assertStringIncludes(host.textContent ?? "", "Read file");
      assertEquals(host.textContent?.includes("knowledge/source"), false);
    } finally {
      await unmountReactRoot(root);
      restore();
    }
  });

  it("leaves a single call as its own line", () => {
    const html = renderToString(
      <Message.Root message={assistant([toolPart("t1", "veryfront__search_knowledge")])}>
        <Message.Content />
      </Message.Root>,
    );
    assertStringIncludes(html, "Searched knowledge");
    assertEquals(html.includes("aria-expanded"), false);
  });

  it("keeps calls apart when text sits between them, and child-agent cards out of a run", () => {
    const parts: PartGroup[] = [
      { type: "tool", tool: toolPart("t1", "search_docs") },
      { type: "text", content: "Looking further." },
      { type: "tool", tool: toolPart("t2", "search_docs") },
      { type: "tool", tool: toolPart("t3", "invoke_agent") },
      { type: "tool", tool: toolPart("t4", "search_docs") },
    ];
    assertEquals(combineToolRuns(parts, 0).map((item) => item.type), [
      "part",
      "part",
      "part",
      "part",
      "part",
    ]);
  });

  it("folds across step markers that render nothing, but not across a visible step", () => {
    const parts: PartGroup[] = [
      { type: "tool", tool: toolPart("t1", "search_docs") },
      { type: "step", stepIndex: 0, isComplete: true },
      { type: "tool", tool: toolPart("t2", "search_docs") },
    ];
    assertEquals(combineToolRuns(parts, 1).map((item) => item.type), ["tools"]);
    assertEquals(combineToolRuns(parts, 2).map((item) => item.type), ["part", "part", "part"]);
  });

  it("leaves a composed Message.Content's parts as they are", () => {
    const seen: string[] = [];
    renderToString(
      <Message.Root
        message={assistant([toolPart("t1", "search_docs"), toolPart("t2", "search_docs")])}
      >
        <Message.Content>
          {(part: PartGroup, i: number) => {
            seen.push(part.type);
            return <span key={i} />;
          }}
        </Message.Content>
      </Message.Root>,
    );
    assertEquals(seen, ["tool", "tool"]);
  });
});
