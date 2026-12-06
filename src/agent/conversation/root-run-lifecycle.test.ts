import { buildEmbeddingCallDescriptor } from "#veryfront/runtime/embedding-model-call-context.ts";
import { getCanonicalRunStatus } from "#veryfront/agent/conversation/durable.ts";
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  prepareConversationRootRunLifecycle,
  prepareHostedConversationRootRunContext,
} from "./root-run-lifecycle.ts";
import {
  createHostedRunEventWriterCapability,
  runWithHostedRunEventWriterCapability,
} from "../hosted/child-run-event-writer-token.ts";
import { installMockFetch, restoreMockFetch } from "#veryfront/testing/mock-fetch.ts";
import {
  bindRuntimeObservationWriterCapability,
  createRuntimeObservationCaptureOptIn,
  getRuntimeObservationWriterScope,
} from "#veryfront/runtime/runtime-observation-carrier.ts";
import { createDurableRunEventSink } from "#veryfront/agent/hosted/durable-run-event-sink.ts";
import { sendSSE } from "#veryfront/agent/runtime/sse-utils.ts";
import { runWithMandatoryRunEventSink } from "#veryfront/runtime/run-event-sink-context.ts";
import { withRuntimeStreamOwnership } from "#veryfront/runtime/runtime-stream-ownership.ts";
import { acknowledgeMirroredToolResult } from "#veryfront/runtime/tool-result-mirror-barrier.ts";

