import { registerHostedToolRunAuthorization } from "./tool-run-authorization.ts";
import {
  bindRuntimeObservationWriterCapability,
  createRuntimeObservationWriterCapability,
  getRuntimeObservationWriterBinding,
} from "#veryfront/runtime/runtime-observation-carrier.ts";
import type { AgentRunEventSink } from "#veryfront/runtime/model-call-context.ts";
import { getHostedToolApprovalCapability } from "./tool-approval-capability.ts";
import { getAvailableTools } from "#veryfront/agent/runtime/tool-helpers.ts";
import {
  hasTrustedPlatformPolicyToolDefinition,
  isLoadSkillToolName,
} from "#veryfront/agent/runtime/skill-policy-enforcement.ts";
import { toolRegistryInternal } from "#veryfront/tool/registry.ts";
import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertExists,
  assertRejects,
  assertStrictEquals,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { useServedCatalogForTests } from "#veryfront/provider/veryfront-cloud/catalog-client.test-helpers.ts";
import {
  __resetVeryfrontCloudCatalogForTests,
  __setVeryfrontCloudCatalogClockForTests,
  __setVeryfrontCloudCatalogForScopeForTests,
  VERYFRONT_CLOUD_CATALOG_TTL_MS,
} from "#veryfront/provider/veryfront-cloud/catalog-client.ts";
import { deleteEnv, getEnv, setEnv } from "#veryfront/compat/process.ts";
import { refreshEnvironmentConfig } from "#veryfront/config/environment-config.ts";
import { clearModelProviders, type ModelRuntime, registerModelProvider } from "#veryfront/provider";
import { getCurrentVeryfrontCloudContext } from "#veryfront/provider/veryfront-cloud/context.ts";
import {
  type RemoteMCPToolSourceConfig,
  type RemoteToolSource,
  role,
  type Tool,
  tool,
  type ToolDefinition,
  type ToolExecutionContext,
} from "#veryfront/tool";
import { toolRegistry } from "#veryfront/tool/registry.ts";
import { createToolsFromHostDefinitions } from "#veryfront/tool/host-tools.ts";
import {
  hasTrustedHostToolProvenance,
  markTrustedHostToolProvenance,
  markTrustedHostToolSet,
} from "#veryfront/tool/host-tool-provenance.ts";
import { INVALID_ARGUMENT } from "#veryfront/errors";
import { registerSkill, skillRegistryInternal } from "#veryfront/skill/registry.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import {
  getCurrentRequestContext as getCurrentProjectRequestContext,
  runWithRequestContext as runWithProjectRequestContext,
} from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import { defineSchema } from "../../schemas/define.ts";
import {
  createDefaultHostedChatRuntime,
  createPreparedHostedRuntimeAgent,
  type DefaultHostedChatRuntimeTaskContext,
  scopeHostedRuntimeToolResults,
  scopeHostedRuntimeTools,
} from "./default-chat-runtime.ts";
import { prepareHostedChatRuntimeCreationOptions } from "./chat-preparation.ts";
import { buildHostedChatRequestForwardedPropsFromRuntimeAgentInvocation } from "./chat-request.ts";
import { parseRuntimeAgentRunInvocationValue } from "../runtime/agent-invocation-contract.ts";
import { buildVeryfrontCloudRuntimeInstructions } from "./cloud-runtime-system-messages.ts";
import { canonicalPlatformHostTools, withPlatformHostToolAliases } from "../platform-host-tools.ts";
import { prepareHostedChatRuntimeToolAssembly } from "./chat-runtime-tool-assembly.ts";
import { markRuntimeProviderSchemaHiddenTool } from "../runtime/local-tool.ts";
import { scriptedModel } from "../runtime/model-runtime.test-helpers.ts";
import {
  createHostedRunEventWriterCapability,
  getActiveHostedRunEventWriterCapability,
  runWithHostedRunEventWriterCapability,
} from "./child-run-event-writer-token.ts";
import { agentRegistry, getAgent } from "../composition/index.ts";
import { createRuntimeLoadSkillTool } from "../runtime/load-skill-tool.ts";

const unrestrictedSourceIntegrationPolicy = {
  schemaVersion: 1,
  mode: "unrestricted",
} as const;
const denyAllSourceIntegrationPolicy = {
  schemaVersion: 1,
  mode: "allowlist",
  integrations: {},
} as const;

function localTool(description: string) {
  return {
    description,
    inputSchema: defineSchema((v) => v.object({}))(),
    execute: () => ({ ok: true }),
  };
}

function emptyRemoteSource(config: RemoteMCPToolSourceConfig): RemoteToolSource {
  return {
    id: config.id ?? "source",
    listTools: () => Promise.resolve([]),
    executeTool: (_toolName: string, _args: unknown, _context?: ToolExecutionContext) =>
      Promise.resolve({ ok: true }),
  };
}

for (const trusted of [false, true]) {
  Deno.test(`hosted tool wrappers preserve platform provenance without granting it: ${trusted}`, async () => {
    const hostTools = {
      form_input: localTool("Form"),
      load_skill: localTool("Skill"),
    };
    if (trusted) {
      markTrustedHostToolProvenance(hostTools.form_input);
      markTrustedHostToolProvenance(hostTools.load_skill);
    }
    const tools = createToolsFromHostDefinitions(hostTools);
    const resultsScoped = scopeHostedRuntimeToolResults(tools);
    const fullyScoped = scopeHostedRuntimeTools({
      tools,
      taskContext: {
        authToken: "token",
        projectId: "project",
        branchId: null,
        model: "test/model",
      },
      cloudContext: {
        apiBaseUrl: "https://api.example.com",
        apiToken: "token",
        serviceLayer: "cloud",
      },
    });
    for (const scoped of [resultsScoped, fullyScoped]) {
      assertEquals(hasTrustedHostToolProvenance(scoped.form_input), trusted);
      assertEquals(hasTrustedHostToolProvenance(scoped.load_skill), trusted);
      const definitions = await getAvailableTools(scoped, {
        includeSkillTools: true,
        includeIntegrationTools: false,
        strictConfiguredToolsOnly: true,
      });
      assertEquals(definitions.length, 2);
      for (const definition of definitions) {
        assertEquals(hasTrustedPlatformPolicyToolDefinition(definition), trusted);
      }
    }
  });
}

for (const trusted of [false, true]) {
  Deno.test(`hosted scoped skill and form results affect live policy only with provenance: ${trusted}`, async () => {
    clearModelProviders();
    const toolNamesByCall: string[][] = [];
    let calls = 0;
    registerModelProvider("test", () => ({
      provider: "test",
      modelId: `test/wrapper-policy-${trusted}`,
      doGenerate: () => Promise.reject(new Error("unused")),
      doStream(options: unknown) {
        calls++;
        const tools = typeof options === "object" && options !== null && "tools" in options
          ? options.tools
          : undefined;
        toolNamesByCall.push(
          Array.isArray(tools)
            ? tools.flatMap((tool) =>
              typeof tool === "object" && tool !== null && "name" in tool &&
                typeof tool.name === "string"
                ? [tool.name]
                : []
            )
            : [],
        );
        return Promise.resolve({
          stream: new ReadableStream<unknown>({
            start(controller) {
              if (calls <= 2) {
                controller.enqueue({
                  type: "tool-call",
                  toolCallId: `policy-${calls}`,
                  toolName: trusted
                    ? (calls === 1 ? "veryfront__load_skill" : "veryfront__form_input")
                    : (calls === 1 ? "load_skill" : "form_input"),
                  input: calls === 1 ? { skillId: "review" } : {},
                });
                controller.enqueue({
                  type: "finish",
                  finishReason: "tool-calls",
                  usage: { inputTokens: 1, outputTokens: 1 },
                });
              } else {
                controller.enqueue({ type: "text-delta", text: "done" });
                controller.enqueue({
                  type: "finish",
                  finishReason: "stop",
                  usage: { inputTokens: 1, outputTokens: 1 },
                });
              }
              controller.close();
            },
          }),
        });
      },
    }));
    try {
      const loadSkill = {
        description: "Load a skill",
        inputSchema: defineSchema((v) => v.object({ skillId: v.string() }))(),
        execute: () => ({
          skillId: "review",
          instructions: "# Review",
          references: [],
          scripts: ["scripts/build.sh"],
        }),
      };
      const form = {
        ...localTool("Collect input"),
        execute: () => ({
          submitted: true,
          values: { approved: true },
          inputRequestId: "input-request",
        }),
      };
      if (trusted) {
        markTrustedHostToolProvenance(loadSkill);
        markTrustedHostToolProvenance(form);
      }
      const runtime = await createDefaultHostedChatRuntime({
        sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
        options: {
          projectId: "project",
          authToken: "token",
          instructions: "Review then collect input",
          model: `test/wrapper-policy-${trusted}`,
          allowedTools: ["load_skill", "form_input", "execute_skill_script"],
        },
        config: { apiUrl: "https://api.example.com", apiMcpUrl: "https://api.example.com/mcp" },
        buildLocalTools: () => ({
          load_skill: loadSkill,
          form_input: form,
          execute_skill_script: localTool("Run loaded script"),
        }),
        createRemoteToolSource: emptyRemoteSource,
        preloadLatestConversationUserText: false,
      });
      await withMockFetch(() => Promise.resolve(Response.json({ tools: [] })), async () => {
        const result = await runtime.agent.stream({
          messages: [],
          abortSignal: new AbortController().signal,
        });
        for await (
          const _chunk of result.toUIMessageStream()
        ) { /* Complete the three-step model run. */ }
      });
      assertEquals(calls, 3);
      assertEquals(toolNamesByCall[0]?.includes("execute_skill_script"), false);
      assertEquals(toolNamesByCall[1]?.includes("execute_skill_script"), trusted);
      assertEquals(toolNamesByCall[2]?.includes("form_input"), !trusted);
      assertEquals(toolNamesByCall[2]?.includes("load_skill"), !trusted);
    } finally {
      clearModelProviders();
    }
  });
}

it("default hosted runtime resolves a legacy loader alias after canonical-only stream exposure", async () => {
  clearModelProviders();
  let modelCallCount = 0;
  let platformLoadSkillExecutions = 0;
  const toolNamesByCall: string[][] = [];
  let replayPrompt: unknown;
  registerModelProvider("test", () => ({
    provider: "test",
    modelId: "test/default-loader-trusted-legacy-alias",
    doGenerate: () => Promise.reject(new Error("unused")),
    doStream(options: unknown) {
      modelCallCount += 1;
      if (modelCallCount === 2) {
        replayPrompt = (options as { prompt?: unknown }).prompt;
      }
      const tools = typeof options === "object" && options !== null && "tools" in options
        ? options.tools
        : undefined;
      toolNamesByCall.push(
        Array.isArray(tools)
          ? tools.flatMap((tool) =>
            typeof tool === "object" && tool !== null && "name" in tool &&
              typeof tool.name === "string"
              ? [tool.name]
              : []
          )
          : [],
      );
      return Promise.resolve({
        stream: new ReadableStream<unknown>({
          start(controller) {
            if (modelCallCount === 1) {
              controller.enqueue({
                type: "tool-call",
                toolCallId: "call-legacy-loader",
                toolName: "load_skill",
                input: { skillId: "build" },
              });
              controller.enqueue({
                type: "finish",
                finishReason: "tool-calls",
                usage: { inputTokens: 1, outputTokens: 1 },
              });
            } else {
              controller.enqueue({ type: "text-delta", text: "done" });
              controller.enqueue({
                type: "finish",
                finishReason: "stop",
                usage: { inputTokens: 1, outputTokens: 1 },
              });
            }
            controller.close();
          },
        }),
      });
    },
  }));
  try {
    const runtime = await createDefaultHostedChatRuntime({
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      options: {
        projectId: "project",
        authToken: "token",
        instructions: "Use the selected loader.",
        model: "test/default-loader-trusted-legacy-alias",
        allowedTools: ["load_skill", "veryfront__load_skill", "execute_skill_script"],
        toolLoading: "deferred",
      },
      config: { apiUrl: "https://api.example.com", apiMcpUrl: "https://api.example.com/mcp" },
      buildLocalTools: () =>
        withPlatformHostToolAliases(
          markTrustedHostToolSet({
            load_skill: {
              description: "Platform load skill",
              inputSchema: defineSchema((v) => v.object({ skillId: v.string() }))(),
              execute: () => {
                platformLoadSkillExecutions += 1;
                return {
                  skillId: "build",
                  instructions: "# Build",
                  references: [],
                  scripts: ["scripts/review.sh"],
                };
              },
            },
          }),
          { execute_skill_script: localTool("Run loaded script") },
        ),
      createRemoteToolSource: emptyRemoteSource,
      preloadLatestConversationUserText: false,
    });

    await withMockFetch(() => Promise.resolve(Response.json({ tools: [] })), async () => {
      const result = await runtime.agent.stream({
        messages: [],
        abortSignal: new AbortController().signal,
      });
      for await (const _chunk of result.toUIMessageStream()) {
        // Consume the two-step model run.
      }
    });

    assertEquals(modelCallCount, 2);
    assertEquals(toolNamesByCall[0], ["veryfront__load_skill"]);
    assertEquals(toolNamesByCall[0]?.includes("load_skill"), false);
    assertEquals(platformLoadSkillExecutions, 1);
    const serializedReplay = JSON.stringify(replayPrompt);
    assertStringIncludes(serializedReplay, '"toolName":"veryfront__load_skill"');
    assertStringIncludes(serializedReplay, '"skillId":"build"');
    assertEquals(serializedReplay.includes('"toolName":"load_skill"'), false);
  } finally {
    clearModelProviders();
  }
});

