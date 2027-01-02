/**
 * The placeholder a project API worker returns for an agent it cannot
 * resolve, and the handoff it carries for the host.
 *
 * @module agent/ag-ui/host-agent-handoff.test
 */
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createHostAgentHandoffResponse, takeHostAgentHandoff } from "./host-agent-handoff.ts";

function agUiRequest(): Request {
  return new Request("http://localhost/api/ag-ui", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      messages: [{ id: "msg-1", role: "user", parts: [{ type: "text", text: "hello" }] }],
    }),
  });
}

describe("agent/ag-ui/host-agent-handoff", () => {
  it("answers as an unknown agent and carries the named agent to the host", async () => {
    const request = agUiRequest();
    const response = createHostAgentHandoffResponse({ agentId: "assistant", request });

    assertEquals(response.status, 404);
    assertEquals(await response.clone().json(), { error: "Agent not found" });

    const handoff = takeHostAgentHandoff(response);
    assertEquals(handoff?.agentId, "assistant");
    assertEquals(handoff?.request, request);
    // A handoff is claimed at most once.
    assertEquals(takeHostAgentHandoff(response), undefined);
  });

  it("carries no agent id when the route named none", () => {
    // The host then resolves the app's agent for this request itself.
    const response = createHostAgentHandoffResponse({ request: agUiRequest() });
    const handoff = takeHostAgentHandoff(response);

    assertEquals(handoff !== undefined, true);
    assertEquals("agentId" in (handoff ?? {}), false);
    assertEquals(handoff?.agentId, undefined);
  });

  it("carries the context the worker resolved, and nothing when there is none", () => {
    const withContext = createHostAgentHandoffResponse({
      request: agUiRequest(),
      context: { accountId: "account-1" },
    });
    assertEquals(takeHostAgentHandoff(withContext)?.context, { accountId: "account-1" });

    const withoutContext = createHostAgentHandoffResponse({ request: agUiRequest() });
    assertEquals("context" in (takeHostAgentHandoff(withoutContext) ?? {}), false);
  });

  it("tells the host to save the chats of a durable route", () => {
    const request = agUiRequest();
    const durable = createHostAgentHandoffResponse({ request, durable: true });
    assertEquals(takeHostAgentHandoff(durable)?.durable, true);
    const plain = createHostAgentHandoffResponse({ request });
    assertEquals("durable" in (takeHostAgentHandoff(plain) ?? {}), false);
  });

  it("finds no handoff on a response that never carried one", () => {
    assertEquals(takeHostAgentHandoff(Response.json({ error: "Agent not found" })), undefined);
    assertEquals(takeHostAgentHandoff(null), undefined);
    assertEquals(takeHostAgentHandoff("not-a-response"), undefined);
  });
});
