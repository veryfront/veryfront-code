import { FakeTime } from "#std/testing/time";
import { createDefaultHostedChatRuntime } from "#veryfront/agent/hosted/default-chat-runtime.ts";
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

for (
  const fixture of [
    {
      name: "same scope and resolved model",
      differentScope: false,
      shortAlias: false,
      shareBudget: true,
      startsEarly: true,
    },
    {
      name: "different credential scope",
      differentScope: true,
      shortAlias: false,
      shareBudget: true,
      startsEarly: false,
    },
    {
      name: "unresolved model alias",
      differentScope: false,
      shortAlias: true,
      shareBudget: true,
      startsEarly: false,
    },
    {
      name: "standalone runtime",
      differentScope: false,
      shortAlias: false,
      shareBudget: false,
      startsEarly: false,
    },
  ]
) {
  it(`bounds the root catalog wait: ${fixture.name}`, async () => {
    ensureBuiltinSchemaValidator();
    __resetVeryfrontCloudCatalogForTests();
    using time = new FakeTime();
    const catalogStarted = Promise.withResolvers<void>();
    const catalogRelease = Promise.withResolvers<void>();
    const runtimeEntered = Promise.withResolvers<void>();
    let catalogRequests = 0;
    let toolAssemblyStarted = false;
    try {
      await withMockFetch(async () => {
        catalogRequests++;
        catalogStarted.resolve();
        await catalogRelease.promise;
        return Response.json({
          models: [{
            id: "fleet-startup-model",
            modelId: "openai/fleet-startup-model",
            provider: "openai",
            aliases: ["fleet-startup-alias"],
            surface: "openai",
          }],
        });
      }, async () => {
        const execution = prepareVeryfrontCloudHostedChatExecution({
          request: createRequest(),
          agentConfig: {
            id: "agent-1",
            name: "Agent",
            description: "Fixture",
            model: "openai/fleet-startup-model",
            instructions: "Fixture",
          },
          apiUrl: "https://api.example.com",
          abortSignal: new AbortController().signal,
          fetchSteering: () => Promise.resolve({ instructions: "", skills: [] }),
          buildInstructions: () => [],
          createRuntime: (options, catalogWait) => {
            runtimeEntered.resolve();
            return createDefaultHostedChatRuntime(
              {
                options: {
                  ...options,
                  authToken: fixture.differentScope ? "different-fixture-token" : options.authToken,
                  model: fixture.shortAlias ? "fleet-startup-alias" : options.model,
                },
                sourceIntegrationPolicy: { schemaVersion: 1, mode: "unrestricted" },
                config: {
                  apiUrl: "https://api.example.com",
                  apiMcpUrl: "https://api.example.com/mcp",
                },
                buildLocalTools: () => {
                  toolAssemblyStarted = true;
                  return {};
                },
                createRemoteToolSource: () => ({
                  id: "fixture",
                  listTools: () => Promise.resolve([]),
                  executeTool: () => Promise.resolve({ ok: true }),
                }),
                preloadLatestConversationUserText: false,
              },
              {},
              fixture.shareBudget ? catalogWait : undefined,
            );
          },
        });
        try {
          await catalogStarted.promise;
          await time.tickAsync(3000);
          await runtimeEntered.promise;
          for (let index = 0; index < 10; index++) await time.tickAsync(1);
          assertEquals(toolAssemblyStarted, fixture.startsEarly);
          assertEquals(catalogRequests, fixture.differentScope ? 2 : 1);
        } finally {
          catalogRelease.resolve();
          const result = await execution;
          await result.runtime.cleanup();
        }
      });
    } finally {
      catalogRelease.resolve();
      __resetVeryfrontCloudCatalogForTests();
    }
  });
}
