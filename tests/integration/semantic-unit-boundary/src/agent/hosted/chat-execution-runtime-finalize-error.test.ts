import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { installMockFetch, restoreMockFetch } from "#veryfront/testing/mock-fetch.ts";
import type { ChatUiMessageChunk, MessageMetadata } from "#veryfront/chat/types.ts";
import {
  type BoundConversationAgentRunFinalizer,
  finalizeConversationAgentRun,
} from "#veryfront/agent/conversation/durable.ts";
import { createConversationHostedTerminalAdapter } from "#veryfront/agent/conversation/hosted-terminal.ts";
import { createMirroredToolChunkState } from "#veryfront/agent/streaming/mirrored-tool-chunk-state.ts";
import type { HostedChatRuntimeToUiMessageStreamOptions } from "#veryfront/agent/hosted/chat-runtime-contract.ts";
import { createHostedChatExecutionRuntime } from "#veryfront/agent/hosted/chat-execution-runtime.ts";

const canonicalId = "11111111-1111-4111-8111-111111111111";
const terminalToken = `header.${
  btoa(
    JSON.stringify({
      runId: "run-1",
      canonicalRunId: canonicalId,
      tokenUse: "run_event_writer",
      writerPurpose: "current_run_terminal",
      dispatchNonce: "generation",
    }),
  )
}.signature`;
const canonicalFinalize: BoundConversationAgentRunFinalizer = (input) =>
  finalizeConversationAgentRun({ ...input, terminalAuthToken: terminalToken });

const PROBLEM_BODY = JSON.stringify({
  type: "https://api.example.com/problems/idempotency-conflict",
  title: "Idempotency conflict",
  status: 409,
  detail: "The key was used with a different request. Do not repeat the request.",
});

async function* emptyStream(): AsyncIterable<ChatUiMessageChunk<MessageMetadata>> {}

describe("agent/hosted-chat-execution-runtime finalize errors", () => {
  it("never persists a raw control-plane response body as the user-facing error", async () => {
    const finalizeBodies: Array<Record<string, unknown>> = [];
    installMockFetch((input: string | URL | Request, init?: RequestInit) => {
      assertEquals(String(input), `https://api.example.com/runs/${canonicalId}/finalize`);
      finalizeBodies.push(JSON.parse(String(init?.body)));
      if (finalizeBodies.length === 1) {
        return Promise.resolve(
          new Response(PROBLEM_BODY, {
            status: 409,
            headers: { "content-type": "application/problem+json" },
          }),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ id: canonicalId, status: "failed" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    });
    const logged: Array<{ message: string; metadata?: Record<string, unknown> }> = [];
    try {
      let streamOptions: HostedChatRuntimeToUiMessageStreamOptions | undefined;
      const runtime = createHostedChatExecutionRuntime({
        agentId: "agent-1",
        modelId: "openai/gpt-5.4",
        originalMessages: [],
        runContext: { withContext: (fn) => fn() },
        abortSignal: new AbortController().signal,
        logger: {
          error: (message, metadata) => logged.push({ message, metadata }),
          warn: (message, metadata) => logged.push({ message, metadata }),
        },
        bootstrap: {
          cleanup: async () => {},
          lifecycleAdapter: {
            durableRootRun: { runId: canonicalId, messageId: "stream-message-1" },
            durableRunMirror: null,
            terminal: createConversationHostedTerminalAdapter({
              finalize: canonicalFinalize,
              authToken: "tok",
              apiUrl: "https://api.example.com",
              run: { runId: "run-1", conversationId: "conversation-1" },
              fallbackModelId: "openai/gpt-5.4",
              resolveProvider: (modelId) => modelId,
            }),
          },
          rootStreamWatchdog: {
            signal: new AbortController().signal,
            get lastTimeoutState() {
              return null;
            },
            keepAlive: () => {},
            observe: () => {},
            dispose: () => {},
          },
          streamResult: {
            steps: Promise.resolve([{}]),
            toUIMessageStream: (options?: HostedChatRuntimeToUiMessageStreamOptions) => {
              streamOptions = options;
              return emptyStream();
            },
          },
          streamingMessageId: "stream-message-1",
          capturedMessageId: "stream-message-1",
          capturedConversationId: "conversation-1",
          mirroredToolChunkState: createMirroredToolChunkState(),
        },
      });
      if (!streamOptions) throw new Error("stream options were not captured");

      await streamOptions.onFinish?.({
        messages: [],
        isContinuation: false,
        responseMessage: {
          id: "assistant-message-1",
          role: "assistant",
          parts: [{ type: "text", text: "done" }],
        },
        isAborted: false,
        finishReason: "stop",
      });
      await runtime.waitForFinish();

      assertEquals(finalizeBodies.length, 2, "the rejected finalize must be followed by a failure");
      assertEquals(finalizeBodies[1]?.status, "failed");
      const error = finalizeBodies[1]?.error as { code?: string; message?: string } | undefined;
      const message = error?.message ?? "";
      assert(!message.includes("{"), `raw body leaked: ${message}`);
      assert(!message.includes("idempotency-conflict"), `problem type leaked: ${message}`);
      assert(!message.includes("Do not repeat"), `problem detail leaked: ${message}`);
      assertEquals(message, "The run could not be saved. Try again.");
      assertEquals(error?.code, "RUN_FINALIZE_FAILED");
      const rejection = logged.find((entry) => entry.message === "Control-plane request rejected");
      assertEquals(rejection?.metadata, {
        conversationId: "conversation-1",
        runId: canonicalId,
        operation: "Finalize canonical durable run",
        status: 409,
      });
      const serializedLogs = JSON.stringify(logged);
      assert(
        !serializedLogs.includes("idempotency-conflict"),
        `problem type logged: ${serializedLogs}`,
      );
      assert(!serializedLogs.includes("Do not repeat"), `problem detail logged: ${serializedLogs}`);
      assert(
        !serializedLogs.includes("Idempotency conflict"),
        `problem title logged: ${serializedLogs}`,
      );
    } finally {
      restoreMockFetch();
    }
  });
});
