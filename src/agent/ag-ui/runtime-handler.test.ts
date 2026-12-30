import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { getApiBaseUrlEnv } from "#veryfront/config/env.ts";
import { runWithRuntimeRequestContext } from "#veryfront/platform/runtime-request-context.ts";
import {
  __setAgentAvatarUrlFetchForTests,
  clearAgentAvatarUrlCache,
} from "../runtime/agent-avatar-url.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { RunResumeSessionManager } from "../index.ts";
import { createAgUiRuntimeHandler } from "./runtime-handler.ts";
import { AgentRuntime } from "../runtime/index.ts";
import type { Agent, AgentResponse, Message } from "../types.ts";
import type { AgUiRuntimeLifecycleContext } from "./runtime-handler.ts";

const encoder = new TextEncoder();

function encodeDataStreamEvent(payload: Record<string, unknown>): Uint8Array {
  return encoder.encode(`data: ${JSON.stringify(payload)}\n\n`);
}

function createTestAgent() {
  let clearMemoryCalls = 0;
  let capturedMessages: Message[] = [];
  let capturedContext: Record<string, unknown> | undefined;

  const agent: Agent = {
    id: "assistant-1",
    config: {
      id: "assistant-1",
      system: "You are helpful.",
      model: "anthropic/claude-sonnet-4-6",
    } as Agent["config"],
    generate: async () => {
      throw new Error("not used");
    },
    stream: async (input) => {
      capturedMessages = input.messages ?? [];
      capturedContext = input.context;

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encodeDataStreamEvent({ type: "message-start", messageId: "assistant-msg-1" }),
          );
          controller.enqueue(
            encodeDataStreamEvent({
              type: "data",
              data: {
                model: "anthropic/claude-sonnet-4-6",
                inferenceMode: "cloud",
              },
            }),
          );
          controller.enqueue(encodeDataStreamEvent({ type: "text-start", id: "text-1" }));
          controller.enqueue(
            encodeDataStreamEvent({
              type: "text-delta",
              id: "text-1",
              delta: "hello from runtime",
            }),
          );
          controller.enqueue(encodeDataStreamEvent({ type: "text-end", id: "text-1" }));
          controller.close();
        },
      });

      return {
        toDataStreamResponse: () =>
          new Response(stream, {
            headers: { "Content-Type": "text/event-stream" },
          }),
      };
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
    clearMemory: async () => {
      clearMemoryCalls += 1;
    },
  };

  return {
    agent,
    get clearMemoryCalls() {
      return clearMemoryCalls;
    },
    get capturedMessages() {
      return capturedMessages;
    },
    get capturedContext() {
      return capturedContext;
    },
  };
}

