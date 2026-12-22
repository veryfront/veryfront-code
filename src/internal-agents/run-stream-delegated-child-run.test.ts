import "#veryfront/schemas/_test-setup.ts";
import { agent as createAgent } from "#veryfront/agent";
import { buildAgentDelegateTools } from "#veryfront/agent/runtime/agent-delegation.ts";
import { scriptedModel } from "#veryfront/agent/runtime/model-runtime.test-helpers.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { observeFetchRequestInit } from "#veryfront/testing/mock-fetch.ts";
import { AgentRunSessionManager } from "./session-manager.ts";
import {
  createRuntimeAgentStreamResponse,
  registerRuntimeChildRunAuthority,
  registerRuntimeInferenceCredential,
} from "./run-stream.ts";

const API_URL = "https://api.example.test";
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const PARENT_ID = "22222222-2222-4222-8222-222222222222";
const CHILD_ID = "33333333-3333-4333-8333-333333333333";
const STORED_ANSWER = "The balance is 42.";
const DELEGATE_CALL_ID = "delegate-1";

/** A run whose model delegates once to the billing agent and then answers. */
function delegatingRun() {
  let billingModelCalls = 0;
  const billingModelId = `anthropic/delegated-agent-${crypto.randomUUID()}`;
  const billing = createAgent({
    id: "billing",
    model: billingModelId,
    system: "Answer billing questions.",
    skills: false,
    resolveModelTransport: () => {
      billingModelCalls++;
      return {
        model: scriptedModel([{ text: "in-process answer" }], {
          modelId: billingModelId,
          provider: "anthropic",
          only: "stream",
        }),
      };
    },
  });
  const modelId = `anthropic/delegating-run-${crypto.randomUUID()}`;
  const model = scriptedModel([
    {
      toolCalls: [{
        id: DELEGATE_CALL_ID,
        name: "agent_billing",
        input: { input: "What is the balance?" },
      }],
    },
    { text: "done" },
  ], { modelId, provider: "anthropic", only: "stream" });
  const support = createAgent({
    id: "support",
    model: modelId,
    system: "Delegate billing questions.",
    skills: false,
    tools: buildAgentDelegateTools({
      delegates: ["billing"],
      resolveAgent: (id) => id === "billing" ? billing : undefined,
    }),
    maxSteps: 2,
    resolveModelTransport: () => ({ model }),
  });
  const input = {
    agentId: support.id,
    threadId: crypto.randomUUID(),
    runId: "run_parent",
    messages: [{ id: "user-1", role: "user", content: "What is my balance?" }],
    tools: [],
    context: [],
    forwardedProps: {},
  } as Parameters<typeof createRuntimeAgentStreamResponse>[0];
  return { support, input, model, billingModelCalls: () => billingModelCalls };
}

describe("delegate calls of a host-bound agent stream", () => {
  it("answers a delegate call from the child run the run API admits for it", async () => {
    const admissions: Array<Record<string, unknown>> = [];
    const { support, input, model, billingModelCalls } = delegatingRun();
    registerRuntimeChildRunAuthority(input, {
      apiUrl: API_URL,
      inferenceApiUrl: API_URL,
      projectId: PROJECT_ID,
      parentRunId: PARENT_ID,
      authToken: "parent-invocation",
      terminalToken: "parent-terminal",
      // The API already holds the finished child run of this tool call.
      fetch: ((input: URL | Request | string, init?: Parameters<typeof fetch>[1]) => {
        const body = observeFetchRequestInit(init).body;
        if (String(input) !== `${API_URL}/runs` || typeof body !== "string") {
          return Promise.resolve(Response.json({ error: "unexpected" }, { status: 500 }));
        }
        admissions.push(JSON.parse(body));
        return Promise.resolve(Response.json({
          id: CHILD_ID,
          status: "completed",
          project_id: PROJECT_ID,
          parent_run_id: PARENT_ID,
          target: { type: "agent", id: "billing" },
          conversation_id: "44444444-4444-4444-8444-444444444444",
          output_message_id: "55555555-5555-4555-8555-555555555555",
          output: { text: STORED_ANSWER, toolCalls: 0, status: "completed" },
        }, { status: 200, headers: { "Cache-Control": "no-store" } }));
      }) as typeof fetch,
    });

    const response = await createRuntimeAgentStreamResponse(input, support, {
      sessionManager: new AgentRunSessionManager(),
    });
    const body = await response.text();

    assertEquals(admissions, [{
      project_id: PROJECT_ID,
      target: { type: "agent", id: "billing" },
      parent_run_id: PARENT_ID,
      tool_call_id: DELEGATE_CALL_ID,
      input: { text: "What is the balance?" },
    }]);
    assertStringIncludes(body, STORED_ANSWER);
    assertEquals(billingModelCalls(), 0, "the delegated agent must not run inside the run");
    assertEquals(model.callCount, 2, "the delegating run continues after the delegate call");
  });

  it("refuses a delegate call when the run has model access but no binding for child runs", async () => {
    const { support, input, model, billingModelCalls } = delegatingRun();
    registerRuntimeInferenceCredential(input, "parent-inference");

    const response = await createRuntimeAgentStreamResponse(input, support, {
      sessionManager: new AgentRunSessionManager(),
    });
    const body = await response.text();

    assertStringIncludes(body, "This run cannot start a delegated agent run");
    assertEquals(billingModelCalls(), 0, "the delegated agent must not run inside the run");
    assertEquals(model.callCount, 2, "the delegating run continues after the refused call");
  });
});
