// This test replaces the process fetch transport and host environment to observe
// every outbound request of a delegating run, so it belongs in the semantic
// integration suite rather than a unit module.
import "#veryfront/schemas/_test-setup.ts";
import { agent as createAgent } from "#veryfront/agent";
import { buildAgentDelegateTools } from "#veryfront/agent/runtime/agent-delegation.ts";
import { scriptedModel } from "#veryfront/agent/runtime/model-runtime.test-helpers.ts";
import { withVeryfrontPlatformRemoteTools } from "#veryfront/server/handlers/request/agent-stream.handler.ts";
import { deleteEnv, setEnv } from "#veryfront/compat/process.ts";
import { AgentRunSessionManager } from "#veryfront/internal-agents/session-manager.ts";
import {
  createRuntimeAgentStreamResponse,
  registerRuntimeChildRunAuthority,
  registerRuntimeInferenceCredential,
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
const CHILD_ID = "33333333-3333-4333-8333-333333333333";
const CHILD_ANSWER = "The balance is 42.";
const DELEGATE_CALL_ID = "delegate-1";
const encode = (value: unknown) => `test.${btoa(JSON.stringify(value))}.signature`;
const PARENT_TERMINAL = encode({
  tokenUse: "run_event_writer",
  writerPurpose: "current_run_terminal",
  runId: "run_parent",
  projectId: PROJECT_ID,
  canonicalRunId: PARENT_ID,
  dispatchNonce: "parent-generation",
});
const CHILD_TERMINAL = encode({
  tokenUse: "run_event_writer",
  writerPurpose: "current_run_terminal",
  runId: "run_child",
  projectId: PROJECT_ID,
  canonicalRunId: CHILD_ID,
  dispatchNonce: "child-generation",
});

type Recorded = { url: string; headers: Headers; body: Record<string, unknown> };
type ListParams = { cursor?: string; _meta?: Record<string, unknown> };

function record(input: URL | Request | string, init?: Parameters<typeof fetch>[1]): Recorded {
  const observed = observeFetchRequestInit(init);
  const request = input instanceof Request ? input : undefined;
  return {
    url: request?.url ?? String(input),
    headers: new Headers(observed.headers ?? request?.headers),
    body: typeof observed.body === "string" ? JSON.parse(observed.body) : {},
  };
}

/**
 * The platform API as the delegating run's host sees it. It answers the first
 * `toolStartPending` admissions as it does while the delegating run's tool call
 * is not recorded yet.
 */
function platformApi(
  options: { toolStartPending?: number; catalogError?: number; largeCatalog?: boolean } = {},
) {
  const requests: Recorded[] = [];
  let eventId = 0;
  let externalSequence = 0;
  let toolStartPending = options.toolStartPending ?? 0;
  const send = ((input: URL | Request | string, init?: Parameters<typeof fetch>[1]) => {
    const request = record(input, init);
    requests.push(request);
    const path = request.url.slice(API_URL.length);
    if (path === `/projects/${PROJECT_ID}/mcp` && request.body.method === "tools/list") {
      if (options.catalogError) {
        return Promise.resolve(
          new Response("private refusal details", { status: options.catalogError }),
        );
      }
      const params = request.body.params as ListParams | undefined;
      if (options.largeCatalog && params?.cursor === "next") {
        const bounded = params._meta?.["veryfront/max-tool-schema-bytes"] === 16_384;
        const inputSchema = bounded
          ? { type: "object", properties: {} }
          : { type: "object", description: "x".repeat(23_000) };
        return Promise.resolve(Response.json({
          jsonrpc: "2.0",
          id: request.body.id,
          result: { tools: [{ name: "create_agent", description: "Create", inputSchema }] },
        }));
      }
      return Promise.resolve(Response.json({
        jsonrpc: "2.0",
        id: request.body.id,
        result: {
          ...(options.largeCatalog ? { nextCursor: "next" } : {}),
          tools: ["create_file", "delete_file"].map((name) => ({
            name,
            description: name,
            inputSchema: { type: "object", properties: { path: { type: "string" } } },
          })),
        },
      }));
    }
    if (path === "/runs" && toolStartPending > 0) {
      toolStartPending--;
      return Promise.resolve(Response.json({
        status: 409,
        detail: `Parent run has not started tool call ${DELEGATE_CALL_ID}`,
      }, { status: 409 }));
    }
    if (path === "/runs") {
      return Promise.resolve(Response.json({
        id: CHILD_ID,
        status: "running",
        project_id: PROJECT_ID,
        parent_run_id: PARENT_ID,
        target: { type: "agent", id: "billing" },
        conversation_id: "44444444-4444-4444-8444-444444444444",
        output_message_id: "55555555-5555-4555-8555-555555555555",
      }, {
        status: 202,
        headers: {
          "Cache-Control": "no-store",
          "X-Veryfront-Run-Terminal-Token": CHILD_TERMINAL,
          "X-Veryfront-Run-Invocation-Token": "child-invocation",
          "X-Veryfront-Inference-Token": "child-inference",
          "X-Veryfront-Run-Event-Token": "child-event",
          "X-Veryfront-Run-Renewal-Token": "child-renewal",
          "X-Veryfront-Run-Lease-Expires-At": new Date(Date.now() + 60_000).toISOString(),
          "X-Veryfront-Run-Event-Sequence": "0",
          "X-Veryfront-Run-External-Event-Sequence": "0",
        },
      }));
    }
    if (path === `/runs/${CHILD_ID}/events`) {
      const events = Array.isArray(request.body.events) ? request.body.events : [];
      eventId += events.length;
      // Only the externally visible lane advances the external sequence.
      if ("expected_previous_external_event_sequence" in request.body) {
        externalSequence += events.length;
      }
      const captures = (events as Record<string, unknown>[])
        .filter((event) => event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED")
        .map((event, index) => ({
          event_id: String(eventId - events.length + index + 1),
          project_id: PROJECT_ID,
          run_id: CHILD_ID,
          model_call_id: event.modelCallId,
        }));
      return Promise.resolve(Response.json({
        run_id: CHILD_ID,
        latest_event_id: eventId,
        latest_external_event_sequence: externalSequence,
        appended_count: events.length,
        ...(captures.length > 0 ? { model_call_captures: captures } : {}),
      }));
    }
    if (path === `/runs/${CHILD_ID}/finalize`) {
      return Promise.resolve(Response.json({ id: CHILD_ID, status: "completed" }));
    }
    return Promise.resolve(Response.json({ error: `unexpected ${path}` }, { status: 500 }));
  }) as typeof fetch;
  return { requests, send };
}

/**
 * Every other outbound request of the process. Model calls are the ones under
 * `/ai/`, and the model service answers only the child run's own model access.
 */
function installModelService(): Recorded[] {
  const requests: Recorded[] = [];
  const encoder = new TextEncoder();
  installMockFetch(
    (async (input: URL | Request | string, init?: Parameters<typeof fetch>[1]) => {
      const request = record(input, init);
      if (new URL(request.url).pathname.startsWith("/ai/")) {
        const payload = input instanceof Request
          ? await input.clone().text()
          : await new Response(observeFetchRequestInit(init).body).text();
        requests.push({ ...request, body: JSON.parse(payload) });
      }
      if (request.headers.get("Authorization") !== "Bearer child-inference") {
        return Promise.resolve(Response.json({ error: "unauthorized" }, { status: 401 }));
      }
      return Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode(
                `data: ${JSON.stringify({ choices: [{ delta: { content: CHILD_ANSWER } }] })}\n\n`,
              ));
              controller.enqueue(
                encoder.encode('data: {"choices":[{"finish_reason":"stop"}]}\n\n'),
              );
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              controller.close();
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
      );
    }) as typeof fetch,
  );
  return requests;
}

