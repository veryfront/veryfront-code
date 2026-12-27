import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { __resetVeryfrontCloudCatalogForTests } from "#veryfront/provider/veryfront-cloud/catalog-client.ts";
import { ensureBuiltinSchemaValidator } from "#veryfront/extensions/builtin-extensions.ts";
import type { HostedChatRuntimeAgent } from "#veryfront/agent/hosted/chat-runtime-contract.ts";
import type { ParsedHostedChatRequest } from "#veryfront/agent/hosted/chat-request-parser.ts";
import { prepareVeryfrontCloudHostedChatExecution } from "#veryfront/agent/hosted/cloud-chat-execution-preparation.ts";

async function* emptyStream() {
  yield* [];
}

function createRuntimeAgent(): HostedChatRuntimeAgent {
  return {
    stream: () =>
      Promise.resolve({
        steps: Promise.resolve([]),
        toUIMessageStream: () => emptyStream(),
      }),
  };
}

function createRequest(): ParsedHostedChatRequest {
  return {
    agentId: undefined,
    userId: "user-1",
    authToken: "auth-token",
    messages: [
      {
        id: "message-1",
        role: "user",
        parts: [{ type: "text", text: "Hello" }],
      },
    ],
    validatedContext: {
      conversationId: undefined,
      projectId: null,
      branchId: null,
    },
    conversationId: undefined,
    projectId: null,
    parentRunId: undefined,
    upstreamParentConversationId: undefined,
    upstreamParentRunId: undefined,
    spawnedFromToolCallId: undefined,
    model: undefined,
    allowDelegation: undefined,
    forwardedProps: undefined,
    runtimeOverrides: undefined,
    durableRootRun: undefined,
    persistLatestUserMessageBeforeDurableRun: false,
  };
}

describe("hosted cloud catalog startup", () => {
  it("overlaps the traced model catalog load with steering before resolving model defaults", async () => {
    ensureBuiltinSchemaValidator();
    __resetVeryfrontCloudCatalogForTests();
    const steeringStarted = Promise.withResolvers<void>();
    let catalogActive = false;
    let catalogFinished = false;
    let catalogRequests = 0;
    try {
      await withMockFetch(async () => {
        catalogRequests++;
        await steeringStarted.promise;
        return Response.json({
          models: [{
            id: "fleet-startup-model",
            modelId: "openai/fleet-startup-model",
            provider: "openai",
            aliases: ["fleet-startup-alias"],
            surface: "openai",
            capabilities: {
              thinking: true,
              reasoning_mode: "budget",
              reasoning_budget_tokens: 2048,
            },
          }],
        });
      }, async () => {
        const result = await prepareVeryfrontCloudHostedChatExecution({
          request: createRequest(),
          agentConfig: { id: "agent-1", model: "fleet-startup-alias" },
          apiUrl: "https://api.example.com",
          abortSignal: new AbortController().signal,
          rootRun: {
            instrumentation: {
              trace: async (name, operation) => {
                if (name !== "chat.loadModelCatalog") return await operation();
                catalogActive = true;
                try {
                  return await operation();
                } finally {
                  catalogActive = false;
                  catalogFinished = true;
                }
              },
            },
          },
          fetchSteering: () => {
            steeringStarted.resolve();
            assertEquals(catalogActive, true);
            assertEquals(catalogFinished, false);
            return Promise.resolve({ instructions: "", skills: [] });
          },
          buildInstructions: () => [],
          createRuntime: (options) => {
            assertEquals(catalogFinished, true);
            assertEquals(options.model, "veryfront-cloud/openai/fleet-startup-model");
            assertEquals(options.thinking, { enabled: true, budgetTokens: 2048 });
            return Promise.resolve({
              runtimeKind: "framework" as const,
              agent: createRuntimeAgent(),
              modelId: options.model!,
              cleanup: () => Promise.resolve(),
            });
          },
        });
        assertEquals(result.runtime.modelId, "veryfront-cloud/openai/fleet-startup-model");
        assertEquals(catalogRequests, 1);
      });
    } finally {
      steeringStarted.resolve();
      __resetVeryfrontCloudCatalogForTests();
    }
  });
});