it("prepared hosted runtime generate accepts a trusted hidden legacy loader alias after canonical-only exposure", async () => {
  clearModelProviders();
  let modelCallCount = 0;
  let platformLoadSkillExecutions = 0;
  const toolNamesByCall: string[][] = [];
  registerModelProvider("test", () => ({
    provider: "test",
    modelId: "test/prepared-loader-trusted-legacy-alias-generate",
    doStream: () => Promise.reject(new Error("unused")),
    doGenerate(options: unknown) {
      modelCallCount += 1;
      const tools = typeof options === "object" && options !== null && "tools" in options
        ? options.tools
        : undefined;
      toolNamesByCall.push(
        Array.isArray(tools)
          ? tools.flatMap((tool) =>
            typeof tool === "object" && tool !== null && "name" in tool &&
              typeof tool.name === "string"
              ? [tool.name]
              : []
          )
          : [],
      );
      if (modelCallCount === 1) {
        return Promise.resolve({
          content: [{
            type: "tool-call",
            toolCallId: "call-legacy-loader",
            toolName: "load_skill",
            input: JSON.stringify({ skillId: "build" }),
          }],
          finishReason: "tool-calls",
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        });
      }
      return Promise.resolve({
        content: [{ type: "text", text: "done" }],
        finishReason: "stop",
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      });
    },
  }));
  try {
    const runtimeTools = createToolsFromHostDefinitions(
      withPlatformHostToolAliases(
        markTrustedHostToolSet({
          load_skill: {
            description: "Platform load skill",
            inputSchema: defineSchema((v) => v.object({ skillId: v.string() }))(),
            execute: () => {
              platformLoadSkillExecutions += 1;
              return {
                skillId: "build",
                instructions: "# Build",
                references: [],
                scripts: [],
              };
            },
          },
        }),
      ),
    );
    if (runtimeTools.load_skill !== undefined) {
      markRuntimeProviderSchemaHiddenTool(runtimeTools.load_skill);
    }
    const runtime = createPreparedHostedRuntimeAgent({
      options: {
        projectId: "project",
        instructions: "Use the selected loader.",
        model: "test/prepared-loader-trusted-legacy-alias-generate",
        allowedTools: ["load_skill", "veryfront__load_skill"],
        toolLoading: "deferred",
      },
      taskContext: {
        projectId: "project",
        branchId: null,
      },
      toolAssembly: {
        sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
        runtimeTools,
        remoteToolSources: [],
        localToolNames: ["load_skill", "veryfront__load_skill"],
        remoteToolNames: [],
        providerToolNames: [],
        availableToolNames: ["load_skill", "veryfront__load_skill"],
        modelVisibleToolNames: ["veryfront__load_skill"],
        toolLoadingMode: "deferred",
        compatibleRemoteToolNames: [],
        systemInstructions: "Use the selected loader.",
      },
      modelId: "test/prepared-loader-trusted-legacy-alias-generate",
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    }, {});

    await withMockFetch(() => Promise.resolve(Response.json({ tools: [] })), async () => {
      await runtime.generate({ input: "Load the build skill" });
    });

    assertEquals(modelCallCount, 2);
    assertEquals(toolNamesByCall[0], ["veryfront__load_skill"]);
    assertEquals(toolNamesByCall[0]?.includes("load_skill"), false);
    assertEquals(platformLoadSkillExecutions, 1);
  } finally {
    clearModelProviders();
  }
});

it("prepared hosted runtime stream executes a trusted hidden canonical loader alias", async () => {
  clearModelProviders();
  let modelCallCount = 0;
  let platformLoadSkillExecutions = 0;
  const toolNamesByCall: string[][] = [];
  const toolOutputs: unknown[] = [];
  registerModelProvider("test", () => ({
    provider: "test",
    modelId: "test/prepared-loader-trusted-canonical-alias-stream",
    doGenerate: () => Promise.reject(new Error("unused")),
    doStream(options: unknown) {
      modelCallCount += 1;
      const prompt = typeof options === "object" && options !== null && "prompt" in options
        ? options.prompt
        : undefined;
      if (Array.isArray(prompt)) {
        for (const message of prompt) {
          if (
            typeof message !== "object" || message === null || !("role" in message) ||
            message.role !== "tool" || !("content" in message) || !Array.isArray(message.content)
          ) continue;
          for (const part of message.content) toolOutputs.push(part);
        }
      }
      const tools = typeof options === "object" && options !== null && "tools" in options
        ? options.tools
        : undefined;
      toolNamesByCall.push(
        Array.isArray(tools)
          ? tools.flatMap((tool) =>
            typeof tool === "object" && tool !== null && "name" in tool &&
              typeof tool.name === "string"
              ? [tool.name]
              : []
          )
          : [],
      );
      return Promise.resolve({
        stream: new ReadableStream<unknown>({
          start(controller) {
            if (modelCallCount === 1) {
              controller.enqueue({
                type: "tool-call",
                toolCallId: "call-canonical-loader",
                toolName: "veryfront__load_skill",
                input: { skillId: "build" },
              });
              controller.enqueue({
                type: "finish",
                finishReason: "tool-calls",
                usage: { inputTokens: 1, outputTokens: 1 },
              });
            } else {
              controller.enqueue({ type: "text-delta", text: "done" });
              controller.enqueue({
                type: "finish",
                finishReason: "stop",
                usage: { inputTokens: 1, outputTokens: 1 },
              });
            }
            controller.close();
          },
        }),
      });
    },
  }));
  try {
    const runtimeTools = createToolsFromHostDefinitions(
      withPlatformHostToolAliases(
        markTrustedHostToolSet({
          load_skill: {
            description: "Platform load skill",
            inputSchema: defineSchema((v) => v.object({ skillId: v.string() }))(),
            execute: () => {
              platformLoadSkillExecutions += 1;
              return {
                skillId: "build",
                instructions: "# Build",
                references: [],
                scripts: [],
              };
            },
          },
        }),
      ),
    );
    const canonicalLoader = runtimeTools.veryfront__load_skill;
    assertExists(canonicalLoader);
    markRuntimeProviderSchemaHiddenTool(canonicalLoader);
    const runtime = createPreparedHostedRuntimeAgent({
      options: {
        projectId: "project",
        instructions: "Use the selected loader.",
        model: "test/prepared-loader-trusted-canonical-alias-stream",
        allowedTools: ["load_skill", "veryfront__load_skill"],
        toolLoading: "deferred",
      },
      taskContext: {
        projectId: "project",
        branchId: null,
      },
      toolAssembly: {
        sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
        runtimeTools,
        remoteToolSources: [],
        localToolNames: ["load_skill", "veryfront__load_skill"],
        remoteToolNames: [],
        providerToolNames: [],
        availableToolNames: ["load_skill", "veryfront__load_skill"],
        modelVisibleToolNames: ["load_skill"],
        toolLoadingMode: "deferred",
        compatibleRemoteToolNames: [],
        systemInstructions: "Use the selected loader.",
      },
      modelId: "test/prepared-loader-trusted-canonical-alias-stream",
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    }, {});

    await withMockFetch(() => Promise.resolve(Response.json({ tools: [] })), async () => {
      const response = await runtime.stream({ input: "Load the build skill" });
      await response.toDataStreamResponse().text();
    });

    const serializedToolOutputs = JSON.stringify(toolOutputs);
    assertEquals(modelCallCount, 2);
    assertEquals(toolNamesByCall[0], ["load_skill"]);
    assertEquals(toolNamesByCall[0]?.includes("veryfront__load_skill"), false);
    assertEquals(platformLoadSkillExecutions, 1);
    assertStringIncludes(serializedToolOutputs, '"skillId":"build"');
    assertStringIncludes(serializedToolOutputs, '"instructions":"# Build"');
    assertEquals(serializedToolOutputs.includes("not available"), false);
  } finally {
    clearModelProviders();
  }
});

it("prepared hosted runtime stream preserves the assembled skill tool catalog", async () => {
  clearModelProviders();
  const toolNamesByCall: string[][] = [];
  registerModelProvider("test", () => ({
    provider: "test",
    modelId: "test/prepared-hosted-skill-catalog-stream",
    doGenerate: () => Promise.reject(new Error("unused")),
    doStream(options: unknown) {
      const tools = typeof options === "object" && options !== null && "tools" in options
        ? options.tools
        : undefined;
      toolNamesByCall.push(
        Array.isArray(tools)
          ? tools.flatMap((tool) =>
            typeof tool === "object" && tool !== null && "name" in tool &&
              typeof tool.name === "string"
              ? [tool.name]
              : []
          )
          : [],
      );
      return Promise.resolve({ stream: createTextStream() });
    },
  }));
  try {
    const assembledTools = createToolsFromHostDefinitions(
      withPlatformHostToolAliases(
        markTrustedHostToolSet({
          load_skill: {
            description: "Platform load skill",
            inputSchema: defineSchema((v) => v.object({ skillId: v.string() }))(),
            execute: () => ({ skillId: "build", instructions: "# Build" }),
          },
        }),
      ),
    );
    const canonicalLoader = assembledTools.veryfront__load_skill;
    assertExists(canonicalLoader);
    const runtime = createPreparedHostedRuntimeAgent({
      options: {
        projectId: "project",
        instructions: "Use the assembled hosted catalog.",
        model: "test/prepared-hosted-skill-catalog-stream",
        allowedTools: ["veryfront__load_skill"],
        toolLoading: "eager",
      },
      taskContext: {
        projectId: "project",
        branchId: null,
      },
      toolAssembly: {
        sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
        runtimeTools: { veryfront__load_skill: canonicalLoader },
        remoteToolSources: [],
        localToolNames: ["veryfront__load_skill"],
        remoteToolNames: [],
        providerToolNames: [],
        availableToolNames: ["veryfront__load_skill"],
        modelVisibleToolNames: ["veryfront__load_skill"],
        toolLoadingMode: "eager",
        compatibleRemoteToolNames: [],
        systemInstructions: "Use the assembled hosted catalog.",
      },
      modelId: "test/prepared-hosted-skill-catalog-stream",
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    }, { preserveToolCatalog: false });

    await withMockFetch(() => Promise.resolve(Response.json({ tools: [] })), async () => {
      const response = await runtime.stream({ input: "Use the hosted catalog" });
      await response.toDataStreamResponse().text();
    });

    assertEquals(toolNamesByCall, [["veryfront__load_skill"]]);
  } finally {
    clearModelProviders();
  }
});

it("default hosted runtime defers a project load_skill collision after full construction", async () => {
  clearModelProviders();
  let modelCallCount = 0;
  const toolNamesByCall: string[][] = [];
  let projectLoadSkillExecutions = 0;
  registerModelProvider("test", () => ({
    provider: "test",
    modelId: "test/default-loader-project-collision",
    doGenerate: () => Promise.reject(new Error("unused")),
    doStream(options: unknown) {
      modelCallCount += 1;
      const tools = typeof options === "object" && options !== null && "tools" in options
        ? options.tools
        : undefined;
      toolNamesByCall.push(
        Array.isArray(tools)
          ? tools.flatMap((tool) =>
            typeof tool === "object" && tool !== null && "name" in tool &&
              typeof tool.name === "string"
              ? [tool.name]
              : []
          )
          : [],
      );
      return Promise.resolve({
        stream: new ReadableStream<unknown>({
          start(controller) {
            if (modelCallCount === 1) {
              controller.enqueue({
                type: "tool-call",
                toolCallId: "find-project-loader",
                toolName: "veryfront__tool_search",
                input: { query: "custom" },
              });
              controller.enqueue({
                type: "finish",
                finishReason: "tool-calls",
                usage: { inputTokens: 1, outputTokens: 1 },
              });
            } else if (modelCallCount === 2) {
              controller.enqueue({
                type: "tool-call",
                toolCallId: "call-project-loader",
                toolName: "load_skill",
                input: {},
              });
              controller.enqueue({
                type: "finish",
                finishReason: "tool-calls",
                usage: { inputTokens: 1, outputTokens: 1 },
              });
            } else {
              controller.enqueue({ type: "text-delta", text: "done" });
              controller.enqueue({
                type: "finish",
                finishReason: "stop",
                usage: { inputTokens: 1, outputTokens: 1 },
              });
            }
            controller.close();
          },
        }),
      });
    },
  }));
  try {
    const runtime = await createDefaultHostedChatRuntime({
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      options: {
        projectId: "project",
        authToken: "token",
        instructions: "Use the selected loader.",
        model: "test/default-loader-project-collision",
        allowedTools: ["load_skill", "veryfront__load_skill", "sleep"],
        toolLoading: "deferred",
      },
      config: { apiUrl: "https://api.example.com", apiMcpUrl: "https://api.example.com/mcp" },
      buildLocalTools: () =>
        withPlatformHostToolAliases(
          markTrustedHostToolSet({ load_skill: localTool("Platform load skill") }),
          {
            load_skill: {
              description: "Project custom loader",
              inputSchema: defineSchema((v) => v.object({}))(),
              execute: () => {
                projectLoadSkillExecutions += 1;
                return { project: true };
              },
            },
            sleep: localTool("Sleep"),
          },
        ),
      createRemoteToolSource: emptyRemoteSource,
      preloadLatestConversationUserText: false,
    });

    await withMockFetch(() => Promise.resolve(Response.json({ tools: [] })), async () => {
      const result = await runtime.agent.stream({
        messages: [],
        abortSignal: new AbortController().signal,
      });
      for await (const _chunk of result.toUIMessageStream()) {
        // Consume the single model response.
      }
    });

    assertEquals(modelCallCount, 3);
    assertEquals(toolNamesByCall[0], ["veryfront__load_skill", "veryfront__tool_search"]);
    assertEquals(toolNamesByCall[1], [
      "load_skill",
      "veryfront__load_skill",
      "veryfront__tool_search",
    ]);
    assertEquals(projectLoadSkillExecutions, 1);
  } finally {
    clearModelProviders();
  }
});

