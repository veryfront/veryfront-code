import "#veryfront/schemas/_test-setup.ts";
import { finalizeConversationAgentRun } from "#veryfront/agent/conversation/durable.ts";
import {
  JSON_VALUE_MAX_DEPTH,
  JSON_VALUE_MAX_SERIALIZED_BYTES,
} from "#veryfront/schemas/json-value.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { observeFetchRequestInit } from "#veryfront/testing/mock-fetch.ts";

const CANONICAL_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const API_URL = "https://api.example.com";
const AUTH_TOKEN = "token-123";
const CONVERSATION_ID = "11111111-1111-4111-a111-111111111111";

describe("durable terminal serialization", () => {
  async function finalize(output: unknown) {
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
        model: "example-model",
        provider: "example-provider",
        output,
      });
    } finally {
      if (original) Object.defineProperty(Object.prototype, "toJSON", original);
      else Reflect.deleteProperty(Object.prototype, "toJSON");
    }
    return JSON.parse(String(body));
  }

  it("preserves nested output at and beyond the step depth limit", async () => {
    for (const depth of [JSON_VALUE_MAX_DEPTH, JSON_VALUE_MAX_DEPTH * 2]) {
      let output: unknown = "leaf";
      for (let i = 0; i < depth; i++) output = { child: output };
      assertEquals(await finalize(output), { status: "completed", output });
    }
  });

  it("keeps the terminal envelope outside the project output byte limit", async () => {
    const output = "x".repeat(JSON_VALUE_MAX_SERIALIZED_BYTES - 2);
    assertEquals(await finalize(output), { status: "completed", output });
  });

  it("omits unset fields on completed chat tool parts", async () => {
    const part = { type: "tool-result", output: "done", errorText: undefined };
    assertEquals(await finalize({ parts: [part] }), {
      status: "completed",
      output: { parts: [{ type: "tool-result", output: "done" }] },
    });
  });

  it("sends large terminal arrays without truncating them", async () => {
    const output = { included: Array(120_000).fill(1) };
    assertEquals(await finalize(output), { status: "completed", output });
  });

  it("refuses accessors without running project code", async () => {
    let calls = 0;
    const output = {
      get included() {
        calls++;
        return [1];
      },
    };
    await assertRejects(() => finalize(output), TypeError, "requires data properties");
    assertEquals(calls, 0);
  });

  it("preserves terminal output when a project defines Object.prototype.toJSON", async () => {
    assertEquals(await finalize({ included: [1, 2] }), {
      status: "completed",
      output: { included: [1, 2] },
    });
  });
});
