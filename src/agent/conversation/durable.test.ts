import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { FakeTime } from "#std/testing/time";
import {
  appendConversationRunEvents,
  AppendConversationRunEventsError,
  ConversationRunProjectionSchema,
  ConversationRunTerminalStateError,
  createConversationAgentRun,
  createConversationRunEventQueueController,
  finalizeConversationAgentRun,
  flushConversationRunEventBatches,
  flushConversationRunEventQueue,
  getCanonicalRunStatus,
  getConversationRun,
  isActiveConversationRunStatus,
  isAppendableConversationRunProjection,
  isCursorMismatchConversationRunAppendError,
  isIgnorableConversationRunAppendError,
  isPermanentAuthConversationRunAppendError,
  monitorConversationRunStatus,
  parseAppendConversationRunEventsErrorBody,
  recoverConversationRunAppendExecution,
  recoverConversationRunAppendFailure,
  recoverConversationRunCursorMismatch,
  resolveConversationRunTargets,
  resyncConversationRunAppendCursor,
} from "./durable.ts";
import { DurableRunEventPersistenceError } from "./private-run-event.ts";
import { TIMEOUT_ERROR } from "#veryfront/errors";
import { installMockFetch, restoreMockFetch } from "#veryfront/testing/mock-fetch.ts";
import {
  _resetShimForTests,
  setGlobalTracerProvider,
  type Span,
} from "#veryfront/observability/tracing/api-shim.ts";

const CANONICAL_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const API_URL = "https://api.example.com";
const AUTH_TOKEN = "token-123";
const CONVERSATION_ID = "11111111-1111-4111-a111-111111111111";
const MESSAGE_ID = "22222222-2222-4222-a222-222222222222";
const PROJECT_ID = "33333333-3333-4333-a333-333333333333";
const ENVIRONMENT_ID = "55555555-5555-4555-8555-555555555555";
const BRANCH_ID = "44444444-4444-4444-8444-444444444444";

function modelCallContextEvent(content: string) {
  return {
    type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
    messages: [{ role: "system", content }],
  };
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function cursorMismatchResponse(sequence: number, eventId = 0): Response {
  return new Response(JSON.stringify({ detail: "External run event cursor mismatch" }), {
    status: 400,
    headers: {
      "Content-Type": "application/problem+json",
      "X-Run-Latest-Event-Id": String(eventId),
      "X-Run-Latest-External-Sequence": String(sequence),
    },
  });
}

function durableRunProjection(overrides: Record<string, unknown> = {}) {
  return {
    run_id: "run_root_1",
    conversation_id: CONVERSATION_ID,
    message_id: MESSAGE_ID,
    latest_event_id: 1,
    latest_external_event_sequence: 1,
    status: "running",
    project_id: null,
    ...overrides,
  };
}

function camelCaseDurableRunProjection(overrides: Record<string, unknown> = {}) {
  return {
    runId: "run_child_2",
    conversationId: CONVERSATION_ID,
    messageId: MESSAGE_ID,
    latestEventId: 0,
    latestExternalEventSequence: 0,
    status: "running",
    projectId: null,
    ...overrides,
  };
}

type FetchCall = [RequestInfo | URL, RequestInit | undefined];

function stubFetchImplementation(
  implementation: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
): FetchCall[] {
  const calls: FetchCall[] = [];
  installMockFetch(
    (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push([input, init]);
      return implementation(input, init);
    }) as typeof fetch,
  );
  return calls;
}

function stubFetchSequence(...steps: Response[]): FetchCall[] {
  const queue = [...steps];
  return stubFetchImplementation(async () => {
    const next = queue.shift();
    if (!next) {
      throw new Error("Unexpected fetch call");
    }

    return next;
  });
}

function stubFetchUntilAborted(): void {
  installMockFetch(
    ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) throw new Error("expected request abort signal");
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      })) as typeof fetch,
  );
}