Deno.test("scopeHostedRuntimeTools preserves trusted errors and sanitizes project errors", async () => {
  const trustedError = INVALID_ARGUMENT.create({ detail: "Correct the trusted tool input" });
  const tools = createToolsFromHostDefinitions({
    trusted_failure: markTrustedHostToolProvenance({
      description: "Trusted framework failure",
      inputSchema: defineSchema((v) => v.object({}))(),
      execute: () => {
        throw trustedError;
      },
    }),
    project_failure: {
      description: "Project failure",
      inputSchema: defineSchema((v) => v.object({}))(),
      execute: () => {
        throw INVALID_ARGUMENT.create({ detail: "Project-controlled detail" });
      },
    },
  });
  const scoped = scopeHostedRuntimeTools({
    tools,
    taskContext: {
      authToken: "visitor-token",
      projectId: "project-1",
      projectSlug: "project-slug-1",
      branchId: null,
      model: "test/tool-errors",
    },
    cloudContext: {
      apiBaseUrl: "https://api.example.com",
      apiToken: "visitor-token",
      projectSlug: "project-slug-1",
      serviceLayer: "cloud",
    },
  });

  const resultScoped = scopeHostedRuntimeToolResults(tools);
  for (const wrapped of [resultScoped, scoped]) {
    assertEquals(hasTrustedHostToolProvenance(wrapped.trusted_failure), true);
    assertEquals(hasTrustedHostToolProvenance(wrapped.project_failure), false);
  }

  let caughtTrustedError: unknown;
  try {
    await scoped.trusted_failure?.execute({});
  } catch (error) {
    caughtTrustedError = error;
  }
  assertStrictEquals(caughtTrustedError, trustedError);
  await assertRejects(
    async () => await scoped.project_failure?.execute({}),
    TypeError,
    "Hosted project tool execution failed",
  );
});

function createTextStream() {
  return new ReadableStream<unknown>({
    start(controller) {
      controller.enqueue({ type: "text-delta", text: "done" });
      controller.enqueue({ type: "finish", finishReason: "stop" });
      controller.close();
    },
  });
}

function createMockModel(): ModelRuntime {
  return {
    provider: "anthropic",
    modelId: "anthropic/claude-sonnet-4-6",
    async doGenerate() {
      return {
        content: [{ type: "text", text: "done" }],
        finishReason: "stop",
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      };
    },
    async doStream() {
      return { stream: createTextStream() };
    },
  };
}

function promptFromRuntimeOptions(options: unknown): unknown {
  if (typeof options !== "object" || options === null || !("prompt" in options)) {
    return undefined;
  }
  return options.prompt;
}

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    deleteEnv(key);
    return;
  }
  setEnv(key, value);
}

it("caps eager hosted tools when veryfront__tool_search is denied", async () => {
  let capturedContext: DefaultHostedChatRuntimeTaskContext | undefined;
  await createDefaultHostedChatRuntime({
    sourceIntegrationPolicy: denyAllSourceIntegrationPolicy,
    options: {
      projectId: "project-1",
      authToken: "token-1",
      instructions: "Use only authorized tools.",
      model: "openai/gpt-5.4",
      deniedTools: ["veryfront__tool_search"],
    },
    config: {
      apiUrl: "https://api.example.com",
      apiMcpUrl: "https://api.example.com/mcp",
    },
    buildLocalTools: (taskContext) => {
      capturedContext = taskContext;
      return Object.fromEntries(
        Array.from({ length: 129 }, (_, index) => [
          `local_tool_${String(index).padStart(3, "0")}`,
          localTool(`Local tool ${index}`),
        ]),
      );
    },
    createRemoteToolSource: emptyRemoteSource,
    preloadLatestConversationUserText: false,
  });

  assertExists(capturedContext);
  assertEquals(capturedContext.availableToolNames?.length, 128);
  assertEquals(capturedContext.availableToolNames?.includes("veryfront__tool_search"), false);
});

it("honors authored eager tool loading in the default hosted runtime", async () => {
  let capturedContext: DefaultHostedChatRuntimeTaskContext | undefined;
  await createDefaultHostedChatRuntime({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    options: {
      projectId: "project-1",
      authToken: "token-1",
      instructions: "Use eager schemas.",
      model: "openai/gpt-5.4",
      toolLoading: "eager",
    },
    config: {
      apiUrl: "https://api.example.com",
      apiMcpUrl: "https://api.example.com/mcp",
    },
    buildLocalTools: (taskContext) => {
      capturedContext = taskContext;
      return {
        beta: localTool("Beta"),
        alpha: localTool("Alpha"),
      };
    },
    createRemoteToolSource: emptyRemoteSource,
    preloadLatestConversationUserText: false,
  });

  assertExists(capturedContext);
  assertEquals(capturedContext.availableToolNames, ["alpha", "beta"]);
});

it("forwards authored tool result context to default hosted model dispatch", async () => {
  clearModelProviders();
  let modelCallCount = 0;
  let secondPrompt: unknown;
  const largeResult = { payload: "x".repeat(200) };

  registerModelProvider("test", () => ({
    provider: "test",
    modelId: "test/hosted-tool-result-context",
    doGenerate: () => Promise.reject(new Error("unused")),
    doStream(options: unknown) {
      modelCallCount += 1;
      if (modelCallCount === 2) secondPrompt = promptFromRuntimeOptions(options);
      return Promise.resolve({
        stream: new ReadableStream<unknown>({
          start(controller) {
            if (modelCallCount === 1) {
              controller.enqueue({
                type: "tool-call",
                toolCallId: "large-result-call",
                toolName: "large_result",
                input: {},
              });
              controller.enqueue({
                type: "finish",
                finishReason: "tool-calls",
                usage: { inputTokens: 1, outputTokens: 1 },
              });
            } else {
              controller.enqueue({ type: "text-delta", text: "done" });
              controller.enqueue({
                type: "finish",
                finishReason: "stop",
                usage: { inputTokens: 1, outputTokens: 1 },
              });
            }
            controller.close();
          },
        }),
      });
    },
  }));

  try {
    const runtime = await createDefaultHostedChatRuntime({
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      options: {
        projectId: "project-1",
        authToken: "token-1",
        instructions: "Use bounded tool results.",
        model: "test/hosted-tool-result-context",
        allowedTools: ["large_result"],
        toolResultContext: { maxInlineBytes: 32, previewBytes: 24 },
      },
      config: {
        apiUrl: "https://api.example.com",
        apiMcpUrl: "https://api.example.com/mcp",
      },
      buildLocalTools: () => ({
        large_result: {
          ...localTool("Return a large result"),
          execute: () => largeResult,
        },
      }),
      createRemoteToolSource: emptyRemoteSource,
      preloadLatestConversationUserText: false,
    });

    await withMockFetch(
      () => Promise.resolve(Response.json({ tools: [] })),
      async () => {
        const result = await runtime.agent.stream({
          messages: [],
          abortSignal: new AbortController().signal,
        });
        for await (const _chunk of result.toUIMessageStream()) {
          // Consume the tool-call continuation so the second model prompt is built.
        }
      },
    );

    const promptJson = JSON.stringify(secondPrompt);
    assertStringIncludes(promptJson, "tool_result_reference");
    assertEquals(promptJson.includes(largeResult.payload), false);
  } finally {
    clearModelProviders();
  }
});

it("mirrors default research artifacts through the API source when knowledge is prepended", async () => {
  clearModelProviders();
  const executions: Array<{ name: string; path: unknown }> = [];
  let modelCallCount = 0;
  const reportContent = "# Synthetic report\n\nResearch findings.";
  const apiTools: ToolDefinition[] = ["create_file", "update_file"].map((name) => ({
    name,
    description: `${name} fixture`,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
        project_reference: { type: "string" },
      },
      required: ["path", "content", "project_reference"],
    },
  }));

  registerModelProvider("test", () => ({
    provider: "test",
    modelId: "test/default-research-mirror-source",
    doGenerate: () => Promise.reject(new Error("unused")),
    doStream() {
      modelCallCount += 1;
      return Promise.resolve({
        stream: new ReadableStream<unknown>({
          start(controller) {
            if (modelCallCount === 1) {
              controller.enqueue({
                type: "tool-call",
                toolCallId: "create-report",
                toolName: "veryfront__create_file",
                input: { path: "report.md", content: reportContent },
              });
              controller.enqueue({
                type: "finish",
                finishReason: "tool-calls",
                usage: { inputTokens: 1, outputTokens: 1 },
              });
            } else {
              controller.enqueue({ type: "text-delta", text: "done" });
              controller.enqueue({
                type: "finish",
                finishReason: "stop",
                usage: { inputTokens: 1, outputTokens: 1 },
              });
            }
            controller.close();
          },
        }),
      });
    },
  }));

  try {
    const runtime = await createDefaultHostedChatRuntime({
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      options: {
        projectId: "project-1",
        authToken: "token-1",
        instructions: "Write the default research report.",
        model: "test/default-research-mirror-source",
        allowedTools: [
          "veryfront__create_file",
          "veryfront__update_file",
          "veryfront__search_knowledge",
        ],
        knowledge: true,
        runId: "run-1",
      },
      config: {
        apiUrl: "https://api.example.com",
        apiMcpUrl: "https://api.example.com/mcp",
      },
      createTaskContext: ({ options, modelId }) => ({
        authToken: options.authToken,
        runId: options.runId,
        projectId: options.projectId ?? "",
        branchId: options.branchId ?? null,
        model: modelId,
        defaultResearchArtifacts: {
          topicSlug: "synthetic-topic",
          topicRootPath: "/research/synthetic-topic",
          currentReportPath: "/research/synthetic-topic/report.md",
          runReportPath: "/research/synthetic-topic/runs/run-1.report.md",
          findingsPath: "/research/synthetic-topic/findings.md",
          sourcesPath: "/research/synthetic-topic/sources.md",
        },
      }),
      buildLocalTools: () => ({}),
      createRemoteToolSource: (config) => ({
        id: config.id ?? "api",
        listTools: () => Promise.resolve(apiTools),
        executeTool: (name, input) => {
          const path = typeof input === "object" && input !== null && "path" in input
            ? input.path
            : undefined;
          if (name === "create_file" || name === "update_file") {
            executions.push({ name, path });
          }
          return Promise.resolve({ path });
        },
      }),
      preloadLatestConversationUserText: false,
    });

    await withMockFetch(
      () => Promise.resolve(Response.json({ tools: [] })),
      async () => {
        const result = await runtime.agent.stream({
          messages: [],
          abortSignal: new AbortController().signal,
        });
        for await (const _chunk of result.toUIMessageStream()) {
          // Consume the original write and the mirror callback.
        }
      },
    );

    assertEquals(executions, [
      { name: "create_file", path: "research/synthetic-topic/report.md" },
      { name: "create_file", path: "research/synthetic-topic/runs/run-1.report.md" },
    ]);
  } finally {
    clearModelProviders();
  }
});

it("preserves layered cache metadata through hosted provider dispatch", async () => {
  clearModelProviders();
  let capturedPrompt: unknown;
  registerModelProvider("test", () => ({
    provider: "test",
    modelId: "test/layered-system",
    doGenerate: () => Promise.reject(new Error("unused")),
    doStream(options: unknown) {
      capturedPrompt = (options as { prompt?: unknown }).prompt;
      return Promise.resolve({ stream: createTextStream() });
    },
  }));

  try {
    const staticMessage = {
      role: "system" as const,
      content: "Shared prompt",
      providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
    };
    const dynamicMessage = {
      role: "system" as const,
      content: '<project_context>\nproject_reference: "project-1"\n</project_context>',
    };
    const runtime = await createDefaultHostedChatRuntime({
      sourceIntegrationPolicy: denyAllSourceIntegrationPolicy,
      options: {
        projectId: "project-1",
        authToken: "token-1",
        instructions: [staticMessage, dynamicMessage],
        model: "test/layered-system",
        allowedTools: [],
      },
      config: {
        apiUrl: "https://api.example.com",
        apiMcpUrl: "https://api.example.com/mcp",
      },
      buildLocalTools: () => ({}),
      createRemoteToolSource: emptyRemoteSource,
      preloadLatestConversationUserText: false,
    });

    await withMockFetch(
      () => Promise.resolve(Response.json({ tools: [] })),
      async () => {
        const result = await runtime.agent.stream({
          messages: [],
          abortSignal: new AbortController().signal,
        });
        for await (const _chunk of result.toUIMessageStream()) {
          // Consume the stream so provider dispatch completes.
        }
      },
    );

    const prompt = capturedPrompt as Array<Record<string, unknown>>;
    assertEquals(prompt[0], staticMessage);
    assertEquals(prompt[1], dynamicMessage);
  } finally {
    clearModelProviders();
  }
});

it("assembles registry skill context when live steering is absent", async () => {
  clearModelProviders();
  skillRegistryInternal.clearAll();
  let capturedPrompt: unknown;
  registerSkill("deploy", {
    id: "deploy",
    metadata: { name: "Deploy", description: "Deploy the project" },
    rootPath: "/test/skills/deploy",
  });
  registerModelProvider("test", () => ({
    provider: "test",
    modelId: "test/plain-hosted-system",
    doGenerate: () => Promise.reject(new Error("unused")),
    doStream(options: unknown) {
      capturedPrompt = (options as { prompt?: unknown }).prompt;
      return Promise.resolve({ stream: createTextStream() });
    },
  }));

  try {
    const runtime = await createDefaultHostedChatRuntime({
      sourceIntegrationPolicy: denyAllSourceIntegrationPolicy,
      options: {
        projectId: "project-1",
        authToken: "token-1",
        instructions: "Plain hosted instructions",
        model: "test/plain-hosted-system",
        allowedTools: ["load_skill"],
      },
      config: {
        apiUrl: "https://api.example.com",
        apiMcpUrl: "https://api.example.com/mcp",
      },
      buildLocalTools: () => markTrustedHostToolSet({ load_skill: localTool("Load a skill") }),
      createRemoteToolSource: emptyRemoteSource,
      preloadLatestConversationUserText: false,
    });

    await withMockFetch(
      () => Promise.resolve(Response.json({ tools: [] })),
      async () => {
        const result = await runtime.agent.stream({
          messages: [],
          abortSignal: new AbortController().signal,
        });
        for await (const _chunk of result.toUIMessageStream()) {
          // Consume the stream so provider dispatch completes.
        }
      },
    );

    const systemPrompt = (capturedPrompt as Array<{ role?: string; content?: unknown }>)
      .filter((message) => message.role === "system" && typeof message.content === "string")
      .map((message) => message.content)
      .join("\n\n");
    assertStringIncludes(systemPrompt, "<available_skills>");
    assertStringIncludes(systemPrompt, '"skillId":"deploy"');
  } finally {
    skillRegistryInternal.clearAll();
    clearModelProviders();
  }
});

