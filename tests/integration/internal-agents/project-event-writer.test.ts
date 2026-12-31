import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import {
  introduceToolCallOccurrence,
  runWithToolCallOccurrenceDispatch,
  runWithToolCallOccurrences,
} from "#veryfront/runtime/tool-call-occurrence.ts";
import { createProjectEventWriter } from "#veryfront/internal-agents/project-event-writer.ts";
import { bindProjectEventWriter } from "#veryfront/internal-agents/project-event-writer.ts";
import { createRuntimeAgentStreamResponse } from "#veryfront/internal-agents/run-stream.ts";
import { AgentRunSessionManager } from "#veryfront/internal-agents/session-manager.ts";
import type { Agent } from "#veryfront/agent";

const id = "11111111-1111-4111-8111-111111111111";
function writer(bind = true, canonicalRunId = id) {
  const result = createProjectEventWriter({
    apiUrl: "https://api.example.test",
    runId: id,
    canonicalRunId,
    projectId: id,
    threadId: id,
    token: "test-writer",
    latestEventId: 0,
    latestExternalEventSequence: 0,
  });
  const controller = new AbortController();
  if (bind) result.bindSignal(controller.signal);
  return { result, controller };
}
const delta = (text: string) => ({
  event: "TextMessageContent",
  payload: {
    type: "TEXT_MESSAGE_CONTENT",
    messageId: "message",
    delta: text,
  },
});

it("buffers ordinary deltas and drains them together at a terminal barrier", async () => {
  const batches: unknown[][] = [];
  await withMockFetch(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    batches.push(body.events);
    return Response.json({
      run_id: id,
      latest_event_id: body.events.length,
      latest_external_event_sequence: body.events.length,
      appended_count: body.events.length,
    });
  }, async () => {
    const { result } = writer();
    try {
      await result.appendMappedEvent(delta("one"));
      await result.appendMappedEvent(delta("two"));
      assertEquals(batches.length, 0);
      await result.appendMappedEvent({ event: "RunFinished", payload: { type: "RUN_FINISHED" } });
      assertEquals(batches.map((batch) => batch.length), [2]);
    } finally {
      result.close();
    }
  });
});

it("ignores a replaced array includes while recognizing terminal barriers", async () => {
  const batches: unknown[][] = [];
  await withMockFetch(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    batches.push(body.events);
    return Response.json({
      run_id: id,
      latest_event_id: body.events.length,
      latest_external_event_sequence: body.events.length,
      appended_count: body.events.length,
    });
  }, async () => {
    const { result } = writer();
    const includes = Array.prototype.includes;
    try {
      Array.prototype.includes = function (
        searchElement: unknown,
        fromIndex?: number,
      ): boolean {
        if (this[0] === "RUN_STARTED") return false;
        return Reflect.apply(includes, this, [searchElement, fromIndex]);
      };
      await result.appendMappedEvent(delta("persisted"));
      await result.appendMappedEvent({ event: "RunFinished", payload: { type: "RUN_FINISHED" } });
      assertEquals(batches.length, 1);
      assertEquals(JSON.stringify(batches[0]).includes("persisted"), true);
    } finally {
      Array.prototype.includes = includes;
      result.close();
    }
  });
});

it("drains queued events after cancellation before closing", async () => {
  const batches: unknown[][] = [];
  await withMockFetch(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    batches.push(body.events);
    return Response.json({
      run_id: id,
      latest_event_id: body.events.length,
      latest_external_event_sequence: body.events.length,
      appended_count: body.events.length,
    });
  }, async () => {
    const { result, controller } = writer();
    try {
      await result.appendMappedEvent(delta("before cancellation"));
      controller.abort(new Error("cancelled"));
      await result.flush();
      assertEquals(batches.length, 1);
      assertEquals(JSON.stringify(batches[0]).includes("before cancellation"), true);
    } finally {
      result.close();
    }
  });
});