describe("agent/conversation-root-run-lifecycle", () => {
  it("starts a run and derives root-run lineage plus a mirror in one helper", async () => {
    const seen: Array<{ runId: string }> = [];
    const lifecycle = await prepareConversationRootRunLifecycle(
      {
        startRun: async () => ({
          run: {
            runId: "run-1",
            conversationId: "conv-1",
            messageId: "msg-1",
            latestEventId: 5,
            latestExternalEventSequence: 6,
            waitingToolCallId: null,
            waitingToolName: null,
            streamProtocolVersion: 2,
            status: "running",
          },
        }),
        parentRunId: "parent-run",
        parentMessageId: "parent-message",
        createMirror: (run) => {
          seen.push({ runId: run.runId });
          return { mirrorRunId: run.runId };
        },
      },
      { abortSignal: new AbortController().signal },
    );

    assertEquals(lifecycle.run?.runId, "run-1");
    assertEquals(lifecycle.effectiveParentRunId, "run-1");
    assertEquals(lifecycle.effectiveParentMessageId, "msg-1");
    assertEquals(lifecycle.mirror, { mirrorRunId: "run-1" });
    assertEquals(seen, [{ runId: "run-1" }]);
  });

  it("falls back to upstream lineage when no root run exists", async () => {
    const lifecycle = await prepareConversationRootRunLifecycle(
      {
        startRun: () => ({ run: null }),
        parentRunId: "parent-run",
        parentMessageId: "parent-message",
        createMirror: () => ({ mirrorRunId: "unused" }),
      },
      { abortSignal: new AbortController().signal },
    );

    assertEquals(lifecycle.run, null);
    assertEquals(lifecycle.effectiveParentRunId, "parent-run");
    assertEquals(lifecycle.effectiveParentMessageId, "parent-message");
    assertEquals(lifecycle.mirror, null);
  });

  it("preserves parent-run publishers for hosts that append lineage events", async () => {
    const recorded: unknown[][] = [];
    const publishParentRunEvents = async (events: unknown[]) => {
      recorded.push(events);
    };

    const lifecycle = await prepareConversationRootRunLifecycle(
      {
        startRun: () => ({
          run: {
            runId: "run-2",
            conversationId: "conv-2",
            messageId: "msg-2",
            latestEventId: 1,
            latestExternalEventSequence: 2,
            waitingToolCallId: null,
            waitingToolName: null,
            streamProtocolVersion: 2,
            status: "running",
          },
        }),
        appendParentRunEvents: publishParentRunEvents,
      },
      { abortSignal: new AbortController().signal },
    );

    await lifecycle.publishParentRunEvents?.([{ type: "child-started" }]);
    assertEquals(recorded, [[{ type: "child-started" }]]);
  });

  it("prepares a hosted root-run context with durable mirroring", async () => {
    const debugMessages: string[] = [];
    const authorizationHeaders: Array<string | null> = [];
    const conversationId = "11111111-1111-4111-a111-111111111111";
    installMockFetch(
      ((input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        authorizationHeaders.push(request.headers.get("Authorization"));
        return Promise.resolve(Response.json({
          latest_event_id: 6,
          latest_external_event_sequence: 7,
          appended_count: 1,
          run: {
            run_id: "22222222-2222-4222-a222-222222222222",
            conversation_id: conversationId,
            latest_event_id: 6,
            latest_external_event_sequence: 7,
          },
        }));
      }) as typeof fetch,
    );

    try {
      const context = await runWithHostedRunEventWriterCapability(
        createHostedRunEventWriterCapability({
          apiUrl: "https://api.example.test",
          runId: "22222222-2222-4222-a222-222222222222",
          canonicalRunId: "33333333-3333-4333-8333-333333333333",
          runEventAppendToken: "run-event-service-token",
          fetch: globalThis.fetch,
        }),
        () =>
          prepareHostedConversationRootRunContext(
            {
              authToken: "user-api-token",
              apiUrl: "https://api.example.test",
              conversationId,
              projectId: "44444444-4444-4444-8444-444444444444",
              branchId: "branch-1",
              agentId: "agent-1",
              messages: [],
              providedRun: {
                runId: "22222222-2222-4222-a222-222222222222",
                messageId: "msg-1",
                latestEventId: 5,
                latestExternalEventSequence: 6,
              },
              persistLatestUserMessageBeforeRun: true,
              parentRunId: "parent-run",
              parentMessageId: "parent-message",
              runtimeObservationCaptureOptIn: createRuntimeObservationCaptureOptIn(),
              instrumentation: {
                debug: (message) => {
                  debugMessages.push(message);
                },
              },
            },
            { abortSignal: new AbortController().signal },
          ),
      );

      try {
        assertEquals(context.durableRootRun, {
          runId: "22222222-2222-4222-a222-222222222222",
          conversationId,
          messageId: "msg-1",
          latestEventId: 5,
          latestExternalEventSequence: 6,
        });
        assertEquals(context.effectiveParentRunId, "22222222-2222-4222-a222-222222222222");
        assertEquals(context.effectiveParentMessageId, "msg-1");

        await context.publishParentRunEvents?.([{
          type: "CUSTOM",
          name: "child-run",
          value: { runId: "child-run-1" },
        }]);
        await context.durableRunMirror?.flush();

        assertEquals(
          debugMessages.includes("Durable run mirror queued external events"),
          true,
        );
        assertEquals(context.durableRunMirror?.getSnapshot().pendingEventCount, 0);
        assertEquals(context.privateDurableRunMirror, context.durableRunMirror);
        assertEquals(context.privateRuntimeObservationWriterCapability !== undefined, true);
        assertEquals(authorizationHeaders, ["Bearer run-event-service-token"]);

        const mirror = context.durableRunMirror!;
        const sink = createDurableRunEventSink({ mirror });
        const encoder = new TextEncoder();
        const stream = runWithMandatoryRunEventSink(
          sink,
          () =>
            withRuntimeStreamOwnership(() =>
              new ReadableStream<Uint8Array>({
                start(controller) {
                  sendSSE(controller, encoder, { type: "message-start", messageId: "message-1" });
                  sendSSE(controller, encoder, {
                    type: "tool-output-available",
                    toolCallId: "fresh-result",
                    output: {},
                  });
                  controller.close();
                },
              })
            ),
        );
        await stream.cancel();
        let captureUnblocked = false;
        const capture = Promise.resolve(sink({
          type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
          messages: [{
            role: "tool",
            content: [{
              type: "tool-result",
              toolCallId: "fresh-result",
              toolName: "reader",
              output: { type: "json", value: {} },
            }],
          }],
        })).then(() => {
          captureUnblocked = true;
        });
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
        assertEquals(captureUnblocked, false);
        acknowledgeMirroredToolResult(mirror, "fresh-result");
        await capture;
        assertEquals(captureUnblocked, true);
      } finally {
        context.durableRunMirror?.dispose();
      }
    } finally {
      restoreMockFetch();
    }
  });

  it("binds exact capture to admitted UUIDv6-v8 run and project scopes", async () => {
    for (const version of [6, 7, 8]) {
      const runId = `22222222-2222-${version}222-a222-222222222222`;
      const canonicalRunId = `33333333-3333-${version}333-8333-333333333333`;
      const projectId = `44444444-4444-${version}444-8444-444444444444`;
      const context = await runWithHostedRunEventWriterCapability(
        createHostedRunEventWriterCapability({
          apiUrl: "https://api.example.test",
          runId,
          canonicalRunId,
          runEventAppendToken: "run-event-service-token",
        }),
        () =>
          prepareHostedConversationRootRunContext({
            authToken: "user-api-token",
            apiUrl: "https://api.example.test",
            conversationId: "11111111-1111-4111-a111-111111111111",
            projectId,
            agentId: "agent-1",
            messages: [],
            providedRun: {
              runId,
              messageId: "msg-1",
              latestEventId: 0,
              latestExternalEventSequence: 0,
            },
            persistLatestUserMessageBeforeRun: false,
            runtimeObservationCaptureOptIn: createRuntimeObservationCaptureOptIn(),
          }, { abortSignal: new AbortController().signal }),
      );
      try {
        assertExists(context.privateRuntimeObservationWriterCapability);
        const sink = () => {};
        bindRuntimeObservationWriterCapability(
          sink,
          context.privateRuntimeObservationWriterCapability,
        );
        assertEquals(getRuntimeObservationWriterScope(sink), { runId, canonicalRunId, projectId });
      } finally {
        context.durableRunMirror?.dispose();
      }
    }
  });

  it("keeps exact model-call capture default-off without the host opt-in", async () => {
    const context = await runWithHostedRunEventWriterCapability(
      createHostedRunEventWriterCapability({
        apiUrl: "https://api.example.test",
        runId: "22222222-2222-4222-a222-222222222222",
        canonicalRunId: "33333333-3333-4333-8333-333333333333",
        runEventAppendToken: "run-event-service-token",
      }),
      () =>
        prepareHostedConversationRootRunContext(
          {
            authToken: "user-api-token",
            apiUrl: "https://api.example.test",
            conversationId: "11111111-1111-4111-a111-111111111111",
            projectId: "44444444-4444-4444-8444-444444444444",
            agentId: "agent-1",
            messages: [],
            providedRun: {
              runId: "22222222-2222-4222-a222-222222222222",
              messageId: "msg-1",
              latestEventId: 5,
              latestExternalEventSequence: 6,
            },
            persistLatestUserMessageBeforeRun: false,
          },
          { abortSignal: new AbortController().signal },
        ),
    );

    try {
      assertEquals(context.privateDurableRunMirror, context.durableRunMirror);
      assertEquals(context.privateRuntimeObservationWriterCapability, undefined);
    } finally {
      context.durableRunMirror?.dispose();
    }
  });

  it("does not bind exact capture to embedded canonical run or project UUIDs", async () => {
    const cases = [
      {
        name: "embedded canonical run UUID",
        runId: "11111111-1111-6111-8111-111111111111",
        canonicalRunId: "prefix-11111111-1111-6111-8111-111111111111",
        projectId: "66666666-6666-6666-8666-666666666666",
      },
      {
        name: "embedded project UUID",
        runId: "33333333-3333-8333-a333-333333333333",
        canonicalRunId: "33333333-3333-8333-a333-333333333333",
        projectId: "88888888-8888-8888-a888-888888888888-suffix",
      },
    ];

    for (const current of cases) {
      const context = await runWithHostedRunEventWriterCapability(
        createHostedRunEventWriterCapability({
          apiUrl: "https://api.example.test",
          runId: current.runId,
          canonicalRunId: current.canonicalRunId,
          runEventAppendToken: "run-event-service-token",
        }),
        () =>
          prepareHostedConversationRootRunContext({
            authToken: "user-api-token",
            apiUrl: "https://api.example.test",
            conversationId: "11111111-1111-4111-a111-111111111111",
            projectId: current.projectId,
            agentId: "agent-1",
            messages: [],
            providedRun: {
              runId: current.runId,
              messageId: "msg-1",
              latestEventId: 0,
              latestExternalEventSequence: 0,
            },
            persistLatestUserMessageBeforeRun: false,
            runtimeObservationCaptureOptIn: createRuntimeObservationCaptureOptIn(),
          }, { abortSignal: new AbortController().signal }),
      );
      try {
        assertEquals(context.privateRuntimeObservationWriterCapability, undefined, current.name);
      } finally {
        context.durableRunMirror?.dispose();
      }
    }
  });

  it("validates the actual canonical status run-ID fallback before transport", async () => {
    const runId = "11111111-1111-6111-8111-111111111111";
    const urls: string[] = [];
    const fetch = ((input: string | URL | Request) => {
      urls.push(String(input));
      return Promise.resolve(Response.json({ id: runId, status: "completed" }));
    }) as typeof globalThis.fetch;
    for (const malformed of [`prefix-${runId}`, `${runId}-suffix`]) {
      await assertRejects(
        () =>
          getCanonicalRunStatus({
            authToken: "token",
            apiUrl: "https://api.example.test",
            runId: malformed,
            fetch,
          }),
        Error,
        "Canonical run identity is required",
      );
    }
    assertEquals(urls, []);
    assertEquals(
      await getCanonicalRunStatus({
        authToken: "token",
        apiUrl: "https://api.example.test",
        runId,
        fetch,
      }),
      { runId, status: "completed" },
    );
    assertEquals(urls, [`https://api.example.test/runs/${runId}`]);
  });

  it("rejects a missing API-issued root before persisting any user message", async () => {
    const recordedUrls: string[] = [];
    installMockFetch((input) => {
      recordedUrls.push(String(input));
      return Promise.resolve(Response.json({ id: "22222222-2222-4222-a222-222222222222" }));
    });
    try {
      for (const persistLatestUserMessageBeforeRun of [true, false]) {
        await assertRejects(() =>
          prepareHostedConversationRootRunContext({
            authToken: "user-api-token",
            apiUrl: "https://api.example.test",
            conversationId: "11111111-1111-4111-a111-111111111111",
            projectId: "project-1",
            agentId: "agent-1",
            messages: [{
              id: "22222222-2222-4222-a222-222222222222",
              role: "user",
              parts: [{ type: "text", text: "Hello" }],
            }],
            persistLatestUserMessageBeforeRun,
          }, { abortSignal: new AbortController().signal }), Error);
      }
      assertEquals(recordedUrls, [], "missing admission must not persist or dispatch anything");
    } finally {
      restoreMockFetch();
    }
  });

  it("preserves public mirroring without allowing private user-token fallback", async () => {
    const context = await prepareHostedConversationRootRunContext(
      {
        authToken: "user-api-token",
        apiUrl: "https://api.example.test",
        conversationId: "conv-1",
        projectId: "project-1",
        agentId: "agent-1",
        messages: [],
        providedRun: {
          runId: "run-1",
          messageId: "msg-1",
          latestEventId: 5,
          latestExternalEventSequence: 6,
        },
        persistLatestUserMessageBeforeRun: false,
      },
      { abortSignal: new AbortController().signal },
    );

    try {
      await context.publishParentRunEvents?.([{
        type: "CUSTOM",
        name: "child-run",
        value: { runId: "child-run-1" },
      }]);
      assertEquals(context.durableRunMirror?.getSnapshot().pendingEventCount, 1);
      assertEquals(context.privateDurableRunMirror, null);
    } finally {
      context.durableRunMirror?.dispose();
    }
  });

  it("rejects wrong-root writer authority without granting private fallback", async () => {
    const context = await runWithHostedRunEventWriterCapability(
      createHostedRunEventWriterCapability({
        apiUrl: "https://api.example.test",
        runId: "different-root-run",
        runEventAppendToken: "wrong-root-writer-token",
      }),
      () =>
        prepareHostedConversationRootRunContext(
          {
            authToken: "user-api-token",
            apiUrl: "https://api.example.test",
            conversationId: "conv-1",
            projectId: "project-1",
            agentId: "agent-1",
            messages: [],
            providedRun: {
              runId: "expected-root-run",
              messageId: "msg-1",
              latestEventId: 5,
              latestExternalEventSequence: 6,
            },
            persistLatestUserMessageBeforeRun: false,
          },
          { abortSignal: new AbortController().signal },
        ),
    );

    try {
      assertEquals(context.durableRunMirror !== null, true);
      assertEquals(context.privateDurableRunMirror, null);
    } finally {
      context.durableRunMirror?.dispose();
    }
  });
});