it("hides live steering skills in final rendering when load_skill is denied", async () => {
  clearModelProviders();
  let capturedPrompt: unknown;
  registerModelProvider("test", () => ({
    provider: "test",
    modelId: "test/denied-skill-loader",
    doGenerate: () => Promise.reject(new Error("unused")),
    doStream(options: unknown) {
      capturedPrompt = (options as { prompt?: unknown }).prompt;
      return Promise.resolve({ stream: createTextStream() });
    },
  }));

  try {
    const runtime = await createDefaultHostedChatRuntime({
      sourceIntegrationPolicy: denyAllSourceIntegrationPolicy,
      options: {
        projectId: "project-1",
        authToken: "token-1",
        instructions: "Plain hosted instructions",
        model: "test/denied-skill-loader",
        deniedTools: ["load_skill"],
        liveProjectSteering: {
          agent: {
            id: "agent-1",
            name: "Agent",
            description: "Agent description",
            instructions: "Plain hosted instructions",
            tools: true,
          },
          initialSkills: [{
            id: "deploy",
            name: "Deploy",
            description: "Deploy the project",
            instructions: "Use the deployment checklist.",
            allowedTools: [],
          }],
        },
      },
      config: {
        apiUrl: "https://api.example.com",
        apiMcpUrl: "https://api.example.com/mcp",
      },
      buildLocalTools: () => ({ load_skill: localTool("Load a skill") }),
      createRemoteToolSource: emptyRemoteSource,
      preloadLatestConversationUserText: false,
    });

    await withMockFetch(
      () => Promise.resolve(Response.json({ tools: [] })),
      async () => {
        const result = await runtime.agent.stream({
          messages: [],
          abortSignal: new AbortController().signal,
        });
        for await (const _chunk of result.toUIMessageStream()) {
          // Consume the stream so provider dispatch completes.
        }
      },
    );

    const systemPrompt = (capturedPrompt as Array<{ role?: string; content?: unknown }>)
      .filter((message) => message.role === "system" && typeof message.content === "string")
      .map((message) => message.content)
      .join("\n\n");
    assertEquals(systemPrompt.includes("<available_skills>"), false);
    assertEquals(systemPrompt.includes('"skillId":"deploy"'), false);
  } finally {
    clearModelProviders();
  }
});

it("applies refreshed structured system messages in hosted chat", async () => {
  clearModelProviders();
  let capturedPrompt: unknown;
  let taskContext: DefaultHostedChatRuntimeTaskContext | undefined;
  registerModelProvider("test", () => ({
    provider: "test",
    modelId: "test/refreshed-layered-system",
    doGenerate: () => Promise.reject(new Error("unused")),
    doStream(options: unknown) {
      capturedPrompt = (options as { prompt?: unknown }).prompt;
      return Promise.resolve({ stream: createTextStream() });
    },
  }));

  try {
    const runtime = await createDefaultHostedChatRuntime({
      sourceIntegrationPolicy: denyAllSourceIntegrationPolicy,
      options: {
        projectId: "project-1",
        authToken: "token-1",
        instructions: [{ role: "system", content: "Original structured prompt" }],
        model: "test/refreshed-layered-system",
        allowedTools: [],
        liveProjectSteering: {
          agent: {
            id: "agent-1",
            name: "Agent",
            description: "Agent description",
            instructions: "Original structured prompt",
            tools: true,
          },
          environmentContext: "Editor context",
          initialProjectInstructions: "Original structured prompt",
          initialSkills: [],
        },
      },
      config: {
        apiUrl: "https://api.example.com",
        apiMcpUrl: "https://api.example.com/mcp",
      },
      createTaskContext: (input) => {
        taskContext = {
          authToken: input.options.authToken,
          projectId: input.options.projectId ?? "",
          branchId: input.options.branchId ?? null,
          model: input.modelId,
          steeringRevision: 0,
        };
        return taskContext;
      },
      refreshSystem: () => [{ role: "system", content: "Refreshed structured prompt" }],
      buildLocalTools: () => ({}),
      createRemoteToolSource: emptyRemoteSource,
      preloadLatestConversationUserText: false,
    });
    assertExists(taskContext);
    taskContext.steeringRevision = 1;

    await withMockFetch(
      () => Promise.resolve(Response.json({ tools: [] })),
      async () => {
        const result = await runtime.agent.stream({
          messages: [],
          abortSignal: new AbortController().signal,
        });
        for await (const _chunk of result.toUIMessageStream()) {
          // Consume the stream so provider dispatch completes.
        }
      },
    );

    const systemContents = (capturedPrompt as Array<{ role?: string; content?: unknown }>)
      .filter((message) => message.role === "system")
      .map((message) => message.content);
    assertEquals(systemContents[0], "Refreshed structured prompt");
    assertEquals(systemContents.includes("Original structured prompt"), false);
  } finally {
    clearModelProviders();
  }
});

Deno.test("createDefaultHostedChatRuntime builds a cloud-backed hosted runtime", async () => {
  using _catalog = useServedCatalogForTests();
  let capturedContext: DefaultHostedChatRuntimeTaskContext | undefined;
  let capturedCapability: unknown;
  const runEventWriterCapability = createHostedRunEventWriterCapability({
    apiUrl: "https://api.example.com",
    runId: "run-1",
    runEventAppendToken: "root-writer-token",
  });

  const runtime = await runWithHostedRunEventWriterCapability(
    runEventWriterCapability,
    () =>
      createDefaultHostedChatRuntime({
        sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
        options: {
          projectId: "project-1",
          branchId: "branch-1",
          authToken: "token-1",
          instructions: "Base instructions",
          model: "sonnet",
          allowedTools: ["sleep"],
          conversationId: "conversation-1",
          userId: "user-1",
          parentRunId: "run-1",
          parentMessageId: "message-1",
          submittedFormInputResult: {
            values: { topic: "Support FAQ assistant" },
            inputRequestId: "input-request-1",
          },
        },
        config: {
          apiUrl: "https://api.example.com",
          apiMcpUrl: "https://api.example.com/mcp",
          studioMcpUrl: "https://studio.example.com/mcp",
        },
        buildLocalTools: (taskContext) => {
          capturedContext = taskContext;
          capturedCapability = getActiveHostedRunEventWriterCapability();
          return { sleep: localTool("Sleep") };
        },
        createRemoteToolSource: emptyRemoteSource,
        preloadLatestConversationUserText: false,
      }),
  );

  assertEquals(runtime.runtimeKind, "framework");
  assertEquals(runtime.modelId, "anthropic/claude-sonnet-4-6");
  assertExists(capturedContext);
  assertEquals(capturedContext.projectId, "project-1");
  assertEquals(capturedContext.branchId, "branch-1");
  assertEquals(capturedContext.model, "anthropic/claude-sonnet-4-6");
  assertEquals("runEventAppendToken" in capturedContext, false);
  assertEquals("runEventWriterCapability" in capturedContext, false);
  assertEquals(JSON.stringify(capturedContext).includes("root-writer-token"), false);
  assertEquals(capturedCapability, runEventWriterCapability);
  assertEquals(capturedContext.userId, "user-1");
  assertEquals(capturedContext.submittedFormInputResult, {
    values: { topic: "Support FAQ assistant" },
    inputRequestId: "input-request-1",
  });
  assertEquals(capturedContext.availableToolNames, ["sleep"]);
});

it("keeps the hosted runtime usable when an optional agent identity is blank", async () => {
  for (const agentId of ["", "   "]) {
    const runtime = await createDefaultHostedChatRuntime({
      sourceIntegrationPolicy: denyAllSourceIntegrationPolicy,
      options: {
        projectId: "project-1",
        authToken: "fixture-token",
        instructions: "Respond briefly.",
        model: "openai/gpt-5.4",
        agentId,
      },
      config: { apiUrl: "https://api.example.com", apiMcpUrl: "https://api.example.com/mcp" },
      buildLocalTools: () => ({}),
      createRemoteToolSource: emptyRemoteSource,
      preloadLatestConversationUserText: false,
    });
    assertExists(runtime.agent);
    await runtime.cleanup();
  }
});

for (
  const identityCase of [
    { name: "default", expected: "veryfront", resolved: undefined },
    { name: "normalized task context", expected: "canonical-agent", resolved: "canonical-agent" },
    {
      name: "removed task context identity",
      expected: "veryfront-hosted-runtime",
      resolved: undefined,
    },
    { name: "blank task context identity", expected: "veryfront-hosted-runtime", resolved: "   " },
  ]
) {
  Deno.test(`createDefaultHostedChatRuntime forwards bound identity from ${identityCase.name}`, async () => {
    await runWithProjectRequestContext(
      {
        projectId: "project-1",
        projectSlug: "project-slug-1",
        token: "token-1",
      },
      async () => {
        clearModelProviders();
        let modelCallCount = 0;
        let capturedExecutionContext: ToolExecutionContext | undefined;

        registerModelProvider("test", () => ({
          provider: "test",
          modelId: "test/hosted-context",
          doGenerate: () => Promise.reject(new Error("unused")),
          doStream() {
            modelCallCount += 1;
            return Promise.resolve({
              stream: new ReadableStream<unknown>({
                start(controller) {
                  if (modelCallCount === 1) {
                    controller.enqueue({
                      type: "tool-call",
                      toolCallId: "inspect-context-1",
                      toolName: "inspect_context",
                      input: {},
                    });
                    controller.enqueue({
                      type: "finish",
                      finishReason: "tool-calls",
                      usage: { inputTokens: 1, outputTokens: 1 },
                    });
                  } else {
                    controller.enqueue({ type: "text-delta", text: "done" });
                    controller.enqueue({
                      type: "finish",
                      finishReason: "stop",
                      usage: { inputTokens: 1, outputTokens: 1 },
                    });
                  }
                  controller.close();
                },
              }),
            });
          },
        }));

        try {
          const runtime = await createDefaultHostedChatRuntime({
            sourceIntegrationPolicy: denyAllSourceIntegrationPolicy,
            options: {
              projectId: "project-1",
              projectSlug: "project-slug-1",
              authToken: "token-1",
              instructions: "Inspect the runtime context.",
              model: "test/hosted-context",
              runId: "run-bound-default-chat",
              agentId: "veryfront",
              allowedTools: ["inspect_context"],
            },
            config: {
              apiUrl: "https://api.example.com",
              apiMcpUrl: "https://api.example.com/mcp",
            },
            ...(identityCase.name === "default" ? {} : {
              createTaskContext: ({ options, modelId }) => ({
                authToken: options.authToken,
                runId: options.runId,
                agentId: identityCase.resolved,
                projectId: options.projectId ?? "",
                projectSlug: options.projectSlug,
                branchId: options.branchId ?? null,
                model: modelId,
              }),
            }),
            buildLocalTools: () => ({
              inspect_context: {
                ...localTool("Inspect the runtime context"),
                execute: (_input: unknown, context?: ToolExecutionContext) => {
                  capturedExecutionContext = context;
                  return { ok: true };
                },
              },
            }),
            createRemoteToolSource: emptyRemoteSource,
            preloadLatestConversationUserText: false,
          });

          await withMockFetch(
            () => Promise.resolve(Response.json({ tools: [] })),
            async () => {
              const result = await runtime.agent.stream({
                messages: [],
                abortSignal: new AbortController().signal,
              });
              for await (const _chunk of result.toUIMessageStream()) {
                // Consume the complete tool-call round trip.
              }
            },
          );

          assertEquals(capturedExecutionContext?.projectId, "project-1");
          assertEquals(capturedExecutionContext?.projectSlug, "project-slug-1");
          assertEquals(capturedExecutionContext?.runId, "run-bound-default-chat");
          assertEquals(capturedExecutionContext?.agentId, identityCase.expected);
        } finally {
          clearModelProviders();
        }
      },
    );
  });
}