it("waits through a transient retry while draining after cancellation", async () => {
  const batches: unknown[][] = [];
  let attempts = 0;
  await withMockFetch(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    attempts++;
    if (attempts === 1) return new Response("retry", { status: 503 });
    batches.push(body.events);
    return Response.json({
      run_id: id,
      latest_event_id: body.events.length,
      latest_external_event_sequence: body.events.length,
      appended_count: body.events.length,
    });
  }, async () => {
    const { result, controller } = writer();
    try {
      await result.appendMappedEvent(delta("before cancellation"));
      controller.abort(new Error("cancelled"));
      await result.flush();
      assertEquals(attempts, 2);
      assertEquals(batches.length, 1);
      assertEquals(JSON.stringify(batches[0]).includes("before cancellation"), true);
    } finally {
      result.close();
    }
  });
});

for (const producerOutcome of ["fulfilled", "rejected", "missing", "post-eof"] as const) {
  it(
    `flushes buffered events before a failed runtime closes after producer ${producerOutcome}`,
    async () => {
      const batches: unknown[][] = [];
      await withMockFetch(async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        batches.push(body.events);
        return Response.json({
          run_id: id,
          latest_event_id: body.events.length,
          latest_external_event_sequence: body.events.length,
          appended_count: body.events.length,
        });
      }, async () => {
        const input = {
          agentId: "writer-agent",
          threadId: id,
          runId: id,
          messages: [],
          tools: [],
          context: [],
        } as Parameters<typeof createRuntimeAgentStreamResponse>[0];
        const { result } = writer(false);
        bindProjectEventWriter(input, result);
        const response = await createRuntimeAgentStreamResponse(
          input,
          {
            id: "writer-agent",
            config: { id: "writer-agent", model: "anthropic/claude-opus-4-6", system: "test" },
          } as unknown as Agent,
          {
            sessionManager: new AgentRunSessionManager(),
            createRuntime: () => ({
              stream: async (_messages, _context, callbacks) => {
                if (producerOutcome !== "missing") {
                  callbacks?.onStreamCompletion?.(
                    producerOutcome === "rejected"
                      ? Promise.reject(new Error("producer cleanup failed"))
                      : Promise.resolve(),
                  );
                }
                let emitted = false;
                return new ReadableStream<Uint8Array>({
                  pull(controller) {
                    if (producerOutcome === "post-eof") {
                      controller.enqueue(
                        new TextEncoder().encode(
                          'data: {"type":"text-delta","id":"text","delta":"before failure"}\n\n' +
                            'data: {"type":"tool-input-start","toolCallId":"tool-1","toolName":"bash"}',
                        ),
                      );
                      controller.close();
                      return;
                    }
                    if (emitted) {
                      if (producerOutcome === "missing") {
                        controller.enqueue(
                          new TextEncoder().encode(
                            'data: {"type":"tool-input-start","toolCallId":"tool-1","toolName":"bash"}\n\n',
                          ),
                        );
                      } else {
                        controller.error(new Error("provider failed"));
                      }
                    } else {
                      emitted = true;
                      controller.enqueue(
                        new TextEncoder().encode(
                          'data: {"type":"text-delta","id":"text","delta":"before failure"}\n\n',
                        ),
                      );
                    }
                  },
                });
              },
            }),
          },
        );
        await response.text();
        await new Promise((resolve) => setTimeout(resolve, 0));
        assertEquals(batches.length, 1);
        assertEquals(
          JSON.stringify(batches[0]).includes("before failure"),
          true,
        );
      });
    },
  );
}

it("retries a recoverable append while draining a terminal barrier", async () => {
  let attempts = 0;
  await withMockFetch(async (_url, init) => {
    attempts++;
    if (attempts === 1) return new Response("temporary", { status: 503 });
    const body = JSON.parse(String(init?.body));
    return Response.json({
      run_id: id,
      latest_event_id: body.events.length,
      latest_external_event_sequence: body.events.length,
      appended_count: body.events.length,
    });
  }, async () => {
    const { result } = writer();
    try {
      await result.appendMappedEvent(delta("one"));
      await result.appendMappedEvent({ event: "RunFinished", payload: { type: "RUN_FINISHED" } });
      assertEquals(attempts, 2);
    } finally {
      result.close();
    }
  });
});