describe("agent/durable", () => {
  afterEach(() => {
    restoreMockFetch();
    _resetShimForTests();
  });

  it("propagates traceparent on the default durable API transport", async () => {
    const traceparent = "00-11111111111111111111111111111111-2222222222222222-01";
    const span: Span = {
      setAttribute: () => span,
      setAttributes: () => span,
      setStatus: () => span,
      recordException: () => undefined,
      addEvent: () => span,
      end: () => undefined,
      spanContext: () => ({ traceId: "1".repeat(32), spanId: "2".repeat(16), traceFlags: 1 }),
      updateName: () => undefined,
    };
    setGlobalTracerProvider({
      getTracer: () => ({
        startSpan: () => span,
        startActiveSpan: (
          _name: string,
          optionsOrCallback: unknown,
          contextOrCallback?: unknown,
          callback?: (activeSpan: Span) => unknown,
        ) => {
          const activeCallback = typeof optionsOrCallback === "function"
            ? optionsOrCallback
            : typeof contextOrCallback === "function"
            ? contextOrCallback
            : callback;
          return activeCallback!(span);
        },
      }),
    });

    const fetchCalls = stubFetchSequence(
      jsonResponse({ id: CANONICAL_ID, status: "running" }, 200),
    );
    await getCanonicalRunStatus({ authToken: AUTH_TOKEN, apiUrl: API_URL, runId: CANONICAL_ID });

    const headers = new Headers(fetchCalls[0]?.[1]?.headers);
    assertEquals(headers.get("traceparent"), traceparent);
  });

  it("traces canonical append types and counts without event contents", async () => {
    const spans: { name: string; attributes: unknown; ended: boolean }[] = [];
    setGlobalTracerProvider({
      getTracer: () => ({
        startActiveSpan: () => {
          throw new Error("Unexpected active span");
        },
        startSpan: (name, options) => {
          const recorded = { name, attributes: options?.attributes, ended: false };
          spans.push(recorded);
          const span: Span = {
            setAttribute: () => span,
            setAttributes: () => span,
            setStatus: () => span,
            recordException: () => undefined,
            addEvent: () => span,
            end: () => {
              recorded.ended = true;
            },
            spanContext: () => ({ traceId: "1".repeat(32), spanId: "2".repeat(16), traceFlags: 1 }),
            updateName: () => undefined,
          };
          return span;
        },
      }),
    });
    await appendConversationRunEvents({
      canonicalRunId: CANONICAL_ID,
      authToken: AUTH_TOKEN,
      apiUrl: API_URL,
      conversationId: CONVERSATION_ID,
      runId: "run_root_1",
      events: [{ type: "STEP_STARTED", stepId: MESSAGE_ID, stepName: "private-content" }],
      runtimeObservations: [{
        eventIndex: 0,
        observation: { version: 1, kind: "step_started", stepId: MESSAGE_ID },
      }],
      fetch: () =>
        Promise.resolve(
          jsonResponse({
            latest_event_id: 7,
            latest_external_event_sequence: 9,
            appended_count: 1,
            run: {
              run_id: "run_root_1",
              conversation_id: CONVERSATION_ID,
              latest_event_id: 7,
              latest_external_event_sequence: 9,
            },
          }, 200),
        ),
    });
    assertEquals(spans, [{
      name: "chat.appendRunEvents",
      attributes: {
        "run.event.count": 1,
        "run.event.types": ["STEP_STARTED"],
        "run.observation.kinds": ["step_started"],
      },
      ended: true,
    }]);
    const originalHas = Set.prototype.has;
    const originalIncludes = Array.prototype.includes;
    try {
      Set.prototype.has = () => true;
      Array.prototype.includes = () => true;
      await assertRejects(
        () =>
          appendConversationRunEvents({
            canonicalRunId: CANONICAL_ID,
            authToken: AUTH_TOKEN,
            apiUrl: API_URL,
            conversationId: CONVERSATION_ID,
            runId: "run_root_1",
            events: [{ type: "private-custom-type", value: "private-content" }],
            fetch: () => Promise.reject(new Error("private-transport-error")),
          }),
        Error,
        "private-transport-error",
      );
      await assertRejects(() =>
        appendConversationRunEvents({
          canonicalRunId: CANONICAL_ID,
          authToken: AUTH_TOKEN,
          apiUrl: API_URL,
          conversationId: CONVERSATION_ID,
          runId: "run_root_1",
          events: [{ type: "STEP_STARTED", stepId: MESSAGE_ID }],
          runtimeObservations: [{
            eventIndex: 0,
            observation: {
              version: 1,
              kind: "private-observation-kind",
              stepId: MESSAGE_ID,
            } as never,
          }],
          fetch: () => {
            throw new Error("must not dispatch malformed observation");
          },
        })
      );
    } finally {
      Set.prototype.has = originalHas;
      Array.prototype.includes = originalIncludes;
    }
    assertEquals(spans[1], {
      name: "chat.appendRunEvents",
      attributes: {
        "run.event.count": 1,
        "run.event.types": ["unknown"],
        "run.observation.kinds": [],
      },
      ended: true,
    });
    assertEquals(spans[2], {
      name: "chat.appendRunEvents",
      attributes: {
        "run.event.count": 1,
        "run.event.types": ["STEP_STARTED"],
        "run.observation.kinds": ["unknown"],
      },
      ended: true,
    });
  });

  it("resolves non-project run targets to nulls", () => {
    assertEquals(resolveConversationRunTargets({ projectId: null, branchId: null }), {
      sourceTargetKind: null,
      runtimeTargetKind: null,
      targetEnvironmentId: null,
      targetBranchId: null,
    });
  });

  it("resolves project preview targets when a branch is present", () => {
    assertEquals(resolveConversationRunTargets({ projectId: PROJECT_ID, branchId: BRANCH_ID }), {
      sourceTargetKind: "preview_branch",
      runtimeTargetKind: "preview_branch",
      targetEnvironmentId: null,
      targetBranchId: BRANCH_ID,
    });
  });

  it("resolves project environment targets when an environment is present", () => {
    assertEquals(
      resolveConversationRunTargets({
        projectId: PROJECT_ID,
        runtimeTargetKind: "environment",
        environmentId: ENVIRONMENT_ID,
        branchId: null,
      }),
      {
        sourceTargetKind: "environment",
        runtimeTargetKind: "environment",
        targetEnvironmentId: ENVIRONMENT_ID,
        targetBranchId: null,
      },
    );
  });

  it("resolves project main branch targets with main_branch runtime metadata", () => {
    assertEquals(resolveConversationRunTargets({ projectId: PROJECT_ID, branchId: null }), {
      sourceTargetKind: "project",
      runtimeTargetKind: "main_branch",
      targetEnvironmentId: null,
      targetBranchId: null,
    });
  });

  it("rejects legacy self-admission: creates a conversation-owned durable run without target metadata for non-project runs", async () => {
    const calls = stubFetchSequence();
    await assertRejects(
      () =>
        createConversationAgentRun({
          authToken: AUTH_TOKEN,
          apiUrl: API_URL,
          conversationId: CONVERSATION_ID,
          runId: "run_root_1",
          agentId: "default-chat",
          projectId: null,
          branchId: null,
        }),
      Error,
      "Standalone durable self-admission was removed",
    );
    assertEquals(calls, []);
  });

  it("rejects legacy self-admission: preserves preview target metadata for project-backed runs", async () => {
    const calls = stubFetchSequence();
    await assertRejects(
      () =>
        createConversationAgentRun({
          authToken: AUTH_TOKEN,
          apiUrl: API_URL,
          conversationId: CONVERSATION_ID,
          runId: "run_child_1",
          agentId: "invoke-agent-child",
          projectId: PROJECT_ID,
          branchId: BRANCH_ID,
        }),
      Error,
      "Standalone durable self-admission was removed",
    );
    assertEquals(calls, []);
  });

  it("rejects legacy self-admission: preserves environment target metadata for project-backed runs", async () => {
    const calls = stubFetchSequence();
    await assertRejects(
      () =>
        createConversationAgentRun({
          authToken: AUTH_TOKEN,
          apiUrl: API_URL,
          conversationId: CONVERSATION_ID,
          runId: "run_child_env_1",
          agentId: "invoke-agent-child",
          projectId: PROJECT_ID,
          runtimeTargetKind: "environment",
          runtimeTargetEnvironmentId: ENVIRONMENT_ID,
          branchId: null,
        }),
      Error,
      "Standalone durable self-admission was removed",
    );
    assertEquals(calls, []);
  });

  it("rejects legacy self-admission: creates queued generic agent runs when implementationKind is provided", async () => {
    const calls = stubFetchSequence();
    await assertRejects(
      () =>
        createConversationAgentRun({
          authToken: AUTH_TOKEN,
          apiUrl: API_URL,
          conversationId: CONVERSATION_ID,
          runId: "run_codex_1",
          agentId: "codex",
          implementationKind: "codex",
          projectId: null,
          branchId: null,
        }),
      Error,
      "Standalone durable self-admission was removed",
    );
    assertEquals(calls, []);
  });

  it("rejects legacy self-admission: accepts camelCase durable run responses for backward compatibility", async () => {
    const calls = stubFetchSequence();
    await assertRejects(
      () =>
        createConversationAgentRun({
          authToken: AUTH_TOKEN,
          apiUrl: API_URL,
          conversationId: CONVERSATION_ID,
          runId: "run_child_2",
          agentId: "invoke-agent-child",
        }),
      Error,
      "Standalone durable self-admission was removed",
    );
    assertEquals(calls, []);
  });

  it("rejects legacy admission before accepting an incomplete projection", async () => {
    const calls = stubFetchSequence();
    await assertRejects(
      () =>
        createConversationAgentRun({
          authToken: AUTH_TOKEN,
          apiUrl: API_URL,
          conversationId: CONVERSATION_ID,
          runId: "run_child_3",
          agentId: "invoke-agent-child",
        }),
      Error,
      "Standalone durable self-admission was removed",
    );
    assertEquals(calls, []);
  });

  it("finalizes with the exact terminal capability and preserves business output", async () => {
    const terminalAuthToken = `header.${
      btoa(
        JSON.stringify({
          runId: "run_root_1",
          canonicalRunId: CANONICAL_ID,
          tokenUse: "run_event_writer",
          writerPurpose: "current_run_terminal",
          dispatchNonce: "generation-one",
        }),
      )
    }.signature`;
    const calls = stubFetchSequence(jsonResponse({ id: CANONICAL_ID, status: "completed" }, 200));
    await finalizeConversationAgentRun({
      authToken: AUTH_TOKEN,
      terminalAuthToken,
      apiUrl: API_URL,
      conversationId: CONVERSATION_ID,
      runId: "run_root_1",
      status: "completed",
      output: { answer: "done" },
      model: "example-model",
      provider: "example-provider",
      usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
    });
    assertEquals(String(calls[0]?.[0]), `${API_URL}/runs/${CANONICAL_ID}/finalize`);
    assertEquals(
      new Headers(calls[0]?.[1]?.headers).get("X-Veryfront-Run-Terminal-Token"),
      terminalAuthToken,
    );
    assertEquals(JSON.parse(String(calls[0]?.[1]?.body)), {
      status: "completed",
      output: { answer: "done" },
    });
  });

  it("reads canonical lifecycle state without inventing append cursors", async () => {
    const calls = stubFetchSequence(jsonResponse({ id: CANONICAL_ID, status: "waiting" }, 200));
    const result = await getCanonicalRunStatus({
      authToken: AUTH_TOKEN,
      apiUrl: API_URL,
      runId: "run_lookup_1",
      canonicalRunId: CANONICAL_ID,
    });
    assertEquals(result, { runId: "run_lookup_1", status: "waiting_for_tool" });
    assertEquals(String(calls[0]?.[0]), `${API_URL}/runs/${CANONICAL_ID}`);
  });

  it("preserves waiting-tool fields on conversation run projections", () => {
    const result = ConversationRunProjectionSchema.parse(
      durableRunProjection({
        run_id: "run_waiting_1",
        status: "waiting_for_tool",
        waiting_tool_call_id: "tool-call-1",
        waiting_tool_name: "form_input",
      }),
    );

    assertEquals(result, {
      runId: "run_waiting_1",
      conversationId: CONVERSATION_ID,
      messageId: MESSAGE_ID,
      latestEventId: 1,
      latestExternalEventSequence: 1,
      waitingToolCallId: "tool-call-1",
      waitingToolName: "form_input",
      status: "waiting_for_tool",
      streamProtocolVersion: 1,
    });
  });

  it("clamps oversized events to the payload limit before appending", async () => {
    const fetchCalls = stubFetchSequence(
      jsonResponse(
        {
          latest_event_id: 2,
          latest_external_event_sequence: 2,
          appended_count: 1,
          run: {
            run_id: "run_root_1",
            conversation_id: CONVERSATION_ID,
            latest_event_id: 2,
            latest_external_event_sequence: 2,
          },
        },
        200,
      ),
    );

    // A raw, un-normalized oversized tool result — as produced by any append path
    // that skipped normalization. The chokepoint must clamp it so the API (256 KB
    // per-event limit) never sees an oversized event.
    await appendConversationRunEvents({
      canonicalRunId: CANONICAL_ID,
      authToken: AUTH_TOKEN,
      apiUrl: API_URL,
      conversationId: CONVERSATION_ID,
      runId: "run_root_1",
      events: [{
        type: "TOOL_CALL_RESULT",
        toolCallId: "tc_big",
        content: "z".repeat(400 * 1024),
      }],
    });

    const body = JSON.parse(String(fetchCalls[0]?.[1]?.body));
    for (const event of body.events) {
      assertEquals(
        new TextEncoder().encode(JSON.stringify(event)).byteLength <= 256 * 1024,
        true,
      );
    }
  });

  it("appends conversation run events and parses snake_case responses", async () => {
    const fetchCalls = stubFetchSequence(
      jsonResponse(
        {
          latest_event_id: 7,
          latest_external_event_sequence: 9,
          appended_count: 2,
          run: {
            run_id: "run_root_1",
            conversation_id: CONVERSATION_ID,
            latest_event_id: 7,
            latest_external_event_sequence: 9,
          },
        },
        200,
      ),
    );

    const result = await appendConversationRunEvents({
      canonicalRunId: CANONICAL_ID,
      authToken: AUTH_TOKEN,
      apiUrl: API_URL,
      conversationId: CONVERSATION_ID,
      runId: "run_root_1",
      expectedPreviousEventId: 3,
      expectedPreviousExternalEventSequence: 4,
      events: [{ type: "STATE_DELTA" }],
    });

    assertEquals(
      String(fetchCalls[0]?.[0]),
      `${API_URL}/runs/${CANONICAL_ID}/events`,
    );
    assertEquals(
      JSON.parse(String(fetchCalls[0]?.[1]?.body)),
      {
        expected_previous_event_id: 3,
        expected_previous_external_event_sequence: 4,
        events: [{ type: "STATE_DELTA" }],
      },
    );
    assertEquals(result, {
      latestEventId: 7,
      latestExternalEventSequence: 9,
      appendedCount: 2,
      run: {
        run_id: "run_root_1",
        conversation_id: CONVERSATION_ID,
        latest_event_id: 7,
        latest_external_event_sequence: 9,
        runId: "run_root_1",
        conversationId: CONVERSATION_ID,
        latestEventId: 7,
        latestExternalEventSequence: 9,
      },
    });
  });

  it("retains RFC 9457 append error detail and machine slug", async () => {
    const error = await assertRejects(
      () =>
        appendConversationRunEvents({
          canonicalRunId: CANONICAL_ID,
          authToken: AUTH_TOKEN,
          apiUrl: API_URL,
          conversationId: CONVERSATION_ID,
          runId: "run_deleted",
          events: [{ type: "STATE_DELTA" }],
          fetch: async () =>
            Response.json(
              {
                type: "https://api.veryfront.com/errors/resource-not-found",
                title: "Resource Not Found",
                status: 404,
                slug: "resource-not-found",
                category: "RESOURCE",
                detail: "Run not found",
                instance: `/conversations/${CONVERSATION_ID}/runs/run_deleted/events`,
                suggestion: "Verify the resource ID exists and you have access to it.",
              },
              { status: 404 },
            ),
        }),
      AppendConversationRunEventsError,
    );
    if (!(error instanceof AppendConversationRunEventsError)) {
      throw new Error("expected an append conversation run events error");
    }

    assertEquals(
      {
        status: error.status,
        detail: error.detail,
        slug: error.slug,
      },
      {
        status: 404,
        detail: "Run not found",
        slug: "resource-not-found",
      },
    );
  });

  it("forces durable event-id cursor mode for model-call context and mixed batches", async () => {
    const event = modelCallContextEvent("exact");
    const fetchCalls = stubFetchSequence(jsonResponse({
      latest_event_id: 8,
      latest_external_event_sequence: 4,
      appended_count: 2,
      run: {
        run_id: "run_mcc_cursor",
        conversation_id: CONVERSATION_ID,
        latest_event_id: 8,
        latest_external_event_sequence: 4,
      },
    }, 200));

    await appendConversationRunEvents({
      canonicalRunId: CANONICAL_ID,
      authToken: AUTH_TOKEN,
      apiUrl: API_URL,
      conversationId: CONVERSATION_ID,
      runId: "run_mcc_cursor",
      expectedPreviousEventId: 6,
      expectedPreviousExternalEventSequence: 99,
      events: [{ type: "STATE_DELTA" }, event],
    });

    const body = JSON.parse(String(fetchCalls[0]?.[1]?.body));
    assertEquals(body.expected_previous_event_id, 6);
    assertEquals("expected_previous_external_event_sequence" in body, false);
  });

  it("rejects malformed model-call context before normalization or fetch", async () => {
    let accessorReads = 0;
    let fetchCalls = 0;
    const event = {
      type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
      messages: [],
      extra: "invalid",
    };
    Object.defineProperty(event, "secret", {
      enumerable: true,
      get() {
        accessorReads += 1;
        return "must not be read";
      },
    });

    await assertRejects(
      () =>
        appendConversationRunEvents({
          canonicalRunId: CANONICAL_ID,
          authToken: AUTH_TOKEN,
          apiUrl: API_URL,
          conversationId: CONVERSATION_ID,
          runId: "run_mcc_malformed",
          expectedPreviousEventId: 6,
          expectedPreviousExternalEventSequence: 4,
          events: [event],
          fetch: async () => {
            fetchCalls += 1;
            return jsonResponse({}, 200);
          },
        }),
      DurableRunEventPersistenceError,
      "Invalid private run event shape",
    );

    assertEquals(accessorReads, 0);
    assertEquals(fetchCalls, 0);
  });

  it("rejects an accessor-backed tools field before fetch", async () => {
    let accessorReads = 0;
    let fetchCalls = 0;
    const event = {
      type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
      messages: [],
    };
    Object.defineProperty(event, "tools", {
      enumerable: true,
      get() {
        accessorReads += 1;
        return [{ name: "must-not-run" }];
      },
    });

    await assertRejects(
      () =>
        appendConversationRunEvents({
          canonicalRunId: CANONICAL_ID,
          authToken: AUTH_TOKEN,
          apiUrl: API_URL,
          conversationId: CONVERSATION_ID,
          runId: "run_mcc_tools_accessor",
          expectedPreviousEventId: 6,
          expectedPreviousExternalEventSequence: 4,
          events: [event],
          fetch: async () => {
            fetchCalls += 1;
            return jsonResponse({}, 200);
          },
        }),
      DurableRunEventPersistenceError,
      "Invalid private run event shape",
    );

    assertEquals(accessorReads, 0);
    assertEquals(fetchCalls, 0);
  });

  it("rejects a mixed model-call context response without an advanced external cursor", async () => {
    const event = modelCallContextEvent("exact");
    stubFetchSequence(jsonResponse({
      latest_event_id: 8,
      appended_count: 2,
      run: {
        run_id: "run_mcc_malformed_mixed",
        conversation_id: CONVERSATION_ID,
        latest_event_id: 8,
      },
    }, 200));

    await assertRejects(
      () =>
        appendConversationRunEvents({
          canonicalRunId: CANONICAL_ID,
          authToken: AUTH_TOKEN,
          apiUrl: API_URL,
          conversationId: CONVERSATION_ID,
          runId: "run_mcc_malformed_mixed",
          expectedPreviousEventId: 6,
          expectedPreviousExternalEventSequence: 4,
          events: [{ type: "STATE_DELTA" }, event],
        }),
      Error,
    );
  });

  it("reports an append deadline as a typed timeout", async () => {
    using time = new FakeTime();
    stubFetchUntilAborted();

    const assertion = assertRejects(
      () =>
        appendConversationRunEvents({
          canonicalRunId: CANONICAL_ID,
          authToken: AUTH_TOKEN,
          apiUrl: API_URL,
          conversationId: CONVERSATION_ID,
          runId: "run_mcc_timeout",
          expectedPreviousEventId: 0,
          expectedPreviousExternalEventSequence: 0,
          events: [{ type: "STATE_DELTA" }],
        }),
      Error,
      "Append conversation run events timed out after 15000ms",
    );

    await time.tickAsync(15_000);
    await assertion;
  });

  it("reports a control-plane deadline as a typed timeout", async () => {
    using time = new FakeTime();
    stubFetchUntilAborted();

    const assertion = assertRejects(
      () =>
        getCanonicalRunStatus({
          authToken: AUTH_TOKEN,
          apiUrl: API_URL,
          canonicalRunId: CANONICAL_ID,
          runId: "run_lookup_timeout",
        }),
      Error,
      "Read run lifecycle state timed out after 15000ms",
    );

    await time.tickAsync(15_000);
    await assertion;
  });

  it("keeps timeout origin when the caller aborts after the deadline", async () => {
    using time = new FakeTime();
    const caller = new AbortController();
    let rejectRequest: (() => void) | undefined;
    installMockFetch(
      ((_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) throw new Error("expected request abort signal");
          rejectRequest = () => reject(signal.reason);
        })) as typeof fetch,
    );

    const assertion = assertRejects(
      () =>
        getCanonicalRunStatus({
          authToken: AUTH_TOKEN,
          apiUrl: API_URL,
          canonicalRunId: CANONICAL_ID,
          runId: "run_lookup_timeout_race",
          abortSignal: caller.signal,
        }),
      Error,
      "Read run lifecycle state timed out after 15000ms",
    );

    await time.tickAsync(15_000);
    caller.abort(new DOMException("Caller aborted too late", "AbortError"));
    rejectRequest?.();
    await assertion;
  });

  it("fails closed without projection resync on ambiguous durable-ID replay", async () => {
    const event = modelCallContextEvent("A then B");
    let requestCount = 0;
    installMockFetch(
      (async () => {
        requestCount += 1;
        return jsonResponse({ detail: "External run event cursor mismatch" }, 400);
      }) as typeof fetch,
    );

    const result = await flushConversationRunEventBatches({
      canonicalRunId: CANONICAL_ID,
      authToken: AUTH_TOKEN,
      apiUrl: API_URL,
      conversationId: CONVERSATION_ID,
      runId: "run_mcc_ambiguous",
      latestEventId: 6,
      latestExternalEventSequence: 4,
      events: [event],
      maxEventsPerBatch: 2,
      maxCursorResyncsPerFlush: 3,
    });

    assertEquals(result, {
      outcome: "stopped",
      latestEventId: 6,
      latestExternalEventSequence: 4,
      disableReason: "cursor_mismatch_ambiguous",
    });
    assertEquals(requestCount, 1);
  });

  it("accepts API-proven exact replay as an ordinary successful durable-ID append", async () => {
    const event = modelCallContextEvent("already committed");
    stubFetchSequence(jsonResponse({
      latest_event_id: 7,
      appended_count: 0,
      run: {
        run_id: "run_mcc_replay",
        conversation_id: CONVERSATION_ID,
        latest_event_id: 7,
      },
    }, 200));

    assertEquals(
      await flushConversationRunEventBatches({
        canonicalRunId: CANONICAL_ID,
        authToken: AUTH_TOKEN,
        apiUrl: API_URL,
        conversationId: CONVERSATION_ID,
        runId: "run_mcc_replay",
        latestEventId: 6,
        latestExternalEventSequence: 4,
        events: [event],
        maxEventsPerBatch: 2,
        maxCursorResyncsPerFlush: 3,
      }),
      {
        outcome: "flushed",
        latestEventId: 7,
        latestExternalEventSequence: 4,
      },
    );
  });

  it("rejects a pure-private append without the external cursor before fetch", async () => {
    let fetchCalls = 0;

    await assertRejects(
      () =>
        appendConversationRunEvents({
          canonicalRunId: CANONICAL_ID,
          authToken: AUTH_TOKEN,
          apiUrl: API_URL,
          conversationId: CONVERSATION_ID,
          runId: "run_mcc_missing_external_cursor",
          expectedPreviousEventId: 6,
          events: [modelCallContextEvent("missing-external-cursor")],
          fetch: async () => {
            fetchCalls += 1;
            return jsonResponse({
              run_id: CANONICAL_ID,
              latest_event_id: 7,
              appended_count: 1,
            }, 200);
          },
        }),
      DurableRunEventPersistenceError,
      "requires the caller's external event sequence",
    );

    assertEquals(fetchCalls, 0);
  });

  it("backfills pure-private cursors without mutating camel or snake response bodies", async () => {
    const cases = [
      {
        latest_event_id: 7,
        appended_count: 1,
        run: {
          run_id: "run_mcc_immutable_snake",
          conversation_id: CONVERSATION_ID,
          latest_event_id: 7,
        },
      },
      {
        latestEventId: 8,
        appendedCount: 1,
        run: {
          runId: "run_mcc_immutable_camel",
          conversationId: CONVERSATION_ID,
          latestEventId: 8,
        },
      },
    ] as const;

    for (const responseBody of cases) {
      const originalResponseBody = structuredClone(responseBody);
      const response = jsonResponse({}, 200);
      Object.defineProperty(response, "json", {
        value: () => Promise.resolve(responseBody),
      });

      const result = await appendConversationRunEvents({
        canonicalRunId: CANONICAL_ID,
        authToken: AUTH_TOKEN,
        apiUrl: API_URL,
        conversationId: CONVERSATION_ID,
        runId: "run_mcc_immutable",
        expectedPreviousEventId: 6,
        expectedPreviousExternalEventSequence: 4,
        events: [modelCallContextEvent("immutable")],
        fetch: async () => response,
      });

      assertEquals(result.latestExternalEventSequence, 4);
      assertEquals(result.run.latestExternalEventSequence, 4);
      assertEquals(responseBody, originalResponseBody);
      assertEquals(responseBody.run, originalResponseBody.run);
    }
  });

  it("stops an ambiguous private-event replay after response loss and an interleaved event", async () => {
    const events = [modelCallContextEvent("x".repeat(600))];
    const committed: unknown[] = Array.from({ length: 6 }, (_, index) => ({
      type: "EXISTING",
      index,
    }));
    const requests: Array<{ expected_previous_event_id: number; events: unknown[] }> = [];
    let runLookupCount = 0;
    installMockFetch(
      (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (!String(input).endsWith("/events")) {
          runLookupCount += 1;
          throw new Error("durable replay must not resync through the run projection");
        }
        const body = JSON.parse(String(init?.body)) as {
          expected_previous_event_id: number;
          events: unknown[];
        };
        requests.push(body);
        if (body.expected_previous_event_id !== committed.length) {
          return jsonResponse({ detail: "External run event cursor mismatch" }, 400);
        }
        committed.push(...body.events);
        throw new Error("append response lost after the event committed");
      }) as typeof fetch,
    );
    const controller = createConversationRunEventQueueController({
      canonicalRunId: CANONICAL_ID,
      authToken: AUTH_TOKEN,
      apiUrl: API_URL,
      conversationId: CONVERSATION_ID,
      runId: "run_mcc_interleaved_replay",
      latestEventId: 6,
      latestExternalEventSequence: 0,
      maxEventsPerBatch: 2,
    });
    controller.enqueue(events);

    assertEquals((await controller.flush()).outcome, "retry_scheduled");
    committed.push({ type: "X", source: "interleaved writer" });
    const retried = await controller.flush();
    let providerDispatchCount = 0;
    if (retried.outcome === "flushed" || retried.outcome === "idle") {
      providerDispatchCount += 1;
    }

    assertEquals(retried, {
      outcome: "stopped",
      latestEventId: 6,
      latestExternalEventSequence: 0,
      pendingEventCount: 0,
      consecutiveFailures: 1,
      disabled: true,
      disableReason: "cursor_mismatch_ambiguous",
    });
    assertEquals(requests.length, 2);
    assertEquals(requests[0]?.events, events);
    assertEquals(requests[1]?.events, events);
    assertEquals(committed.slice(6), [...events, { type: "X", source: "interleaved writer" }]);
    assertEquals(runLookupCount, 0);
    assertEquals(providerDispatchCount, 0);
  });

  it("persists one multi-megabyte context in one request and one event row", async () => {
    const events = [modelCallContextEvent("x".repeat(4 * 1024 * 1024))];
    let requestCount = 0;
    let latestEventId = 0;
    installMockFetch(
      (async (_input: RequestInfo | URL, init?: RequestInit) => {
        requestCount += 1;
        const body = JSON.parse(String(init?.body)) as { events: unknown[] };
        assertEquals(body.events, events);
        latestEventId += body.events.length;
        return jsonResponse({
          latest_event_id: latestEventId,
          latest_external_event_sequence: 0,
          appended_count: body.events.length,
          run: {
            run_id: "run_mcc_bounded",
            conversation_id: CONVERSATION_ID,
            latest_event_id: latestEventId,
            latest_external_event_sequence: 0,
          },
        }, 200);
      }) as typeof fetch,
    );

    const result = await flushConversationRunEventBatches({
      canonicalRunId: CANONICAL_ID,
      authToken: AUTH_TOKEN,
      apiUrl: API_URL,
      conversationId: CONVERSATION_ID,
      runId: "run_mcc_bounded",
      latestEventId: 0,
      latestExternalEventSequence: 0,
      events,
      maxEventsPerBatch: 2,
      maxCursorResyncsPerFlush: 3,
    });
    assertEquals(result.outcome, "flushed");
    assertEquals(requestCount, 1);
  });

  it("flushes conversation run event batches and returns the final cursors", async () => {
    stubFetchSequence(
      jsonResponse(
        {
          latest_event_id: 2,
          latest_external_event_sequence: 3,
          appended_count: 2,
          run: {
            run_id: "run_batch_1",
            conversation_id: CONVERSATION_ID,
            latest_event_id: 2,
            latest_external_event_sequence: 3,
          },
        },
        200,
      ),
      jsonResponse(
        {
          latest_event_id: 4,
          latest_external_event_sequence: 5,
          appended_count: 1,
          run: {
            run_id: "run_batch_1",
            conversation_id: CONVERSATION_ID,
            latest_event_id: 4,
            latest_external_event_sequence: 5,
          },
        },
        200,
      ),
    );

    const result = await flushConversationRunEventBatches({
      canonicalRunId: CANONICAL_ID,
      authToken: AUTH_TOKEN,
      apiUrl: API_URL,
      conversationId: CONVERSATION_ID,
      runId: "run_batch_1",
      latestEventId: 0,
      latestExternalEventSequence: 0,
      events: [{ type: "STATE_DELTA", id: 1 }, { type: "STATE_DELTA", id: 2 }, {
        type: "STATE_DELTA",
        id: 3,
      }],
      maxEventsPerBatch: 2,
      maxCursorResyncsPerFlush: 3,
    });

    assertEquals(result, {
      outcome: "flushed",
      latestEventId: 4,
      latestExternalEventSequence: 5,
    });
  });

  it("returns append-execution recovery outcomes when a batch append fails", async () => {
    stubFetchSequence(
      jsonResponse(
        camelCaseDurableRunProjection({
          runId: "run_batch_recover_1",
          latestExternalEventSequence: 4,
        }),
        200,
      ),
    );

    installMockFetch(
      (async (input: RequestInfo | URL, _init?: RequestInit) => {
        if (String(input).endsWith("/events")) {
          return cursorMismatchResponse(4);
        }

        return jsonResponse(
          camelCaseDurableRunProjection({
            runId: "run_batch_recover_1",
            latestExternalEventSequence: 4,
          }),
          200,
        );
      }) as typeof fetch,
    );

    const result = await flushConversationRunEventBatches({
      canonicalRunId: CANONICAL_ID,
      authToken: AUTH_TOKEN,
      apiUrl: API_URL,
      conversationId: CONVERSATION_ID,
      runId: "run_batch_recover_1",
      latestEventId: 0,
      latestExternalEventSequence: 0,
      events: [{ type: "STATE_DELTA", id: 1 }],
      pendingEvents: [{ type: "CUSTOM", id: 2 }],
      maxEventsPerBatch: 2,
      maxCursorResyncsPerFlush: 3,
    });

    assertEquals(result, {
      outcome: "resumed",
      latestEventId: 0,
      latestExternalEventSequence: 4,
      pendingEvents: [{ type: "STATE_DELTA", id: 1 }, { type: "CUSTOM", id: 2 }],
      consecutiveFailures: 0,
    });
  });

  it("flushes a host-owned event queue through resumed cursor recovery until the queue clears", async () => {
    let eventsRequestCount = 0;
    stubFetchSequence(
      jsonResponse(
        camelCaseDurableRunProjection({
          runId: "run_queue_flush_1",
          latestExternalEventSequence: 6,
        }),
        200,
      ),
      jsonResponse(
        {
          latest_event_id: 7,
          latest_external_event_sequence: 8,
          appended_count: 2,
          run: {
            run_id: "run_queue_flush_1",
            conversation_id: CONVERSATION_ID,
            latest_event_id: 7,
            latest_external_event_sequence: 8,
          },
        },
        200,
      ),
    );

    installMockFetch(
      (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (!String(input).endsWith("/events")) {
          return jsonResponse(
            camelCaseDurableRunProjection({
              runId: "run_queue_flush_1",
              latestExternalEventSequence: 6,
            }),
            200,
          );
        }

        eventsRequestCount += 1;
        if (eventsRequestCount === 1) {
          return cursorMismatchResponse(6);
        }

        const bodyText = typeof init?.body === "string" ? init.body : "";
        const body = JSON.parse(bodyText) as {
          expected_previous_external_event_sequence?: number;
          events?: unknown[];
        };

        assertEquals(body.expected_previous_external_event_sequence, 6);
        assertEquals(body.events, [{ type: "STATE_DELTA", id: 1 }, { type: "CUSTOM", id: 2 }]);

        return jsonResponse(
          {
            latest_event_id: 7,
            latest_external_event_sequence: 8,
            appended_count: 2,
            run: {
              run_id: "run_queue_flush_1",
              conversation_id: CONVERSATION_ID,
              latest_event_id: 7,
              latest_external_event_sequence: 8,
            },
          },
          200,
        );
      }) as typeof fetch,
    );

    const result = await flushConversationRunEventQueue({
      canonicalRunId: CANONICAL_ID,
      authToken: AUTH_TOKEN,
      apiUrl: API_URL,
      conversationId: CONVERSATION_ID,
      runId: "run_queue_flush_1",
      latestEventId: 0,
      latestExternalEventSequence: 4,
      events: [{ type: "STATE_DELTA", id: 1 }, { type: "CUSTOM", id: 2 }],
      maxEventsPerBatch: 2,
      maxCursorResyncsPerFlush: 3,
    });

    assertEquals(result, {
      outcome: "flushed",
      latestEventId: 7,
      latestExternalEventSequence: 8,
    });
  });

  it("returns retry scheduling details when a host-owned queue still cannot append", async () => {
    installMockFetch(
      (async () => jsonResponse({ detail: "internal failure" }, 500)) as typeof fetch,
    );

    const result = await flushConversationRunEventQueue({
      canonicalRunId: CANONICAL_ID,
      authToken: AUTH_TOKEN,
      apiUrl: API_URL,
      conversationId: CONVERSATION_ID,
      runId: "run_queue_flush_retry",
      latestEventId: 2,
      latestExternalEventSequence: 4,
      events: [{ type: "STATE_DELTA", id: 1 }, { type: "CUSTOM", id: 2 }],
      maxEventsPerBatch: 2,
      consecutiveFailures: 1,
      maxCursorResyncsPerFlush: 3,
    });

    assertEquals(result, {
      outcome: "retry_scheduled",
      latestEventId: 2,
      latestExternalEventSequence: 4,
      pendingEvents: [{ type: "STATE_DELTA", id: 1 }, { type: "CUSTOM", id: 2 }],
      consecutiveFailures: 2,
      errorMessage: "Append conversation run events failed (500): internal failure",
    });
  });

  it("tags a timed-out append as a timeout-caused retry", async () => {
    installMockFetch(
      (() =>
        Promise.reject(
          TIMEOUT_ERROR.create({
            detail: "Append conversation run events timed out after 15000ms",
          }),
        )) as typeof fetch,
    );

    const result = await flushConversationRunEventQueue({
      canonicalRunId: CANONICAL_ID,
      authToken: AUTH_TOKEN,
      apiUrl: API_URL,
      conversationId: CONVERSATION_ID,
      runId: "run_queue_flush_timeout",
      latestEventId: 2,
      latestExternalEventSequence: 4,
      events: [{ type: "STATE_DELTA", id: 1 }, { type: "CUSTOM", id: 2 }],
      maxEventsPerBatch: 2,
      consecutiveFailures: 1,
      maxCursorResyncsPerFlush: 3,
    });

    assertEquals(result.outcome, "retry_scheduled", "a timed-out append still schedules a retry");
    assertEquals(
      (result as { retryCause?: string }).retryCause,
      "timeout",
      "a timed-out append must be tagged so the mirror can escalate",
    );
  });

  it("tracks queue state and drains the queue through the controller", async () => {
    let eventsRequestCount = 0;
    installMockFetch(
      (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (!String(input).endsWith("/events")) {
          return jsonResponse(
            camelCaseDurableRunProjection({
              runId: "run_queue_controller_1",
              latestExternalEventSequence: 6,
            }),
            200,
          );
        }

        eventsRequestCount += 1;
        if (eventsRequestCount === 1) {
          return cursorMismatchResponse(6);
        }

        const bodyText = typeof init?.body === "string" ? init.body : "";
        const body = JSON.parse(bodyText) as {
          expected_previous_external_event_sequence?: number;
          events?: unknown[];
        };

        assertEquals(body.expected_previous_external_event_sequence, 6);
        assertEquals(body.events, [{ type: "STATE_DELTA", id: 1 }, { type: "CUSTOM", id: 2 }]);

        return jsonResponse(
          {
            latest_event_id: 7,
            latest_external_event_sequence: 8,
            appended_count: 2,
            run: {
              run_id: "run_queue_controller_1",
              conversation_id: CONVERSATION_ID,
              latest_event_id: 7,
              latest_external_event_sequence: 8,
            },
          },
          200,
        );
      }) as typeof fetch,
    );

    const controller = createConversationRunEventQueueController({
      canonicalRunId: CANONICAL_ID,
      authToken: AUTH_TOKEN,
      apiUrl: API_URL,
      conversationId: CONVERSATION_ID,
      runId: "run_queue_controller_1",
      latestEventId: 0,
      latestExternalEventSequence: 4,
      maxEventsPerBatch: 2,
    });

    controller.enqueue([{ type: "STATE_DELTA", id: 1 }, { type: "CUSTOM", id: 2 }]);

    assertEquals(controller.getSnapshot(), {
      latestEventId: 0,
      latestExternalEventSequence: 4,
      pendingEventCount: 2,
      consecutiveFailures: 0,
      disabled: false,
      appendRequestCount: 0,
    });

    const result = await controller.flush();

    assertEquals(result, {
      outcome: "flushed",
      latestEventId: 7,
      latestExternalEventSequence: 8,
      pendingEventCount: 0,
      consecutiveFailures: 0,
      disabled: false,
    });
    assertEquals(controller.getSnapshot(), {
      latestEventId: 7,
      latestExternalEventSequence: 8,
      pendingEventCount: 0,
      consecutiveFailures: 0,
      disabled: false,
      appendRequestCount: 2,
    });
  });

  it("stops accepting events and abandons in-flight work after dispose", async () => {
    let appendRequestCount = 0;
    installMockFetch(
      (async (input: RequestInfo | URL) => {
        if (!String(input).endsWith("/events")) {
          return jsonResponse(
            camelCaseDurableRunProjection({ runId: "run_queue_dispose" }),
            200,
          );
        }

        appendRequestCount += 1;
        return jsonResponse({ detail: "internal failure" }, 500);
      }) as typeof fetch,
    );

    const controller = createConversationRunEventQueueController({
      canonicalRunId: CANONICAL_ID,
      authToken: AUTH_TOKEN,
      apiUrl: API_URL,
      conversationId: CONVERSATION_ID,
      runId: "run_queue_dispose",
      latestEventId: 0,
      latestExternalEventSequence: 0,
      maxEventsPerBatch: 2,
    });

    controller.enqueue([{ type: "STATE_DELTA", id: 1 }, { type: "CUSTOM", id: 2 }]);
    assert(
      controller.dispose,
      "the queue controller must expose dispose() for teardown",
    );
    controller.dispose();

    assertEquals(
      controller.getSnapshot().pendingEventCount,
      0,
      "dispose must drop the events buffered before teardown",
    );
    assertEquals(
      controller.getSnapshot().disabled,
      true,
      "a disposed controller must report itself disabled",
    );

    controller.enqueue([{ type: "STATE_DELTA", id: 3 }, { type: "CUSTOM", id: 4 }]);

    assertEquals(
      controller.getSnapshot().pendingEventCount,
      0,
      "enqueue after dispose must not buffer",
    );

    const flushed = await controller.flush();

    assertEquals(flushed.outcome, "idle", "a disposed controller must not append");
    assertEquals(appendRequestCount, 0, "a disposed controller must issue no append request");
  });

  it("keeps failed queue state for host retry scheduling and disables on stopped outcomes", async () => {
    const retryController = createConversationRunEventQueueController({
      canonicalRunId: CANONICAL_ID,
      authToken: AUTH_TOKEN,
      apiUrl: API_URL,
      conversationId: CONVERSATION_ID,
      runId: "run_queue_controller_retry",
      latestEventId: 2,
      latestExternalEventSequence: 4,
      maxEventsPerBatch: 2,
    });

    retryController.enqueue([{ type: "STATE_DELTA", id: 1 }]);
    installMockFetch(
      (async () => jsonResponse({ detail: "internal failure" }, 500)) as typeof fetch,
    );

    assertEquals(await retryController.flush(), {
      outcome: "retry_scheduled",
      latestEventId: 2,
      latestExternalEventSequence: 4,
      pendingEventCount: 1,
      consecutiveFailures: 1,
      disabled: false,
      errorMessage: "Append conversation run events failed (500): internal failure",
    });

    const authStopController = createConversationRunEventQueueController({
      canonicalRunId: CANONICAL_ID,
      authToken: AUTH_TOKEN,
      apiUrl: API_URL,
      conversationId: CONVERSATION_ID,
      runId: "run_queue_controller_auth_stop",
      latestEventId: 2,
      latestExternalEventSequence: 4,
      maxEventsPerBatch: 2,
    });

    authStopController.enqueue([{ type: "STATE_DELTA", id: 1 }]);
    installMockFetch(
      (async () => jsonResponse({ detail: "Invalid authentication token" }, 401)) as typeof fetch,
    );

    assertEquals(await authStopController.flush(), {
      outcome: "stopped",
      latestEventId: 2,
      latestExternalEventSequence: 4,
      pendingEventCount: 0,
      consecutiveFailures: 0,
      disabled: true,
      disableReason: "auth_rejected",
    });
    assertEquals(authStopController.getSnapshot(), {
      latestEventId: 2,
      latestExternalEventSequence: 4,
      pendingEventCount: 0,
      consecutiveFailures: 0,
      disabled: true,
      appendRequestCount: 1,
      disableReason: "auth_rejected",
    });

    const supersededController = createConversationRunEventQueueController({
      canonicalRunId: CANONICAL_ID,
      authToken: AUTH_TOKEN,
      apiUrl: API_URL,
      conversationId: CONVERSATION_ID,
      runId: "run_queue_controller_superseded",
      latestEventId: 2,
      latestExternalEventSequence: 4,
      maxEventsPerBatch: 2,
    });

    supersededController.enqueue([{ type: "STATE_DELTA", id: 1 }]);
    installMockFetch(
      (async () =>
        jsonResponse({
          detail: "Worker event credential belongs to a superseded execution generation",
          slug: "authorization-denied",
        }, 403)) as typeof fetch,
    );

    assertEquals(await supersededController.flush(), {
      outcome: "stopped",
      latestEventId: 2,
      latestExternalEventSequence: 4,
      pendingEventCount: 0,
      consecutiveFailures: 0,
      disabled: true,
      disableReason: "superseded_generation",
    });

    const stopController = createConversationRunEventQueueController({
      canonicalRunId: CANONICAL_ID,
      authToken: AUTH_TOKEN,
      apiUrl: API_URL,
      conversationId: CONVERSATION_ID,
      runId: "run_queue_controller_stop",
      latestEventId: 2,
      latestExternalEventSequence: 4,
      maxEventsPerBatch: 2,
    });

    stopController.enqueue([{ type: "STATE_DELTA", id: 1 }]);
    installMockFetch(
      (async (input: RequestInfo | URL) => {
        if (String(input).endsWith("/events")) {
          return jsonResponse({
            detail: "Cannot append external events while the run is waiting for a tool result",
          }, 400);
        }

        return jsonResponse(
          camelCaseDurableRunProjection({
            runId: "run_queue_controller_stop",
            latestExternalEventSequence: 4,
            status: "waiting_for_tool",
            waitingToolCallId: "tool-call-4",
            waitingToolName: "form_input",
          }),
          200,
        );
      }) as typeof fetch,
    );

    assertEquals(await stopController.flush(), {
      outcome: "stopped",
      latestEventId: 2,
      latestExternalEventSequence: 4,
      pendingEventCount: 0,
      consecutiveFailures: 0,
      disabled: true,
      disableReason: "ignorable_append_rejection",
    });
    assertEquals(stopController.getSnapshot(), {
      latestEventId: 2,
      latestExternalEventSequence: 4,
      pendingEventCount: 0,
      consecutiveFailures: 0,
      disabled: true,
      appendRequestCount: 1,
      disableReason: "ignorable_append_rejection",
    });
  });

  it("stops with run_terminal on an authenticated terminal append refusal", async () => {
    for (const status of ["completed", "failed", "cancelled"] as const) {
      const terminalController = createConversationRunEventQueueController({
        canonicalRunId: CANONICAL_ID,
        authToken: AUTH_TOKEN,
        apiUrl: API_URL,
        conversationId: CONVERSATION_ID,
        runId: "run_cursor_resync_terminal",
        latestEventId: 2,
        latestExternalEventSequence: 4,
        maxEventsPerBatch: 2,
      });

      terminalController.enqueue([{ type: "STATE_DELTA", id: 1 }]);
      installMockFetch(
        (async (input: RequestInfo | URL) => {
          if (String(input).endsWith("/events")) {
            return jsonResponse({
              slug: "terminal-run-append-rejected",
              detail: "Cannot append external events to a terminal run",
            }, 400);
          }

          return jsonResponse(
            camelCaseDurableRunProjection({
              runId: "run_cursor_resync_terminal",
              latestExternalEventSequence: 4,
              status,
            }),
            200,
          );
        }) as typeof fetch,
      );

      const flushed = await terminalController.flush();

      if (flushed.outcome !== "stopped") {
        throw new Error(
          `expected a stopped flush for a ${status} projection, got ${flushed.outcome}`,
        );
      }
      assertEquals(
        flushed.disableReason,
        "run_terminal",
        `expected run_terminal for a ${status} projection`,
      );
      assertEquals(terminalController.getSnapshot().disableReason, "run_terminal");
    }
  });

  it("merges events enqueued during an in-flight retry flush", async () => {
    let resolveAppend: (response: Response) => void = (_response) => {
      throw new Error("Append request was not started");
    };
    installMockFetch(
      ((input: RequestInfo | URL) => {
        if (String(input).endsWith("/events")) {
          return new Promise<Response>((resolve) => {
            resolveAppend = resolve;
          });
        }

        return Promise.resolve(jsonResponse(camelCaseDurableRunProjection(), 200));
      }) as typeof fetch,
    );

    const controller = createConversationRunEventQueueController({
      canonicalRunId: CANONICAL_ID,
      authToken: AUTH_TOKEN,
      apiUrl: API_URL,
      conversationId: CONVERSATION_ID,
      runId: "run_queue_controller_merge",
      latestEventId: 2,
      latestExternalEventSequence: 4,
      maxEventsPerBatch: 2,
    });

    controller.enqueue([{ type: "STATE_DELTA", id: 1 }]);

    const flushPromise = controller.flush();
    controller.enqueue([{ type: "CUSTOM", id: 2 }]);
    resolveAppend(jsonResponse({ detail: "internal failure" }, 500));

    assertEquals(await flushPromise, {
      outcome: "retry_scheduled",
      latestEventId: 2,
      latestExternalEventSequence: 4,
      pendingEventCount: 2,
      consecutiveFailures: 1,
      disabled: false,
      errorMessage: "Append conversation run events failed (500): internal failure",
    });
    assertEquals(controller.getSnapshot(), {
      latestEventId: 2,
      latestExternalEventSequence: 4,
      pendingEventCount: 2,
      consecutiveFailures: 1,
      disabled: false,
      appendRequestCount: 1,
    });
  });

  it("requeues buffered events when queue flushing throws before classification completes", async () => {
    let appendRequestCount = 0;
    const unclassifiable = new Error("transport failed");
    Object.defineProperty(unclassifiable, "message", {
      get() {
        throw new Error("failure classification threw");
      },
    });
    installMockFetch(() => {
      appendRequestCount += 1;
      return Promise.reject(unclassifiable);
    });

    const controller = createConversationRunEventQueueController({
      canonicalRunId: CANONICAL_ID,
      authToken: AUTH_TOKEN,
      apiUrl: API_URL,
      conversationId: CONVERSATION_ID,
      runId: "run_queue_controller_throw",
      latestEventId: 2,
      latestExternalEventSequence: 4,
      maxEventsPerBatch: 2,
    });

    controller.enqueue([{ type: "STATE_DELTA", id: 1 }, { type: "CUSTOM", id: 2 }]);

    await assertRejects(
      () => controller.flush(),
      Error,
      "failure classification threw",
    );

    assertEquals(appendRequestCount, 1);
    assertEquals(controller.getSnapshot(), {
      latestEventId: 2,
      latestExternalEventSequence: 4,
      pendingEventCount: 2,
      consecutiveFailures: 0,
      disabled: false,
      appendRequestCount: 1,
    });
  });

  it("parses append errors and exposes ignore/cursor helpers", () => {
    assertEquals(
      parseAppendConversationRunEventsErrorBody(
        JSON.stringify({ detail: "Cannot append external events to a terminal run" }),
      ),
      "Cannot append external events to a terminal run",
    );
    assertEquals(parseAppendConversationRunEventsErrorBody("plain text"), "plain text");

    const ignorable = new AppendConversationRunEventsError({
      status: 400,
      detail: "Cannot append external events to a terminal run",
    });
    const cursorMismatch = new AppendConversationRunEventsError({
      status: 400,
      detail: "External run event cursor mismatch",
    });
    const invalidToken = new AppendConversationRunEventsError({
      status: 401,
      detail: "Invalid authentication token",
    });

    assertEquals(isIgnorableConversationRunAppendError(ignorable), true);
    assertEquals(isIgnorableConversationRunAppendError(cursorMismatch), false);
    assertEquals(isCursorMismatchConversationRunAppendError(cursorMismatch), true);
    assertEquals(isPermanentAuthConversationRunAppendError(invalidToken), true);
    assertEquals(isActiveConversationRunStatus("running"), true);
    assertEquals(isActiveConversationRunStatus("completed"), false);
    assertEquals(
      isAppendableConversationRunProjection(
        ConversationRunProjectionSchema.parse(camelCaseDurableRunProjection()),
      ),
      true,
    );
    assertEquals(
      isAppendableConversationRunProjection(
        ConversationRunProjectionSchema.parse(
          camelCaseDurableRunProjection({
            status: "waiting_for_tool",
            waitingToolCallId: "tool-call-1",
            waitingToolName: "form_input",
          }),
        ),
      ),
      false,
    );
  });

  it("rejects legacy cursor projection reads without issuing a request", async () => {
    const calls = stubFetchSequence();
    for (const previousLatestExternalEventSequence of [0, 4, 6]) {
      await assertRejects(
        () =>
          resyncConversationRunAppendCursor({
            authToken: AUTH_TOKEN,
            apiUrl: API_URL,
            conversationId: CONVERSATION_ID,
            runId: "run_resync",
            previousLatestExternalEventSequence,
          }),
        Error,
        "Legacy durable projection reads were removed",
      );
    }
    await assertRejects(
      () =>
        getConversationRun({
          authToken: AUTH_TOKEN,
          apiUrl: API_URL,
          conversationId: CONVERSATION_ID,
          runId: "run_legacy",
        }),
      Error,
      "Legacy durable projection reads were removed",
    );
    assertEquals(calls, []);
  });

  it("recovers authenticated cursor hints with retry-limit and ambiguity gating", async () => {
    const calls = stubFetchSequence();
    const base = {
      authToken: AUTH_TOKEN,
      apiUrl: API_URL,
      conversationId: CONVERSATION_ID,
      runId: "run_recover",
      latestEventId: 2,
      latestExternalEventSequence: 4,
      cursorResyncsThisFlush: 0,
      maxCursorResyncsPerFlush: 3,
    };
    const advanced = new AppendConversationRunEventsError({
      status: 400,
      detail: "External run event cursor mismatch",
      cursor: { latestEventId: 7, latestExternalEventSequence: 6 },
    });
    assertEquals(await recoverConversationRunCursorMismatch({ ...base, error: advanced }), {
      outcome: "resumed",
      latestEventId: 7,
      latestExternalEventSequence: 6,
    });
    for (
      const cursor of [undefined, { latestEventId: 1, latestExternalEventSequence: 6 }, {
        latestEventId: 7,
        latestExternalEventSequence: 4,
      }]
    ) {
      assertEquals(
        await recoverConversationRunCursorMismatch({
          ...base,
          error: new AppendConversationRunEventsError({
            status: 400,
            detail: "External run event cursor mismatch",
            cursor,
          }),
        }),
        {
          outcome: "stopped",
          latestEventId: 2,
          latestExternalEventSequence: 4,
          disableReason: "cursor_mismatch_ambiguous",
        },
      );
    }
    assertEquals(
      await recoverConversationRunCursorMismatch({
        ...base,
        error: advanced,
        cursorResyncsThisFlush: 3,
      }),
      {
        outcome: "stopped",
        latestEventId: 2,
        latestExternalEventSequence: 4,
        disableReason: "cursor_resyncs_exhausted",
      },
    );
    assertEquals(
      await recoverConversationRunCursorMismatch({
        ...base,
        error: new AppendConversationRunEventsError({ status: 500, detail: "internal failure" }),
      }),
      { outcome: "bubbled", latestEventId: 2, latestExternalEventSequence: 4 },
    );
    assertEquals(calls, [], "append authority must not make projection reads");
  });

  it("classifies append failures into resume, stop, and retry outcomes", async () => {
    stubFetchSequence(
      jsonResponse(
        camelCaseDurableRunProjection({
          runId: "run_append_failure_1",
          latestExternalEventSequence: 6,
        }),
        200,
      ),
      jsonResponse(
        camelCaseDurableRunProjection({
          runId: "run_append_failure_2",
          latestExternalEventSequence: 4,
          status: "waiting_for_tool",
          waitingToolCallId: "tool-call-3",
          waitingToolName: "form_input",
        }),
        200,
      ),
    );

    assertEquals(
      await recoverConversationRunAppendFailure({
        error: new AppendConversationRunEventsError({
          status: 400,
          detail: "External run event cursor mismatch",
          cursor: { latestEventId: 0, latestExternalEventSequence: 6 },
        }),
        authToken: AUTH_TOKEN,
        apiUrl: API_URL,
        conversationId: CONVERSATION_ID,
        runId: "run_append_failure_1",
        latestEventId: 0,
        latestExternalEventSequence: 4,
        cursorResyncsThisFlush: 0,
        maxCursorResyncsPerFlush: 3,
      }),
      {
        outcome: "resumed",
        latestEventId: 0,
        latestExternalEventSequence: 6,
      },
    );

    assertEquals(
      await recoverConversationRunAppendFailure({
        error: new AppendConversationRunEventsError({
          status: 400,
          detail: "Cannot append external events to a terminal run",
        }),
        authToken: AUTH_TOKEN,
        apiUrl: API_URL,
        conversationId: CONVERSATION_ID,
        runId: "run_append_failure_ignored",
        latestEventId: 2,
        latestExternalEventSequence: 4,
        cursorResyncsThisFlush: 0,
        maxCursorResyncsPerFlush: 3,
      }),
      {
        outcome: "stopped",
        latestEventId: 2,
        latestExternalEventSequence: 4,
        disableReason: "run_terminal",
      },
    );

    // Only the terminal-run detail earns the
    // finalization-skipping stop. A run waiting for a tool result is still alive
    // and a missing run is a different condition, so both keep the generic
    // ignorable stop -- and any other `validation-failed` detail must still retry
    // rather than be silently swallowed.
    assertEquals(
      await recoverConversationRunAppendFailure({
        error: new AppendConversationRunEventsError({
          status: 400,
          detail: "Cannot append external events while the run is waiting for a tool result",
        }),
        authToken: AUTH_TOKEN,
        apiUrl: API_URL,
        conversationId: CONVERSATION_ID,
        runId: "run_append_failure_waiting",
        latestEventId: 2,
        latestExternalEventSequence: 4,
        cursorResyncsThisFlush: 0,
        maxCursorResyncsPerFlush: 3,
      }),
      {
        outcome: "stopped",
        latestEventId: 2,
        latestExternalEventSequence: 4,
        disableReason: "ignorable_append_rejection",
      },
    );

    assertEquals(
      await recoverConversationRunAppendFailure({
        error: new AppendConversationRunEventsError({
          status: 404,
          detail: "Run not found",
          slug: "resource-not-found",
        }),
        authToken: AUTH_TOKEN,
        apiUrl: API_URL,
        conversationId: CONVERSATION_ID,
        runId: "run_append_failure_deleted",
        latestEventId: 2,
        latestExternalEventSequence: 4,
        cursorResyncsThisFlush: 0,
        maxCursorResyncsPerFlush: 3,
      }),
      {
        outcome: "stopped",
        latestEventId: 2,
        latestExternalEventSequence: 4,
        disableReason: "run_terminal",
      },
    );

    assertEquals(
      await recoverConversationRunAppendFailure({
        error: new AppendConversationRunEventsError({ status: 404 }),
        authToken: AUTH_TOKEN,
        apiUrl: API_URL,
        conversationId: CONVERSATION_ID,
        runId: "run_append_failure_missing",
        latestEventId: 2,
        latestExternalEventSequence: 4,
        cursorResyncsThisFlush: 0,
        maxCursorResyncsPerFlush: 3,
      }),
      {
        outcome: "stopped",
        latestEventId: 2,
        latestExternalEventSequence: 4,
        disableReason: "ignorable_append_rejection",
      },
    );

    assertEquals(
      await recoverConversationRunAppendFailure({
        error: new AppendConversationRunEventsError({
          status: 404,
          detail: "conversation-not-found",
          slug: "conversation-not-found",
        }),
        authToken: AUTH_TOKEN,
        apiUrl: API_URL,
        conversationId: CONVERSATION_ID,
        runId: "run_append_failure_other_missing_resource",
        latestEventId: 2,
        latestExternalEventSequence: 4,
        cursorResyncsThisFlush: 0,
        maxCursorResyncsPerFlush: 3,
      }),
      {
        outcome: "stopped",
        latestEventId: 2,
        latestExternalEventSequence: 4,
        disableReason: "ignorable_append_rejection",
      },
    );

    assertEquals(
      (await recoverConversationRunAppendFailure({
        error: new AppendConversationRunEventsError({
          status: 400,
          detail: "Agent run event type is not supported",
        }),
        authToken: AUTH_TOKEN,
        apiUrl: API_URL,
        conversationId: CONVERSATION_ID,
        runId: "run_append_failure_other_validation",
        latestEventId: 2,
        latestExternalEventSequence: 4,
        cursorResyncsThisFlush: 0,
        maxCursorResyncsPerFlush: 3,
      })).outcome,
      "retry_scheduled",
    );

    assertEquals(
      await recoverConversationRunAppendFailure({
        error: new AppendConversationRunEventsError({
          status: 400,
          detail: "Agent run event payload must be less than 256 KB",
        }),
        authToken: AUTH_TOKEN,
        apiUrl: API_URL,
        conversationId: CONVERSATION_ID,
        runId: "run_append_failure_oversized",
        latestEventId: 2,
        latestExternalEventSequence: 4,
        cursorResyncsThisFlush: 0,
        maxCursorResyncsPerFlush: 3,
      }),
      {
        outcome: "stopped",
        latestEventId: 2,
        latestExternalEventSequence: 4,
        disableReason: "payload_too_large",
      },
    );

    assertEquals(
      await recoverConversationRunAppendFailure({
        error: new AppendConversationRunEventsError({
          status: 401,
          detail: "Invalid authentication token",
        }),
        authToken: AUTH_TOKEN,
        apiUrl: API_URL,
        conversationId: CONVERSATION_ID,
        runId: "run_append_failure_auth",
        latestEventId: 2,
        latestExternalEventSequence: 4,
        cursorResyncsThisFlush: 0,
        maxCursorResyncsPerFlush: 3,
      }),
      {
        outcome: "stopped",
        latestEventId: 2,
        latestExternalEventSequence: 4,
        disableReason: "auth_rejected",
      },
    );

    assertEquals(
      await recoverConversationRunAppendFailure({
        error: new AppendConversationRunEventsError({
          status: 400,
          detail: "External run event cursor mismatch",
        }),
        authToken: AUTH_TOKEN,
        apiUrl: API_URL,
        conversationId: CONVERSATION_ID,
        runId: "run_append_failure_2",
        latestEventId: 0,
        latestExternalEventSequence: 4,
        cursorResyncsThisFlush: 0,
        maxCursorResyncsPerFlush: 3,
      }),
      {
        outcome: "stopped",
        latestEventId: 0,
        latestExternalEventSequence: 4,
        disableReason: "cursor_mismatch_ambiguous",
      },
    );

    assertEquals(
      await recoverConversationRunAppendFailure({
        error: new AppendConversationRunEventsError({
          status: 500,
          detail: "internal failure",
        }),
        authToken: AUTH_TOKEN,
        apiUrl: API_URL,
        conversationId: CONVERSATION_ID,
        runId: "run_append_failure_retry",
        latestEventId: 2,
        latestExternalEventSequence: 4,
        cursorResyncsThisFlush: 0,
        maxCursorResyncsPerFlush: 3,
      }),
      {
        outcome: "retry_scheduled",
        latestEventId: 2,
        latestExternalEventSequence: 4,
        errorMessage: "Append conversation run events failed (500): internal failure",
      },
    );
  });

  it("recovers append execution queues with canonical resume/stop/retry outcomes", async () => {
    stubFetchSequence(
      jsonResponse(
        camelCaseDurableRunProjection({
          runId: "run_append_execution_1",
          latestExternalEventSequence: 6,
        }),
        200,
      ),
    );

    assertEquals(
      await recoverConversationRunAppendExecution({
        error: new AppendConversationRunEventsError({
          status: 400,
          detail: "External run event cursor mismatch",
          cursor: { latestEventId: 0, latestExternalEventSequence: 6 },
        }),
        authToken: AUTH_TOKEN,
        apiUrl: API_URL,
        conversationId: CONVERSATION_ID,
        runId: "run_append_execution_1",
        latestEventId: 0,
        latestExternalEventSequence: 4,
        remainingEvents: [{ type: "STATE_DELTA" }],
        pendingEvents: [{ type: "CUSTOM" }],
        cursorResyncsThisFlush: 0,
        consecutiveFailures: 1,
        maxCursorResyncsPerFlush: 3,
      }),
      {
        outcome: "resumed",
        latestEventId: 0,
        latestExternalEventSequence: 6,
        pendingEvents: [{ type: "STATE_DELTA" }, { type: "CUSTOM" }],
        consecutiveFailures: 0,
      },
    );

    assertEquals(
      await recoverConversationRunAppendExecution({
        error: new AppendConversationRunEventsError({
          status: 400,
          detail: "Cannot append external events to a terminal run",
        }),
        authToken: AUTH_TOKEN,
        apiUrl: API_URL,
        conversationId: CONVERSATION_ID,
        runId: "run_append_execution_2",
        latestEventId: 2,
        latestExternalEventSequence: 4,
        remainingEvents: [{ type: "STATE_DELTA" }],
        pendingEvents: [{ type: "CUSTOM" }],
        cursorResyncsThisFlush: 0,
        consecutiveFailures: 1,
        maxCursorResyncsPerFlush: 3,
      }),
      {
        outcome: "stopped",
        latestEventId: 2,
        latestExternalEventSequence: 4,
        disableReason: "run_terminal",
      },
    );

    assertEquals(
      await recoverConversationRunAppendExecution({
        error: new AppendConversationRunEventsError({
          status: 401,
          detail: "Invalid authentication token",
        }),
        authToken: AUTH_TOKEN,
        apiUrl: API_URL,
        conversationId: CONVERSATION_ID,
        runId: "run_append_execution_auth",
        latestEventId: 2,
        latestExternalEventSequence: 4,
        remainingEvents: [{ type: "STATE_DELTA" }],
        pendingEvents: [{ type: "CUSTOM" }],
        cursorResyncsThisFlush: 0,
        consecutiveFailures: 1,
        maxCursorResyncsPerFlush: 3,
      }),
      {
        outcome: "stopped",
        latestEventId: 2,
        latestExternalEventSequence: 4,
        disableReason: "auth_rejected",
      },
    );

    assertEquals(
      await recoverConversationRunAppendExecution({
        error: new AppendConversationRunEventsError({
          status: 500,
          detail: "internal failure",
        }),
        authToken: AUTH_TOKEN,
        apiUrl: API_URL,
        conversationId: CONVERSATION_ID,
        runId: "run_append_execution_3",
        latestEventId: 2,
        latestExternalEventSequence: 4,
        remainingEvents: [{ type: "STATE_DELTA" }],
        pendingEvents: [{ type: "CUSTOM" }],
        cursorResyncsThisFlush: 0,
        consecutiveFailures: 1,
        maxCursorResyncsPerFlush: 3,
      }),
      {
        outcome: "retry_scheduled",
        latestEventId: 2,
        latestExternalEventSequence: 4,
        pendingEvents: [{ type: "STATE_DELTA" }, { type: "CUSTOM" }],
        consecutiveFailures: 2,
        errorMessage: "Append conversation run events failed (500): internal failure",
      },
    );
  });

  it("does not issue requests when the caller abort signal is already aborted", async () => {
    const abortController = new AbortController();
    abortController.abort();

    let fetchCalled = false;
    installMockFetch(
      (async () => {
        fetchCalled = true;
        throw new Error("fetch should not be called");
      }) as typeof fetch,
    );

    await assertRejects(
      () =>
        getCanonicalRunStatus({
          authToken: AUTH_TOKEN,
          apiUrl: API_URL,
          canonicalRunId: CANONICAL_ID,
          runId: "run_lookup_abort",
          abortSignal: abortController.signal,
        }),
      DOMException,
      "This operation was aborted",
    );

    assertEquals(fetchCalled, false);
  });

  it("reports terminal conversation runs during polling", async () => {
    const seen: ConversationRunTerminalStateError[] = [];
    stubFetchSequence(
      jsonResponse(
        {
          id: CANONICAL_ID,
          run_id: "run_terminal_1",
          conversation_id: CONVERSATION_ID,
          message_id: MESSAGE_ID,
          latest_event_id: 5,
          latest_external_event_sequence: 6,
          status: "failed",
        },
        200,
      ),
    );

    await monitorConversationRunStatus({
      canonicalRunId: CANONICAL_ID,
      authToken: AUTH_TOKEN,
      apiUrl: API_URL,
      conversationId: CONVERSATION_ID,
      runId: "run_terminal_1",
      pollIntervalMs: 0,
      onTerminal: (error) => {
        seen.push(error);
      },
    });

    assertEquals(seen.length, 1);
    assertEquals(seen[0]?.status, "failed");
    assertEquals(seen[0]?.run.runId, "run_terminal_1");
  });

  it("waits the configured poll interval between status reads", async () => {
    using time = new FakeTime();
    const calls = stubFetchImplementation(() =>
      Promise.resolve(
        jsonResponse(
          {
            id: CANONICAL_ID,
            run_id: "run_poll_interval",
            conversation_id: CONVERSATION_ID,
            message_id: MESSAGE_ID,
            latest_event_id: 5,
            latest_external_event_sequence: 6,
            status: "failed",
          },
          200,
        ),
      )
    );
    const seen: string[] = [];

    const monitored = monitorConversationRunStatus({
      canonicalRunId: CANONICAL_ID,
      authToken: AUTH_TOKEN,
      apiUrl: API_URL,
      conversationId: CONVERSATION_ID,
      runId: "run_poll_interval",
      pollIntervalMs: 5_000,
      onTerminal: (error) => {
        seen.push(error.status);
      },
    });

    await time.tickAsync(4_999);
    assertEquals(calls.length, 0, "no status read before the configured interval elapses");

    await time.tickAsync(1);
    await monitored;

    assertEquals(calls.length, 1, "exactly one status read once the interval elapses");
    assertEquals(seen, ["failed"], "the terminal projection ends the poll loop");
  });

  it("ends the poll loop quietly when the caller aborts during the poll wait", async () => {
    using time = new FakeTime();
    const caller = new AbortController();
    const calls = stubFetchImplementation(() =>
      Promise.resolve(
        jsonResponse(
          {
            id: CANONICAL_ID,
            run_id: "run_poll_abort",
            conversation_id: CONVERSATION_ID,
            message_id: MESSAGE_ID,
            latest_event_id: 5,
            latest_external_event_sequence: 6,
            status: "failed",
          },
          200,
        ),
      )
    );
    const pollErrors: unknown[] = [];

    const monitored = monitorConversationRunStatus({
      canonicalRunId: CANONICAL_ID,
      authToken: AUTH_TOKEN,
      apiUrl: API_URL,
      conversationId: CONVERSATION_ID,
      runId: "run_poll_abort",
      pollIntervalMs: 5_000,
      abortSignal: caller.signal,
      onPollError: (error) => {
        pollErrors.push(error);
      },
      onTerminal: () => undefined,
    });

    await time.tickAsync(1_000);
    caller.abort();
    await monitored;

    assertEquals(calls.length, 0, "an abort during the poll wait skips the status read");
    assertEquals(pollErrors, [], "an abort during the poll wait ends the loop quietly");
  });

  it("continues polling after transient errors and forwards them to onPollError", async () => {
    let callCount = 0;
    stubFetchImplementation(async () => {
      callCount += 1;
      if (callCount === 1) {
        throw new Error("temporary");
      }

      return jsonResponse(
        {
          id: CANONICAL_ID,
          run_id: "run_terminal_2",
          conversation_id: CONVERSATION_ID,
          message_id: MESSAGE_ID,
          latest_event_id: 5,
          latest_external_event_sequence: 6,
          status: "cancelled",
        },
        200,
      );
    });
    const pollErrors: string[] = [];
    const seen: string[] = [];

    await monitorConversationRunStatus({
      canonicalRunId: CANONICAL_ID,
      authToken: AUTH_TOKEN,
      apiUrl: API_URL,
      conversationId: CONVERSATION_ID,
      runId: "run_terminal_2",
      pollIntervalMs: 0,
      onPollError: (error) => {
        pollErrors.push(error instanceof Error ? error.message : String(error));
      },
      onTerminal: (error) => {
        seen.push(error.status);
      },
    });

    assertEquals(pollErrors, ["temporary"]);
    assertEquals(seen, ["cancelled"]);
  });

  it("rethrows terminal callback errors instead of swallowing them as poll errors", async () => {
    let callCount = 0;
    stubFetchImplementation(async () => {
      callCount += 1;
      return jsonResponse(
        {
          id: CANONICAL_ID,
          run_id: "run_terminal_3",
          conversation_id: CONVERSATION_ID,
          message_id: MESSAGE_ID,
          latest_event_id: 5,
          latest_external_event_sequence: 6,
          status: "failed",
        },
        200,
      );
    });
    const pollErrors: string[] = [];

    await assertRejects(
      () =>
        monitorConversationRunStatus({
          canonicalRunId: CANONICAL_ID,
          authToken: AUTH_TOKEN,
          apiUrl: API_URL,
          conversationId: CONVERSATION_ID,
          runId: "run_terminal_3",
          pollIntervalMs: 0,
          onPollError: (error) => {
            pollErrors.push(error instanceof Error ? error.message : String(error));
          },
          onTerminal: () => {
            throw new Error("stop upstream");
          },
        }),
      Error,
      "stop upstream",
    );

    assertEquals(callCount, 1);
    assertEquals(pollErrors, []);
  });
});