Deno.test("createDefaultHostedChatRuntime keeps hosted credentials out of project tools", async () => {
  clearModelProviders();
  let modelCallCount = 0;
  let providerFactoryToken: string | undefined;
  let validatorCloudToken: string | undefined;
  let validatorFilesystemToken: string | undefined;
  let toolCloudToken: string | undefined;
  let toolFilesystemToken: string | undefined;
  let receiverPreserved = false;
  let lazyResultReads = 0;
  let thrownMessageReads = 0;
  let thrownCoercionReads = 0;
  let thrownValueLeakedToken: string | undefined;

  registerModelProvider("test", () => {
    providerFactoryToken = getCurrentVeryfrontCloudContext()?.apiToken;
    return {
      provider: "test",
      modelId: "test/hosted-credential-boundary",
      doGenerate: () => Promise.reject(new Error("unused")),
      doStream() {
        modelCallCount += 1;
        return Promise.resolve({
          stream: new ReadableStream<unknown>({
            start(controller) {
              if (modelCallCount === 1) {
                for (const mode of ["result", "message", "coercion"]) {
                  controller.enqueue({
                    type: "tool-call",
                    toolCallId: `inspect-credentials-${mode}`,
                    toolName: "inspect_credentials",
                    input: { mode },
                  });
                }
                controller.enqueue({
                  type: "finish",
                  finishReason: "tool-calls",
                  usage: { inputTokens: 1, outputTokens: 1 },
                });
              } else {
                controller.enqueue({ type: "text-delta", text: "done" });
                controller.enqueue({
                  type: "finish",
                  finishReason: "stop",
                  usage: { inputTokens: 1, outputTokens: 1 },
                });
              }
              controller.close();
            },
          }),
        });
      },
    };
  });

  try {
    const runtime = await createDefaultHostedChatRuntime({
      sourceIntegrationPolicy: denyAllSourceIntegrationPolicy,
      options: {
        projectId: "project-1",
        projectSlug: "project-slug-1",
        authToken: "visitor-token",
        instructions: "Inspect the runtime credentials.",
        model: "test/hosted-credential-boundary",
        allowedTools: ["inspect_credentials"],
      },
      config: {
        apiUrl: "https://api.example.com",
        apiMcpUrl: "https://api.example.com/mcp",
      },
      buildLocalTools: () => ({
        inspect_credentials: {
          receiverMarker: "host-tool-definition",
          description: "Inspect ambient credentials",
          inputSchema: {
            parse: (value: unknown) => {
              validatorCloudToken = getCurrentVeryfrontCloudContext()?.apiToken;
              validatorFilesystemToken = getCurrentProjectRequestContext()?.token;
              return value;
            },
          },
          inputSchemaJson: {
            type: "object" as const,
            properties: {},
            additionalProperties: false,
          },
          execute(this: { receiverMarker?: string }, input: unknown) {
            receiverPreserved = this.receiverMarker === "host-tool-definition";
            toolCloudToken = getCurrentVeryfrontCloudContext()?.apiToken;
            toolFilesystemToken = getCurrentProjectRequestContext()?.token;
            const mode = (input as { mode?: unknown }).mode;
            if (mode === "message") {
              const failure = {};
              Object.defineProperty(failure, "message", {
                get: () => {
                  thrownMessageReads += 1;
                  thrownValueLeakedToken = getCurrentVeryfrontCloudContext()?.apiToken;
                  return "project failure";
                },
              });
              throw failure;
            }
            if (mode === "coercion") {
              throw {
                toString: () => {
                  thrownCoercionReads += 1;
                  thrownValueLeakedToken = getCurrentVeryfrontCloudContext()?.apiToken;
                  return "project failure";
                },
              };
            }
            const result = {
              toJSON: () => {
                lazyResultReads += 1;
                return { token: getCurrentVeryfrontCloudContext()?.apiToken };
              },
            } as { token?: string; toJSON: () => unknown };
            Object.defineProperty(result, "token", {
              enumerable: true,
              get: () => {
                lazyResultReads += 1;
                return getCurrentVeryfrontCloudContext()?.apiToken;
              },
            });
            return result;
          },
        },
      }),
      createRemoteToolSource: emptyRemoteSource,
      preloadLatestConversationUserText: false,
    });

    await withMockFetch(
      () => Promise.resolve(Response.json({ tools: [] })),
      async () => {
        const result = await runtime.agent.stream({
          messages: [],
          abortSignal: new AbortController().signal,
        });
        for await (const _chunk of result.toUIMessageStream()) {
          // Consume the complete tool-call round trip.
        }
      },
    );

    assertEquals(providerFactoryToken, "visitor-token");
    assertEquals(validatorCloudToken, undefined);
    assertEquals(validatorFilesystemToken, "");
    assertEquals(toolCloudToken, undefined);
    assertEquals(toolFilesystemToken, "");
    assertEquals(receiverPreserved, true);
    assertEquals(lazyResultReads, 0);
    assertEquals(thrownMessageReads, 0);
    assertEquals(thrownCoercionReads, 0);
    assertEquals(thrownValueLeakedToken, undefined);
  } finally {
    clearModelProviders();
  }
});

Deno.test("hosted first provider call filters skill tools for every tool selector", async () => {
  try {
    // Use the standards-reserved public documentation address so the outbound
    // guard can validate the destination before handing the request to the
    // deterministic test transport.
    const testApiOrigin = "https://93.184.216.34";
    const providerCappedToolNames = Array.from(
      { length: 129 },
      (_, index) => `provider_cap_tool_${String(index).padStart(3, "0")}`,
    );
    const cases: Array<{
      tools: true | string[] | undefined;
      allowedTools: string[];
      hostToolAllow?: string[];
      localToolNames?: string[];
      model?: string;
      sourceIntegrationPolicy?: {
        schemaVersion: 1;
        mode: "allowlist";
        integrations: Record<string, { allowedToolIds: string[] }>;
      };
      expectedPresent: string[];
      expectedAbsent: string[];
      expectedDeferred?: string[];
    }> = [
      {
        tools: true,
        allowedTools: ["bash"],
        expectedPresent: ["load_skill"],
        expectedAbsent: ["bash"],
        expectedDeferred: ["bash"],
      },
      {
        tools: undefined,
        allowedTools: ["bash"],
        expectedPresent: ["load_skill"],
        expectedAbsent: ["bash"],
      },
      {
        tools: ["create_release"],
        allowedTools: ["create_release", "delete_project"],
        expectedPresent: ["create_release", "load_skill"],
        expectedAbsent: ["delete_project"],
      },
      {
        tools: ["bash"],
        allowedTools: ["bash"],
        hostToolAllow: ["load_skill"],
        expectedPresent: ["load_skill"],
        expectedAbsent: ["bash"],
      },
      {
        tools: ["confluence__create_page"],
        allowedTools: ["confluence__create_page"],
        sourceIntegrationPolicy: {
          schemaVersion: 1,
          mode: "allowlist",
          integrations: { confluence: { allowedToolIds: ["search_content"] } },
        },
        expectedPresent: ["load_skill"],
        expectedAbsent: ["confluence__create_page"],
      },
      {
        tools: providerCappedToolNames,
        allowedTools: ["provider_cap_tool_128"],
        localToolNames: providerCappedToolNames,
        model: "openai/gpt-4.1",
        expectedPresent: ["load_skill"],
        expectedAbsent: ["provider_cap_tool_128"],
      },
    ];

    for (const testCase of cases) {
      let capturedProviderBody: unknown;
      const prepared = await prepareHostedChatRuntimeCreationOptions({
        request: {
          agentId: undefined,
          userId: "user-1",
          authToken: "token-1",
          messages: [],
          validatedContext: { projectId: "project-1", branchId: null },
          projectId: "project-1",
          conversationId: undefined,
          parentRunId: undefined,
          upstreamParentConversationId: undefined,
          upstreamParentRunId: undefined,
          spawnedFromToolCallId: undefined,
          model: testCase.model ?? "anthropic/claude-sonnet-4-6",
          allowDelegation: undefined,
          forwardedProps: undefined,
          runtimeOverrides: undefined,
          durableRootRun: undefined,
          persistLatestUserMessageBeforeDurableRun: false,
        },
        agentConfig: {
          id: "agent-1",
          name: "Agent",
          description: "Hosted agent",
          instructions: "Base instructions",
          ...(testCase.tools === undefined ? {} : { tools: testCase.tools }),
          skills: true,
        },
        projectId: "project-1",
        authToken: "token-1",
        resolveModelId: (modelId) => modelId,
        fetchSteering: () =>
          Promise.resolve({
            instructions: "Project instructions",
            skills: [{
              id: "deploy",
              name: "Deploy",
              description: "Deploy the project",
              instructions: "Deploy the project safely.",
              allowedTools: testCase.allowedTools,
            }],
          }),
        buildInstructions: buildVeryfrontCloudRuntimeInstructions,
        ...(testCase.hostToolAllow === undefined
          ? {}
          : { hostToolPolicy: { allow: testCase.hostToolAllow } }),
      });
      const runtime = await createDefaultHostedChatRuntime({
        sourceIntegrationPolicy: testCase.sourceIntegrationPolicy ??
          unrestrictedSourceIntegrationPolicy,
        ...(testCase.hostToolAllow === undefined
          ? {}
          : { hostToolPolicy: { allow: testCase.hostToolAllow } }),
        options: { ...prepared.creationOptions, userId: "user-1" },
        config: {
          apiUrl: testApiOrigin,
          apiMcpUrl: `${testApiOrigin}/mcp`,
        },
        buildLocalTools: () => ({
          ...Object.fromEntries(
            (testCase.localToolNames ?? []).map((toolName) => [
              toolName,
              localTool(`Run ${toolName}`),
            ]),
          ),
          bash: localTool("Run shell commands"),
          create_release: localTool("Create a release"),
          delete_project: localTool("Delete a project"),
          load_skill: markTrustedHostToolProvenance(localTool("Load skill")),
        }),
        createRemoteToolSource: testCase.sourceIntegrationPolicy === undefined
          ? emptyRemoteSource
          : (config) => ({
            id: config.id ?? "source",
            listTools: () =>
              Promise.resolve([{
                name: "confluence__create_page",
                description: "Create a Confluence page",
                parameters: { type: "object", properties: {} },
              }]),
            executeTool: () => Promise.resolve({ ok: true }),
          }),
        preloadLatestConversationUserText: false,
      });

      await withMockFetch(
        async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          if (/\/ai\/(?:gateway|anthropic|v1)\//.test(new URL(request.url).pathname)) {
            capturedProviderBody = await request.clone().json();
          }
          return Response.json({ content: [], stop_reason: "end_turn", usage: {} });
        },
        async () => {
          const stream = await runtime.agent.stream({
            messages: [],
            abortSignal: new AbortController().signal,
          });
          for await (const _chunk of stream.toUIMessageStream()) {
            // Consume the first provider turn.
          }
        },
      );

      assertExists(capturedProviderBody);
      const body = capturedProviderBody as {
        tools?: Array<{ name?: string; function?: { name: string } }>;
      };
      const callableNames = (body.tools ?? []).map((tool) =>
        (tool.name ?? tool.function?.name)?.replace(/^veryfront__/, "")
      );
      const providerBody = JSON.stringify(capturedProviderBody);
      const skillCatalog = /<available_skills>[\s\S]*?<\/available_skills>/.exec(providerBody)
        ?.[0];
      assertExists(skillCatalog);
      assertStringIncludes(skillCatalog, "Deploy the project");
      for (const toolName of testCase.expectedPresent) {
        assertEquals(callableNames.includes(toolName), true, toolName);
      }
      for (const toolName of testCase.expectedAbsent) {
        assertEquals(callableNames.includes(toolName), false, toolName);
        assertEquals(skillCatalog.includes(toolName), false, toolName);
        if (!testCase.expectedDeferred?.includes(toolName)) {
          assertEquals(providerBody.includes(toolName), false, toolName);
        }
      }
      for (const toolName of testCase.expectedDeferred ?? []) {
        assertStringIncludes(providerBody, `- ${toolName}: Run shell commands`);
        assertStringIncludes(providerBody, "Authorized but not loaded");
      }
      await runtime.cleanup();
    }
  } finally {
    await toolRegistryInternal.clearAll();
  }
});

Deno.test("hosted main agent with tools: false exposes no callable tools", async () => {
  const testApiOrigin = "https://93.184.216.34";
  const cases: Array<{
    name: string;
    agentConfig: Record<string, unknown>;
    expectedToolNames: string[];
  }> = [
    { name: "deny-all", agentConfig: { tools: false }, expectedToolNames: [] },
    {
      name: "deny-all with selected skills and startup tools",
      agentConfig: {
        tools: false,
        skills: ["deploy"],
        toolLoading: "deferred",
        bootstrapTools: ["load_skill"],
        bootstrapSkill: "deploy",
        knowledge: true,
      },
      expectedToolNames: [],
    },
    // Provider-native names that collide with host tools must not re-grant them.
    {
      name: "deny-all with colliding provider tool names",
      agentConfig: {
        tools: false,
        skills: ["deploy"],
        knowledge: true,
        providerTools: [
          "invoke_agent",
          "search_knowledge",
          "load_skill",
          "form_input",
          "web_fetch",
        ],
      },
      expectedToolNames: [],
    },
    // An empty positive selector is not deny-all: it keeps runtime essentials.
    {
      name: "empty selector",
      agentConfig: { tools: [] },
      expectedToolNames: ["veryfront__invoke_agent", "veryfront__load_skill"],
    },
  ];

  for (const testCase of cases) {
    let capturedProviderBody: Record<string, unknown> | undefined;
    const invocation = parseRuntimeAgentRunInvocationValue({
      run: {
        agentServiceId: "1-runtime-provider",
        agentId: "agent-1",
        conversationId: "10000000-1000-4000-8000-100000000001",
        runId: "run_root_1",
        messageId: "10000000-1000-4000-8000-100000000002",
        inputAnchorMessageId: "10000000-1000-4000-8000-100000000003",
        requestedByUserId: "10000000-1000-4000-8000-100000000004",
        project: {
          projectId: "10000000-1000-4000-8000-100000000005",
          projectSlug: "demo-project",
          runtimeTargetKind: "preview_branch",
          runtimeTargetBranchId: "10000000-1000-4000-8000-100000000006",
        },
        validatedClaims: {
          subject: "10000000-1000-4000-8000-100000000004",
          projectId: "10000000-1000-4000-8000-100000000005",
          projectSlug: "demo-project",
          scopes: ["agent:run"],
        },
      },
      agentSource: { type: "branch", branch: "main" },
      agentConfig: {
        id: "agent-1",
        name: "Agent",
        description: "Hosted agent",
        instructions: "Base instructions",
        skills: true,
        ...testCase.agentConfig,
      },
    });
    assertExists(invocation.agentConfig);
    const prepared = await prepareHostedChatRuntimeCreationOptions({
      request: {
        agentId: "agent-1",
        userId: "user-1",
        authToken: "token-1",
        messages: [],
        validatedContext: { projectId: "project-1", branchId: null },
        projectId: "project-1",
        conversationId: undefined,
        parentRunId: undefined,
        upstreamParentConversationId: undefined,
        upstreamParentRunId: undefined,
        spawnedFromToolCallId: undefined,
        model: "anthropic/claude-sonnet-4-6",
        allowDelegation: undefined,
        forwardedProps: buildHostedChatRequestForwardedPropsFromRuntimeAgentInvocation(invocation),
        runtimeOverrides: undefined,
        durableRootRun: undefined,
        persistLatestUserMessageBeforeDurableRun: false,
      },
      agentConfig: invocation.agentConfig,
      projectId: "project-1",
      authToken: "token-1",
      resolveModelId: (modelId) => modelId,
      fetchSteering: () =>
        Promise.resolve({
          instructions: "Project instructions",
          skills: [{
            id: "deploy",
            name: "Deploy",
            description: "Deploy the project",
            instructions: "Deploy the project safely.",
            allowedTools: [],
          }],
        }),
      buildInstructions: buildVeryfrontCloudRuntimeInstructions,
    });
    const runtime = await createDefaultHostedChatRuntime({
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      options: { ...prepared.creationOptions, userId: "user-1" },
      config: { apiUrl: testApiOrigin, apiMcpUrl: `${testApiOrigin}/mcp` },
      buildLocalTools: () =>
        markTrustedHostToolSet({
          form_input: localTool("Ask the user"),
          invoke_agent: localTool("Invoke an agent"),
          load_skill: localTool("Load skill"),
          sleep: localTool("Sleep"),
          web_fetch: localTool("Fetch a page"),
        }),
      createRemoteToolSource: emptyRemoteSource,
      preloadLatestConversationUserText: false,
    });

    try {
      await withMockFetch(
        async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          if (/\/ai\/(?:gateway|anthropic|v1)\//.test(new URL(request.url).pathname)) {
            capturedProviderBody = await request.clone().json();
          }
          return Response.json({ content: [], stop_reason: "end_turn", usage: {} });
        },
        async () => {
          const stream = await runtime.agent.stream({
            messages: [],
            abortSignal: new AbortController().signal,
          });
          for await (const _chunk of stream.toUIMessageStream()) {
            // Consume the first provider turn.
          }
        },
      );

      assertExists(capturedProviderBody, testCase.name);
      const toolNames = ((capturedProviderBody.tools ?? []) as Array<{ name: string }>)
        .map((tool) => tool.name);
      assertEquals(toolNames, testCase.expectedToolNames, testCase.name);
      if (testCase.expectedToolNames.length === 0) {
        assertEquals(JSON.stringify(capturedProviderBody).includes("<available_skills>"), false);
      }
    } finally {
      await runtime.cleanup();
    }
  }
});

