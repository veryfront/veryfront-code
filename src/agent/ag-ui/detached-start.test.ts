import {
  getHostedChildTaskInputResolver,
  type HostedChildTaskInputResolver,
  withHostedChildTaskInputResolver,
} from "../hosted/accepted-child-input-scope.ts";
import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertExists,
  assertStringIncludes,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  AgentRuntime,
  buildDetachedAgUiStartRequest,
  createAgUiDetachedStartHandler,
  executeAgUiDetachedStart,
  getAgUiDetachedStartRequestSchema,
  RunResumeSessionManager,
} from "../index.ts";
import type { Agent, Message } from "../types.ts";
import { authorizeRunControl } from "../runtime/run-control-authority.ts";

const encoder = new TextEncoder();

function encodeDataStreamEvent(payload: Record<string, unknown>): Uint8Array {
  return encoder.encode(`data: ${JSON.stringify(payload)}\n\n`);
}

function createTestAgent(): Agent {
  return {
    id: "assistant-1",
    config: {
      id: "assistant-1",
      system: "You are helpful.",
      model: "anthropic/claude-sonnet-4-6",
    } as Agent["config"],
    generate: async () => {
      throw new Error("not used");
    },
    stream: async () => {
      throw new Error("not used");
    },
    respond: async () => new Response("not used"),
    getMemory: () => {
      throw new Error("not used");
    },
    getMemoryStats: async () => ({
      totalMessages: 0,
      estimatedTokens: 0,
      type: "conversation",
    }),
    clearMemory: async () => {},
  };
}

function createDetachedRequest(
  overrides: Record<string, unknown> = {},
): Request {
  return new Request("http://localhost/api/runs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      runId: "run_1",
      threadId: crypto.randomUUID(),
      messages: [{
        id: "msg-1",
        role: "user",
        parts: [{ type: "text", text: "hello" }],
      }],
      ...overrides,
    }),
  });
}

async function flushAsyncWork(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await Promise.resolve();
}

