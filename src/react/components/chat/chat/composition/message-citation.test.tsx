import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { JSDOM } from "npm:jsdom@28.0.0";
import { unmountReactRoot } from "#veryfront/react/react-root.test-helpers.ts";
import { installComponentDom } from "#veryfront/testing/dom-globals.ts";
import { renderToString } from "react-dom/server";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert";
import { describe, it } from "#veryfront/testing/bdd";
import type { ChatMessage } from "#veryfront/agent/react";
import {
  type MarkdownElementRendererProps,
  type MarkdownRendererProps,
  MarkdownRendererProvider,
} from "../../markdown.tsx";
import { Message } from "./message.tsx";

const message: ChatMessage = {
  id: "book-answer",
  role: "assistant",
  parts: [
    { type: "text", text: '"a perpendicular side ladder" [1] (p. 52)' },
    {
      type: "source-document",
      sourceId: "opaque-passage",
      mediaType: "text/plain",
      title: "moby-dick-100.pdf",
      page: 52,
      passage: "a perpendicular side ladder, like those used in mounting a ship",
    },
  ],
};

// A renderer honoring the public element-override contract. Core need not own
// a Markdown parser to attach citations to the parser's semantic elements.
function Renderer({ source, components }: MarkdownRendererProps) {
  const P = components?.p ?? "p";
  return <P>{source}</P>;
}

function render(composed = false, answer = message) {
  return renderToString(
    <MarkdownRendererProvider renderer={Renderer}>
      <Message.Root message={answer}>
        <Message.Content>
          {composed ? (part) => <Message.Part part={part} /> : undefined}
        </Message.Content>
      </Message.Root>
    </MarkdownRendererProvider>,
  );
}

describe("message inline knowledge citations", () => {
  for (const composed of [false, true]) {
    it(`renders a page chip in the ${composed ? "composed" : "preset"} answer`, () => {
      const html = render(composed);
      assertStringIncludes(html, "<button");
      assertStringIncludes(html, "p. 52");
      assertEquals(html.includes("[1]"), false);
    });
  }

  it("presents a grouped marker as one chip with all cited pages in marker order", () => {
    const html = render(false, {
      ...message,
      parts: [
        { type: "text", text: "quote [2, 1] and another [1,3]" },
        message.parts[1]!,
        { type: "source-document", sourceId: "another", title: "Moby-Dick", page: 53 },
      ],
    });
    assertStringIncludes(html, "p. 53, 52");
    assertEquals(html.match(/<button/g)?.length, 1);
    assertStringIncludes(html, "[1,3]");
  });

  it("numbers only native sources, even when a tool also returns documents", () => {
    const html = render(false, {
      ...message,
      parts: [
        {
          type: "tool-result",
          toolName: "search",
          toolCallId: "search-1",
          result: { documents: [{ title: "Unrelated" }] },
        },
        { type: "text", text: "quote [1] unknown [2]" },
        message.parts[1]!,
      ],
    });
    assertStringIncludes(html, "p. 52");
    assertStringIncludes(html, "unknown [2]");
  });

  it("preserves unknown markers and never nests citation buttons inside links or code", () => {
    function NestedRenderer({ components }: MarkdownRendererProps) {
      const P = components?.p ?? "p";
      return (
        <P>
          <em>quote [1]</em>
          <code>[1]</code>
          <a href="/book">[1]</a> unknown [9]
        </P>
      );
    }
    const html = renderToString(
      <MarkdownRendererProvider renderer={NestedRenderer}>
        <Message.Root message={message}>
          <Message.Content />
        </Message.Root>
      </MarkdownRendererProvider>,
    );
    assertStringIncludes(html, "<em>quote <");
    assertStringIncludes(html, "p. 52");
    assertStringIncludes(html, "<code>[1]</code>");
    assertStringIncludes(html, '<a href="/book">[1]</a>');
    assertStringIncludes(html, "unknown [9]");
  });

  it("keeps the open passage across new override maps", async () => {
    const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "https://example.com/" });
    const restore = installComponentDom(dom, {
      windowGlobals: ["self", "innerWidth", "innerHeight"],
    });
    const root = createRoot(document.getElementById("root")!);
    function Paragraph({ children }: MarkdownElementRendererProps) {
      return <p className="custom">{children}</p>;
    }
    const draw = () =>
      flushSync(() =>
        root.render(
          <MarkdownRendererProvider renderer={Renderer}>
            <Message.Root message={message}>
              <Message.Content markdownComponents={{ p: Paragraph }} />
            </Message.Root>
          </MarkdownRendererProvider>,
        )
      );
    try {
      draw();
      const trigger = document.querySelector<HTMLButtonElement>("p.custom button");
      assert(trigger);
      flushSync(() => trigger.click());
      assertEquals(trigger.getAttribute("aria-expanded"), "true");
      draw();
      assertEquals(
        document.querySelector("p.custom button")?.getAttribute("aria-expanded"),
        "true",
      );
    } finally {
      await unmountReactRoot(root);
      restore();
      dom.window.close();
    }
  });

  it("keeps the explicit plain-source contract without an installed renderer", () => {
    const html = renderToString(
      <Message.Root message={message}>
        <Message.Content />
      </Message.Root>,
    );
    assertStringIncludes(html, "[1]");
    assertEquals(html.includes("<button"), false);
  });
});