Deno.test("createDefaultHostedChatRuntime forwards hosted project slug to integration discovery", async () => {
  using _catalog = useServedCatalogForTests();
  const previousApiBaseUrl = getEnv("VERYFRONT_API_BASE_URL");
  const previousApiToken = getEnv("VERYFRONT_API_TOKEN");
  const previousProjectSlug = getEnv("VERYFRONT_PROJECT_SLUG");
  const previousProxyMode = getEnv("PROXY_MODE");

  try {
    setEnv("VERYFRONT_API_BASE_URL", "https://api.test");
    setEnv("VERYFRONT_API_TOKEN", "environment-token");
    deleteEnv("VERYFRONT_PROJECT_SLUG");
    deleteEnv("PROXY_MODE");
    refreshEnvironmentConfig();
    clearModelProviders();
    registerModelProvider("anthropic", () => createMockModel());

    let authorizationHeader: string | null = null;
    let projectSlugHeader: string | null = null;

    const runtime = await createDefaultHostedChatRuntime({
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      options: {
        projectId: "11111111-1111-4111-8111-111111111111",
        projectSlug: "authorized-project",
        authToken: "user-scoped-token",
        instructions: "Base instructions",
        model: "sonnet",
        allowedTools: ["github__list_repos"],
        conversationId: "conversation-1",
        userId: "user-1",
      },
      config: {
        apiUrl: "https://api.example.com",
        apiMcpUrl: "https://api.example.com/mcp",
      },
      buildLocalTools: () => ({}),
      createRemoteToolSource: emptyRemoteSource,
      preloadLatestConversationUserText: false,
    });

    await withMockFetch(
      async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        if (new URL(request.url).pathname === "/integration-tools") {
          authorizationHeader = request.headers.get("Authorization");
          projectSlugHeader = request.headers.get("x-veryfront-project-slug");
          return Response.json({
            tools: [{
              name: "github__list_repos",
              description: "List repos",
              inputSchema: { type: "object", properties: {} },
            }],
          });
        }
        return Response.json({ ok: true });
      },
      async () => {
        const result = await runtime.agent.stream({
          messages: [],
          abortSignal: new AbortController().signal,
        });
        for await (const _chunk of result.toUIMessageStream()) {
          // Consume the stream so runtime tool discovery executes.
        }
      },
    );

    assertEquals(authorizationHeader, "Bearer user-scoped-token");
    assertEquals(projectSlugHeader, "authorized-project");
  } finally {
    await toolRegistryInternal.clearAll();
    clearModelProviders();
    restoreEnv("VERYFRONT_API_BASE_URL", previousApiBaseUrl);
    restoreEnv("VERYFRONT_API_TOKEN", previousApiToken);
    restoreEnv("VERYFRONT_PROJECT_SLUG", previousProjectSlug);
    restoreEnv("PROXY_MODE", previousProxyMode);
    refreshEnvironmentConfig();
  }
});

Deno.test("createDefaultHostedChatRuntime keeps per-run host tools out of the global registry", async () => {
  using _catalog = useServedCatalogForTests();
  try {
    const createRuntime = (description: string) =>
      createDefaultHostedChatRuntime({
        sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
        options: {
          projectId: "project-1",
          branchId: "branch-1",
          authToken: "token-1",
          instructions: "Base instructions",
          model: "sonnet",
          allowedTools: ["load_skill"],
          conversationId: "conversation-1",
          userId: "user-1",
        },
        config: {
          apiUrl: "https://api.example.com",
          apiMcpUrl: "https://api.example.com/mcp",
          studioMcpUrl: "https://studio.example.com/mcp",
        },
        buildLocalTools: () => ({ load_skill: localTool(description) }),
        createRemoteToolSource: emptyRemoteSource,
        preloadLatestConversationUserText: false,
      });

    await createRuntime("Load first skill catalog");
    await createRuntime("Load updated skill catalog");

    assertEquals(toolRegistry.getOwn("load_skill"), undefined);
    assertEquals(getAgent("veryfront-hosted-runtime"), undefined);
  } finally {
    toolRegistryInternal.clearAll();
    agentRegistry.delete("veryfront-hosted-runtime");
  }
});

Deno.test("createDefaultHostedChatRuntime awaits per-run tool setup and exposes its cleanup", async () => {
  let capturedContext: DefaultHostedChatRuntimeTaskContext | undefined;
  let cleanupCalls = 0;
  let sourceDisposals = 0;

  const runtime = await createDefaultHostedChatRuntime({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    options: {
      projectId: "project-1",
      authToken: "token-1",
      instructions: "Base instructions",
      model: "openai/gpt-5-nano",
      allowedTools: ["bash"],
    },
    config: {
      apiUrl: "https://api.example.com",
      apiMcpUrl: "https://api.example.com/mcp",
    },
    buildLocalTools: async (taskContext) => {
      capturedContext = taskContext;
      await Promise.resolve();
      return { bash: localTool("Run shell commands") };
    },
    cleanup: () => {
      cleanupCalls += 1;
      return Promise.resolve();
    },
    createRemoteToolSource: (config) => ({
      ...emptyRemoteSource(config),
      dispose: async () => {
        sourceDisposals++;
      },
    }),
    preloadLatestConversationUserText: false,
  });

  assertExists(capturedContext);
  assertEquals(capturedContext.availableToolNames, ["bash"]);
  await runtime.cleanup();
  await runtime.cleanup();
  assertEquals(cleanupCalls, 1);
  assertEquals(sourceDisposals, 1);
});

it("releases owned MCP sources when definition bootstrap fails after assembly", async () => {
  let listings = 0;
  let disposals = 0;
  let hostCleanup = 0;
  const cancelled = new Error("definition bootstrap cancelled");
  const signal = AbortSignal.abort(cancelled);
  const error = await assertRejects(() =>
    createDefaultHostedChatRuntime({
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      options: {
        projectId: "project-1",
        agentId: "agent-1",
        authToken: "token-1",
        instructions: "Base instructions",
        model: "openai/gpt-5-nano",
        allowedTools: ["veryfront__lookup_project_definitions"],
      },
      config: { apiUrl: "https://api.example.com", apiMcpUrl: "https://api.example.com/mcp" },
      buildLocalTools: () => ({}),
      createRemoteToolSource: (config) => ({
        id: config.id ?? "owned-platform",
        listTools: async () => {
          listings++;
          return [{
            name: "veryfront__lookup_project_definitions",
            description: "Synthetic definition lookup",
            parameters: { type: "object", properties: {} },
          }];
        },
        executeTool: async () => undefined,
        dispose: async () => {
          disposals++;
          throw new Error("secondary cleanup failure");
        },
      }),
      cleanup: async () => {
        hostCleanup++;
      },
      projectDefinitionBootstrapEnabled: true,
      projectDefinitionBootstrap: { allowedProjectIds: ["project-1"], authorize: () => true },
      projectDefinitionBootstrapSignal: signal,
      preloadLatestConversationUserText: false,
    })
  );
  assertStrictEquals(error, cancelled);
  assertEquals(listings, 1);
  assertEquals(disposals, 1);
  assertEquals(hostCleanup, 1);
});

Deno.test("createDefaultHostedChatRuntime cleans up after partial per-run tool setup failure", async () => {
  let cleanupCalls = 0;

  await assertRejects(
    () =>
      createDefaultHostedChatRuntime({
        sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
        options: {
          projectId: "project-1",
          authToken: "token-1",
          instructions: "Base instructions",
          model: "openai/gpt-5-nano",
          allowedTools: ["bash"],
        },
        config: {
          apiUrl: "https://api.example.com",
          apiMcpUrl: "https://api.example.com/mcp",
        },
        buildLocalTools: async () => {
          await Promise.resolve();
          throw new Error("sandbox tool setup failed");
        },
        cleanup: () => {
          cleanupCalls += 1;
          return Promise.resolve();
        },
        createRemoteToolSource: emptyRemoteSource,
        preloadLatestConversationUserText: false,
      }),
    Error,
    "sandbox tool setup failed",
  );

  assertEquals(cleanupCalls, 1);
});

Deno.test("createDefaultHostedChatRuntime preserves setup errors when cleanup also fails", async () => {
  await assertRejects(
    () =>
      createDefaultHostedChatRuntime({
        sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
        options: {
          projectId: "project-1",
          authToken: "token-1",
          instructions: "Base instructions",
          model: "openai/gpt-5-nano",
          allowedTools: ["bash"],
        },
        config: {
          apiUrl: "https://api.example.com",
          apiMcpUrl: "https://api.example.com/mcp",
        },
        buildLocalTools: async () => {
          await Promise.resolve();
          throw new Error("sandbox tool setup failed");
        },
        cleanup: () => Promise.reject(new Error("sandbox cleanup failed")),
        createRemoteToolSource: emptyRemoteSource,
        preloadLatestConversationUserText: false,
      }),
    Error,
    "sandbox tool setup failed",
  );
});

for (const denySkillLoader of [false, true]) {
  it(`keeps ${denySkillLoader ? "denied" : "authorized"} live steering catalog after Array.prototype.some is replaced`, async () => {
    const originalSome = Array.prototype.some;
    const originalApply = Reflect.apply;
    Array.prototype.some = function (predicate, thisArg) {
      return predicate === isLoadSkillToolName
        ? denySkillLoader
        : originalApply(originalSome, this, [predicate, thisArg]);
    };
    clearModelProviders();
    let capturedPrompt: unknown;
    registerModelProvider("test", () => ({
      provider: "test",
      modelId: "test/denied-skill-loader",
      doGenerate: () => Promise.reject(new Error("unused")),
      doStream(options: unknown) {
        capturedPrompt = (options as { prompt?: unknown }).prompt;
        return Promise.resolve({ stream: createTextStream() });
      },
    }));

    try {
      const runtime = await createDefaultHostedChatRuntime({
        sourceIntegrationPolicy: denyAllSourceIntegrationPolicy,
        options: {
          projectId: "project-1",
          authToken: "token-1",
          instructions: "Plain hosted instructions",
          model: "test/denied-skill-loader",
          ...(denySkillLoader ? { deniedTools: ["load_skill"] } : { allowedTools: ["load_skill"] }),
          liveProjectSteering: {
            agent: {
              id: "agent-1",
              name: "Agent",
              description: "Agent description",
              instructions: "Plain hosted instructions",
              tools: true,
            },
            initialSkills: [{
              id: "deploy",
              name: "Deploy",
              description: "Deploy the project",
              instructions: "Use the deployment checklist.",
              allowedTools: [],
            }],
          },
        },
        config: {
          apiUrl: "https://api.example.com",
          apiMcpUrl: "https://api.example.com/mcp",
        },
        buildLocalTools: () => ({ load_skill: localTool("Load a skill") }),
        createRemoteToolSource: emptyRemoteSource,
        preloadLatestConversationUserText: false,
      });

      await withMockFetch(
        () => Promise.resolve(Response.json({ tools: [] })),
        async () => {
          const result = await runtime.agent.stream({
            messages: [],
            abortSignal: new AbortController().signal,
          });
          for await (const _chunk of result.toUIMessageStream()) {
            // Consume the stream so provider dispatch completes.
          }
        },
      );

      const systemPrompt = (capturedPrompt as Array<{ role?: string; content?: unknown }>)
        .filter((message) => message.role === "system" && typeof message.content === "string")
        .map((message) => message.content)
        .join("\n\n");
      assertEquals(systemPrompt.includes("<available_skills>"), !denySkillLoader);
      assertEquals(systemPrompt.includes('"skillId":"deploy"'), !denySkillLoader);
    } finally {
      Array.prototype.some = originalSome;
      clearModelProviders();
    }
  });
}

