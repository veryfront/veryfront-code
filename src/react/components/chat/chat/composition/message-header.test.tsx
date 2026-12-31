import { assert, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { renderToString } from "react-dom/server";
import { Message } from "./message.tsx";

function render(metadata: Record<string, unknown>, label?: string) {
  return renderToString(
    <Message.Root
      message={{ id: "m", role: "assistant", parts: [], metadata, createdAt: "invalid" }}
    >
      <Message.Header.Name>{label}</Message.Header.Name>
      <Message.Header.Timestamp data-time="present" />
    </Message.Root>,
  );
}
describe("Message.Header", () => {
  it("prefers an explicit label, then the agent name, then a usable id", () => {
    const metadata = { agentName: "Editor", agentId: "editor-v2" };
    assertStringIncludes(render(metadata, "Guest"), ">Guest<");
    assertStringIncludes(render(metadata), ">Editor<");
    assertStringIncludes(render({ ...metadata, agentName: "  " }), ">editor-v2<");
  });
  it("does not display malformed metadata or invalid dates", () => {
    const html = render({ agentName: 42, agentId: " " });
    assertStringIncludes(html, ">Assistant<");
    assert(!html.includes("data-time"));
  });
});