it("revokes the writer when project code replaces abort prototype methods", async () => {
  const originalThrow = AbortSignal.prototype.throwIfAborted;
  const originalListen = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "addEventListener");
  const originalReason = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "reason")!;
  const { result, controller } = writer(false);
  try {
    AbortSignal.prototype.throwIfAborted = () => {};
    AbortSignal.prototype.addEventListener = () => {};
    Object.defineProperty(AbortSignal.prototype, "reason", {
      configurable: true,
      get() {
        throw new Error("poisoned reason");
      },
    });
    result.bindSignal(controller.signal);
    controller.abort(new Error("cancelled"));
    await assertRejects(() =>
      result.appendMappedEvent({ event: "RunFinished", payload: { type: "RUN_FINISHED" } })
    );
  } finally {
    AbortSignal.prototype.throwIfAborted = originalThrow;
    if (originalListen) {
      Object.defineProperty(AbortSignal.prototype, "addEventListener", originalListen);
    } else Reflect.deleteProperty(AbortSignal.prototype, "addEventListener");
    Object.defineProperty(AbortSignal.prototype, "reason", originalReason);
    result.close();
  }
});

it("admits the same UUID across casing and revokes admission on cancellation", async () => {
  const canonicalId = "a1111111-1111-4111-8111-11111111111b";
  await withMockFetch(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    const start = body.tool_call_starts[0];
    return Response.json({
      run: {
        run_id: id,
        conversation_id: id,
        latest_event_id: 2,
        latest_external_event_sequence: 1,
      },
      latestEventId: 2,
      latestExternalEventSequence: 1,
      appendedCount: 1,
      latest_event_id: 2,
      latest_external_event_sequence: 1,
      appended_count: 1,
      tool_call_admissions: [{
        occurrence_id: start.occurrence_id,
        admission_event_id: "2",
        start_event_id: "1",
        tool_call_id: "call-one",
        public_tool_call_id: "call-one",
        run_id: canonicalId,
        project_id: id,
      }],
    });
  }, async () => {
    const { result, controller } = writer(true, canonicalId.toUpperCase());
    const original = AbortSignal.prototype.throwIfAborted;
    let effects = 0;
    try {
      await runWithToolCallOccurrences(async () => {
        const call = { id: "call-one" };
        const occurrence = introduceToolCallOccurrence(call)!;
        await result.appendMappedEvent({
          event: "ToolCallStart",
          payload: {
            toolCallId: call.id,
            toolCallName: "example",
          },
        }, occurrence);
        const admitted = await runWithToolCallOccurrenceDispatch(
          call,
          () => result.executeTool({} as never, async () => "admitted"),
        );
        assertEquals(admitted, "admitted");
        AbortSignal.prototype.throwIfAborted = () => {};
        controller.abort(new Error("cancelled"));
        await assertRejects(() =>
          runWithToolCallOccurrenceDispatch(
            call,
            () =>
              result.executeTool({} as never, async () => {
                effects++;
              }),
          )
        );
      });
      assertEquals(effects, 0);
    } finally {
      AbortSignal.prototype.throwIfAborted = original;
      result.close();
    }
  });
});