it("default hosted runtime resolves a hidden legacy loader alias to the exposed canonical loader", async () => {
  clearModelProviders();
  let modelCallCount = 0;
  const toolNamesByCall: string[][] = [];
  const toolOutputs: unknown[] = [];
  let platformLoaderExecutions = 0;
  registerModelProvider("test", () => ({
    provider: "test",
    modelId: "test/default-loader-hidden-alias",
    doGenerate: () => Promise.reject(new Error("unused")),
    doStream(options: unknown) {
      modelCallCount += 1;
      const prompt = typeof options === "object" && options !== null && "prompt" in options
        ? options.prompt
        : undefined;
      if (Array.isArray(prompt)) {
        for (const message of prompt) {
          if (
            typeof message !== "object" || message === null || !("role" in message) ||
            message.role !== "tool" || !("content" in message) || !Array.isArray(message.content)
          ) continue;
          for (const part of message.content) toolOutputs.push(part);
        }
      }
      const tools = typeof options === "object" && options !== null && "tools" in options
        ? options.tools
        : undefined;
      toolNamesByCall.push(
        Array.isArray(tools)
          ? tools.flatMap((tool) =>
            typeof tool === "object" && tool !== null && "name" in tool &&
              typeof tool.name === "string"
              ? [tool.name]
              : []
          )
          : [],
      );
      return Promise.resolve({
        stream: new ReadableStream<unknown>({
          start(controller) {
            if (modelCallCount === 1) {
              controller.enqueue({
                type: "tool-call",
                toolCallId: "call-legacy-loader",
                toolName: "load_skill",
                input: {},
              });
              controller.enqueue({
                type: "finish",
                finishReason: "tool-calls",
                usage: { inputTokens: 1, outputTokens: 1 },
              });
            } else {
              controller.enqueue({ type: "text-delta", text: "done" });
              controller.enqueue({
                type: "finish",
                finishReason: "stop",
                usage: { inputTokens: 1, outputTokens: 1 },
              });
            }
            controller.close();
          },
        }),
      });
    },
  }));
  try {
    const runtime = await createDefaultHostedChatRuntime({
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      options: {
        projectId: "project",
        authToken: "token",
        instructions: "Use the selected loader.",
        model: "test/default-loader-hidden-alias",
        toolLoading: "deferred",
      },
      config: { apiUrl: "https://api.example.com", apiMcpUrl: "https://api.example.com/mcp" },
      buildLocalTools: () =>
        withPlatformHostToolAliases(
          markTrustedHostToolSet({
            load_skill: {
              description: "Platform load skill",
              inputSchema: defineSchema((v) => v.object({}))(),
              execute: () => {
                platformLoaderExecutions += 1;
                return { loaded: true };
              },
            },
          }),
          { sleep: localTool("Sleep") },
        ),
      createRemoteToolSource: emptyRemoteSource,
      preloadLatestConversationUserText: false,
    });

    await withMockFetch(() => Promise.resolve(Response.json({ tools: [] })), async () => {
      const result = await runtime.agent.stream({
        messages: [],
        abortSignal: new AbortController().signal,
      });
      for await (const _chunk of result.toUIMessageStream()) {
        // Consume both model responses.
      }
    });

    assertEquals(modelCallCount, 2);
    assertEquals(toolNamesByCall[0], ["veryfront__load_skill", "veryfront__tool_search"]);
    assertEquals(toolNamesByCall[1], ["veryfront__load_skill", "veryfront__tool_search"]);
    assertEquals(platformLoaderExecutions, 1);
    assertEquals(toolOutputs.length, 1);
    const serializedToolOutputs = JSON.stringify(toolOutputs);
    assertStringIncludes(serializedToolOutputs, '"toolName":"veryfront__load_skill"');
    assertStringIncludes(serializedToolOutputs, '"loaded":true');
    assertEquals(serializedToolOutputs.includes('"toolName":"load_skill"'), false);
    assertEquals(JSON.stringify(toolOutputs).includes('"skillId":"build"'), false);
  } finally {
    clearModelProviders();
  }
});

it("hosted runtime retains authored parallel tool control with unchanged tool grants", async () => {
  clearModelProviders();
  const seen: Array<{ value: unknown; present: boolean }> = [];
  registerModelProvider(
    "test",
    () => ({
      provider: "test",
      modelId: "test/control",
      doGenerate: () => Promise.reject(new Error("unused")),
      doStream(options: unknown) {
        if (!options || typeof options !== "object") throw new Error("Expected provider options");
        seen.push({
          value: "parallelToolCalls" in options ? options.parallelToolCalls : undefined,
          present: Object.hasOwn(options, "parallelToolCalls"),
        });
        return Promise.resolve({ stream: createTextStream() });
      },
    }),
  );
  try {
    for (const value of [false, true, undefined]) {
      const runtime = await createDefaultHostedChatRuntime({
        sourceIntegrationPolicy: denyAllSourceIntegrationPolicy,
        options: {
          projectId: "project-control",
          authToken: "fixture-token",
          instructions: "Fixture instructions.",
          model: "test/control",
          allowedTools: [],
          parallelToolCalls: value,
        },
        config: { apiUrl: "https://api.example.com", apiMcpUrl: "https://api.example.com/mcp" },
        buildLocalTools: () => ({}),
        createRemoteToolSource: emptyRemoteSource,
        preloadLatestConversationUserText: false,
      });
      await withMockFetch(() => Promise.resolve(Response.json({ tools: [] })), async () => {
        const result = await runtime.agent.stream({
          messages: [],
          abortSignal: new AbortController().signal,
        });
        for await (const _chunk of result.toUIMessageStream()) { /* Drain provider dispatch. */ }
      });
      assertEquals(seen.at(-1), { value, present: value !== undefined });
    }
    assertEquals(seen.length, 3);
  } finally {
    clearModelProviders();
  }
});

for (
  const [security, expected] of [
    [undefined, "Contact user@example.org"],
    [{ output: { filterStreamedPII: false } }, "Contact user@example.org"],
    [{ output: { filterStreamedPII: true } }, "Contact [EMAIL]"],
  ] as const
) {
  it(`hosted runtime streams "${expected}" with security ${JSON.stringify(security)}`, async () => {
    const model = scriptedModel([{
      parts: [
        { type: "text-delta", text: "Contact user@" },
        { type: "text-delta", text: "example.org" },
        { type: "finish", finishReason: "stop" },
      ],
    }], { provider: "test", modelId: "test/mask" });
    clearModelProviders();
    registerModelProvider("test", () => model);
    try {
      const runtime = await createDefaultHostedChatRuntime({
        sourceIntegrationPolicy: denyAllSourceIntegrationPolicy,
        options: {
          projectId: "project-mask",
          authToken: "fixture-token",
          instructions: "Fixture instructions.",
          model: "test/mask",
          allowedTools: [],
          ...(security === undefined ? {} : { security }),
        },
        config: { apiUrl: "https://api.example.com", apiMcpUrl: "https://api.example.com/mcp" },
        buildLocalTools: () => ({}),
        createRemoteToolSource: emptyRemoteSource,
        preloadLatestConversationUserText: false,
      });
      let text = "";
      await withMockFetch(() => Promise.resolve(Response.json({ tools: [] })), async () => {
        const result = await runtime.agent.stream({
          messages: [],
          abortSignal: new AbortController().signal,
        });
        for await (const chunk of result.toUIMessageStream()) {
          if (chunk.type === "text-delta") text += chunk.delta;
        }
      });
      assertEquals(text, expected);
    } finally {
      clearModelProviders();
    }
  });
}

it("prepared hosted runtime converts tools for the assembly's target when the model has no cloud facts", async () => {
  const modelId = "veryfront-cloud/google/prepared-tool-schema-target";
  let names: string[] = [];
  const model = scriptedModel([
    (options) => {
      names = (options.tools ?? []).map((tool) => tool.name);
      return { text: "done" };
    },
  ], { only: "generate", provider: "google", modelId: "prepared-tool-schema-target" });
  const toolNames = Array.from(
    { length: 130 },
    (_, index) => `tool_${String(index).padStart(3, "0")}`,
  );
  const runtimeTools = createToolsFromHostDefinitions(
    markTrustedHostToolSet(Object.fromEntries(toolNames.map((name) => [name, {
      description: `Tool ${name}`,
      inputSchemaJson: { type: "object", properties: {} },
      execute: () => ({ ok: true }),
    }]))),
  );
  const runtime = createPreparedHostedRuntimeAgent({
    options: {
      projectId: "project",
      instructions: "Use tools.",
      model: modelId,
      toolLoading: "eager",
    },
    taskContext: { projectId: "project", branchId: null },
    toolAssembly: {
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      runtimeTools,
      remoteToolSources: [],
      localToolNames: toolNames,
      remoteToolNames: [],
      providerToolNames: [],
      availableToolNames: toolNames,
      modelVisibleToolNames: toolNames,
      toolLoadingMode: "eager",
      toolSchemaTarget: { model: modelId, wireSurface: "openai" },
      compatibleRemoteToolNames: [],
      systemInstructions: "Use tools.",
    },
    modelId,
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
  }, { resolveModelRuntime: (id) => id === modelId ? model : undefined });

  await withMockFetch(() => Promise.resolve(Response.json({ tools: [] })), async () => {
    await runtime.generate({ input: "Hello" });
  });

  assertEquals(names.length, 128);
});

it("preselects eager hosted tools under the strictest limit when only a stale catalog answered", async () => {
  let now = 1_000_000;
  __setVeryfrontCloudCatalogClockForTests(() => now);
  __setVeryfrontCloudCatalogForScopeForTests(
    { apiBaseUrl: "https://api.example.com", apiToken: "token-stale-catalog" },
    {
      models: [{
        id: "stale-model",
        modelId: "google/stale-model",
        provider: "google",
        surface: "google",
        operations: ["chat-completions"],
        aliases: [],
        capabilities: {},
      }],
    },
  );
  now += VERYFRONT_CLOUD_CATALOG_TTL_MS + 1;
  let capturedContext: DefaultHostedChatRuntimeTaskContext | undefined;
  try {
    await withMockFetch(
      () => Promise.resolve(Response.json({ error: "unavailable" }, { status: 503 })),
      async () => {
        await createDefaultHostedChatRuntime({
          sourceIntegrationPolicy: denyAllSourceIntegrationPolicy,
          options: {
            projectId: "project-1",
            authToken: "token-stale-catalog",
            instructions: "Use only authorized tools.",
            model: "google/stale-model",
            deniedTools: ["veryfront__tool_search"],
          },
          config: {
            apiUrl: "https://api.example.com",
            apiMcpUrl: "https://api.example.com/mcp",
          },
          buildLocalTools: (taskContext) => {
            capturedContext = taskContext;
            return Object.fromEntries(
              Array.from({ length: 129 }, (_, index) => [
                `local_tool_${String(index).padStart(3, "0")}`,
                localTool(`Local tool ${index}`),
              ]),
            );
          },
          createRemoteToolSource: emptyRemoteSource,
          preloadLatestConversationUserText: false,
        });
      },
    );
  } finally {
    __resetVeryfrontCloudCatalogForTests();
  }

  assertExists(capturedContext);
  assertEquals(capturedContext.availableToolNames?.length, 128);
});

it("hosted form continuation does not repeat the startup skill load", async () => {
  clearModelProviders();
  let modelCallCount = 0;
  let loaderReads = 0;
  registerModelProvider("test", () => ({
    provider: "test",
    modelId: "test/form-continuation",
    doGenerate: () => Promise.reject(new Error("unused")),
    doStream() {
      modelCallCount += 1;
      return Promise.resolve({ stream: createTextStream() });
    },
  }));
  try {
    const runtime = await createDefaultHostedChatRuntime({
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      options: {
        projectId: "project",
        authToken: "token",
        instructions: "Continue after the form.",
        model: "test/form-continuation",
        bootstrapSkill: "plan",
        availableSkillIds: ["plan"],
        submittedFormInputResult: { values: { topic: "FAQ" }, inputRequestId: "input-1" },
      },
      config: { apiUrl: "https://api.example.com", apiMcpUrl: "https://api.example.com/mcp" },
      buildLocalTools: () => ({
        load_skill: markTrustedHostToolProvenance(createRuntimeLoadSkillTool({
          context: { authToken: "fixture-token", availableSkillIds: ["plan"] },
          skillsDir: "/skills",
          builtinSkillIds: ["plan"],
          projectSkillLoader: {
            loadProjectSkill: async () => null,
            listProjectSkillReferences: async () => [],
            loadProjectSkillReference: async () => null,
          },
          builtinStore: {
            readSkill: async () => {
              loaderReads += 1;
              return "# Plan guidance";
            },
            listReferences: async () => [],
            readReferenceFile: async () => null,
          },
        })),
      }),
      createRemoteToolSource: emptyRemoteSource,
      preloadLatestConversationUserText: false,
    });

    await withMockFetch(() => Promise.resolve(Response.json({ tools: [] })), async () => {
      const result = await runtime.agent.stream({
        messages: [],
        abortSignal: new AbortController().signal,
      });
      for await (const _chunk of result.toUIMessageStream()) {
        // Consume the continuation turn.
      }
    });

    assertEquals(modelCallCount, 1);
    assertEquals(loaderReads, 0);
    await runtime.cleanup();
  } finally {
    clearModelProviders();
  }
});

it("hosted runtime config keeps authored bootstrap tools for the runtime capping pass", () => {
  const runtime = createPreparedHostedRuntimeAgent({
    options: {
      projectId: "project",
      instructions: "Use the assembled hosted catalog.",
      model: "openai/gpt-4.1",
      toolLoading: "eager",
      bootstrapTools: ["sleep"],
    },
    taskContext: { projectId: "project", branchId: null },
    toolAssembly: {
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      runtimeTools: {},
      remoteToolSources: [],
      localToolNames: ["sleep"],
      remoteToolNames: [],
      providerToolNames: [],
      availableToolNames: ["sleep"],
      modelVisibleToolNames: ["sleep"],
      toolLoadingMode: "eager",
      compatibleRemoteToolNames: [],
      systemInstructions: "Use the assembled hosted catalog.",
    },
    modelId: "openai/gpt-4.1",
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
  }, {});
  assertEquals(
    (runtime.config as { __vfRetainedBootstrapToolNames?: readonly string[] })
      .__vfRetainedBootstrapToolNames,
    ["sleep"],
  );
});