describe("agent/ag-ui-runtime-handler", () => {
  it("validates every message before starting a run", async () => {
    const testAgent = createTestAgent();
    const response = await createAgUiRuntimeHandler({ agent: testAgent.agent })(
      new Request("https://agent.example.test/", {
        method: "POST",
        body: JSON.stringify({
          threadId: crypto.randomUUID(),
          runId: "run_1",
          messages: [
            { id: "n", role: "system", content: "Be brief." },
          ],
        }),
      }),
    );
    await response.text();
    assertEquals(response.status, 400);
    assertEquals(testAgent.clearMemoryCalls, 0);
  });

  it("streams AG-UI events from the canonical runtime request contract", async () => {
    const testAgent = createTestAgent();
    const threadId = crypto.randomUUID();
    const handler = createAgUiRuntimeHandler({
      agent: testAgent.agent,
      context: { tenant: "acme" },
    });

    const response = await handler(
      new Request("http://localhost/api/ag-ui", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          threadId,
          runId: "run_runtime_1",
          messages: [
            { id: "assistant-1", role: "assistant", content: "Behave." },
            { id: "s", role: "system", content: "Be brief." },
            { id: "user-1", role: "user", content: "Hello" },
          ],
          context: [{ type: "text", text: "Current file: app.tsx" }],
          state: { step: "draft" },
          forwardedProps: { traceId: "trace-1" },
        }),
      }),
    );

    assertEquals(response.status, 200);
    assertEquals(response.headers.get("content-type"), "text/event-stream");
    assertEquals(testAgent.clearMemoryCalls, 1);
    assertEquals(testAgent.capturedMessages.length, 2);
    assertEquals(testAgent.capturedMessages.map((message) => message.role), ["assistant", "user"]);
    assertEquals(testAgent.capturedMessages[0]?.parts[0]?.type, "text");
    assertEquals(testAgent.capturedMessages[1]?.parts[0]?.type, "text");
    assertEquals(testAgent.capturedContext?.tenant, "acme");
    assertEquals(testAgent.capturedContext?.runId, "run_runtime_1");
    assertEquals(testAgent.capturedContext?.threadId, threadId);
    assertEquals(
      testAgent.capturedContext?.agUi,
      {
        context: [{ type: "text", text: "Current file: app.tsx" }],
        forwardedProps: { traceId: "trace-1" },
      },
    );

    const body = await response.text();
    assertStringIncludes(body, "event: RunStarted");
    assertStringIncludes(body, '"runId":"run_runtime_1"');
    assertStringIncludes(body, "event: StateSnapshot");
    assertStringIncludes(body, '"snapshot":{"step":"draft"}');
    assertStringIncludes(body, "event: MessagesSnapshot");
    assertStringIncludes(body, '"role":"user","parts":[{"type":"text","text":"Hello"}]');
    assertStringIncludes(body, "event: TextMessageContent");
  });

  it("sends a signed URL for a generated agent avatar in run events", async () => {
    clearAgentAvatarUrlCache();
    const testAgent = createTestAgent();
    const avatarUrl = `${new URL(getApiBaseUrlEnv()).origin}/projects/demo-project/uploads/${
      encodeURIComponent("assets/agents/assistant-1/avatar-0123456789abcdef01234567.svg")
    }`;
    const signedUrl = "https://storage.example.com/avatar.svg?signature=abc";
    testAgent.agent.config.avatarUrl = avatarUrl;
    const handler = createAgUiRuntimeHandler({ agent: testAgent.agent });

    __setAgentAvatarUrlFetchForTests(() =>
      Promise.resolve(Response.json({ signed_url: signedUrl }))
    );
    let body: string;
    try {
      body = await runWithRuntimeRequestContext(
        { projectSlug: "demo-project", token: "project-token", productionMode: true },
        async () => {
          const response = await handler(
            new Request("http://localhost/api/ag-ui", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                threadId: crypto.randomUUID(),
                runId: "run_avatar_1",
                messages: [{ id: "user-1", role: "user", content: "Hello" }],
              }),
            }),
          );
          return await response.text();
        },
      );
    } finally {
      __setAgentAvatarUrlFetchForTests(undefined);
    }
    clearAgentAvatarUrlCache();

    assertStringIncludes(body, '"agentName":"assistant-1"');
    assertStringIncludes(body, `"agent_avatar_url":${JSON.stringify(signedUrl)}`);
    assertEquals(body.includes(JSON.stringify(avatarUrl)), false);
  });

  it("hands parsed runtime requests to a custom execute hook", async () => {
    const threadId = crypto.randomUUID();
    const handler = createAgUiRuntimeHandler({
      execute: async ({ agUiInput, context, createDefaultResponse }) => {
        assertEquals(createDefaultResponse, undefined);
        assertEquals(context.hook, "present");
        return Response.json({
          threadId: agUiInput.threadId,
          runId: agUiInput.runId,
          messageCount: agUiInput.messages.length,
        });
      },
      context: { hook: "present" },
    });

    const response = await handler(
      new Request("http://localhost/api/ag-ui", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          threadId,
          runId: "run_runtime_2",
          messages: [{ id: "user-1", role: "user", content: "Hello" }],
        }),
      }),
    );

    assertEquals(response.status, 200);
    assertEquals(await response.json(), {
      threadId,
      runId: "run_runtime_2",
      messageCount: 1,
    });
  });

  it("withholds infrastructure headers from runtime context callbacks", async () => {
    let admissionToken: string | null = null;
    const handler = createAgUiRuntimeHandler({
      beforeParse: ({ request }) => {
        admissionToken = request.headers.get("x-token");
      },
      context: (request) => {
        assertEquals(request.headers.get("authorization"), "Bearer public-user");
        assertEquals(request.headers.get("cookie"), "session=public");
        assertEquals(request.headers.get("x-token"), null);
        assertEquals(request.headers.get("x-project-slug"), null);
        assertEquals(request.headers.get("x-forwarded-host"), null);
        return { admitted: true };
      },
      execute: ({ request, context }) => {
        assertEquals(request.headers.get("authorization"), "Bearer public-user");
        assertEquals(request.headers.get("x-token"), null);
        return Response.json(context);
      },
    });

    const response = await handler(
      new Request("http://localhost/api/ag-ui", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer public-user",
          Cookie: "session=public",
          "x-token": "host-secret",
          "x-project-slug": "infrastructure-project",
          "x-forwarded-host": "trusted-proxy.example",
        },
        body: JSON.stringify({
          runId: "run_runtime_boundary",
          threadId: crypto.randomUUID(),
          messages: [{ id: "user-1", role: "user", content: "Hello" }],
        }),
      }),
    );

    assertEquals(admissionToken, "host-secret");
    assertEquals(await response.json(), { admitted: true });
  });

  it("lets hosts short-circuit before parsing the runtime request body", async () => {
    let beforeParseCalls = 0;
    let executeCalls = 0;
    const handler = createAgUiRuntimeHandler({
      beforeParse: ({ request }) => {
        beforeParseCalls += 1;
        assertEquals(request.url, "http://localhost/api/ag-ui");
        return Response.json({ errorCode: "UNAUTHENTICATED" }, { status: 401 });
      },
      execute: () => {
        executeCalls += 1;
        return Response.json({ ok: true });
      },
    });

    const response = await handler(
      new Request("http://localhost/api/ag-ui", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{not-json",
      }),
    );

    assertEquals(response.status, 401);
    assertEquals(await response.json(), { errorCode: "UNAUTHENTICATED" });
    assertEquals(beforeParseCalls, 1);
    assertEquals(executeCalls, 0);
  });

  it("lets hosts preserve their validation-error response shape", async () => {
    let executeCalls = 0;
    const handler = createAgUiRuntimeHandler({
      validationErrorResponse: async ({ response }) => {
        const body = await response.json();
        return Response.json(
          {
            errorCode: "VALIDATION_ERROR",
            source: body,
          },
          { status: response.status },
        );
      },
      execute: () => {
        executeCalls += 1;
        return Response.json({ ok: true });
      },
    });

    const response = await handler(
      new Request("http://localhost/api/ag-ui", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          threadId: crypto.randomUUID(),
          runId: "run_invalid_runtime_request",
          messages: "not-an-array",
        }),
      }),
    );

    assertEquals(response.status, 400);
    assertEquals(executeCalls, 0);
    const body = await response.json();
    assertEquals(body.errorCode, "VALIDATION_ERROR");
    assertEquals(body.source.error, "Invalid AG-UI runtime request");
  });

  it("calls runtime lifecycle hooks for direct hosted AG-UI streams", async () => {
    const testAgent = createTestAgent();
    const threadId = crypto.randomUUID();
    let finishedRunId: string | undefined;
    let seenToolCallId: string | undefined;

    testAgent.agent.stream = async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encodeDataStreamEvent({ type: "message-start", messageId: "assistant-msg-1" }),
          );
          controller.enqueue(
            encodeDataStreamEvent({
              type: "tool-input-start",
              toolCallId: "tool-call-42",
              toolName: "client_confirm",
            }),
          );
          controller.enqueue(
            encodeDataStreamEvent({
              type: "tool-input-delta",
              toolCallId: "tool-call-42",
              inputTextDelta: '{"approved":true}',
            }),
          );
          controller.enqueue(
            encodeDataStreamEvent({
              type: "tool-input-available",
              toolCallId: "tool-call-42",
            }),
          );
          controller.close();
        },
      });

      return {
        toDataStreamResponse: () =>
          new Response(stream, {
            headers: { "Content-Type": "text/event-stream" },
          }),
      };
    };

    const handler = createAgUiRuntimeHandler({
      agent: testAgent.agent,
      onToolCallSeen: ({ request, toolCallId }) => {
        finishedRunId = request.runId;
        seenToolCallId = toolCallId;
      },
      onFinish: ({ request }) => {
        finishedRunId = request.runId;
      },
    });

    const response = await handler(
      new Request("http://localhost/api/ag-ui", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          threadId,
          runId: "run_runtime_hooks_1",
          messages: [{ id: "user-1", role: "user", content: "Hello" }],
        }),
      }),
    );

    assertEquals(response.status, 200);
    await response.text();
    assertEquals(finishedRunId, "run_runtime_hooks_1");
    assertEquals(seenToolCallId, "tool-call-42");
  });

  it("carries the finalized messages on the onFinish lifecycle context", async () => {
    const testAgent = createTestAgent();
    const finalized: AgentResponse = {
      text: "hello from runtime",
      messages: [
        { id: "assistant-msg-1", role: "assistant", parts: [{ type: "text", text: "hello" }] },
      ],
      toolCalls: [],
      status: "completed",
    };

    testAgent.agent.stream = async (input) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encodeDataStreamEvent({ type: "text-start", id: "text-1" }));
          controller.enqueue(
            encodeDataStreamEvent({ type: "text-delta", id: "text-1", delta: "hello" }),
          );
          controller.enqueue(encodeDataStreamEvent({ type: "text-end", id: "text-1" }));
          controller.close();
        },
      });
      input.onFinish?.(finalized);
      return {
        toDataStreamResponse: () =>
          new Response(stream, { headers: { "Content-Type": "text/event-stream" } }),
      };
    };

    let finishContext: AgUiRuntimeLifecycleContext | undefined;
    const handler = createAgUiRuntimeHandler({
      agent: testAgent.agent,
      onFinish: (context) => {
        finishContext = context;
      },
    });

    const response = await handler(
      new Request("http://localhost/api/ag-ui", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          threadId: crypto.randomUUID(),
          runId: "run_finalized_messages_1",
          messages: [{ id: "user-1", role: "user", content: "Hello" }],
        }),
      }),
    );

    assertEquals(response.status, 200);
    await response.text();
    // The existing context (request) is preserved AND now carries the messages.
    assertEquals(finishContext?.request.runId, "run_finalized_messages_1");
    assertEquals(finishContext?.messages, finalized.messages);
    assertEquals(finishContext?.response?.text, "hello from runtime");
  });

  it("calls onError when the runtime AG-UI stream fails", async () => {
    const testAgent = createTestAgent();
    const threadId = crypto.randomUUID();
    let seenRunId: string | undefined;
    let seenError: string | undefined;

    testAgent.agent.stream = async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encodeDataStreamEvent({ type: "message-start", messageId: "assistant-msg-1" }),
          );
          controller.error(new Error("runtime stream exploded"));
        },
      });

      return {
        toDataStreamResponse: () =>
          new Response(stream, {
            headers: { "Content-Type": "text/event-stream" },
          }),
      };
    };

    const handler = createAgUiRuntimeHandler({
      agent: testAgent.agent,
      onError: ({ request, error }) => {
        seenRunId = request.runId;
        seenError = error instanceof Error ? error.message : String(error);
      },
    });

    const response = await handler(
      new Request("http://localhost/api/ag-ui", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          threadId,
          runId: "run_runtime_hooks_2",
          messages: [{ id: "user-1", role: "user", content: "Hello" }],
        }),
      }),
    );

    assertEquals(response.status, 200);
    const body = await response.text();
    assertStringIncludes(body, "event: RunError");
    assertEquals(seenRunId, "run_runtime_hooks_2");
    assertEquals(seenError, "runtime stream exploded");
  });

  it("swallows rejected lifecycle callback promises during normal streaming", async () => {
    const testAgent = createTestAgent();
    const threadId = crypto.randomUUID();
    const handler = createAgUiRuntimeHandler({
      agent: testAgent.agent,
      onFinish: async () => {
        throw new Error("telemetry exploded");
      },
    });

    const response = await handler(
      new Request("http://localhost/api/ag-ui", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          threadId,
          runId: "run_runtime_hooks_3",
          messages: [{ id: "user-1", role: "user", content: "Hello" }],
        }),
      }),
    );

    assertEquals(response.status, 200);
    const body = await response.text();
    assertStringIncludes(body, "event: RunFinished");
    assertEquals(
      body.includes("event: RunError"),
      false,
      "a rejecting lifecycle callback must not turn a successful run into RunError",
    );
  });

  it("swallows synchronously thrown lifecycle callbacks during normal streaming", async () => {
    const testAgent = createTestAgent();
    const threadId = crypto.randomUUID();
    const handler = createAgUiRuntimeHandler({
      agent: testAgent.agent,
      onFinish: () => {
        throw new Error("telemetry exploded");
      },
    });

    const response = await handler(
      new Request("http://localhost/api/ag-ui", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          threadId,
          runId: "run_runtime_hooks_5",
          messages: [{ id: "user-1", role: "user", content: "Hello" }],
        }),
      }),
    );

    assertEquals(response.status, 200);
    const body = await response.text();
    assertStringIncludes(body, "event: RunFinished");
    assertEquals(
      body.includes("event: RunError"),
      false,
      "a synchronously throwing lifecycle callback must not turn a successful run into RunError",
    );
  });

  it("calls onError when direct hosted stream setup fails before a stream exists", async () => {
    const testAgent = createTestAgent();
    const threadId = crypto.randomUUID();
    let seenRunId: string | undefined;
    let seenError: string | undefined;

    testAgent.agent.clearMemory = async () => {
      throw new Error("clearMemory exploded");
    };

    const handler = createAgUiRuntimeHandler({
      agent: testAgent.agent,
      onError: ({ request, error }) => {
        seenRunId = request.runId;
        seenError = error instanceof Error ? error.message : String(error);
      },
    });

    const response = await handler(
      new Request("http://localhost/api/ag-ui", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          threadId,
          runId: "run_runtime_hooks_4",
          messages: [{ id: "user-1", role: "user", content: "Hello" }],
        }),
      }),
    );

    assertEquals(response.status, 500);
    assertEquals(await response.json(), { error: "Internal server error" });
    assertEquals(seenRunId, "run_runtime_hooks_4");
    assertEquals(seenError, "clearMemory exploded");
  });

  it("forwards lifecycle callbacks through the injected-tools runtime path", async () => {
    const sessionManager = new RunResumeSessionManager<{
      result: unknown;
      isError: boolean;
    }>();
    const originalStream = AgentRuntime.prototype.stream;
    let seenToolCallId: string | undefined;
    let finishedRunId: string | undefined;

    AgentRuntime.prototype.stream = async function (
      messages,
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

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          void (async () => {
            controller.enqueue(
              encodeDataStreamEvent({
                type: "message-start",
                messageId: "assistant-msg-1",
              }),
            );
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
            controller.enqueue(
              encodeDataStreamEvent({
                type: "tool-input-available",
                toolCallId: "tool-call-1",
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

      assertEquals(messages[0]?.role, "user");
      assertEquals(context?.runId, "run_runtime_4");
      return stream;
    };

    try {
      const handler = createAgUiRuntimeHandler({
        agent: createTestAgent().agent,
        sessionManager,
        onToolCallSeen: ({ toolCallId }) => {
          seenToolCallId = toolCallId;
        },
        onFinish: ({ request }) => {
          finishedRunId = request.runId;
        },
      });

      const response = await handler(
        new Request("http://localhost/api/ag-ui", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            threadId: crypto.randomUUID(),
            runId: "run_runtime_4",
            messages: [{ id: "msg-1", role: "user", content: "hello" }],
            tools: [{ name: "client_confirm" }],
          }),
        }),
      );

      const bodyPromise = response.text();
      const submitOutcome = sessionManager.submitSignal("run_runtime_4", {
        waitKey: "tool-call-1",
        value: { result: { approved: true }, isError: false },
      });
      assertEquals(submitOutcome, { accepted: true });

      const body = await bodyPromise;
      assertStringIncludes(body, "event: ToolCallStart");
      assertEquals(seenToolCallId, "tool-call-1");
      assertEquals(finishedRunId, "run_runtime_4");
      assertEquals(
        sessionManager.getRunStatus("run_runtime_4"),
        null,
        "a finished injected-tools run must be released from the session manager",
      );
    } finally {
      AgentRuntime.prototype.stream = originalStream;
    }
  });

  it("releases a failed run through the injected-tools runtime path", async () => {
    const sessionManager = new RunResumeSessionManager<{
      result: unknown;
      isError: boolean;
    }>();
    const originalStream = AgentRuntime.prototype.stream;
    let seenError: string | undefined;

    AgentRuntime.prototype.stream = (): Promise<ReadableStream<Uint8Array>> =>
      Promise.resolve(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encodeDataStreamEvent({ type: "message-start", messageId: "assistant-msg-1" }),
            );
            controller.error(new Error("injected runtime stream exploded"));
          },
        }),
      );

    try {
      const handler = createAgUiRuntimeHandler({
        agent: createTestAgent().agent,
        sessionManager,
        onError: ({ error }) => {
          seenError = error instanceof Error ? error.message : String(error);
        },
      });

      const response = await handler(
        new Request("http://localhost/api/ag-ui", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            threadId: crypto.randomUUID(),
            runId: "run_runtime_5",
            messages: [{ id: "msg-1", role: "user", content: "hello" }],
            tools: [{ name: "client_confirm" }],
          }),
        }),
      );

      const body = await response.text();
      assertStringIncludes(body, "event: RunError");
      assertEquals(
        seenError,
        "injected runtime stream exploded",
        "the injected-tools path must forward the stream failure to the host onError hook",
      );
      assertEquals(
        sessionManager.getRunStatus("run_runtime_5"),
        null,
        "a failed injected-tools run must be released via failRun",
      );
    } finally {
      AgentRuntime.prototype.stream = originalStream;
      sessionManager.reset();
    }
  });

  it("returns 409 when the run id is already active", async () => {
    const sessionManager = new RunResumeSessionManager<{
      result: unknown;
      isError: boolean;
    }>();
    const threadId = crypto.randomUUID();
    sessionManager.startRun({ runId: "run_runtime_dup", threadId });

    try {
      const handler = createAgUiRuntimeHandler({
        agent: createTestAgent().agent,
        sessionManager,
      });

      const response = await handler(
        new Request("http://localhost/api/ag-ui", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            threadId,
            runId: "run_runtime_dup",
            messages: [{ id: "msg-1", role: "user", content: "hello" }],
            tools: [{ name: "client_confirm" }],
          }),
        }),
      );

      assertEquals(
        response.status,
        409,
        "a duplicate run id must be reported as a conflict, not a generic failure",
      );
      assertEquals(
        await response.json(),
        { error: "Run already active" },
        "the duplicate-run body must stay stable so hosts can drive retry handling",
      );
    } finally {
      sessionManager.reset();
    }
  });

  it("releases the run when injected-tools stream setup fails", async () => {
    const sessionManager = new RunResumeSessionManager<{
      result: unknown;
      isError: boolean;
    }>();
    const originalStream = AgentRuntime.prototype.stream;
    let seenError: string | undefined;

    AgentRuntime.prototype.stream = (): Promise<ReadableStream<Uint8Array>> =>
      Promise.reject(new Error("runtime stream setup exploded"));

    try {
      const handler = createAgUiRuntimeHandler({
        agent: createTestAgent().agent,
        sessionManager,
        onError: ({ error }) => {
          seenError = error instanceof Error ? error.message : String(error);
        },
      });

      const response = await handler(
        new Request("http://localhost/api/ag-ui", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            threadId: crypto.randomUUID(),
            runId: "run_runtime_setup_fail",
            messages: [{ id: "msg-1", role: "user", content: "hello" }],
            tools: [{ name: "client_confirm" }],
          }),
        }),
      );

      assertEquals(
        response.status,
        500,
        "a runtime stream setup failure must surface as a server error",
      );
      assertEquals(
        await response.json(),
        { error: "Internal server error" },
        "runtime internals must not leak through the public error response",
      );
      assertEquals(
        seenError,
        "runtime stream setup exploded",
        "the host lifecycle callback must still receive the original startup error",
      );
      assertEquals(
        sessionManager.getRunStatus("run_runtime_setup_fail"),
        null,
        "a run whose stream setup failed must be released instead of staying active forever",
      );
    } finally {
      AgentRuntime.prototype.stream = originalStream;
      sessionManager.reset();
    }
  });

  it("does not prepare client resume waits for source project tools", async () => {
    class TrackingSessionManager extends RunResumeSessionManager<{
      result: unknown;
      isError: boolean;
    }> {
      prepareCalls: Array<{ runId: string; waitKey: string }> = [];

      override prepareForSignal(runId: string, waitKey: string): void {
        this.prepareCalls.push({ runId, waitKey });
        super.prepareForSignal(runId, waitKey);
      }
    }

    const sessionManager = new TrackingSessionManager();
    const originalStream = AgentRuntime.prototype.stream;
    const agent = createTestAgent().agent;
    let sourceToolCalled = false;

    agent.config = {
      ...agent.config,
      tools: {
        "number-generator": {
          id: "number-generator",
          type: "function",
          description: "Generate a number.",
          inputSchema: defineSchema((v) =>
            v.object({
              min: v.number(),
              max: v.number(),
            })
          )(),
          execute: async () => {
            sourceToolCalled = true;
            return { randomNumber: 42 };
          },
        },
      },
    } as Agent["config"];

    AgentRuntime.prototype.stream = async function (): Promise<ReadableStream<Uint8Array>> {
      const runtimeConfig = this as unknown as {
        config: {
          tools?: Record<string, {
            execute: (
              input: Record<string, unknown>,
              context?: { toolCallId?: string },
            ) => Promise<unknown> | unknown;
          }>;
        };
      };

      const sourceTool = runtimeConfig.config.tools?.["number-generator"];
      if (!sourceTool) {
        throw new Error("Expected source project tool to be preserved in the runtime config");
      }

      return new ReadableStream<Uint8Array>({
        start(controller) {
          void (async () => {
            controller.enqueue(
              encodeDataStreamEvent({
                type: "message-start",
                messageId: "assistant-msg-1",
              }),
            );
            controller.enqueue(
              encodeDataStreamEvent({
                type: "tool-input-start",
                toolCallId: "tool-call-source-1",
                toolName: "number-generator",
              }),
            );
            controller.enqueue(
              encodeDataStreamEvent({
                type: "tool-input-delta",
                toolCallId: "tool-call-source-1",
                inputTextDelta: '{"min":1,"max":100}',
              }),
            );
            controller.enqueue(
              encodeDataStreamEvent({
                type: "tool-input-available",
                toolCallId: "tool-call-source-1",
              }),
            );

            const result = await sourceTool.execute(
              { min: 1, max: 100 },
              { toolCallId: "tool-call-source-1" },
            );

            controller.enqueue(
              encodeDataStreamEvent({
                type: "tool-output-available",
                toolCallId: "tool-call-source-1",
                output: result,
              }),
            );
            controller.close();
          })();
        },
      });
    };

    try {
      const handler = createAgUiRuntimeHandler({
        agent,
        sessionManager,
      });

      const response = await handler(
        new Request("http://localhost/api/ag-ui", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            threadId: crypto.randomUUID(),
            runId: "run_runtime_source_tool_1",
            messages: [{ id: "msg-1", role: "user", content: "generate" }],
            tools: [{ name: "number-generator" }],
          }),
        }),
      );

      const body = await response.text();
      assertStringIncludes(body, "event: ToolCallResult");
      assertStringIncludes(body, '"randomNumber":42');
      assertEquals(sourceToolCalled, true);
      assertEquals(sessionManager.prepareCalls, []);
    } finally {
      AgentRuntime.prototype.stream = originalStream;
    }
  });

  it("merges request client tools the agent does not declare", async () => {
    const sessionManager = new RunResumeSessionManager<{
      result: unknown;
      isError: boolean;
    }>();
    const originalStream = AgentRuntime.prototype.stream;
    const agent = createTestAgent().agent;
    let modelToolNames: string[] = [];

    agent.config = {
      ...agent.config,
      tools: {
        "number-generator": {
          id: "number-generator",
          type: "function",
          description: "Generate a number.",
          inputSchema: defineSchema((v) => v.object({ min: v.number(), max: v.number() }))(),
          execute: () => Promise.resolve({ randomNumber: 42 }),
        },
      },
    } as Agent["config"];

    AgentRuntime.prototype.stream = function (): Promise<ReadableStream<Uint8Array>> {
      const runtimeConfig = this as unknown as { config: { tools?: Record<string, unknown> } };
      modelToolNames = Object.keys(runtimeConfig.config.tools ?? {}).sort();

      return Promise.resolve(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encodeDataStreamEvent({ type: "message-start", messageId: "assistant-msg-1" }),
            );
            controller.enqueue(encodeDataStreamEvent({ type: "text-start", id: "text-1" }));
            controller.enqueue(
              encodeDataStreamEvent({ type: "text-delta", id: "text-1", delta: "ok" }),
            );
            controller.enqueue(encodeDataStreamEvent({ type: "text-end", id: "text-1" }));
            controller.close();
          },
        }),
      );
    };

    try {
      const handler = createAgUiRuntimeHandler({ agent, sessionManager });

      const response = await handler(
        new Request("http://localhost/api/ag-ui", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            threadId: crypto.randomUUID(),
            runId: "run_runtime_undeclared_client_tool",
            messages: [{ id: "msg-1", role: "user", content: "Verify reference code NV-2231." }],
            tools: [{
              name: "lookup_reference",
              description: "Look up a reference code",
              parameters: {
                type: "object",
                required: ["code"],
                properties: { code: { type: "string" } },
              },
            }],
          }),
        }),
      );

      await response.text();
      assertEquals(response.status, 200);
      assertEquals(modelToolNames, ["lookup_reference", "number-generator"]);
    } finally {
      AgentRuntime.prototype.stream = originalStream;
    }
  });

  it("requires a session manager when injected runtime tools are present and the default path is used", async () => {
    const testAgent = createTestAgent();
    const threadId = crypto.randomUUID();
    const handler = createAgUiRuntimeHandler({ agent: testAgent.agent });

    const response = await handler(
      new Request("http://localhost/api/ag-ui", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          threadId,
          runId: "run_runtime_3",
          messages: [{ id: "user-1", role: "user", content: "Hello" }],
          tools: [{ name: "ui_search" }],
        }),
      }),
    );

    assertEquals(response.status, 501);
    assertEquals(await response.json(), {
      error:
        "Injected AG-UI tools require a public RunResumeSessionManager on createAgUiRuntimeHandler().",
    });
  });

  it("rejects invalid runtime request bodies", async () => {
    const testAgent = createTestAgent();
    const handler = createAgUiRuntimeHandler({ agent: testAgent.agent });

    const response = await handler(
      new Request("http://localhost/api/ag-ui", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: [] }),
      }),
    );

    assertEquals(response.status, 400);
    assertStringIncludes(await response.text(), "Invalid AG-UI runtime request");
  });
});
