import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { recordPreparedChatExecution } from "./cloud-agent-chat-execution.ts";

function createContext() {
  const infoLogs: Array<{ message: string; metadata?: Record<string, unknown> }> = [];
  const spanAttributes: Array<Record<string, unknown>> = [];
  const span = {
    setAttributes: (attributes: Record<string, unknown>) => spanAttributes.push(attributes),
  };
  const context = {
    infrastructure: {
      logger: {
        debug: () => undefined,
        info: (message: string, metadata?: Record<string, unknown>) =>
          infoLogs.push({ message, metadata }),
        warn: () => undefined,
        error: () => undefined,
      },
      tracer: { scope: () => ({ active: () => span }) },
    },
  } as never;
  return { context, infoLogs, spanAttributes };
}

describe("agent/hosted/recordPreparedChatExecution", () => {
  it("logs the model the run uses with the run and conversation ids", () => {
    const { context, infoLogs, spanAttributes } = createContext();

    recordPreparedChatExecution(context, {
      conversationId: "conversation-1",
      projectId: "project-1",
      userId: "user-1",
      agentId: "veryfront",
      modelId: "anthropic/claude-haiku-4-5",
      runId: "run-1",
      upstreamParentRunId: "parent-run-1",
      runtimeKind: "framework",
    });

    assertEquals(infoLogs, [{
      message: "Prepared agent run",
      metadata: {
        conversationId: "conversation-1",
        runId: "run-1",
        parentRunId: "parent-run-1",
        projectId: "project-1",
        agentId: "veryfront",
        modelId: "anthropic/claude-haiku-4-5",
      },
    }]);
    assertEquals(spanAttributes.length > 0, true);
  });

  it("omits ids the run does not have", () => {
    const { context, infoLogs } = createContext();

    recordPreparedChatExecution(context, {
      projectId: null,
      userId: "user-1",
      agentId: "veryfront",
      modelId: "openai/gpt-5.4-mini",
      runtimeKind: "framework",
    });

    assertEquals(infoLogs[0]?.metadata, {
      projectId: null,
      agentId: "veryfront",
      modelId: "openai/gpt-5.4-mini",
    });
  });
});