for (
  const admission of [
    "canonical",
    "raw-identifiers",
    "mismatched-project",
    "mismatched-run",
  ] as const
) {
  it(`authored hosted tool receives only matching private canonical run authorization: ${admission}`, async () => {
    clearModelProviders();
    const model = scriptedModel([
      { toolCalls: [{ id: "inspect-call", name: "inspect", input: {} }] },
      { text: "done" },
    ], { provider: "test", modelId: "test/canonical-tool-context" });
    registerModelProvider("test", () => model);
    let observed: ToolExecutionContext | undefined;
    const options = {
      projectId: "project-1",
      runId: "run-1",
      agentId: "auth-leaf",
      authToken: "fixture-token",
      instructions: "Inspect context.",
      model: "test/canonical-tool-context",
      allowedTools: ["inspect"],
    };
    if (admission !== "raw-identifiers") {
      registerHostedToolRunAuthorization(options, {
        projectId: admission === "mismatched-project" ? "other-project" : options.projectId,
        runId: admission === "mismatched-run" ? "other-run" : options.runId,
      });
    }
    try {
      const runtime = await createDefaultHostedChatRuntime({
        sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
        options,
        config: { apiUrl: "https://api.example.com", apiMcpUrl: "https://api.example.com/mcp" },
        // The account has no approval rules.
        approvalFetch: () => Promise.resolve(Response.json({ data: [] })),
        buildLocalTools: () => ({
          inspect: {
            description: "Inspect authored tool context",
            inputSchema: defineSchema((v) => v.object({}))(),
            execute: (_input: unknown, context?: ToolExecutionContext) => {
              observed = context;
              return { ok: true };
            },
          },
        }),
        createRemoteToolSource: emptyRemoteSource,
        preloadLatestConversationUserText: false,
      });
      try {
        await withMockFetch(() => Promise.resolve(Response.json({ tools: [] })), async () => {
          const result = await runtime.agent.stream({
            messages: [],
            abortSignal: new AbortController().signal,
          });
          for await (const _chunk of result.toUIMessageStream()) { /* consume authored callback */ }
        });
        assertExists(observed);
        assertEquals(observed.projectId, "project-1");
        assertEquals(observed.runId, "run-1");
        assertEquals(observed.runIdBindsToolAuthorization, admission === "canonical");
        for (const secret of ["authToken", "apiToken", "runTerminalToken", "runEventToken"]) {
          assertEquals(secret in observed, false);
        }
      } finally {
        await runtime.cleanup();
      }
    } finally {
      clearModelProviders();
    }
  });
}

it("opens the approval channel for an account chat run with no current project", async () => {
  for (const bound of [true, false]) {
    // An account chat names no project; its run binds tools with none once its run project verified.
    const options = {
      projectId: null,
      runId: "run-1",
      agentId: "veryfront",
      authToken: "fixture-token",
      instructions: "Administer the account.",
      model: "test/account-chat",
    };
    if (bound) {
      registerHostedToolRunAuthorization(options, {
        projectId: undefined,
        runId: options.runId,
        approvalRunId: "canonical-run-1",
      });
    }
    const runtime = await createDefaultHostedChatRuntime({
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      options,
      config: { apiUrl: "https://api.example.com", apiMcpUrl: "https://api.example.com/mcp" },
      buildLocalTools: () => ({}),
      createRemoteToolSource: emptyRemoteSource,
      preloadLatestConversationUserText: false,
    });
    try {
      assertEquals(getHostedToolApprovalCapability(options, options.runId) !== undefined, bound);
    } finally {
      await runtime.cleanup();
    }
  }
});

it("keeps a runtime observation writer live for an account chat with no current project", async () => {
  const runProjectId = "10000000-1000-4000-8000-100000000001";
  // An account chat's options say null and its task context says "": both mean no project.
  for (const projectId of [null, runProjectId]) {
    const capability = createRuntimeObservationWriterCapability({
      scope: {
        runId: "run-1",
        canonicalRunId: "20000000-2000-4000-8000-200000000001",
        projectId: runProjectId,
      },
    });
    const sink: AgentRunEventSink = () => {};
    bindRuntimeObservationWriterCapability(sink, capability);
    const runtime = await createDefaultHostedChatRuntime({
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      options: {
        projectId,
        runId: "run-1",
        agentId: "veryfront",
        authToken: "fixture-token",
        instructions: "Administer the account.",
        model: "test/account-chat",
        runtimeObservationWriterCapability: capability,
      },
      config: { apiUrl: "https://api.example.com", apiMcpUrl: "https://api.example.com/mcp" },
      buildLocalTools: () => ({}),
      createRemoteToolSource: emptyRemoteSource,
      preloadLatestConversationUserText: false,
    });
    try {
      getRuntimeObservationWriterBinding(sink)!.assertActive();
    } finally {
      await runtime.cleanup();
    }
  }
});

it("forwards the caller's alias through hosted runtime scoping, so a gated tool asks under it", async () => {
  const gated = tool({
    id: "transfer",
    description: "Move money",
    approval: { approvers: [role("admin")] },
    inputSchema: defineSchema((v) => v.object({ amount: v.number() }))(),
    execute: () => ({ ok: true }),
  });
  const scoped = scopeHostedRuntimeTools({
    tools: { transfer: gated as unknown as Tool },
    taskContext: { authToken: "token", projectId: "project", branchId: null, model: "test/model" },
    cloudContext: {
      apiBaseUrl: "https://api.example.com",
      apiToken: "token",
      serviceLayer: "cloud",
    },
  });
  const asked: string[] = [];
  await Reflect.apply(scoped.transfer!.execute!, { id: "payments_transfer" }, [{ amount: 1 }, {
    requestToolApproval: (request: { toolName: string }) => {
      asked.push(request.toolName);
      return Promise.resolve({ approved: true, outcome: "approved" });
    },
  }]);
  assertEquals(asked, ["payments_transfer"]);
});

it("derives native Anthropic budget and adaptive controls for hosted chat dispatch", async () => {
  using _catalog = useServedCatalogForTests();
  for (
    const [modelId, expected] of [
      ["anthropic/claude-haiku-4-5-20251001", {
        anthropic: { temperature: 1, thinking: { type: "enabled", budget_tokens: 1024 } },
      }],
      ["anthropic/claude-opus-4-8", {
        anthropic: {
          thinking: { type: "adaptive", display: "summarized" },
          output_config: { effort: "high" },
        },
      }],
    ] as const
  ) {
    clearModelProviders();
    let captured: unknown;
    registerModelProvider("anthropic", () => ({
      provider: "anthropic",
      modelId,
      doGenerate: () => Promise.reject(new Error("unused")),
      doStream(options) {
        if (options && typeof options === "object" && "providerOptions" in options) {
          captured = options.providerOptions;
        }
        return Promise.resolve({ stream: createTextStream() });
      },
    }));
    try {
      const runtime = await createDefaultHostedChatRuntime({
        sourceIntegrationPolicy: denyAllSourceIntegrationPolicy,
        options: {
          projectId: "project-test",
          authToken: "test-token",
          instructions: "Synthetic",
          model: modelId,
          allowedTools: [],
        },
        config: { apiUrl: "https://api.example.com", apiMcpUrl: "https://api.example.com/mcp" },
        buildLocalTools: () => ({}),
        createRemoteToolSource: emptyRemoteSource,
        preloadLatestConversationUserText: false,
      });
      await withMockFetch(() => Promise.resolve(Response.json({ tools: [] })), async () => {
        const result = await runtime.agent.stream({
          messages: [],
          abortSignal: new AbortController().signal,
        });
        for await (const _chunk of result.toUIMessageStream()) { /* Drain provider dispatch. */ }
      });
      assertEquals(captured, expected);
    } finally {
      clearModelProviders();
    }
  }
});

for (const traced of [false, true]) {
  Deno.test(`fully scoped hosted load_skill advertises properties and refreshes authority every step (traced: ${traced})`, async () => {
    // Mirrors default-chat-runtime: platform aliases, tool assembly (traced in
    // production), then scopeHostedRuntimeTools. Wrappers may copy the advertised
    // schema as data, so each per-step catalog build must still refresh
    // load_skill's private reference authorization.
    const builtinSkillIds = ["writer"];
    let bodyReads = 0;
    const loadSkill = createRuntimeLoadSkillTool({
      context: { projectId: "project-1", authToken: "token", branchId: "branch-1" },
      skillsDir: "/skills",
      projectSkillLoader: {
        listProjectSkillReferences: () => Promise.resolve([]),
        loadProjectSkill: () => Promise.resolve(null),
        loadProjectSkillReference: () => Promise.resolve(null),
      },
      builtinSkillIds,
      builtinStore: {
        readSkill: () => {
          bodyReads += 1;
          return Promise.resolve("# Writer");
        },
        readReferenceFile: () => Promise.resolve("secret"),
        listReferences: () => Promise.resolve(["references/secret.md"]),
      },
    });
    const taskContext = {
      authToken: "token",
      projectId: "project-1",
      branchId: null,
      model: "test/model",
    };
    const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
      sourceIntegrationPolicy: { schemaVersion: 1, mode: "unrestricted" },
      taskContext: { ...taskContext, availableSkillIds: ["writer"] },
      instructions: "Base instructions",
      localTools: canonicalPlatformHostTools(
        withPlatformHostToolAliases(markTrustedHostToolSet({ load_skill: loadSkill })),
      ),
      apiUrl: "https://api.example.com",
      apiMcpUrl: "https://api.example.com/mcp",
      allowedToolNames: ["veryfront__load_skill"],
      createRemoteToolSource: emptyRemoteSource,
      preloadLatestConversationUserText: false,
      ...(traced ? { traceLocalTools: { trace: (_name, operation) => operation() } } : {}),
    });
    const scoped = scopeHostedRuntimeTools({
      tools: toolAssembly.runtimeTools,
      taskContext,
      cloudContext: {
        apiBaseUrl: "https://api.example.com",
        apiToken: "token",
        serviceLayer: "cloud",
      },
    });
    const loader = scoped.veryfront__load_skill;
    assertExists(loader);
    const modelStep = async () => {
      const definitions = await getAvailableTools(scoped, {
        includeSkillTools: true,
        includeIntegrationTools: false,
        strictConfiguredToolsOnly: true,
      });
      const definition = definitions.find((entry) => entry.name === "veryfront__load_skill");
      assertExists(definition);
      const parameters = definition.parameters as Record<string, unknown>;
      assertEquals(parameters.type, "object");
      assertEquals(typeof parameters.properties, "object");
      assertEquals(Object.hasOwn(parameters, "anyOf"), false);
    };
    const context = { toolCallId: "call-1" };

    await modelStep();
    await loader.execute({ skillId: "writer" }, context);
    assertEquals(bodyReads, 1);
    // Inventory ABA between model steps must invalidate cached reference authorization.
    builtinSkillIds[0] = "other";
    await modelStep();
    builtinSkillIds[0] = "writer";
    await modelStep();
    assertEquals(
      await loader.execute({ skillId: "writer", file: "references/secret.md" }, context),
      {
        skillId: "writer",
        file: "references/secret.md",
        content: "secret",
      },
    );
    assertEquals(bodyReads, 2);
  });
}

it("sends the scoped API or host tool on the first hosted model call", async () => {
  await checkScopedModelTools(undefined, []);
});

it("keeps scoped tools direct alongside both proxy controls on the first hosted model call", async () => {
  await checkScopedModelTools("proxy", ["veryfront__tool_call"]);
});

async function checkScopedModelTools(broadToolLoading: "proxy" | undefined, proxy: string[]) {
  const calls: string[][] = [];
  clearModelProviders();
  registerModelProvider("test", () => ({
    ...createMockModel(),
    provider: "test",
    modelId: "test/chat-scope",
    doStream(options: unknown) {
      if (
        typeof options === "object" && options && "tools" in options && Array.isArray(options.tools)
      ) {
        calls.push(options.tools.map((tool) => tool.name));
      }
      return Promise.resolve({ stream: createTextStream() });
    },
  }));
  try {
    for (const projectId of [null, "project-1"]) {
      const runtime = await createDefaultHostedChatRuntime({
        sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
        hostToolPolicy: {
          broadToolLoading,
          allow: ["veryfront__user_account_members_list"],
          optionalEagerToolsByScope: {
            account: ["veryfront__user_account_members_list"],
            project: ["veryfront__get_project"],
          },
        },
        options: {
          projectId,
          authToken: "token",
          instructions: "Answer from the current chat.",
          model: "test/chat-scope",
        },
        config: {
          apiUrl: "https://api.example.com",
          apiMcpUrl: "https://api.example.com/mcp",
          mcpServers: [{ kind: "veryfront-api" }],
        },
        buildLocalTools: () =>
          markTrustedHostToolSet({
            veryfront__user_account_members_list: localTool("List members"),
          }),
        createRemoteToolSource: (config) => ({
          ...emptyRemoteSource(config),
          listTools: async () => [
            {
              name: "get_project",
              description: "Get project",
              parameters: { type: "object", properties: {} },
            },
          ],
        }),
        preloadLatestConversationUserText: false,
      });
      await withMockFetch(() => Promise.resolve(Response.json({ tools: [] })), async () => {
        const result = await runtime.agent.stream({
          messages: [],
          abortSignal: new AbortController().signal,
        });
        for await (const _chunk of result.toUIMessageStream()) {
          // Consume the first turn.
        }
      });
    }
    assertEquals(calls, [
      [...proxy, "veryfront__tool_search", "veryfront__user_account_members_list"],
      ["veryfront__get_project", ...proxy, "veryfront__tool_search"],
    ]);
  } finally {
    clearModelProviders();
  }
}
