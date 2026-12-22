// This test replaces the process fetch transport and host environment to observe
// every outbound request of a delegating run and of the runs below it, so it
// belongs in the semantic integration suite rather than a unit module.
import "#veryfront/schemas/_test-setup.ts";
import { agent as createAgent } from "#veryfront/agent";
import {
  executeLocalChild,
  observeAdmittedAgentToolCalls,
} from "#veryfront/agent/composition/local-child-execution.ts";
import { buildAgentDelegateTools } from "#veryfront/agent/runtime/agent-delegation.ts";
import { scriptedModel } from "#veryfront/agent/runtime/model-runtime.test-helpers.ts";
import type { Message } from "#veryfront/agent/types.ts";
import { deleteEnv, setEnv } from "#veryfront/compat/process.ts";
import { createDelegatedChildRunScope } from "#veryfront/internal-agents/delegated-child-run.ts";
import { AgentRunSessionManager } from "#veryfront/internal-agents/session-manager.ts";
import {
  createRuntimeAgentStreamResponse,
  registerRuntimeChildRunAuthority,
} from "#veryfront/internal-agents/run-stream.ts";
import { seedServedCatalogForTests } from "#veryfront/provider/veryfront-cloud/catalog-client.test-helpers.ts";
import { __resetVeryfrontCloudCatalogForTests } from "#veryfront/provider/veryfront-cloud/catalog-client.ts";
import { clearModelProviders } from "#veryfront/provider";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import {
  installMockFetch,
  observeFetchRequestInit,
  restoreMockFetch,
} from "#veryfront/testing/mock-fetch.ts";

const API_URL = "https://api.example.test";
const INFERENCE_URL = "https://inference.example.test";
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const PARENT_ID = "22222222-2222-4222-8222-222222222222";
const LEDGER_ANSWER = "The ledger shows 42.";
const encode = (value: unknown) => `test.${btoa(JSON.stringify(value))}.signature`;
const terminal = (runId: string, canonicalRunId: string) =>
  encode({
    tokenUse: "run_event_writer",
    writerPurpose: "current_run_terminal",
    runId,
    projectId: PROJECT_ID,
    canonicalRunId,
    dispatchNonce: `${runId}-generation`,
  });
const PARENT_TERMINAL = terminal("run_parent", PARENT_ID);
/** The runs the API admits, by the agent they target. */
const CHILD_RUNS: Record<string, { id: string; runId: string; parentId: string }> = {
  billing: {
    id: "33333333-3333-4333-8333-333333333333",
    runId: "run_billing",
    parentId: PARENT_ID,
  },
  ledger: {
    id: "66666666-6666-4666-8666-666666666666",
    runId: "run_ledger",
    parentId: "33333333-3333-4333-8333-333333333333",
  },
};

type Recorded = { url: string; headers: Headers; body: Record<string, unknown> };

function record(input: URL | Request | string, init?: Parameters<typeof fetch>[1]): Recorded {
  const observed = observeFetchRequestInit(init);
  const request = input instanceof Request ? input : undefined;
  return {
    url: request?.url ?? String(input),
    headers: new Headers(observed.headers ?? request?.headers),
    body: typeof observed.body === "string" ? JSON.parse(observed.body) : {},
  };
}

