import type { ChatMessage } from "#veryfront/agent/react";
import { captureFormAnswer, formLifecyclePart } from "#veryfront/chat/form-answer.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { renderToString } from "react-dom/server";
import { VisitorForms } from "./visitor-forms.tsx";

const field = { type: "text", name: "city", label: "City", required: true };
function created(overrides: Record<string, unknown> = {}) {
  return captureFormAnswer({
    action: "created",
    inputRequest: {
      id: "request",
      runId: "run",
      conversationId: "thread",
      title: "Destination",
      kind: "form",
      status: "open",
      requestedResponderType: "human",
      fields: [field],
      answerToken: "fixture",
      ...overrides,
    },
  });
}

function chat(...events: unknown[]) {
  const message: ChatMessage = {
    id: "reply",
    role: "assistant",
    parts: events.map((data) => ({ type: formLifecyclePart, data })),
  };
  return { messages: [message], streamingMessageId: message.id, isLoading: true };
}

describe("VisitorForms", () => {
  it("only offers live requests on the active stream", () => {
    const current = chat(created());
    const render = (state: typeof current) =>
      renderToString(<VisitorForms api="/chat" chat={state} />);
    assert(render(current).includes("Destination"));
    assertEquals(render(structuredClone(current)), "");
    assertEquals(render({ ...current, isLoading: false }), "");
    assertEquals(render({ ...current, streamingMessageId: "next" }), "");
    assertEquals(renderToString(<VisitorForms chat={current} />), "");
  });

  it("rejects unsafe and ambiguous requests without hiding a valid sibling", () => {
    const requests = [
      { requestedResponderType: "agent" },
      { status: "closed" },
      { fields: [{ ...field, secret: true }] },
      { fields: [field, field] },
      { fields: [{ ...field, type: "radio", options: [] }] },
      { fields: [{ ...field, type: "confirm", details: [{ label: "Missing value" }] }] },
      { fields: Array.from({ length: 101 }, (_, i) => ({ ...field, name: String(i) })) },
    ].map((props, i) => created({ id: String(i), ...props }));
    const html = renderToString(
      <VisitorForms api="/chat" chat={chat(...requests, created({ title: "Valid" }))} />,
    );
    assert(!html.includes("Destination"));
    assert(html.includes("Valid"));
  });

  it("retires only the request named in the closing update", () => {
    const state = chat(created(), created({ id: "second", title: "Arrival" }), {
      action: "updated",
      inputRequest: { id: "request", status: "cancelled" },
    });
    const html = renderToString(<VisitorForms api="/chat" chat={state} />);
    assert(!html.includes("Destination"));
    assert(html.includes("Arrival"));
  });
});