function delegatingRun(
  options: { resumeDelegateCall?: boolean; platform?: boolean; coordinatorTool?: boolean } = {},
) {
  const billing = createAgent({
    id: "billing",
    model: "veryfront-cloud/openai/gpt-test",
    system: "Answer billing questions.",
    ...(options.platform ? { tools: { veryfront__create_file: true as const } } : {}),
    skills: false,
  });
  const modelId = `anthropic/delegating-run-${crypto.randomUUID()}`;
  const delegateInput = { input: "What is the balance?" };
  // A resumed run already holds its delegate call; the model only continues after it.
  const model = scriptedModel(
    options.resumeDelegateCall ? [{ text: "done" }] : [
      { toolCalls: [{ id: DELEGATE_CALL_ID, name: "agent_billing", input: delegateInput }] },
      { text: "done" },
    ],
    { modelId, provider: "anthropic", only: "stream" },
  );
  const support = createAgent({
    id: "support",
    model: modelId,
    system: "Delegate billing questions.",
    skills: false,
    tools: {
      ...(options.coordinatorTool ? { veryfront__list_files: true as const } : {}),
      ...buildAgentDelegateTools({
        delegates: ["billing"],
        resolveAgent: (id) => id === "billing" ? billing : undefined,
      }),
    },
    maxSteps: 2,
    resolveModelTransport: () => ({ model }),
  });
  const input = {
    agentId: support.id,
    threadId: crypto.randomUUID(),
    runId: "run_parent",
    messages: [
      { id: "user-1", role: "user", content: "What is my balance?" },
      ...(options.resumeDelegateCall
        // The parked turn made two delegate calls; only the first one finished.
        ? [{
          id: "assistant-1",
          role: "assistant",
          toolCalls: ["delegate-0", DELEGATE_CALL_ID].map((id) => ({
            id,
            type: "function",
            function: { name: "agent_billing", arguments: JSON.stringify(delegateInput) },
          })),
        }, {
          id: "tool-1",
          role: "tool",
          toolCallId: "delegate-0",
          content: "The balance was 41.",
        }]
        : []),
    ],
    ...(options.resumeDelegateCall
      ? { resumeToolCall: { id: DELEGATE_CALL_ID, name: "agent_billing", input: delegateInput } }
      : {}),
    tools: [],
    context: [],
    forwardedProps: {},
  } as Parameters<typeof createRuntimeAgentStreamResponse>[0];
  return { support, input, model };
}

