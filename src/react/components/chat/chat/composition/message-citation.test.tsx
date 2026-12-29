import { renderToString } from "react-dom/server";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert";
import { describe, it } from "#veryfront/testing/bdd";
import type { ChatMessage } from "#veryfront/agent/react";
import { type MarkdownRendererProps, MarkdownRendererProvider } from "../../markdown.tsx";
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

function render(composed = false) {
  return renderToString(
    <MarkdownRendererProvider renderer={Renderer}>
      <Message.Root message={message}>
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
