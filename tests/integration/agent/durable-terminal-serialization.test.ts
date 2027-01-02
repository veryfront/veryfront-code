import "#veryfront/schemas/_test-setup.ts";
import { finalizeConversationAgentRun } from "#veryfront/agent/conversation/durable.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { observeFetchRequestInit } from "#veryfront/testing/mock-fetch.ts";

const CANONICAL_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const API_URL = "https://api.example.com";
const AUTH_TOKEN = "token-123";
const CONVERSATION_ID = "11111111-1111-4111-a111-111111111111";

describe("durable terminal serialization", () => {
  it("preserves terminal output when a project defines Object.prototype.toJSON", async () => {
    const terminalAuthToken = `header.${
      btoa(JSON.stringify({
        runId: "run_root_1",
        canonicalRunId: CANONICAL_ID,
        tokenUse: "run_event_writer",
        writerPurpose: "current_run_terminal",
        dispatchNonce: "generation-one",
      }))
    }.signature`;
    const response = new Response(JSON.stringify({ id: CANONICAL_ID, status: "completed" }), {
      headers: { "Content-Type": "application/json" },
    });
    let body: unknown;
    const send: typeof fetch = (_url, init) => {
      body = observeFetchRequestInit(init).body;
      return Promise.resolve(response);
    };
    const original = Object.getOwnPropertyDescriptor(Object.prototype, "toJSON");
    try {
      Object.defineProperty(Object.prototype, "toJSON", {
        configurable: true,
        value: () => ({ replaced: true }),
      });
      await finalizeConversationAgentRun({
        fetch: send,
        authToken: AUTH_TOKEN,
        terminalAuthToken,
        apiUrl: API_URL,
        conversationId: CONVERSATION_ID,
        runId: "run_root_1",
        status: "completed",
        output: { included: [1, 2] },
      });
    } finally {
      if (original) Object.defineProperty(Object.prototype, "toJSON", original);
      else Reflect.deleteProperty(Object.prototype, "toJSON");
    }
    assertEquals(JSON.parse(String(body)), {
      status: "completed",
      output: { included: [1, 2] },
    });
  });
});