Deno.test("root private mirror retains the embedding retry deadline through its wrapper", async () => {
  const runId = "22222222-2222-4222-a222-222222222222";
  const canonicalRunId = "33333333-3333-4333-8333-333333333333";
  const projectId = "44444444-4444-4444-8444-444444444444";
  const modelCallId = "55555555-5555-4555-8555-555555555555";
  const embedding = buildEmbeddingCallDescriptor(
    "google",
    "gemini-embedding-001",
    JSON.stringify({ content: { parts: [{ text: "Synthetic retry" }] } }),
  );
  let requests = 0;
  const context = await runWithHostedRunEventWriterCapability(
    createHostedRunEventWriterCapability({
      apiUrl: "https://api.example.test",
      runId,
      canonicalRunId,
      runEventAppendToken: "synthetic-token",
      fetch: async (input, init) => {
        requests++;
        assertEquals(
          String(input),
          `https://api.example.test/runs/${canonicalRunId}/embedding-contexts`,
        );
        assertEquals(JSON.parse(String(init?.body)).expected_previous_event_id, 91);
        if (requests === 1) return new Response("Transient append failure", { status: 503 });
        return Response.json({
          run_id: canonicalRunId,
          latest_event_id: 92,
          latest_external_event_sequence: 1,
          appended_count: 1,
          model_call_captures: [{
            event_id: "private-1",
            project_id: projectId,
            run_id: canonicalRunId,
            model_call_id: modelCallId,
            kind: "embedding",
            request_sha256: embedding.requestSha256,
          }],
        });
      },
    }),
    () =>
      prepareHostedConversationRootRunContext({
        authToken: "synthetic-token",
        apiUrl: "https://api.example.test",
        conversationId: "11111111-1111-4111-a111-111111111111",
        projectId,
        agentId: "synthetic-agent",
        messages: [],
        providedRun: {
          runId,
          messageId: "msg-1",
          latestEventId: 91,
          latestExternalEventSequence: 1,
        },
        persistLatestUserMessageBeforeRun: false,
        runtimeObservationCaptureOptIn: createRuntimeObservationCaptureOptIn(),
      }, { abortSignal: new AbortController().signal }),
  );
  assertExists(context.privateDurableRunMirror);
  try {
    const receipt = await createDurableRunEventSink({
      mirror: context.privateDurableRunMirror,
      timeoutMs: 5000,
    })({
      type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
      kind: "embedding",
      modelCallId,
      model: { id: embedding.model, modelProvider: embedding.provider },
      embedding,
    });
    assertEquals(requests, 2);
    assertEquals(receipt?.eventId, "private-1");
    assertEquals(context.privateDurableRunMirror.getSnapshot().latestEventId, 92);
    assertEquals(context.privateDurableRunMirror.getSnapshot().latestExternalEventSequence, 1);
  } finally {
    context.durableRunMirror?.dispose();
  }
});