describe("agent/ag-ui-detached-start", () => {
  it("builds a detached start request from chat UI messages", () => {
    const request = buildDetachedAgUiStartRequest({
      runId: "run_1",
      threadId: "b2b4620f-7058-4407-a8df-1d88b860bc1d",
      messages: [
        {
          id: "assistant-1",
          role: "assistant",
          parts: [{ type: "text", text: "Done" }],
          metadata: {
            modelId: "anthropic/claude-sonnet-4-6",
            usage: {
              inputTokens: 12,
              outputTokens: 34,
              cachedInputTokens: 5,
            },
          },
        },
      ],
      model: "anthropic/claude-sonnet-4-6",
      forwardedProps: { projectId: "project-1" },
    });

    assertEquals(request, {
      runId: "run_1",
      threadId: "b2b4620f-7058-4407-a8df-1d88b860bc1d",
      messages: [
        {
          id: "assistant-1",
          role: "assistant",
          parts: [{ type: "text", text: "Done" }],
          metadata: {
            modelId: "anthropic/claude-sonnet-4-6",
            usage: {
              inputTokens: 12,
              outputTokens: 34,
              cachedInputTokens: 5,
            },
          },
        },
      ],
      tools: [],
      context: [],
      model: "anthropic/claude-sonnet-4-6",
      forwardedProps: { projectId: "project-1" },
    });
  });

  it("builds detached start fallback ids and placeholder messages", () => {
    const request = buildDetachedAgUiStartRequest({
      runId: "run_2",
      threadId: "not-a-uuid",
      messages: [],
      createThreadId: () => "generated-thread-id",
    });

    assertEquals(request, {
      runId: "run_2",
      threadId: "generated-thread-id",
      messages: [
        {
          id: "run_2:placeholder",
          role: "user",
          parts: [{ type: "text", text: "" }],
        },
      ],
      tools: [],
      context: [],
    });
  });

  it("requires explicit run and thread ids", () => {
    const parsed = getAgUiDetachedStartRequestSchema().parse({
      runId: "run_1",
      threadId: crypto.randomUUID(),
      messages: [{
        id: "msg-1",
        role: "user",
        parts: [{ type: "text", text: "hello" }],
      }],
    });

    assertEquals(parsed.runId, "run_1");
    assertExists(parsed.threadId);

    const validUserMessage = {
      id: "msg-1",
      role: "user",
      parts: [{ type: "text", text: "hello" }],
    };
    assertThrows(
      () =>
        getAgUiDetachedStartRequestSchema().parse({
          threadId: crypto.randomUUID(),
          messages: [validUserMessage],
        }),
      undefined,
      undefined,
      "a detached start payload without runId must be rejected",
    );
    assertThrows(
      () =>
        getAgUiDetachedStartRequestSchema().parse({
          runId: "run_1",
          threadId: "not-a-uuid",
          messages: [validUserMessage],
        }),
      undefined,
      undefined,
      "threadId must be a uuid",
    );
    assertThrows(
      () =>
        getAgUiDetachedStartRequestSchema().parse({
          runId: "run 1/../x",
          threadId: crypto.randomUUID(),
          messages: [validUserMessage],
        }),
      undefined,
      undefined,
      "runId must match AGENT_ID_PATTERN so it is safe as a session run key",
    );
    assertThrows(
      () =>
        getAgUiDetachedStartRequestSchema().parse({
          runId: "x".repeat(129),
          threadId: crypto.randomUUID(),
          messages: [validUserMessage],
        }),
      undefined,
      undefined,
      "runId must be at most 128 characters",
    );
  });

  it("validates the selected model before accepting a run", async () => {
    const agent = createTestAgent();
    agent.config.allowedModels = ["host/one"];
    let accepted = false;
    const handler = createAgUiDetachedStartHandler({
      agent,
      sessionManager: new RunResumeSessionManager(),
      onAccepted: () => {
        accepted = true;
      },
      startDetachedExecution: () => {},
    });
    const response = await handler(createDetachedRequest({ model: "host/two" }));
    assertEquals(response.status, 403);
    assertEquals(accepted, false);
  });

  it("rejects a malformed runId before the run is started", async () => {
    const sessionManager = new RunResumeSessionManager<{
      result: unknown;
      isError: boolean;
    }>();
    const handler = createAgUiDetachedStartHandler({
      agent: createTestAgent(),
      sessionManager,
      startDetachedExecution: async () => {
        throw new Error("detached execution should not start for invalid requests");
      },
    });

    const response = await handler(createDetachedRequest({ runId: "run 1/../x" }));

    assertEquals(
      response.status,
      400,
      "a malformed runId must be rejected before the run is started",
    );
    const payload = await response.json();
    assertEquals(payload.error, "Invalid AG-UI detached start request");
  });

  it("hands the detached task to a host waitUntil when the ctx provides one", async () => {
    const sessionManager = new RunResumeSessionManager<{
      result: unknown;
      isError: boolean;
    }>();
    const captured: Promise<unknown>[] = [];
    let finishedRunId: string | null = null;

    const handler = createAgUiDetachedStartHandler({
      sessionManager,
      startDetachedExecution: async () => {},
      onFinish: ({ runId }) => {
        finishedRunId = runId;
      },
    });

    const response = await handler({
      request: createDetachedRequest(),
      waitUntil: (promise: Promise<unknown>) => {
        captured.push(promise);
      },
    });

    assertEquals(response.status, 202, "detached start must still accept");
    assertEquals(
      captured.length,
      1,
      "the detached task must be handed to the host waitUntil",
    );
    await captured[0];
    assertEquals(finishedRunId, "run_1", "awaiting the waitUntil promise must finish the run");
    assertEquals(
      sessionManager.getRunStatus("run_1"),
      null,
      "awaiting the waitUntil promise must complete the run",
    );
  });

  it("starts a detached run and returns accepted duplicate false", async () => {
    const sessionManager = new RunResumeSessionManager<{
      result: unknown;
      isError: boolean;
    }>();
    const originalStream = AgentRuntime.prototype.stream;
    let acceptedRunId: string | null = null;
    let finishedRunId: string | null = null;

    AgentRuntime.prototype.stream = async function (
      messages: Message[],
      context,
    ): Promise<ReadableStream<Uint8Array>> {
      assertEquals(messages[0]?.role, "user");
      assertEquals(context?.runId, "run_1");

      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encodeDataStreamEvent({ type: "message-start", messageId: "assistant-1" }),
          );
          controller.enqueue(encodeDataStreamEvent({ type: "text-start", id: "text-1" }));
          controller.enqueue(
            encodeDataStreamEvent({ type: "text-delta", id: "text-1", delta: "hello" }),
          );
          controller.enqueue(encodeDataStreamEvent({ type: "text-end", id: "text-1" }));
          controller.close();
        },
      });
    };

    try {
      const request = createDetachedRequest();
      const requestPayload = await request.clone().json() as { threadId: string };
      const handler = createAgUiDetachedStartHandler({
        agent: createTestAgent(),
        sessionManager,
        onAccepted: ({ runId }) => {
          acceptedRunId = runId;
        },
        onFinish: ({ runId }) => {
          finishedRunId = runId;
        },
      });

      const response = await handler(request);

      assertEquals(response.status, 202);
      assertEquals(await response.json(), {
        accepted: true,
        duplicate: false,
        runId: "run_1",
        threadId: requestPayload.threadId,
      });
    } finally {
      AgentRuntime.prototype.stream = originalStream;
    }

    assertEquals(acceptedRunId, "run_1");
    await flushAsyncWork();
    assertEquals(finishedRunId, "run_1");
    assertEquals(sessionManager.getRunStatus("run_1"), null);
  });

  it("returns accepted duplicate true for an already active run", async () => {
    const sessionManager = new RunResumeSessionManager<{
      result: unknown;
      isError: boolean;
    }>();
    const threadId = crypto.randomUUID();
    sessionManager.startRun({ runId: "run_1", threadId });
    let duplicateRunId: string | null = null;

    const handler = createAgUiDetachedStartHandler({
      agent: createTestAgent(),
      sessionManager,
      onDuplicate: ({ runId }) => {
        duplicateRunId = runId;
      },
    });

    const response = await handler(createDetachedRequest({ threadId }));

    assertEquals(response.status, 202);
    assertEquals(await response.json(), {
      accepted: true,
      duplicate: true,
      runId: "run_1",
      threadId,
    });
    assertEquals(duplicateRunId, "run_1");
    sessionManager.cancelRun("run_1");
  });

  it("rejects a detached start that arrives after its cancellation", async () => {
    const sessionManager = new RunResumeSessionManager<{
      result: unknown;
      isError: boolean;
    }>();
    let started = false;
    {
      const authority = await authorizeRunControl(() => true, {
        request: new Request("https://runtime.example.test/api/runs/run_1", { method: "DELETE" }),
        runId: "run_1",
        operation: "cancel",
      });
      assertExists(authority);
      sessionManager.cancelRunWithAuthority(authority);
    }

    const handler = createAgUiDetachedStartHandler({
      sessionManager,
      startDetachedExecution: async () => {
        started = true;
      },
    });

    const response = await handler(createDetachedRequest());

    assertEquals(response.status, 410);
    assertEquals(await response.json(), { errorCode: "RUN_CANCELLED" });
    assertEquals(started, false);
  });

  /**
   * A run parked on an integration auth wall is cancelled without a tombstone and
   * resumed under the same run id. A provider can ignore the abort, so the parked
   * execution may settle after the resumed one has started; it must not finalize
   * the resumed session.
   */
  it("keeps a resumed run active when the park-cancelled execution settles after the resume", async () => {
    const sessionManager = new RunResumeSessionManager<{
      result: unknown;
      isError: boolean;
    }>();
    const captured: Promise<unknown>[] = [];
    let releaseParkedExecution!: () => void;
    const parkedExecution = new Promise<void>((resolve) => {
      releaseParkedExecution = resolve;
    });
    let executions = 0;

    const handler = createAgUiDetachedStartHandler({
      sessionManager,
      startDetachedExecution: async () => {
        executions += 1;
        if (executions === 1) {
          await parkedExecution;
          return;
        }
        await new Promise<void>(() => {});
      },
    });

    const parked = await handler({
      request: createDetachedRequest(),
      waitUntil: (promise: Promise<unknown>) => captured.push(promise),
    });
    assertEquals(parked.status, 202);

    sessionManager.cancelRun("run_1");

    const resumed = await handler({
      request: createDetachedRequest(),
      waitUntil: (promise: Promise<unknown>) => captured.push(promise),
    });
    assertEquals(resumed.status, 202);
    assertEquals(executions, 2);

    releaseParkedExecution();
    await captured[0];

    assertEquals(
      sessionManager.getRunStatus("run_1"),
      "running",
      "the park-cancelled execution must not finalize the resumed session",
    );
  });

  /**
   * A park-cancelled execution that fails after the resume must not report that
   * failure: the host's error callback untracks the run id, which would drop the
   * resumed execution from shutdown cancellation.
   */
  it("does not report a park-cancelled execution's failure after the resume", async () => {
    const sessionManager = new RunResumeSessionManager<{
      result: unknown;
      isError: boolean;
    }>();
    const captured: Promise<unknown>[] = [];
    const reported: string[] = [];
    let rejectParkedExecution!: (error: Error) => void;
    const parkedExecution = new Promise<void>((_resolve, reject) => {
      rejectParkedExecution = reject;
    });
    let executions = 0;

    const handler = createAgUiDetachedStartHandler({
      sessionManager,
      startDetachedExecution: async () => {
        executions += 1;
        if (executions === 1) {
          await parkedExecution;
          return;
        }
        await new Promise<void>(() => {});
      },
      onFinish: ({ runId }) => {
        reported.push(`finish:${runId}`);
      },
      onError: ({ runId }) => {
        reported.push(`error:${runId}`);
      },
    });

    await handler({
      request: createDetachedRequest(),
      waitUntil: (promise: Promise<unknown>) => captured.push(promise),
    });
    sessionManager.cancelRun("run_1");
    await handler({
      request: createDetachedRequest(),
      waitUntil: (promise: Promise<unknown>) => captured.push(promise),
    });

    rejectParkedExecution(new DOMException("Run cancelled", "AbortError"));
    await captured[0];

    assertEquals(reported, [], "a superseded execution must not run lifecycle callbacks");
    assertEquals(sessionManager.getRunStatus("run_1"), "running");
  });

  /**
   * The resumed execution can finish first and leave the session map. The
   * park-cancelled execution that settles afterwards is still superseded and
   * must not run lifecycle callbacks for a run the resume already finished.
   */
  it("does not report a park-cancelled execution's failure after the resumed run finished", async () => {
    const sessionManager = new RunResumeSessionManager<{
      result: unknown;
      isError: boolean;
    }>();
    const captured: Promise<unknown>[] = [];
    const reported: string[] = [];
    let rejectParkedExecution!: (error: Error) => void;
    const parkedExecution = new Promise<void>((_resolve, reject) => {
      rejectParkedExecution = reject;
    });
    let executions = 0;

    const handler = createAgUiDetachedStartHandler({
      sessionManager,
      startDetachedExecution: async () => {
        executions += 1;
        if (executions === 1) await parkedExecution;
      },
      onFinish: ({ runId }) => {
        reported.push(`finish:${runId}`);
      },
      onError: ({ runId }) => {
        reported.push(`error:${runId}`);
      },
    });

    await handler({
      request: createDetachedRequest(),
      waitUntil: (promise: Promise<unknown>) => captured.push(promise),
    });
    sessionManager.cancelRun("run_1");
    await handler({
      request: createDetachedRequest(),
      waitUntil: (promise: Promise<unknown>) => captured.push(promise),
    });
    await captured[1];
    assertEquals(reported, ["finish:run_1"]);
    assertEquals(sessionManager.getRunStatus("run_1"), null);

    rejectParkedExecution(new DOMException("Run cancelled", "AbortError"));
    await captured[0];

    assertEquals(
      reported,
      ["finish:run_1"],
      "a superseded execution must not run lifecycle callbacks after the resume finished",
    );
  });

  it("still reports the failure of an execution cancelled without a resume", async () => {
    const sessionManager = new RunResumeSessionManager<{
      result: unknown;
      isError: boolean;
    }>();
    const captured: Promise<unknown>[] = [];
    const reported: string[] = [];
    let rejectExecution!: (error: Error) => void;
    const execution = new Promise<void>((_resolve, reject) => {
      rejectExecution = reject;
    });

    const handler = createAgUiDetachedStartHandler({
      sessionManager,
      startDetachedExecution: async () => {
        await execution;
      },
      onError: ({ runId }) => {
        reported.push(`error:${runId}`);
      },
    });

    await handler({
      request: createDetachedRequest(),
      waitUntil: (promise: Promise<unknown>) => captured.push(promise),
    });
    sessionManager.cancelRun("run_1");

    rejectExecution(new DOMException("Run cancelled", "AbortError"));
    await captured[0];

    assertEquals(reported, ["error:run_1"], "an ordinary cancellation still reports its failure");
  });

  /**
   * An asynchronous onAccepted can still be pending when the park cancels this
   * start and the resume reuses the run id. Its later rejection reaches the
   * outer catch, which must not fail the resumed session.
   */
  it("keeps a resumed run active when a park-cancelled start's onAccepted rejects late", async () => {
    const sessionManager = new RunResumeSessionManager<{
      result: unknown;
      isError: boolean;
    }>();
    let rejectFirstAcceptance!: (error: Error) => void;
    const firstAcceptance = new Promise<void>((_resolve, reject) => {
      rejectFirstAcceptance = reject;
    });
    let acceptances = 0;

    const handler = createAgUiDetachedStartHandler({
      sessionManager,
      startDetachedExecution: async () => {
        await new Promise<void>(() => {});
      },
      onAccepted: async () => {
        acceptances += 1;
        if (acceptances === 1) await firstAcceptance;
      },
    });

    const parkedStart = handler({
      request: createDetachedRequest(),
      waitUntil: () => {},
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    sessionManager.cancelRun("run_1");

    const resumed = await handler({
      request: createDetachedRequest(),
      waitUntil: () => {},
    });
    assertEquals(resumed.status, 202);

    rejectFirstAcceptance(new Error("acceptance persistence failed"));
    // The handler may answer the setup failure as an error response or rethrow
    // it; either way the parked start fails, and only its own session may go.
    await parkedStart.catch(() => undefined);

    assertEquals(
      sessionManager.getRunStatus("run_1"),
      "running",
      "a late setup failure must not fail the resumed session",
    );
  });

  /**
   * onAccepted can resolve after the park cancelled this start and the resume
   * reused the run id. Starting execution then would run a stale turn on an
   * aborted signal, which a provider that ignores abort would still carry out.
   */
  it("does not start a park-cancelled execution when onAccepted resolves after the resume", async () => {
    const sessionManager = new RunResumeSessionManager<{
      result: unknown;
      isError: boolean;
    }>();
    let resolveFirstAcceptance!: () => void;
    const firstAcceptance = new Promise<void>((resolve) => {
      resolveFirstAcceptance = resolve;
    });
    let acceptances = 0;
    let executions = 0;

    const handler = createAgUiDetachedStartHandler({
      sessionManager,
      startDetachedExecution: async () => {
        executions += 1;
        await new Promise<void>(() => {});
      },
      onAccepted: async () => {
        acceptances += 1;
        if (acceptances === 1) await firstAcceptance;
      },
    });

    const parkedStart = handler({ request: createDetachedRequest(), waitUntil: () => {} });
    await new Promise((resolve) => setTimeout(resolve, 0));
    sessionManager.cancelRun("run_1");
    const resumed = await handler({ request: createDetachedRequest(), waitUntil: () => {} });
    assertEquals(resumed.status, 202);

    resolveFirstAcceptance();
    await parkedStart;

    assertEquals(executions, 1, "only the resumed start may execute");
    assertEquals(sessionManager.getRunStatus("run_1"), "running");
  });

  it("reports a start cancelled while its acceptance was pending without executing it", async () => {
    const sessionManager = new RunResumeSessionManager<{
      result: unknown;
      isError: boolean;
    }>();
    let resolveAcceptance!: () => void;
    const acceptance = new Promise<void>((resolve) => {
      resolveAcceptance = resolve;
    });
    const reported: string[] = [];
    let executions = 0;
    const signals: AbortSignal[] = [];
    const startRun = sessionManager.startRun.bind(sessionManager);
    sessionManager.startRun = (input: {
      runId: string;
      threadId: string;
      startedFromEventId?: number;
    }) => {
      const signal = startRun(input);
      signals.push(signal);
      return signal;
    };

    const handler = createAgUiDetachedStartHandler({
      sessionManager,
      startDetachedExecution: async () => {
        executions += 1;
      },
      onAccepted: async () => {
        await acceptance;
      },
      onError: ({ runId }) => {
        reported.push(`error:${runId}`);
      },
    });

    const start = handler({ request: createDetachedRequest(), waitUntil: () => {} });
    await new Promise((resolve) => setTimeout(resolve, 0));
    sessionManager.cancelRun("run_1");
    resolveAcceptance();
    await start;

    assertEquals(executions, 0, "a cancelled start must not execute");
    assertEquals(reported, ["error:run_1"], "the cancellation is still reported to the host");

    const replacementSignal = sessionManager.startRun({
      runId: "run_1",
      threadId: crypto.randomUUID(),
    });
    sessionManager.completeRun("run_1", replacementSignal);
    const cancelledSignal = signals[0];
    assertExists(cancelledSignal);
    assertEquals(
      sessionManager.isSupersededRun("run_1", cancelledSignal),
      false,
      "a cancelled start that never executed must not occupy settling bookkeeping",
    );
  });

  it("returns 400 for malformed detached start payloads", async () => {
    const handler = createAgUiDetachedStartHandler({
      agent: createTestAgent(),
      sessionManager: new RunResumeSessionManager<{ result: unknown; isError: boolean }>(),
    });

    const response = await handler(
      new Request("http://localhost/api/runs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messages: [],
        }),
      }),
    );

    assertEquals(response.status, 400);
    const payload = await response.json();
    assertExists(payload);
    assertEquals(payload.error, "Invalid AG-UI detached start request");
  });

  it("starts a detached run from a validated request object", async () => {
    const sessionManager = new RunResumeSessionManager<{
      result: unknown;
      isError: boolean;
    }>();
    let acceptedRunId: string | null = null;
    let finishedRunId: string | null = null;

    const response = await executeAgUiDetachedStart(
      {
        sessionManager,
        context: (request) => {
          assertEquals(request.headers.get("authorization"), "Bearer public-user");
          assertEquals(request.headers.get("cookie"), "session=public");
          assertEquals(request.headers.get("x-token"), null);
          assertEquals(request.headers.get("x-project-id"), null);
          return { tenant: "acme" };
        },
        startDetachedExecution: async ({ request, context, rawRequest, requestOrCtx }) => {
          assertEquals(request.runId, "run_1");
          assertEquals(context, { tenant: "acme" });
          assertEquals(rawRequest.headers.get("authorization"), "Bearer public-user");
          assertEquals(rawRequest.headers.get("x-forwarded-host"), null);
          assertEquals(rawRequest.headers.get("x-veryfront-control-plane-jws"), null);
          assertEquals(requestOrCtx, rawRequest);
        },
        onAccepted: ({ runId }) => {
          acceptedRunId = runId;
        },
        onFinish: ({ runId }) => {
          finishedRunId = runId;
        },
      },
      {
        request: getAgUiDetachedStartRequestSchema().parse({
          runId: "run_1",
          threadId: crypto.randomUUID(),
          messages: [{
            id: "msg-1",
            role: "user",
            parts: [{ type: "text", text: "hello" }],
          }],
        }),
        rawRequest: new Request("http://localhost/api/runs", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer public-user",
            Cookie: "session=public",
            "x-token": "host-secret",
            "x-project-id": "infrastructure-project",
            "x-forwarded-host": "trusted-proxy.example",
            "x-veryfront-control-plane-jws": "signed-infrastructure-token",
          },
        }),
      },
    );

    assertEquals(response.status, 202);
    assertEquals(acceptedRunId, "run_1");
    await flushAsyncWork();
    assertEquals(finishedRunId, "run_1");
    assertEquals(sessionManager.getRunStatus("run_1"), null);
  });

  it("returns duplicate=true from a validated request object when the run is already active", async () => {
    const sessionManager = new RunResumeSessionManager<{
      result: unknown;
      isError: boolean;
    }>();
    const threadId = crypto.randomUUID();
    sessionManager.startRun({ runId: "run_1", threadId });

    const response = await executeAgUiDetachedStart(
      {
        sessionManager,
        startDetachedExecution: async () => {},
      },
      {
        request: getAgUiDetachedStartRequestSchema().parse({
          runId: "run_1",
          threadId,
          messages: [{
            id: "msg-1",
            role: "user",
            parts: [{ type: "text", text: "hello" }],
          }],
        }),
        rawRequest: new Request("http://localhost/api/runs", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
        }),
      },
    );

    assertEquals(response.status, 202);
    assertEquals(await response.json(), {
      accepted: true,
      duplicate: true,
      runId: "run_1",
      threadId,
    });
    sessionManager.cancelRun("run_1");
  });

  it("fails fast when a host starter is used without a rawRequest", async () => {
    const sessionManager = new RunResumeSessionManager<{
      result: unknown;
      isError: boolean;
    }>();

    try {
      await executeAgUiDetachedStart(
        {
          sessionManager,
          startDetachedExecution: async () => {},
        },
        {
          request: getAgUiDetachedStartRequestSchema().parse({
            runId: "run_1",
            threadId: crypto.randomUUID(),
            messages: [{
              id: "msg-1",
              role: "user",
              parts: [{ type: "text", text: "hello" }],
            }],
          }),
        },
      );
      throw new Error("Expected executeAgUiDetachedStart to require rawRequest");
    } catch (error) {
      assertStringIncludes(
        error instanceof Error ? error.message : String(error),
        "executeAgUiDetachedStart requires rawRequest when options.startDetachedExecution is used.",
      );
    }
    assertEquals(sessionManager.getRunStatus("run_1"), null);
  });

  it("supports injected client tools in detached runs", async () => {
    const sessionManager = new RunResumeSessionManager<{
      result: unknown;
      isError: boolean;
    }>();
    const originalStream = AgentRuntime.prototype.stream;
    let finishedRunId: string | null = null;

    AgentRuntime.prototype.stream = async function (
      _messages,
      context,
    ): Promise<ReadableStream<Uint8Array>> {
      const runtimeConfig = this as unknown as {
        config: {
          tools?: Record<string, {
            execute: (
              input: Record<string, unknown>,
              context?: { toolCallId?: string },
            ) => Promise<unknown>;
          }>;
        };
      };

      const injectedTool = runtimeConfig.config.tools?.client_confirm;
      if (!injectedTool) {
        throw new Error("Expected injected tool to be merged into the runtime config");
      }

      assertEquals(context?.runId, "run_1");

      return new ReadableStream<Uint8Array>({
        start(controller) {
          void (async () => {
            controller.enqueue(
              encodeDataStreamEvent({
                type: "tool-input-start",
                toolCallId: "tool-call-1",
                toolName: "client_confirm",
              }),
            );
            controller.enqueue(
              encodeDataStreamEvent({
                type: "tool-input-delta",
                toolCallId: "tool-call-1",
                inputTextDelta: '{"approved":true}',
              }),
            );

            const result = await injectedTool.execute(
              { approved: true },
              { toolCallId: "tool-call-1" },
            );

            controller.enqueue(
              encodeDataStreamEvent({
                type: "tool-output-available",
                toolCallId: "tool-call-1",
                output: result,
              }),
            );
            controller.close();
          })();
        },
      });
    };

    try {
      const handler = createAgUiDetachedStartHandler({
        agent: createTestAgent(),
        sessionManager,
        onFinish: ({ runId }) => {
          finishedRunId = runId;
        },
      });

      const threadId = crypto.randomUUID();
      const response = await handler(createDetachedRequest({
        threadId,
        tools: [{ name: "client_confirm" }],
      }));

      assertEquals(response.status, 202);
      assertEquals(await response.json(), {
        accepted: true,
        duplicate: false,
        runId: "run_1",
        threadId,
      });

      const submitOutcome = sessionManager.submitSignal("run_1", {
        waitKey: "tool-call-1",
        value: { result: { approved: true }, isError: false },
      });
      assertEquals(submitOutcome, { accepted: true });
    } finally {
      AgentRuntime.prototype.stream = originalStream;
    }

    await flushAsyncWork();
    assertEquals(finishedRunId, "run_1");
  });

  it("preserves tool-* call variants during detached request normalization", async () => {
    const sessionManager = new RunResumeSessionManager<{
      result: unknown;
      isError: boolean;
    }>();
    const originalStream = AgentRuntime.prototype.stream;

    AgentRuntime.prototype.stream = async function (
      messages: Message[],
    ): Promise<ReadableStream<Uint8Array>> {
      assertEquals(messages[0]?.parts[0], {
        type: "tool-input-available",
        toolCallId: "tool-call-1",
        toolName: "client_confirm",
        args: { approved: true },
      });

      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      });
    };

    try {
      const handler = createAgUiDetachedStartHandler({
        agent: createTestAgent(),
        sessionManager,
      });

      const response = await handler(createDetachedRequest({
        messages: [{
          id: "assistant-1",
          role: "assistant",
          parts: [{
            type: "tool-input-available",
            toolCallId: "tool-call-1",
            toolName: "client_confirm",
            input: { approved: true },
          }],
        }],
      }));

      assertEquals(response.status, 202);
      const payload = await response.json();
      assertEquals(payload.accepted, true);
      assertEquals(payload.duplicate, false);
    } finally {
      AgentRuntime.prototype.stream = originalStream;
    }
  });

  it("rejects oversize detached text parts before background execution", async () => {
    const sessionManager = new RunResumeSessionManager<{
      result: unknown;
      isError: boolean;
    }>();
    const originalStream = AgentRuntime.prototype.stream;

    AgentRuntime.prototype.stream = async function (): Promise<ReadableStream<Uint8Array>> {
      throw new Error("stream should not be called for invalid requests");
    };

    try {
      const handler = createAgUiDetachedStartHandler({
        agent: createTestAgent(),
        sessionManager,
      });

      const response = await handler(createDetachedRequest({
        messages: [{
          id: "msg-1",
          role: "user",
          parts: [{ type: "text", text: "x".repeat(10_001) }],
        }],
      }));

      assertEquals(response.status, 400);
      const payload = await response.json();
      assertEquals(payload.error, "Invalid AG-UI detached start request");
      assertStringIncludes(
        payload.details[0]?.message ?? "",
        "Text message parts must include text less than 10000 characters",
      );
    } finally {
      AgentRuntime.prototype.stream = originalStream;
    }
  });

  it("calls onError when background execution fails after acceptance", async () => {
    const sessionManager = new RunResumeSessionManager<{
      result: unknown;
      isError: boolean;
    }>();
    const originalStream = AgentRuntime.prototype.stream;
    let acceptedRunId: string | null = null;
    let capturedError: string | null = null;

    AgentRuntime.prototype.stream = async function (): Promise<ReadableStream<Uint8Array>> {
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new Error("background boom"));
        },
      });
    };

    try {
      const handler = createAgUiDetachedStartHandler({
        agent: createTestAgent(),
        sessionManager,
        onAccepted: ({ runId }) => {
          acceptedRunId = runId;
        },
        onError: ({ error }) => {
          capturedError = error instanceof Error ? error.message : String(error);
        },
      });

      const response = await handler(createDetachedRequest());

      assertEquals(response.status, 202);
      const payload = await response.json();
      assertEquals(payload.accepted, true);
      assertEquals(payload.duplicate, false);
    } finally {
      AgentRuntime.prototype.stream = originalStream;
    }

    assertEquals(acceptedRunId, "run_1");
    await flushAsyncWork();
    assertStringIncludes(String(capturedError), "background boom");
    assertEquals(sessionManager.getRunStatus("run_1"), null);
  });

  it("supports a host-provided detached execution starter without a package agent", async () => {
    const sessionManager = new RunResumeSessionManager<{
      result: unknown;
      isError: boolean;
    }>();
    let acceptedRunId: string | null = null;
    let finishedRunId: string | null = null;
    let capturedAbortSignal: AbortSignal | null = null;
    let capturedText: string | null = null;

    const handler = createAgUiDetachedStartHandler({
      sessionManager,
      startDetachedExecution: async ({ request, abortSignal }) => {
        capturedAbortSignal = abortSignal;
        capturedText = typeof request.messages[0]?.parts[0] === "object" &&
            request.messages[0]?.parts[0] !== null &&
            "text" in request.messages[0].parts[0]
          ? String(request.messages[0].parts[0].text)
          : null;
      },
      onAccepted: ({ runId }) => {
        acceptedRunId = runId;
      },
      onFinish: ({ runId }) => {
        finishedRunId = runId;
      },
    });

    const response = await handler(createDetachedRequest());

    assertEquals(response.status, 202);
    const payload = await response.json();
    assertEquals(payload.accepted, true);
    assertEquals(payload.duplicate, false);
    assertEquals(acceptedRunId, "run_1");
    await flushAsyncWork();
    assertEquals(finishedRunId, "run_1");
    assertEquals(capturedAbortSignal !== null, true);
    assertEquals(capturedText, "hello");
    assertEquals(sessionManager.getRunStatus("run_1"), null);
  });

  it("fails fast when neither an agent nor a detached execution starter is configured", () => {
    const sessionManager = new RunResumeSessionManager<{
      result: unknown;
      isError: boolean;
    }>();

    let thrown: unknown = null;
    try {
      createAgUiDetachedStartHandler({
        sessionManager,
      } as never);
    } catch (error) {
      thrown = error;
    }

    assertStringIncludes(
      thrown instanceof Error ? thrown.message : String(thrown),
      "Detached AG-UI start requires either an agent or startDetachedExecution handler.",
    );
  });
});

