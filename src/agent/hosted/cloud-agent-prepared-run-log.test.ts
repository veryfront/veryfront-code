import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import "#veryfront/schemas/_test-setup.ts";
import type { CreateSandboxBashTool } from "#veryfront/sandbox";
import { clearModelProviders, registerModelProvider } from "#veryfront/provider";
import { useServedCatalogForTests } from "#veryfront/provider/veryfront-cloud/catalog-client.test-helpers.ts";
import { __runWithOutboundFetchTransportForTests } from "#veryfront/security/http/outbound-fetch.ts";
import { createStdYamlSkillDocumentParserProvider } from "../../../extensions/ext-yaml/src/adapter.ts";
import { createNodeVeryfrontCloudAgentServiceContext } from "./cloud-agent-config.ts";
import type { ParsedHostedChatRequest } from "./chat-request-parser.ts";
import {
  prepareChatExecutionWithinProjectRuntime,
  recordPreparedChatExecution,
} from "./cloud-agent-chat-execution.ts";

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
        model: "anthropic/claude-haiku-4-5",
      },
    }]);
    assertEquals(
      spanAttributes.some((attributes) =>
        attributes["gen_ai.request.model"] === "anthropic/claude-haiku-4-5"
      ),
      true,
    );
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
      model: "openai/gpt-5.4-mini",
    });
  });
});

describe("agent/hosted/prepareChatExecutionWithinProjectRuntime", () => {
  async function prepareRun(model: string) {
    using _catalog = useServedCatalogForTests();
    const infoLogs: Array<{ message: string; metadata?: Record<string, unknown> }> = [];
    const spanAttributes: Array<Record<string, unknown>> = [];
    const span = {
      setAttributes: (attributes: Record<string, unknown>) => spanAttributes.push(attributes),
    };
    const context = createNodeVeryfrontCloudAgentServiceContext({
      serviceName: "test-agent-service",
      createBashTool: (() => Promise.resolve({ tools: {} })) as CreateSandboxBashTool,
      env: {
        VERYFRONT_API_URL: "https://api.veryfront.example",
        NODE_ENV: "test",
        PORT: "3180",
        ALLOWED_ORIGINS: "https://studio.example.test",
      },
    });
    context.skillDocumentParserProvider = createStdYamlSkillDocumentParserProvider();
    context.options.createRemoteToolSource = (config) => ({
      id: config.id ?? "injected",
      listTools: () => Promise.resolve([]),
      executeTool: () => Promise.resolve({ ok: true }),
    });
    context.discoveryResult = {
      agents: new Map(),
      tools: new Map(),
      sourceIntegrationPolicy: { schemaVersion: 1, mode: "unrestricted" },
    } as unknown as typeof context.discoveryResult;
    context.infrastructure.logger = {
      ...context.infrastructure.logger,
      info: (message: string, metadata?: Record<string, unknown>) => {
        infoLogs.push({ message, metadata });
      },
    } as typeof context.infrastructure.logger;
    context.infrastructure.tracer = {
      ...context.infrastructure.tracer,
      scope: () => ({ active: () => span }),
    } as unknown as typeof context.infrastructure.tracer;
    clearModelProviders();
    if (model.startsWith("test/")) {
      registerModelProvider("test", () => ({
        provider: "test",
        modelId: model,
        doGenerate: () => Promise.reject(new Error("unused")),
        doStream: () => Promise.reject(new Error("unused")),
      }));
    }

    const request = {
      agentId: "root-agent",
      userId: "user-1",
      authToken: "token-1",
      messages: [],
      validatedContext: {},
      projectId: null,
      conversationId: undefined,
      parentRunId: undefined,
      upstreamParentConversationId: undefined,
      upstreamParentRunId: undefined,
      spawnedFromToolCallId: undefined,
      model: undefined,
      allowDelegation: false,
      forwardedProps: undefined,
      runtimeOverrides: undefined,
      durableRootRun: undefined,
      persistLatestUserMessageBeforeDurableRun: false,
      agentConfig: {
        id: "root-agent",
        model,
        instructions: "Answer briefly.",
      },
    } as unknown as ParsedHostedChatRequest;

    try {
      const api = (() =>
        Promise.resolve(new Response(null, { status: 404 }))) as typeof globalThis.fetch;
      await __runWithOutboundFetchTransportForTests(
        {
          fetch: api,
          pinnedFetch: (url, _addresses, init) => api(url, init),
          resolveHost: () => Promise.resolve(["192.0.2.1"]),
        },
        async () => {
          const prepared = await prepareChatExecutionWithinProjectRuntime(context, request);
          await prepared.cleanup();
        },
        { allowedResolvedAddresses: ["192.0.2.1"] },
      );
    } finally {
      clearModelProviders();
    }

    return {
      logged: infoLogs.find((entry) => entry.message === "Prepared agent run"),
      spanAttributes,
    };
  }

  it("logs the model and sets it on the span when it prepares a run", async () => {
    const { logged, spanAttributes } = await prepareRun("test/prepared-run");

    assertEquals(logged?.metadata?.model, "test/prepared-run");
    assertEquals(logged?.metadata?.agentId, "root-agent");
    assertEquals(
      spanAttributes.some((attributes) =>
        attributes["gen_ai.request.model"] === "test/prepared-run"
      ),
      true,
    );
  });

  it("logs a gateway-routed model without the gateway prefix, as child forks do", async () => {
    const { logged } = await prepareRun("anthropic/claude-haiku-4-5");

    assertEquals(logged?.metadata?.model, "anthropic/claude-haiku-4-5");
  });
});