it("serializes buffered deltas around a pure embedding capture and retains both cursors", async () => {
  const { buildEmbeddingCallDescriptor } = await import(
    "#veryfront/runtime/embedding-model-call-context.ts"
  );
  const descriptor = buildEmbeddingCallDescriptor(
    "google",
    "gemini-embedding-001",
    JSON.stringify({ content: { parts: [{ text: "Synthetic project embedding" }] } }),
  );
  const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
  await withMockFetch(async (url, init) => {
    const path = new URL(String(url)).pathname;
    const body = JSON.parse(String(init?.body));
    requests.push({ path, body });
    if (path.endsWith("/embedding-contexts")) {
      assertEquals(body.expected_previous_event_id, 1);
      assertEquals("expected_previous_external_event_sequence" in body, false);
      assertEquals(body.events.length, 1);
      assertEquals(body.events[0].kind, "embedding");
      return Response.json({
        run_id: id,
        latest_event_id: 2,
        latest_external_event_sequence: 1,
        appended_count: 1,
        model_call_captures: [{
          event_id: "2",
          project_id: id,
          run_id: id,
          model_call_id: id,
          kind: "embedding",
          request_sha256: descriptor.requestSha256,
        }],
      });
    }
    assertEquals(path, `/runs/${id}/events`);
    assertEquals(body.events.length, 1);
    assertEquals(body.expected_previous_external_event_sequence, requests.length === 1 ? 0 : 1);
    return Response.json({
      run_id: id,
      latest_event_id: requests.length === 1 ? 1 : 3,
      latest_external_event_sequence: requests.length === 1 ? 1 : 2,
      appended_count: 1,
    });
  }, async () => {
    const { result } = writer();
    try {
      await result.appendMappedEvent(delta("before"));
      const capture = result.persistRunEvent({
        type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
        kind: "embedding",
        modelCallId: id,
        model: { id: descriptor.model, modelProvider: descriptor.provider },
        embedding: descriptor,
      });
      const following = result.appendMappedEvent(delta("after"));
      assertEquals(await capture, {
        eventId: "2",
        projectId: id,
        runId: id,
        modelCallId: id,
        kind: "embedding",
        requestSha256: descriptor.requestSha256,
      });
      await following;
      await result.flush();
      assertEquals(requests.map((value) => value.path), [
        `/runs/${id}/events`,
        `/runs/${id}/embedding-contexts`,
        `/runs/${id}/events`,
      ]);
      const before = requests[0], after = requests[2];
      assertExists(before);
      assertExists(after);
      assertEquals((before.body.events as Array<{ delta: string }>)[0]?.delta, "before");
      assertEquals((after.body.events as Array<{ delta: string }>)[0]?.delta, "after");
    } finally {
      result.close();
    }
  });
});

it("does not resume serialized public or capture writes after a permanent acknowledgement stop", async () => {
  const { buildEmbeddingCallDescriptor } = await import(
    "#veryfront/runtime/embedding-model-call-context.ts"
  );
  const descriptor = buildEmbeddingCallDescriptor(
    "google",
    "gemini-embedding-001",
    JSON.stringify({ content: { parts: [{ text: "Synthetic project embedding" }] } }),
  );
  let requests = 0;
  await withMockFetch(() => {
    requests++;
    return Promise.resolve(
      Response.json({
        run_id: id,
        latest_event_id: 1,
        latest_external_event_sequence: 0,
        appended_count: 1,
        model_call_captures: [{ event_id: "1", project_id: id, run_id: id, model_call_id: id }],
      }),
    );
  }, async () => {
    const { result } = writer();
    const event = {
      type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED" as const,
      kind: "embedding" as const,
      modelCallId: id,
      model: { id: descriptor.model, modelProvider: descriptor.provider },
      embedding: descriptor,
    };
    try {
      await assertRejects(() => result.persistRunEvent(event));
      await assertRejects(
        () => result.appendMappedEvent(delta("must not resume")),
        Error,
        "Project event writer is closed",
      );
      await assertRejects(() => result.persistRunEvent(event));
      assertEquals(requests, 1);
    } finally {
      result.close();
    }
  });
});

it("cancels the project entry retry before its persistence deadline", async () => {
  const started = Promise.withResolvers<void>();
  let attempts = 0;
  await withMockFetch(async () => {
    attempts++;
    started.resolve();
    return new Response("retry", { status: 503 });
  }, async () => {
    const { result, controller } = writer();
    try {
      const currentTimeUtc = new Date().toISOString();
      const entry = result.persistProjectEntry!({
        runId: id,
        currentTimeUtc,
        currentDateUtc: currentTimeUtc.slice(0, 10),
        runStartedAtUtc: currentTimeUtc,
      });
      await started.promise;
      controller.abort(new Error("entry cancelled"));
      await assertRejects(() => entry, Error, "entry cancelled");
      assertEquals(attempts, 1);
    } finally {
      result.close();
    }
  });
});