it("keeps detached input resolution live after the acknowledgement and revokes it at execution completion", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let scheduled: Promise<void> | undefined;
  let retained: HostedChildTaskInputResolver | undefined;
  let resolved = false;
  const sessionManager = new RunResumeSessionManager<{ result: unknown; isError: boolean }>();
  const response = await withHostedChildTaskInputResolver(async () => {
    resolved = true;
    return undefined;
  }, () =>
    executeAgUiDetachedStart({
      sessionManager,
      startDetachedExecution: async () => {
        await gate;
        retained = getHostedChildTaskInputResolver();
        await retained?.({
          projectId: "project",
          parentRunId: "parent",
          targetAgentId: "child",
          toolCallId: "call",
          evidence: {
            readParentToolResults: async () => [],
            readCommittedVersion: async (path, versionId) => ({ path, versionId, content: "" }),
          },
        });
      },
    }, {
      request: getAgUiDetachedStartRequestSchema().parse({
        runId: "run_1",
        threadId: crypto.randomUUID(),
        messages: [{ id: "msg-1", role: "user", parts: [{ type: "text", text: "hello" }] }],
      }),
      rawRequest: createDetachedRequest(),
      requestOrCtx: {
        waitUntil(task: Promise<void>) {
          scheduled = task;
        },
      },
    }));
  await response.text();
  release();
  await scheduled;
  assertEquals(resolved, true);
  assertExists(retained);
  let revoked = false;
  try {
    await retained({
      projectId: "project",
      parentRunId: "parent",
      targetAgentId: "child",
      toolCallId: "call",
      evidence: {
        readParentToolResults: async () => [],
        readCommittedVersion: async (path, versionId) => ({ path, versionId, content: "" }),
      },
    });
  } catch {
    revoked = true;
  }
  assertEquals(revoked, true);
});