describe("delegated agent on the project server agent stream", () => {
  beforeEach(seedServedCatalogForTests);
  afterEach(() => {
    restoreMockFetch();
    __resetVeryfrontCloudCatalogForTests();
    clearModelProviders();
    deleteEnv("VERYFRONT_API_TOKEN");
    deleteEnv("VERYFRONT_PROJECT_SLUG");
  });

  for (
    const scenario of [
      { name: "loads the specialist's declared platform tool when the coordinator has none" },
      {
        name: "keeps the specialist's file tool when a later page has an oversized input schema",
        largeCatalog: true,
      },
      {
        name: "uses the specialist's selection independently of the coordinator's",
        coordinatorTool: true,
      },
      {
        name: "keeps additive integration grants separate from the specialist's selection",
        overrides: { allowedTools: ["outlook__get_email"] },
      },
      {
        name: "reports a tool excluded by the run allowlist",
        overrides: { toolAllowlist: ["agent_billing"] },
        excluded: true,
      },
      {
        name: "admits an allowlisted child tool the coordinator does not select",
        coordinatorTool: true,
        overrides: {
          toolAllowlist: ["agent_billing", "veryfront__list_files", "veryfront__create_file"],
        },
      },
      {
        name: "preserves an existing remote cap across coordinator discovery and additive grants",
        coordinatorTool: true,
        existingCap: true,
        overrides: { allowedTools: ["veryfront__create_file"] },
        excluded: true,
      },
      ...[401, 403, 500].map((catalogError) => ({
        name: `reports child catalog HTTP ${catalogError} without exposing response details`,
        catalogError,
      })),
    ] as const
  ) {
    it(scenario.name, async () => {
      deleteEnv("VERYFRONT_API_TOKEN");
      deleteEnv("VERYFRONT_PROJECT_SLUG");
      const catalogError = "catalogError" in scenario ? scenario.catalogError : undefined;
      const api = platformApi({ catalogError, largeCatalog: "largeCatalog" in scenario });
      const calls = installModelService();
      const coordinatorTool = "coordinatorTool" in scenario;
      const { support, input, model } = delegatingRun({ platform: true, coordinatorTool });
      if ("overrides" in scenario) input.forwardedProps = { runtimeOverrides: scenario.overrides };
      if ("existingCap" in scenario) {
        Object.assign(support.config, { __vfAllowedRemoteTools: ["veryfront__list_files"] });
      }
      const coordinator = coordinatorTool
        ? await withVeryfrontPlatformRemoteTools({
          agent: support,
          token: "parent-invocation",
          projectId: PROJECT_ID,
          ownRemoteToolSource: () => ({
            id: "veryfront-platform-mcp",
            listTools: async () => [{
              name: "list_files",
              description: "List files",
              parameters: { type: "object", properties: {} },
            }],
            executeTool: async () => ({}),
          }),
        })
        : support;
      registerRuntimeChildRunAuthority(input, {
        apiUrl: API_URL,
        inferenceApiUrl: INFERENCE_URL,
        projectId: PROJECT_ID,
        parentRunId: PARENT_ID,
        authToken: "parent-invocation",
        terminalToken: PARENT_TERMINAL,
        fetch: api.send,
      });

      const response = await createRuntimeAgentStreamResponse(input, coordinator, {
        sessionManager: new AgentRunSessionManager(),
      });
      const body = await response.text();
      const finalized = api.requests.find((r) => r.url.endsWith("/finalize"));
      assert(finalized);
      if (coordinatorTool) {
        assert(model.toolNames(0).includes("veryfront__list_files"));
        assert(!model.toolNames(0).includes("veryfront__create_file"));
      }
      if ("excluded" in scenario) {
        assertStringIncludes(body, "catalog does not offer the requested tools for this run");
        assertStringIncludes(body, "veryfront__create_file");
        assertEquals(calls.length, 0);
        assertEquals(finalized.body.status, "failed");
      } else if (catalogError) {
        assertStringIncludes(body, "Veryfront platform tool catalog");
        assertStringIncludes(body, String(catalogError));
        const reason = catalogError === 500 ? "could not be read" : "refused access for this run";
        assertStringIncludes(body, `${reason} (HTTP ${catalogError})`);
        assertEquals(body.includes("private refusal details"), false);
        assertEquals(body.includes("VERYFRONT_API_KEY"), false);
        assertEquals(calls.length, 0);
        assertEquals(finalized.body.status, "failed");
      } else {
        assertEquals(finalized.body.status, "completed", JSON.stringify(finalized.body.error));
        assertStringIncludes(body, CHILD_ANSWER);
        const tools = JSON.stringify(calls[0]?.body.tools ?? []);
        assertStringIncludes(tools, "veryfront__create_file");
        assertEquals(tools.includes("delete_file"), false);
      }
      const listings = api.requests.filter((r) => r.body.method === "tools/list");
      assert(listings.length > 0);
      if ("largeCatalog" in scenario) {
        const pages = listings.map((listing) => listing.body.params as ListParams | undefined);
        assert(pages.some((page) => page?.cursor === "next"));
        for (const page of pages) {
          assertEquals(page?._meta?.["veryfront/max-tool-schema-bytes"], 16_384);
        }
      }
      for (const listing of listings) {
        assertEquals(listing.url, `${API_URL}/projects/${PROJECT_ID}/mcp`);
        assert(listing.headers.get("Authorization") === "Bearer child-invocation");
        assert(!listing.headers.has("X-Veryfront-Run-Terminal-Token"));
        assert(!listing.headers.has("X-Veryfront-Run-Event-Token"));
      }
    });
  }

  it("runs the delegate as a child run with the child's own model access", async () => {
    setEnv("VERYFRONT_API_TOKEN", "ambient-project-token");
    setEnv("VERYFRONT_PROJECT_SLUG", "delegation-test-project");
    const api = platformApi();
    const modelRequests = installModelService();
    const { support, input } = delegatingRun();
    registerRuntimeChildRunAuthority(input, {
      apiUrl: API_URL,
      inferenceApiUrl: API_URL,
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

    const admissions = api.requests.filter((request) => request.url === `${API_URL}/runs`);
    assertEquals(admissions.length, 1, "the delegate call must be admitted as one child run");
    const admission = admissions[0]!;
    assertEquals(admission.headers.get("Authorization"), "Bearer parent-invocation");
    assertEquals(admission.headers.get("X-Veryfront-Run-Execution-Mode"), "inherited");
    assertEquals(admission.headers.get("X-Veryfront-Run-Terminal-Token"), PARENT_TERMINAL);
    assertEquals(admission.body, {
      project_id: PROJECT_ID,
      target: { type: "agent", id: "billing" },
      parent_run_id: PARENT_ID,
      tool_call_id: DELEGATE_CALL_ID,
      input: { text: "What is the balance?" },
    });

    assert(modelRequests.length > 0, "the delegated agent must call its model");
    assertEquals(
      modelRequests.map((request) => request.headers.get("Authorization")),
      modelRequests.map(() => "Bearer child-inference"),
      "every model call of the delegated agent must use the child run's own model access",
    );

    const finalized = api.requests.filter((request) =>
      request.url === `${API_URL}/runs/${CHILD_ID}/finalize`
    );
    assertEquals(finalized.length, 1);
    assertEquals(finalized[0]!.headers.get("Authorization"), "Bearer child-invocation");
    assertEquals(finalized[0]!.body.status, "completed");
    assertStringIncludes(body, CHILD_ANSWER);
    assertEquals(body.includes("RunError"), false, body);
  });

  it("runs a restored delegate call as a child run when the run resumes", async () => {
    setEnv("VERYFRONT_API_TOKEN", "ambient-project-token");
    setEnv("VERYFRONT_PROJECT_SLUG", "delegation-test-project");
    const api = platformApi();
    installModelService();
    const { support, input, model } = delegatingRun({ resumeDelegateCall: true });
    registerRuntimeChildRunAuthority(input, {
      apiUrl: API_URL,
      inferenceApiUrl: API_URL,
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

    assertEquals(body.includes("Delegated agent has no matching tool call"), false, body);
    const admissions = api.requests.filter((request) => request.url === `${API_URL}/runs`);
    assertEquals(admissions.length, 1, "the restored delegate call must be admitted once");
    assertEquals(admissions[0]!.body.tool_call_id, DELEGATE_CALL_ID);
    assertEquals(admissions[0]!.body.parent_run_id, PARENT_ID);
    assertStringIncludes(body, CHILD_ANSWER);
    assertEquals(model.callCount, 1, "the delegating run continues after the resumed call");
  });

  it("sends child run requests to the run API and the child's model calls to the inference origin", async () => {
    setEnv("VERYFRONT_API_TOKEN", "ambient-project-token");
    setEnv("VERYFRONT_PROJECT_SLUG", "delegation-test-project");
    const api = platformApi();
    const modelRequests = installModelService();
    const { support, input } = delegatingRun();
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

    assertStringIncludes(body, CHILD_ANSWER);
    assert(modelRequests.length > 0, "the delegated agent must call its model");
    assertEquals(
      modelRequests.map((request) => new URL(request.url).origin),
      modelRequests.map(() => INFERENCE_URL),
      "the delegated agent's model calls must use the inference origin",
    );
    assertEquals(
      api.requests.map((request) => new URL(request.url).origin),
      api.requests.map(() => API_URL),
      "child run requests must use the run API origin",
    );
    assert(
      api.requests.some((request) => request.url === `${API_URL}/runs/${CHILD_ID}/finalize`),
      "the child run must be finalized on the run API",
    );
  });

  it("waits for the delegating tool call to be recorded before the child run is admitted", async () => {
    setEnv("VERYFRONT_API_TOKEN", "ambient-project-token");
    setEnv("VERYFRONT_PROJECT_SLUG", "delegation-test-project");
    const api = platformApi({ toolStartPending: 2 });
    installModelService();
    const { support, input } = delegatingRun();
    registerRuntimeChildRunAuthority(input, {
      apiUrl: API_URL,
      inferenceApiUrl: API_URL,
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

    const admissions = api.requests.filter((request) => request.url === `${API_URL}/runs`);
    assertEquals(admissions.length, 3, "the admission is repeated until the tool call is recorded");
    assertEquals(
      new Set(admissions.map((request) => request.headers.get("Idempotency-Key"))).size,
      1,
      "every attempt must name the same child run",
    );
    assertEquals(
      api.requests.filter((request) => request.url === `${API_URL}/runs/${CHILD_ID}/finalize`)
        .length,
      1,
      "the delegate must run as one child run",
    );
    assertStringIncludes(body, CHILD_ANSWER);
  });

  it("refuses the delegate call when its tool call is never recorded", async () => {
    setEnv("VERYFRONT_API_TOKEN", "ambient-project-token");
    setEnv("VERYFRONT_PROJECT_SLUG", "delegation-test-project");
    const api = platformApi({ toolStartPending: Number.POSITIVE_INFINITY });
    const modelRequests = installModelService();
    const { support, input, model } = delegatingRun();
    registerRuntimeChildRunAuthority(input, {
      apiUrl: API_URL,
      inferenceApiUrl: API_URL,
      projectId: PROJECT_ID,
      parentRunId: PARENT_ID,
      authToken: "parent-invocation",
      terminalToken: PARENT_TERMINAL,
      toolStartWaitMs: 200,
      fetch: api.send,
    });

    const response = await createRuntimeAgentStreamResponse(input, support, {
      sessionManager: new AgentRunSessionManager(),
    });
    const body = await response.text();

    assert(
      api.requests.filter((request) => request.url === `${API_URL}/runs`).length > 1,
      "the admission must be repeated while the wait lasts",
    );
    assertEquals(api.requests.some((request) => request.url.includes(CHILD_ID)), false);
    assertEquals(
      modelRequests.map((request) => request.url),
      [],
      "the delegated agent must not call a model without a child run",
    );
    assertEquals(body.includes(CHILD_ANSWER), false);
    assertEquals(model.callCount, 2, "the delegating run continues after the refused call");
  });

  it("refuses the delegate call when the run cannot start a child run", async () => {
    const modelRequests = installModelService();
    const { support, input, model } = delegatingRun();
    // The run has model access of its own but no verified binding for child runs.
    registerRuntimeInferenceCredential(input, "parent-inference");

    const response = await createRuntimeAgentStreamResponse(input, support, {
      sessionManager: new AgentRunSessionManager(),
    });
    const body = await response.text();

    assertStringIncludes(body, "This run cannot start a delegated agent run");
    assertEquals(
      modelRequests.map((request) => request.url),
      [],
      "the delegated agent must not call a model without a child run",
    );
    assertEquals(model.callCount, 2, "the delegating run continues after the refused call");
  });
});
