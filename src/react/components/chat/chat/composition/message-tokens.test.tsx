import type { ChatMessage } from "#veryfront/agent/react";
import { assert, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { renderToString } from "react-dom/server";
import { Message } from "./message.tsx";

function render(usage: unknown, role: ChatMessage["role"] = "assistant") {
  return renderToString(
    <Message.Root message={{ id: "reply", role, parts: [], metadata: { usage } }}>
      <Message.Tokens />
    </Message.Root>,
  );
}
describe("Message.Tokens", () => {
  it("counts reasoning once and preserves the exact total in the accessible name", () => {
    const html = render({
      inputTokens: 900,
      outputTokens: 100,
      reasoningTokens: 76,
      cachedInputTokens: 500,
    });
    assertStringIncludes(html, 'aria-label="Token usage: 1076 total"');
    assertStringIncludes(html, ">1.1k<");
  });
  it("ignores non-numeric fields and leaves counts below one thousand unscaled", () => {
    const html = render({ inputTokens: "30", outputTokens: 999 });
    assertStringIncludes(html, 'aria-label="Token usage: 999 total"');
    assertStringIncludes(html, ">999<");
  });
  it("omits the control on user messages and replies without usable counts", () => {
    for (
      const html of [
        render({ inputTokens: 1 }, "user"),
        render({ outputTokens: 0 }),
        render(null),
        render("unavailable"),
      ]
    ) {
      assert(!html.includes("<button"));
    }
  });
});