/** The run API: it admits one child run per target agent and records its events. */
function runApi() {
  const requests: Recorded[] = [];
  const cursors = new Map<string, { eventId: number; externalSequence: number }>();
  const send = ((input: URL | Request | string, init?: Parameters<typeof fetch>[1]) => {
    const request = record(input, init);
    requests.push(request);
    const path = request.url.slice(API_URL.length);
    if (path === "/runs") {
      const target = (request.body.target as { id: string }).id;
      const run = CHILD_RUNS[target]!;
      return Promise.resolve(Response.json({
        id: run.id,
        status: "running",
        project_id: PROJECT_ID,
        parent_run_id: run.parentId,
        target: { type: "agent", id: target },
        conversation_id: "44444444-4444-4444-8444-444444444444",
        output_message_id: "55555555-5555-4555-8555-555555555555",
      }, {
        status: 202,
        headers: {
          "Cache-Control": "no-store",
          "X-Veryfront-Run-Terminal-Token": terminal(run.runId, run.id),
          "X-Veryfront-Run-Invocation-Token": `${target}-invocation`,
          "X-Veryfront-Inference-Token": `${target}-inference`,
          "X-Veryfront-Run-Event-Token": `${target}-event`,
          "X-Veryfront-Run-Renewal-Token": `${target}-renewal`,
          "X-Veryfront-Run-Lease-Expires-At": new Date(Date.now() + 60_000).toISOString(),
          "X-Veryfront-Run-Event-Sequence": "0",
          "X-Veryfront-Run-External-Event-Sequence": "0",
        },
      }));
    }
    const run = Object.values(CHILD_RUNS).find((candidate) =>
      path.startsWith(`/runs/${candidate.id}/`)
    );
    if (run && path.endsWith("/events")) {
      const cursor = cursors.get(run.id) ?? { eventId: 0, externalSequence: 0 };
      cursors.set(run.id, cursor);
      const events = Array.isArray(request.body.events) ? request.body.events : [];
      cursor.eventId += events.length;
      // Only the externally visible lane advances the external sequence.
      if ("expected_previous_external_event_sequence" in request.body) {
        cursor.externalSequence += events.length;
      }
      const captures = (events as Record<string, unknown>[])
        .filter((event) => event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED")
        .map((event, index) => ({
          event_id: String(cursor.eventId - events.length + index + 1),
          project_id: PROJECT_ID,
          run_id: run.id,
          model_call_id: event.modelCallId,
        }));
      return Promise.resolve(Response.json({
        run_id: run.id,
        latest_event_id: cursor.eventId,
        latest_external_event_sequence: cursor.externalSequence,
        appended_count: events.length,
        ...(captures.length > 0 ? { model_call_captures: captures } : {}),
      }));
    }
    if (run && path.endsWith("/finalize")) {
      return Promise.resolve(Response.json({ id: run.id, status: "completed" }));
    }
    return Promise.resolve(Response.json({ error: `unexpected ${path}` }, { status: 500 }));
  }) as typeof fetch;
  return { requests, send };
}

/**
 * Every other outbound request of the process; model calls are the ones under
 * `/ai/`. The billing agent's first model call delegates to the ledger agent,
 * and every other model call answers in text.
 */
function installModelService(): Recorded[] {
  const requests: Recorded[] = [];
  const encoder = new TextEncoder();
  const stream = (chunks: unknown[]) =>
    new Response(
      new ReadableStream({
        start(controller) {
          for (const chunk of chunks) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
          }
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  installMockFetch(
    (async (input: URL | Request | string, init?: Parameters<typeof fetch>[1]) => {
      const request = record(input, init);
      if (!new URL(request.url).pathname.startsWith("/ai/")) {
        return Response.json({ data: [] });
      }
      requests.push(request);
      const sent = observeFetchRequestInit(init).body;
      const serialized = input instanceof Request
        ? await input.clone().text()
        : await new Response(sent).text();
      const delegates = serialized.includes('"agent_ledger"') &&
        !serialized.includes('"role":"tool"');
      return stream(
        delegates
          ? [{
            choices: [{
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: [{
                  index: 0,
                  id: "ledger-1",
                  type: "function",
                  function: {
                    name: "agent_ledger",
                    arguments: JSON.stringify({ input: "Read the ledger." }),
                  },
                }],
              },
              finish_reason: null,
            }],
          }, { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }]
          : [
            { choices: [{ delta: { content: LEDGER_ANSWER } }] },
            { choices: [{ finish_reason: "stop" }] },
          ],
      );
    }) as typeof fetch,
  );
  return requests;
}

describe("runs below a delegated child run", () => {
  beforeEach(seedServedCatalogForTests);
  afterEach(() => {
    restoreMockFetch();
    __resetVeryfrontCloudCatalogForTests();
    clearModelProviders();
    deleteEnv("VERYFRONT_API_TOKEN");
    deleteEnv("VERYFRONT_PROJECT_SLUG");
  });

  it("keeps the inference origin for an agent the delegated agent delegates to", async () => {
    setEnv("VERYFRONT_API_TOKEN", "ambient-project-token");
    setEnv("VERYFRONT_PROJECT_SLUG", "delegation-test-project");
    const api = runApi();
    const modelRequests = installModelService();
    const ledger = createAgent({
      id: "ledger",
      model: "veryfront-cloud/openai/gpt-test",
      system: "Read the ledger.",
      skills: false,
    });
    const billing = createAgent({
      id: "billing",
      model: "veryfront-cloud/openai/gpt-test",
      system: "Ask the ledger agent.",
      skills: false,
      tools: buildAgentDelegateTools({
        delegates: ["ledger"],
        resolveAgent: (id) => id === "ledger" ? ledger : undefined,
      }),
      maxSteps: 2,
    });
    const modelId = `anthropic/delegating-run-${crypto.randomUUID()}`;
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
      resolveModelTransport: () => ({
        model: scriptedModel([
          {
            toolCalls: [{
              id: "delegate-1",
              name: "agent_billing",
              input: { input: "What is the balance?" },
            }],
          },
          { text: "done" },
        ], { modelId, provider: "anthropic", only: "stream" }),
      }),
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
    registerRuntimeChildRunAuthority(input, {
      apiUrl: API_URL,
      inferenceApiUrl: INFERENCE_URL,
      projectId: PROJECT_ID,
      parentRunId: PARENT_ID,
      authToken: "parent-invocation",
      terminalToken: PARENT_TERMINAL,
      fetch: api.send,
    });

    const response = await createRuntimeAgentStreamResponse(input, support, {
      sessionManager: new AgentRunSessionManager(),
    });
    const body = await response.text();

    assertStringIncludes(body, LEDGER_ANSWER);
    const admissions = api.requests.filter((request) => request.url === `${API_URL}/runs`);
    assertEquals(
      admissions.map((request) => [
        (request.body.target as { id: string }).id,
        request.body.parent_run_id,
      ]),
      [["billing", PARENT_ID], ["ledger", CHILD_RUNS.billing!.id]],
      "each delegate call must be admitted as a child of the run that made it",
    );
    const ledgerModelCalls = modelRequests.filter((request) =>
      request.headers.get("Authorization") === "Bearer ledger-inference"
    );
    assert(ledgerModelCalls.length > 0, "the ledger agent must call its model as its own run");
    assertEquals(
      modelRequests.map((request) => new URL(request.url).origin),
      modelRequests.map(() => INFERENCE_URL),
      "every model call below the delegating run must use the inference origin",
    );
    assertEquals(
      api.requests.map((request) => new URL(request.url).origin),
      api.requests.map(() => API_URL),
      "every child run request must use the run API origin",
    );
  });

  for (const ending of ["the run's delegation scope closes", "the run is aborted"] as const) {
    it(`stops waiting to admit a child run when ${ending}`, async () => {
      let attempts = 0;
      let ranInProcess = false;
      const firstAttempt = Promise.withResolvers<void>();
      const run = new AbortController();
      const scope = createDelegatedChildRunScope({
        apiUrl: API_URL,
        inferenceApiUrl: INFERENCE_URL,
        projectId: PROJECT_ID,
        parentRunId: PARENT_ID,
        authToken: "parent-invocation",
        terminalToken: PARENT_TERMINAL,
        toolStartWaitMs: 1_500,
        // The delegating tool call is never recorded, so every admission conflicts.
        fetch: (() => {
          attempts++;
          firstAttempt.resolve();
          return Promise.resolve(Response.json({ status: 409 }, { status: 409 }));
        }) as typeof fetch,
      }, run.signal);
      const toolInput = { input: "What is the balance?" };
      const outcome = scope.run(async () => {
        await observeAdmittedAgentToolCalls(
          {
            id: "assistant-turn-1",
            role: "assistant",
            parts: [{
              type: "tool-call",
              toolCallId: "delegate-1",
              toolName: "agent_billing",
              args: toolInput,
            }],
          } as unknown as Message,
        );
        return await executeLocalChild({
          agentId: "billing",
          input: toolInput.input,
          toolName: "agent_billing",
          toolInput,
          context: { toolCallId: "delegate-1" },
          execute: () => {
            ranInProcess = true;
            return Promise.resolve({ text: "in-process answer", status: "completed" });
          },
        });
      }).then(() => "admitted", () => "refused");

      await firstAttempt.promise;
      if (ending === "the run is aborted") run.abort();
      else scope.close();
      const attemptsAtEnd = attempts;

      assertEquals(await outcome, "refused");
      assertEquals(attempts, attemptsAtEnd, "no admission may be sent after the run ended");
      assertEquals(ranInProcess, false);
    });
  }
});
