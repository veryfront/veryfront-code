import { toolRegistryInternal } from "#veryfront/tool/registry.ts";
import {
  hostedInheritedRunAdmitter,
  registerHostedTerminalCredential,
} from "./terminal-credential.ts";
import type { ParsedHostedChatRequest } from "./chat-request-parser.ts";
import type { AgentSecurityConfig } from "../agent-security-config.ts";
import {
  __registerLogRecordEmitter,
  __resetLogRecordEmitterForTests,
} from "#veryfront/utils/logger/logger.ts";
import { registerModelProvider } from "#veryfront/provider";
import { VeryfrontError } from "#veryfront/errors";
import { markTrustedHostToolProvenance } from "#veryfront/tool/host-tool-provenance.ts";
import "#veryfront/schemas/_test-setup.ts";
import {
  accountRulesOnlyGate,
  bindAccountApprovalRules,
} from "#veryfront/tool/account-approval-rules.ts";
import { schemaToJsonSchema } from "#veryfront/schemas/index.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { HostToolDefinition } from "#veryfront/tool";
import type { CreateSandboxBashTool } from "#veryfront/sandbox";
import type { AgentSystem } from "#veryfront/agent/types.ts";
import { buildChildRunResultSummary } from "../child-run/result-summary.ts";
import { UNCONFIRMED_AGENT_PROJECT_IDENTITY_MESSAGE } from "../project/context.ts";
import {
  createHostedConversationRunChunkMirrorFromCapability,
  createHostedRunEventWriterCapability,
  getActiveHostedRunEventWriterCapability,
  runWithHostedRunEventWriterCapability,
} from "./child-run-event-writer-token.ts";
import {
  createDefaultHostedInvokeAgentTool,
  type DefaultHostedInvokeAgentConfig,
  type DefaultHostedInvokeAgentContext,
  defaultHostedInvokeAgentToolInternals,
  type DefaultHostedInvokeAgentToolOptions,
  type DefaultHostedInvokeAgentTraceAttributes,
  executeDefaultHostedInvokeAgentTool,
  getDefaultHostedInvokeAgentInputSchema,
} from "./default-invoke-agent-tool.ts";
import { getDiscoveredHostTools, resolveHostedChildToolNames } from "./cloud-agent-child-tools.ts";
import { HostedChildAgentResolutionError } from "./project-agent-definition-resolver.ts";

const createBashTool: CreateSandboxBashTool = () => Promise.resolve({ tools: {} });
const DURABLE_CONTEXT_FAILURE_TEXT =
  "invoke_agent failed: invoke_agent requires durable conversation context.";

/** A parent that names a conversation but no run: durable admission has to refuse it. */
const INCOMPLETE_PARENT_CONTEXT: DefaultHostedInvokeAgentContext = {
  authToken: "token-123",
  projectId: "project-123",
  branchId: null,
  model: "sonnet",
  conversationId: "11111111-1111-4111-8111-111111111111",
};

function createTestOptions(input?: {
  context?: DefaultHostedInvokeAgentContext;
  traceAttributes?: DefaultHostedInvokeAgentTraceAttributes[];
  config?: Partial<DefaultHostedInvokeAgentConfig>;
  requireDurableInvokeAgent?: boolean;
  options?: Partial<DefaultHostedInvokeAgentToolOptions<DefaultHostedInvokeAgentContext>>;
}): DefaultHostedInvokeAgentToolOptions<DefaultHostedInvokeAgentContext> {
  const traceAttributes = input?.traceAttributes ?? [];

  return {
    context: input?.context ?? {
      authToken: "token-123",
      projectId: "project-123",
      branchId: null,
      model: "sonnet",
    },
    getConfig: () => ({
      apiUrl: "https://api.example.com",
      apiMcpUrl: "https://api.example.com/mcp",
      studioMcpUrl: "https://studio.example.com/mcp",
      ...input?.config,
    }),
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
    trace: (_operationName, operation) => operation(),
    setTraceAttributes: (attributes) => {
      traceAttributes.push(attributes);
    },
    createBashTool,
    resolveModelId: (model) => `resolved-${model}`,
    resolveProvider: () => "anthropic",
    requireDurableInvokeAgent: input?.requireDurableInvokeAgent,
    ...input?.options,
  };
}

it("getDefaultHostedInvokeAgentInputSchema() accepts child-agent selection", () => {
  assertEquals(
    getDefaultHostedInvokeAgentInputSchema().parse({
      description: "inspect auth",
      prompt: "Inspect auth flow.",
      context: {},
      agent_id: "security-reviewer",
      result_mode: "structured",
    }),
    {
      description: "inspect auth",
      prompt: "Inspect auth flow.",
      context: {},
      agent_id: "security-reviewer",
      result_mode: "structured",
    },
  );
});

it("getDefaultHostedInvokeAgentInputSchema() accepts a model call that omits description", () => {
  // Shape of a real model call, which must reach the child run.
  const modelCall = {
    prompt: "Synthesize the child findings in the root voice.",
    context: { source: "notes" },
    agent_id: "child-agent",
    result_mode: "summary" as const,
  };
  assertEquals(getDefaultHostedInvokeAgentInputSchema().parse(modelCall), modelCall);

  const jsonSchema = schemaToJsonSchema(getDefaultHostedInvokeAgentInputSchema());
  assertEquals(jsonSchema.required?.includes("description") ?? false, false);
  assertEquals(jsonSchema.required?.includes("agent_id"), true);
});

it("invoke_agent resolves a missing description before selecting the child agent", async () => {
  const seenDescriptions: string[] = [];
  const invokeTool = createDefaultHostedInvokeAgentTool(createTestOptions({
    options: {
      resolveChildAgentId: (input) => {
        seenDescriptions.push(input.description);
        throw new Error("stop after child selection");
      },
    },
  }));

  for (
    const call of [
      { prompt: "Synthesize the child findings in the root voice please." },
      { description: "  ", prompt: "Review auth" },
      { description: " inspect auth ", prompt: "Inspect auth flow." },
      { prompt: "   " },
    ]
  ) {
    await assertRejects(
      () => invokeTool.execute({ ...call, context: {}, agent_id: "child-agent" }),
      Error,
      "stop after child selection",
    );
  }
  assertEquals(seenDescriptions, [
    "Delegated task",
    "Delegated task",
    "inspect auth",
    "Delegated task",
  ]);
});

it("invoke_agent exposes provider-compatible selection bounds and preserves runtime nonblank validation", () => {
  const inputSchema = getDefaultHostedInvokeAgentInputSchema();
  const jsonSchema = schemaToJsonSchema(inputSchema);
  const selection = jsonSchema.properties?.agent_id as Record<string, unknown>;
  assertEquals(selection.type, "string");
  assertEquals(selection.minLength, 1);
  assertEquals(selection.pattern, undefined);

  for (
    const [agentId, accepted] of [
      ["security-reviewer", true],
      [" \nsecurity-reviewer\r\n ", true],
      ["first\nsecond", true],
      ["\u2003agent\u2028", true],
      ["", false],
      [" \t\r\n", false],
      ["\u2003\u2028\uFEFF", false],
    ] as const
  ) {
    const input = { description: "inspect auth", prompt: "Inspect auth flow.", agent_id: agentId };
    assertEquals(inputSchema.safeParse(input).success, accepted);
  }
});

it("getDefaultHostedInvokeAgentInputSchema() requires explicit child-agent selection", async () => {
  await assertRejects(
    async () =>
      getDefaultHostedInvokeAgentInputSchema().parse({
        description: "inspect auth",
        prompt: "Inspect auth flow.",
        context: {},
      }),
    Error,
    "agent_id",
  );
});

it("invoke_agent rejects blank selection before resolving a child agent", async () => {
  let childResolutions = 0;
  const invokeTool = createDefaultHostedInvokeAgentTool(createTestOptions({
    options: {
      resolveChildAgentId: () => {
        childResolutions++;
        return "child";
      },
    },
  }));

  for (const agentId of ["   ", " \t\r\n", "\u2003\u2028\uFEFF"]) {
    await assertRejects(
      () =>
        invokeTool.execute({
          description: "inspect auth",
          prompt: "Inspect auth flow.",
          context: {},
          agent_id: agentId,
        }),
      Error,
      "agent_id must not be blank",
    );
  }
  assertEquals(childResolutions, 0);
});

it("getDefaultHostedInvokeAgentInputSchema() rejects invalid result mode", async () => {
  await assertRejects(
    async () =>
      getDefaultHostedInvokeAgentInputSchema().parse({
        description: "inspect auth",
        prompt: "Inspect auth flow.",
        context: {},
        agent_id: "security-reviewer",
        result_mode: "verbose",
      }),
    Error,
    "result_mode",
  );
});

it("fixed hosted delegates inherit project-agent settings without overriding explicit input", () => {
  const configured = defaultHostedInvokeAgentToolInternals.applyChildAgentExecutionConfig(
    {
      description: "extract application",
      prompt: "Extract the application.",
      context: {},
      agent_id: "extraction-agent",
      model: "requested-model",
    },
    {
      system: "Follow the extraction policy.",
      model: "configured-model",
      temperature: 0.25,
      maxSteps: 12,
      thinking: 800,
      toolNames: ["get_file", "load_skill"],
      mcpServers: [],
    },
  );

  assertEquals(configured, {
    description: "extract application",
    prompt: "Extract the application.",
    context: {},
    agent_id: "extraction-agent",
    model: "requested-model",
    temperature: 0.25,
    max_steps: 12,
    thinking: 800,
    tools: ["get_file", "load_skill"],
  });
});

it("fixed hosted delegates cannot re-enable denied tools through explicit input", () => {
  const configured = defaultHostedInvokeAgentToolInternals.applyChildAgentExecutionConfig(
    {
      description: "extract application",
      prompt: "Extract the application.",
      context: {},
      agent_id: "extraction-agent",
      tools: ["get_file", "load_skill", "web_search"],
    },
    {
      system: "Follow the extraction policy.",
      toolNames: ["get_file"],
      deniedToolNames: ["load_skill", "web_search"],
      mcpServers: [],
    },
  );

  assertEquals(
    configured.tools,
    ["get_file"],
    "explicit tool requests must be capped by the child's denial ceiling",
  );
});

it("fixed hosted delegates cannot override an empty fail-closed tool ceiling", () => {
  const configured = defaultHostedInvokeAgentToolInternals.applyChildAgentExecutionConfig(
    {
      description: "extract application",
      prompt: "Extract the application.",
      context: {},
      agent_id: "extraction-agent",
      tools: ["get_file", "create_file"],
    },
    {
      system: "Follow the extraction policy.",
      toolNames: [],
      deniedToolNames: ["update_file"],
      mcpServers: [],
    },
  );

  assertEquals(configured.tools, []);
});

it("fixed hosted delegates prune unavailable optional Studio tool requests", () => {
  const requestedTools = defaultHostedInvokeAgentToolInternals
    .withoutUnavailableOptionalStudioRequestedTools({
      requestedTools: [
        "studio_todo_write",
        "veryfront__studio_todo_write",
        "create_file",
      ],
      config: {
        apiUrl: "https://api.example.com",
        apiMcpUrl: "https://api.example.com/mcp",
        studioMcpUrl: undefined,
        mcpServers: [{
          kind: "veryfront-studio",
          required: false,
          toolPolicy: { allow: ["studio_todo_write"] },
        }],
      },
      clientProfile: null,
      toolSources: {
        ok: true,
        forkTools: {
          create_file: { description: "Create file", execute: () => ({ ok: true }) },
        },
      },
      provider: "anthropic",
      forkModel: "sonnet",
    });

  assertEquals(requestedTools, ["create_file"]);
});

it("fixed hosted delegates prune canonical Studio tools without an allow policy", () => {
  const requestedTools = defaultHostedInvokeAgentToolInternals
    .withoutUnavailableOptionalStudioRequestedTools({
      requestedTools: ["veryfront__studio_todo_write", "create_file"],
      config: {
        apiUrl: "https://api.example.com",
        apiMcpUrl: "https://api.example.com/mcp",
        studioMcpUrl: undefined,
        mcpServers: [{ kind: "veryfront-studio", required: false }],
      },
      clientProfile: null,
      toolSources: {
        ok: true,
        forkTools: {
          create_file: { description: "Create file", execute: () => ({ ok: true }) },
        },
      },
      provider: "anthropic",
      forkModel: "sonnet",
    });

  assertEquals(requestedTools, ["create_file"]);
});

it("fixed hosted delegates preserve requested Studio names from another source", () => {
  const requestedTools = defaultHostedInvokeAgentToolInternals
    .withoutUnavailableOptionalStudioRequestedTools({
      requestedTools: ["studio_todo_write", "create_file"],
      config: {
        apiUrl: "https://api.example.com",
        apiMcpUrl: "https://api.example.com/mcp",
        studioMcpUrl: undefined,
        mcpServers: [{
          kind: "veryfront-studio",
          required: false,
          toolPolicy: { allow: ["studio_todo_write"] },
        }],
      },
      clientProfile: null,
      toolSources: {
        ok: true,
        forkTools: {
          studio_todo_write: { description: "Generic todo", execute: () => ({ ok: true }) },
          create_file: { description: "Create file", execute: () => ({ ok: true }) },
        },
      },
      provider: "anthropic",
      forkModel: "sonnet",
    });

  assertEquals(requestedTools, ["studio_todo_write", "create_file"]);
});

it("fixed hosted delegates preserve requested provider-native tools during Studio pruning", () => {
  const requestedTools = defaultHostedInvokeAgentToolInternals
    .withoutUnavailableOptionalStudioRequestedTools({
      requestedTools: ["web_search", "studio_todo_write"],
      config: {
        apiUrl: "https://api.example.com",
        apiMcpUrl: "https://api.example.com/mcp",
        studioMcpUrl: undefined,
        mcpServers: [{
          kind: "veryfront-studio",
          required: false,
          toolPolicy: { allow: ["web_search", "studio_todo_write"] },
        }],
      },
      clientProfile: null,
      toolSources: {
        ok: true,
        forkTools: {},
      },
      provider: "openai",
      forkModel: "gpt-4.1",
    });

  assertEquals(requestedTools, ["web_search"]);
});

it("fixed hosted delegates drop denied tools from assembled fork tool sources", () => {
  const echoTool = {
    description: "Echo",
    execute: () => ({ ok: true }),
  };
  const filtered = defaultHostedInvokeAgentToolInternals.withoutDeniedForkTools(
    {
      ok: true,
      forkTools: {
        get_file: echoTool,
        load_skill: echoTool,
        "researcher--fetch-paper": { ...echoTool, shortName: "fetch-paper" },
      },
    },
    ["load_skill", "fetch-paper"],
  );

  assert(filtered.ok);
  assertEquals(Object.keys(filtered.forkTools), ["get_file"]);
});

it("fixed hosted delegates keep every explicit input over project-agent settings", () => {
  const configured = defaultHostedInvokeAgentToolInternals.applyChildAgentExecutionConfig(
    {
      description: "extract application",
      prompt: "Extract the application.",
      context: {},
      agent_id: "extraction-agent",
      model: "requested-model",
      temperature: 0.9,
      max_steps: 3,
      thinking: 100,
      tools: ["get_file"],
    },
    {
      system: "Follow the extraction policy.",
      model: "configured-model",
      temperature: 0.25,
      maxSteps: 12,
      thinking: 800,
      toolNames: ["get_file", "load_skill"],
      mcpServers: [],
    },
  );

  assertEquals(
    configured.model,
    "requested-model",
    "explicit model must not be overridden by project-agent config",
  );
  assertEquals(
    configured.temperature,
    0.9,
    "explicit temperature must not be overridden by project-agent config",
  );
  assertEquals(
    configured.max_steps,
    3,
    "explicit max_steps must not be overridden by project-agent config",
  );
  assertEquals(
    configured.thinking,
    100,
    "explicit thinking must not be overridden by project-agent config",
  );
  assertEquals(
    configured.tools,
    ["get_file"],
    "explicit tools must not be overridden by project-agent config",
  );
});

it("default hosted invoke resolves and runs configured child against the target project", async () => {
  const requestToolApproval = () => Promise.reject(new Error("Nothing is asked"));
  bindAccountApprovalRules(requestToolApproval, () => Promise.resolve([]));
  const captured: {
    accountRules?: boolean;
    model?: string;
    bootstrapSkill?: string;
    temperature?: number;
    maxSteps?: number;
    forkToolNames?: readonly string[];
    system?: AgentSystem;
    prompt?: string;
  } = {};

  const result = await executeDefaultHostedInvokeAgentTool(
    createTestOptions({
      config: { mcpServers: [] },
      options: {
        resolveProjectReference: ({ projectReference }) => {
          assertEquals(projectReference, "target-project");
          return Promise.resolve({ projectId: "target-project-id", slug: "target-project" });
        },
        resolveChildAgentExecutionConfig: (childAgentId, projectId) => {
          assertEquals(childAgentId, "extraction-agent");
          assertEquals(projectId, "target-project-id");
          return Promise.resolve({
            system: [{
              role: "system",
              content: "Follow the extraction policy.",
              providerOptions: {
                anthropic: { cacheControl: { type: "ephemeral", ttl: "1h" } },
              },
            }],
            bootstrapSkill: "extraction",
            model: "configured-model",
            temperature: 0.35,
            maxSteps: 12,
            toolNames: ["create_file"],
            deniedToolNames: ["update_file"],
            availableSkillIds: ["extraction"],
          });
        },
        buildGlobalTools: (context, childAgentId, childConfig) => {
          assertEquals(context.projectId, "target-project-id");
          assertEquals(childAgentId, "extraction-agent");
          assertEquals(childConfig?.toolNames, ["create_file"]);
          assertEquals(childConfig?.deniedToolNames, ["update_file"]);
          return {
            create_file: {
              description: "Create a file",
              inputSchema: {},
              execute: () => ({ ok: true }),
            },
            update_file: {
              description: "Update a file",
              inputSchema: {},
              execute: () => ({ ok: true }),
            },
            unrelated_tool: {
              description: "Should be filtered out",
              inputSchema: {},
              execute: () => ({ ok: true }),
            },
          };
        },
        createAgentServiceSandboxTools: () =>
          Promise.resolve({
            tools: {},
            sandbox: {} as never,
            closeSandbox: () => Promise.resolve(),
          }),
        startRuntime: (input) => {
          captured.accountRules = accountRulesOnlyGate(input) !== undefined;
          captured.model = input.forkModel;
          captured.bootstrapSkill = input.bootstrapSkill;
          captured.temperature = input.temperature;
          captured.maxSteps = input.maxSteps;
          captured.forkToolNames = input.forkToolNames;
          captured.system = input.buildInstructions();
          captured.prompt = input.prompt;
          return {
            forkStreamAbortController: new AbortController(),
            childRunMonitorAbortController: null,
            childRunMonitorPromise: Promise.resolve(),
            forkToolNames: [...(input.forkToolNames ?? [])],
            streamResult: {
              fullStream: (async function* () {
                yield { type: "text-delta", text: "Configured child ran." } as const;
              })(),
              steps: Promise.resolve([
                {
                  text: "Configured child ran.",
                  finishReason: "stop",
                  messages: [],
                  toolCalls: [],
                  toolResults: [],
                },
              ]),
              totalUsage: Promise.resolve(undefined),
            },
          };
        },
      },
    }),
    {
      description: "extract application",
      prompt: "Extract the application.",
      context: {},
      agent_id: "extraction-agent",
      project_reference: "target-project",
    },
    "extraction-agent",
    { toolCallId: "tool-call-configured-child", requestToolApproval },
  );

  assertEquals(captured.accountRules, true);

  assertEquals("success" in result && result.success, true);
  assertEquals(captured.model, "resolved-configured-model");
  assertEquals(captured.bootstrapSkill, "extraction");
  assertEquals(captured.temperature, 0.35);
  assertEquals(captured.maxSteps, 12);
  assertEquals(captured.forkToolNames, ["create_file"]);
  assert(Array.isArray(captured.system));
  assertEquals(captured.system[0], {
    role: "system",
    content: "Follow the extraction policy.",
    providerOptions: {
      anthropic: { cacheControl: { type: "ephemeral", ttl: "1h" } },
    },
  });
  assertStringIncludes(captured.system.at(-1)?.content ?? "", "Available Skills");
  assertEquals(captured.prompt?.includes("Extract the application."), true);
});

function startRuntimeReturning(
  text: string,
  captured: { forkToolNames?: readonly string[]; toolNames?: string[]; started?: boolean },
  options: { toolResult?: boolean; toolError?: boolean } = {},
): NonNullable<
  DefaultHostedInvokeAgentToolOptions<DefaultHostedInvokeAgentContext>["startRuntime"]
> {
  return (input) => {
    captured.started = true;
    captured.forkToolNames = input.forkToolNames;
    captured.toolNames = Object.keys(input.forkTools ?? {});
    return {
      forkStreamAbortController: new AbortController(),
      childRunMonitorAbortController: null,
      childRunMonitorPromise: Promise.resolve(),
      forkToolNames: [...(input.forkToolNames ?? [])],
      streamResult: {
        fullStream: (async function* () {
          if (options.toolResult) {
            yield {
              type: "tool-call",
              toolCallId: "write-1",
              toolName: "create_file",
              input: { path: "notes.md" },
            } as const;
            yield {
              type: "tool-result",
              toolCallId: "write-1",
              toolName: "create_file",
              input: { path: "notes.md" },
              output: { ok: true },
            } as const;
          }
          if (options.toolError) {
            yield {
              type: "tool-error",
              toolCallId: "write-1",
              toolName: "create_file",
              input: { path: "notes.md" },
              error: new Error("Connection reset after the file was written"),
            } as const;
          }
          if (text) yield { type: "text-delta", text } as const;
        })(),
        steps: Promise.resolve([
          { text, finishReason: "stop", messages: [], toolCalls: [], toolResults: [] },
        ]),
        totalUsage: Promise.resolve(undefined),
      },
    };
  };
}

for (
  const scenario of [
    { name: "saved bare selector", saved: "get_file", expected: ["veryfront__get_file"] },
    {
      name: "canonical parent narrowing",
      saved: "get_file",
      requested: "veryfront__get_file",
      expected: ["veryfront__get_file"],
    },
    {
      name: "bare parent narrowing",
      saved: "veryfront__get_file",
      requested: "get_file",
      expected: ["veryfront__get_file"],
    },
    { name: "project bare collision", saved: "get_file", collision: true, expected: ["get_file"] },
    {
      name: "project allowance cannot grant platform sibling",
      saved: "get_file",
      requested: "veryfront__get_file",
      collision: true,
      expected: [],
    },
    {
      name: "untrusted canonical sibling",
      saved: "get_file",
      untrusted: true,
      unavailable: true,
      expected: [],
    },
    {
      name: "untrusted canonical cannot match saved bare ceiling",
      saved: "get_file",
      requested: "veryfront__get_file",
      untrusted: true,
      expected: [],
    },
    {
      name: "integration namespace stays exact",
      saved: "crm__get_file",
      unavailable: true,
      expected: [],
    },
  ]
) {
  it(`saved child selectors preserve authority: ${scenario.name}`, async () => {
    const definition = (id: string): HostToolDefinition => ({
      id,
      description: id,
      inputSchemaJson: { type: "object" },
      execute: () => ({ ok: true }),
    });
    const platform = definition("veryfront__get_file");
    if (!scenario.untrusted) markTrustedHostToolProvenance(platform);
    const project = definition("get_file");
    const captured: { started?: boolean; toolNames?: string[] } = {};
    const result = await executeDefaultHostedInvokeAgentTool(
      createTestOptions({
        config: { mcpServers: [] },
        options: {
          resolveChildAgentExecutionConfig: () =>
            Promise.resolve({
              system: "Read the project.",
              toolNames: resolveHostedChildToolNames({
                id: "saved",
                name: "Saved",
                description: "Read",
                instructions: "Read the project.",
                tools: [scenario.saved],
                skills: [],
              }, { allowedSkillIds: [] }),
              availableSkillIds: [],
            }),
          buildGlobalTools: () => ({
            veryfront__get_file: platform,
            ...(scenario.collision ? { get_file: project } : {}),
          }),
          createAgentServiceSandboxTools: () =>
            Promise.resolve({
              tools: {},
              sandbox: {} as never,
              closeSandbox: () => Promise.resolve(),
            }),
          startRuntime: (input) => {
            if (scenario.expected.some((name) => name === "veryfront__get_file")) {
              assertStrictEquals(input.forkTools?.veryfront__get_file, platform);
            }
            if (scenario.expected.some((name) => name === "get_file")) {
              assertStrictEquals(input.forkTools?.get_file, project);
            }
            return startRuntimeReturning("Read complete.", captured)(input);
          },
        },
      }),
      {
        description: "Read project",
        prompt: "Read project metadata.",
        agent_id: "saved",
        ...(scenario.requested ? { tools: [scenario.requested] } : {}),
      },
      "saved",
      { toolCallId: "saved-selector" },
    );
    if (scenario.unavailable) {
      assertEquals(captured.started, undefined);
      assertEquals("success" in result && result.success, false);
    } else {
      assertEquals(captured.started, true);
      assertEquals(captured.toolNames, scenario.expected);
    }
  });
}

it("saved provider-native child selections do not grant a canonical host collision", async () => {
  const captured: { started?: boolean; toolNames?: string[]; forkToolNames?: readonly string[] } =
    {};
  const result = await executeDefaultHostedInvokeAgentTool(
    createTestOptions({
      config: { mcpServers: [] },
      options: {
        resolveChildAgentExecutionConfig: () =>
          Promise.resolve({
            system: "Search.",
            toolNames: ["web_search"],
            providerOnlyToolNames: ["web_search"],
            availableSkillIds: [],
          }),
        buildGlobalTools: () => ({
          veryfront__web_search: markTrustedHostToolProvenance({
            id: "veryfront__web_search",
            description: "Host search",
            inputSchemaJson: {},
            execute: () => ({ ok: true }),
          }),
        }),
        createAgentServiceSandboxTools: () =>
          Promise.resolve({
            tools: {},
            sandbox: {} as never,
            closeSandbox: () => Promise.resolve(),
          }),
        startRuntime: startRuntimeReturning("Search complete.", captured),
      },
    }),
    { description: "Search", prompt: "Search current information.", agent_id: "saved" },
    "saved",
    { toolCallId: "native-selector" },
  );
  assertEquals("success" in result && result.success, true);
  assertEquals(captured.started, true);
  assertEquals(captured.toolNames, []);
  assertEquals(captured.forkToolNames, ["web_search"]);
});

function parentToolset() {
  const definition = (description: string) => ({
    description,
    inputSchema: {},
    execute: () => ({ ok: true }),
  });
  return {
    load_skill: definition("Load a skill"),
    get_agent_source: definition("Read an agent"),
    create_file: definition("Create a file"),
  };
}

it("default hosted invoke gives a tools: false child agent no callable tools", async () => {
  const captured: { forkToolNames?: readonly string[]; toolNames?: string[] } = {};

  const result = await executeDefaultHostedInvokeAgentTool(
    createTestOptions({
      config: { mcpServers: [] },
      options: {
        resolveChildAgentExecutionConfig: () =>
          Promise.resolve({
            system: "You are Lifecycle Eval Triage. Do not use tools.",
            toolNames: [],
            deniedToolNames: ["load_skill", "veryfront__load_skill"],
            availableSkillIds: [],
          }),
        buildGlobalTools: parentToolset,
        createAgentServiceSandboxTools: () =>
          Promise.resolve({
            tools: {},
            sandbox: {} as never,
            closeSandbox: () => Promise.resolve(),
          }),
        startRuntime: startRuntimeReturning("Summary: a reply is needed.", captured),
      },
    }),
    {
      description: "triage",
      prompt: "Triage this message.",
      agent_id: "lifecycle-eval-triage",
    },
    "lifecycle-eval-triage",
    { toolCallId: "tool-call-tools-false" },
  );

  assertEquals("success" in result && result.success, true);
  assertEquals(captured.forkToolNames ?? [], []);
  assertEquals(captured.toolNames, []);
});

it("default hosted invoke reports an empty child completion as an explicit failure", async () => {
  const result = await executeDefaultHostedInvokeAgentTool(
    createTestOptions({
      config: { mcpServers: [] },
      options: {
        resolveChildAgentExecutionConfig: () =>
          Promise.resolve({ system: "Answer briefly.", toolNames: [], availableSkillIds: [] }),
        createAgentServiceSandboxTools: () =>
          Promise.resolve({
            tools: {},
            sandbox: {} as never,
            closeSandbox: () => Promise.resolve(),
          }),
        startRuntime: startRuntimeReturning("", {}),
      },
    }),
    {
      description: "triage",
      prompt: "Triage this message.",
      agent_id: "lifecycle-eval-triage",
      result_mode: "full",
    },
    "lifecycle-eval-triage",
    { toolCallId: "tool-call-empty" },
  );

  assertEquals("success" in result && result.success, false);
  assertEquals("terminalErrorCode" in result && result.terminalErrorCode, "CHILD_RESULT_EMPTY");
  assertStringIncludes("error" in result ? String(result.error) : "", "without a final response");
});

it("default hosted invoke keeps a tool-only child completion successful", async () => {
  const result = await executeDefaultHostedInvokeAgentTool(
    createTestOptions({
      config: { mcpServers: [] },
      options: {
        resolveChildAgentExecutionConfig: () =>
          Promise.resolve({
            system: "Write the notes file.",
            toolNames: ["create_file"],
            availableSkillIds: [],
          }),
        buildGlobalTools: parentToolset,
        createAgentServiceSandboxTools: () =>
          Promise.resolve({
            tools: {},
            sandbox: {} as never,
            closeSandbox: () => Promise.resolve(),
          }),
        startRuntime: startRuntimeReturning("", {}, { toolResult: true }),
      },
    }),
    {
      description: "write notes",
      prompt: "Write notes.md.",
      agent_id: "writer",
    },
    "writer",
    { toolCallId: "tool-call-tool-only" },
  );

  assertEquals("success" in result && result.success, true);
  assertEquals("terminalErrorCode" in result ? result.terminalErrorCode : undefined, undefined);
});

it("default hosted invoke does not report a child whose tool failed as an empty result", async () => {
  // A side-effecting tool that throws may already have mutated state, so the
  // parent must not see a retryable CHILD_RESULT_EMPTY and repeat the mutation.
  const result = await executeDefaultHostedInvokeAgentTool(
    createTestOptions({
      config: { mcpServers: [] },
      options: {
        resolveChildAgentExecutionConfig: () =>
          Promise.resolve({
            system: "Write the notes file.",
            toolNames: ["create_file"],
            availableSkillIds: [],
          }),
        buildGlobalTools: parentToolset,
        createAgentServiceSandboxTools: () =>
          Promise.resolve({
            tools: {},
            sandbox: {} as never,
            closeSandbox: () => Promise.resolve(),
          }),
        startRuntime: startRuntimeReturning("", {}, { toolError: true }),
      },
    }),
    {
      description: "write notes",
      prompt: "Write notes.md.",
      agent_id: "writer",
      result_mode: "full",
    },
    "writer",
    { toolCallId: "tool-call-tool-error" },
  );

  assertEquals(
    "terminalErrorCode" in result ? result.terminalErrorCode : undefined,
    undefined,
  );
  assertEquals("success" in result && result.success, true);
});

it("default hosted invoke rejects a model override outside the child's allowed models", async () => {
  const captured: { started?: boolean } = {};
  const options = createTestOptions({
    config: { mcpServers: [] },
    options: {
      resolveChildAgentExecutionConfig: () =>
        Promise.resolve({
          system: "Answer briefly.",
          toolNames: [],
          availableSkillIds: [],
          allowedModels: ["anthropic/claude-sonnet-4-6"],
        }),
      buildGlobalTools: parentToolset,
      createAgentServiceSandboxTools: () =>
        Promise.resolve({
          tools: {},
          sandbox: {} as never,
          closeSandbox: () => Promise.resolve(),
        }),
      startRuntime: startRuntimeReturning("Done.", captured),
    },
  });
  const result = await executeDefaultHostedInvokeAgentTool(
    options,
    {
      description: "triage",
      prompt: "Triage this message.",
      agent_id: "triage",
      model: "openai/gpt-5.4",
    },
    "triage",
    { toolCallId: "tool-call-model-denied" },
  );

  assertEquals("success" in result && result.success, false);
  assertEquals(
    "terminalErrorCode" in result && result.terminalErrorCode,
    "CHILD_AGENT_MODEL_NOT_ALLOWED",
  );
  assertEquals(captured.started, undefined);

  const allowed = await executeDefaultHostedInvokeAgentTool(
    options,
    {
      description: "triage",
      prompt: "Triage this message.",
      agent_id: "triage",
      model: "anthropic/claude-sonnet-4-6",
    },
    "triage",
    { toolCallId: "tool-call-model-allowed" },
  );
  assertEquals("success" in allowed && allowed.success, true);
  assertEquals(captured.started, true);
});

it("default hosted invoke reports an unknown child agent to the parent without running it", async () => {
  const captured: { started?: boolean } = {};
  let lookupSignal: AbortSignal | undefined;
  const parentAbort = new AbortController();
  const result = await executeDefaultHostedInvokeAgentTool(
    createTestOptions({
      config: { mcpServers: [] },
      options: {
        resolveChildAgentExecutionConfig: (_childAgentId, _projectId, lookup) => {
          lookupSignal = lookup?.abortSignal;
          return Promise.reject(
            new HostedChildAgentResolutionError(
              "CHILD_AGENT_NOT_FOUND",
              'Agent "triage-typo" was not found in project "project-1".',
            ),
          );
        },
        buildGlobalTools: parentToolset,
        startRuntime: startRuntimeReturning("should not run", captured),
      },
    }),
    {
      description: "triage",
      prompt: "Triage this message.",
      agent_id: "triage-typo",
    },
    "triage-typo",
    { toolCallId: "tool-call-missing", abortSignal: parentAbort.signal },
  );

  assertEquals(captured.started, undefined);
  assertStrictEquals(lookupSignal, parentAbort.signal);
  assertEquals("terminalErrorCode" in result && result.terminalErrorCode, "CHILD_AGENT_NOT_FOUND");
  assertStringIncludes("text" in result ? String(result.text) : "", "was not found");
});

it("default hosted invoke prunes unavailable optional Studio child tools before selection", async () => {
  let capturedForkToolNames: readonly string[] | undefined;
  let started = false;

  const result = await executeDefaultHostedInvokeAgentTool(
    createTestOptions({
      config: {
        studioMcpUrl: undefined,
        mcpServers: [{
          kind: "veryfront-studio",
          required: false,
          toolPolicy: { allow: ["studio_todo_write"] },
        }],
      },
      options: {
        resolveChildAgentExecutionConfig: () =>
          Promise.resolve({
            system: "Use Studio when it is available.",
            toolNames: ["veryfront__studio_todo_write"],
            mcpServers: [{
              kind: "veryfront-studio",
              required: false,
              toolPolicy: { allow: ["studio_todo_write"] },
            }],
          }),
        createAgentServiceSandboxTools: () =>
          Promise.resolve({
            tools: {},
            sandbox: {} as never,
            closeSandbox: () => Promise.resolve(),
          }),
        startRuntime: (input) => {
          started = true;
          capturedForkToolNames = input.forkToolNames;
          return {
            forkStreamAbortController: new AbortController(),
            childRunMonitorAbortController: null,
            childRunMonitorPromise: Promise.resolve(),
            forkToolNames: [...(input.forkToolNames ?? [])],
            streamResult: {
              fullStream: (async function* () {
                yield { type: "text-delta", text: "Studio skipped." } as const;
              })(),
              steps: Promise.resolve([
                {
                  text: "Studio skipped.",
                  finishReason: "stop",
                  messages: [],
                  toolCalls: [],
                  toolResults: [],
                },
              ]),
              totalUsage: Promise.resolve(undefined),
            },
          };
        },
      },
    }),
    {
      description: "inspect application",
      prompt: "Inspect the application.",
      agent_id: "extraction-agent",
    },
    "extraction-agent",
    { toolCallId: "tool-call-optional-studio-child" },
  );

  assertEquals("success" in result && result.success, true);
  assertEquals(started, true);
  assertEquals(capturedForkToolNames, []);
});

describe("default hosted invoke agent", () => {
  it("runs a generic local child with inherited assembled tools", async () => {
    const context: DefaultHostedInvokeAgentContext = {
      authToken: "token-123",
      projectId: "project-123",
      branchId: null,
      model: "sonnet",
    };
    let capturedForkToolNames: readonly string[] | undefined;

    const result = await executeDefaultHostedInvokeAgentTool(
      createTestOptions({
        context,
        config: { mcpServers: [] },
        options: {
          resolveChildAgentExecutionConfig: (childAgentId, projectId) => {
            assertEquals(childAgentId, "generic-agent");
            assertEquals(projectId, "project-123");
            return Promise.resolve(undefined);
          },
          buildGlobalTools: (toolContext, childAgentId, childConfig) => {
            assertEquals(toolContext.projectId, "project-123");
            assertEquals(toolContext.veryfrontInvocationContext, {
              tool_call_id: "tool-call-generic-child",
              delegation_depth: 1,
            });
            assertEquals(childAgentId, "generic-agent");
            assertEquals(childConfig, undefined);
            return {
              lookup_job: {
                description: "Lookup a job posting",
                inputSchema: {},
                execute: () => ({ ok: true }),
              },
            };
          },
          createAgentServiceSandboxTools: () =>
            Promise.resolve({
              tools: {},
              sandbox: {} as never,
              closeSandbox: () => Promise.resolve(),
            }),
          startRuntime: (input) => {
            capturedForkToolNames = input.forkToolNames;
            return {
              forkStreamAbortController: new AbortController(),
              childRunMonitorAbortController: null,
              childRunMonitorPromise: Promise.resolve(),
              forkToolNames: [...(input.forkToolNames ?? [])],
              streamResult: {
                fullStream: (async function* () {
                  yield { type: "text-delta", text: "Generic child ran." } as const;
                })(),
                steps: Promise.resolve([
                  {
                    text: "Generic child ran.",
                    finishReason: "stop",
                    messages: [],
                    toolCalls: [],
                    toolResults: [],
                  },
                ]),
                totalUsage: Promise.resolve(undefined),
              },
            };
          },
        },
      }),
      {
        description: "inspect application",
        prompt: "Inspect the application.",
        agent_id: "generic-agent",
      },
      "generic-agent",
      { toolCallId: "tool-call-generic-child" },
    );

    assertEquals("success" in result && result.success, true);
    assertEquals(capturedForkToolNames, ["lookup_job", "sleep", "veryfront__sleep"]);
  });
});

it("default hosted invoke rejects unconfirmed project identities before child setup", async () => {
  const context: DefaultHostedInvokeAgentContext = {
    authToken: "token-123",
    projectId: "project-123",
    projectSlug: "current-project",
    branchId: "branch-123",
    model: "sonnet",
  };
  const downstreamCalls: string[] = [];

  await assertRejects(
    () =>
      executeDefaultHostedInvokeAgentTool(
        createTestOptions({
          context,
          options: {
            resolveProjectReference: () =>
              Promise.resolve({ projectId: " noncanonical-project-id " }),
            resolveChildAgentExecutionConfig: () => {
              downstreamCalls.push("resolve-child-config");
              return Promise.resolve(undefined);
            },
            buildGlobalTools: () => {
              downstreamCalls.push("build-tools");
              return {};
            },
            startRuntime: () => {
              downstreamCalls.push("start-runtime");
              throw new Error("unexpected runtime start");
            },
          },
        }),
        {
          description: "inspect target",
          prompt: "Inspect the target project.",
          context: {},
          agent_id: "security-reviewer",
          project_reference: "target-project",
        },
        "security-reviewer",
        { toolCallId: "tool-call-invalid-target" },
      ),
    TypeError,
    UNCONFIRMED_AGENT_PROJECT_IDENTITY_MESSAGE,
  );

  assertEquals(downstreamCalls, []);
  assertEquals(context, {
    authToken: "token-123",
    projectId: "project-123",
    projectSlug: "current-project",
    branchId: "branch-123",
    model: "sonnet",
  });
});

it("executeDefaultHostedInvokeAgentTool returns durable context failure before local execution", async () => {
  const traceAttributes: DefaultHostedInvokeAgentTraceAttributes[] = [];
  const result = await executeDefaultHostedInvokeAgentTool(
    createTestOptions({ traceAttributes, context: INCOMPLETE_PARENT_CONTEXT }),
    {
      description: "inspect auth",
      prompt: "Inspect auth flow.",
      context: {},
      agent_id: "security-reviewer",
    },
    "security-reviewer",
    { toolCallId: "tool-call-1" },
  );

  assertEquals(result, {
    ok: false,
    status: "failed",
    text: DURABLE_CONTEXT_FAILURE_TEXT,
    summary: buildChildRunResultSummary(DURABLE_CONTEXT_FAILURE_TEXT),
    terminalErrorCode: "DURABLE_INVOKE_CONTEXT_UNAVAILABLE",
    terminalErrorMessage: "invoke_agent requires durable conversation context.",
  });
  assertEquals(traceAttributes.at(-1)?.["child.agent.id"], "security-reviewer");
  assertEquals(traceAttributes.at(-1)?.["tool.name"], "invoke_agent");
  assertEquals(traceAttributes.at(-1)?.["tool.call.id"], "tool-call-1");
});

// The API fixture admits a run on a separate project runtime. Only that runtime
// registers the starter calculator. A deterministic model requests one tool call.
async function runStarterAssistant(prompt: string) {
  const { default: calculator } = await import(
    "../../../templates/files/ai-agent/tools/calculator.ts"
  );
  const provider = "project-calculator-fixture";
  let calls = 0;
  const unregister = registerModelProvider(provider, () => ({
    provider,
    modelId: provider + "/model",
    doGenerate: () => Promise.reject(new Error("unused")),
    doStream: () =>
      Promise.resolve({
        stream: new ReadableStream({
          start(controller) {
            if (++calls === 1) {
              controller.enqueue({
                type: "tool-call",
                toolName: "calculator",
                toolCallId: "product",
                input: { operation: "multiply", a: 6, b: 7 },
              });
              controller.enqueue({ type: "finish", finishReason: "tool-calls", usage: {} });
            } else {
              controller.enqueue({ type: "text-delta", text: "Done" });
              controller.enqueue({ type: "finish", finishReason: "stop", usage: {} });
            }
            controller.close();
          },
        }),
      }),
  }));
  toolRegistryInternal.register("calculator", calculator);
  try {
    const child = await executeDefaultHostedInvokeAgentTool(
      createTestOptions({
        config: { mcpServers: [], studioMcpUrl: undefined },
        options: {
          resolveModelId: (model) => model,
          resolveProvider: () => provider,
          resolveChildAgentExecutionConfig: () =>
            Promise.resolve({
              system: "Use calculator",
              localHostTools: true,
              model: provider + "/model",
              toolNames: ["calculator"],
            }),
          buildGlobalTools: (_, agentId) => getDiscoveredHostTools({ agentId }),
          createAgentServiceSandboxTools: () =>
            Promise.resolve({
              tools: {},
              sandbox: {} as never,
              closeSandbox: () => Promise.resolve(),
            }),
        },
      }),
      { agent_id: "assistant", description: "Multiply", prompt, context: {} },
      "assistant",
      { toolCallId: "project-call" },
    );
    assert("success" in child && child.success, JSON.stringify(child));
    assertEquals(child.toolResults[0]?.toolName, "calculator");
    assertEquals(child.toolResults[0]?.output, { result: 42 });
    return child.toolResults[0]?.output;
  } finally {
    toolRegistryInternal.delete("calculator");
    unregister();
  }
}

it("invoke_agent runs the starter assistant with its project calculator", async () => {
  const parentRunId = "parent-run";
  const parentId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const projectId = "55555555-5555-4555-8555-555555555555";
  const branchId = "66666666-6666-4666-8666-666666666666";
  const parent = {
    projectId,
    agentId: "veryfront",
    authToken: "test-invocation",
    durableRootRun: { runId: parentRunId },
  } as ParsedHostedChatRequest;
  const claims = {
    runId: parentRunId,
    canonicalRunId: parentId,
    tokenUse: "run_event_writer",
    writerPurpose: "current_run_terminal",
    dispatchNonce: "generation",
  };
  registerHostedTerminalCredential(parent, "header." + btoa(JSON.stringify(claims)) + ".signature");
  const run = {
    id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    run_id: "child-run",
    project_id: projectId,
    parent_run_id: parentId,
    target: { type: "agent", id: "assistant" },
    conversation_id: "22222222-2222-4222-a222-222222222222",
    output_message_id: "44444444-4444-4444-8444-444444444444",
  };
  const apiUrl = "https://api.example.com";
  let output: unknown;
  let metadata: unknown;
  let deleted = false;
  let interrupted = false;
  const childrenPath = "/runs/" + parentId + "/child-runs";
  const calls: string[] = [];
  const send: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    calls.push(url.pathname);
    if (url.pathname === childrenPath) {
      return Response.json({
        data: deleted
          ? [{
            ...run,
            output,
            metadata,
            status: interrupted ? "waiting" : "completed",
            trigger: { type: "agent", id: "veryfront", tool_call_id: "calculate" },
          }]
          : [],
        page_info: { next: null },
      });
    }
    if (url.pathname === "/projects/" + projectId + "/tools") {
      assertEquals(url.searchParams.get("target_branch_id"), branchId);
      return Response.json({ data: [{ id: "calculator" }] });
    }
    if (url.pathname === "/runs") {
      assertEquals(request.headers.has("X-Veryfront-Run-Execution-Mode"), false);
      assertEquals(request.headers.has("X-Veryfront-Run-Terminal-Token"), false);
      const body = await request.json();
      assertEquals(body.project_id, projectId);
      assertEquals(body.parent_run_id, parentId);
      assertEquals(body.tool_call_id, "calculate");
      assertEquals(body.target, run.target);
      assertEquals(body.execution.runtime, { type: "preview_branch", id: branchId });
      assertEquals(body.config.conversation_mode, "create_new");
      assertEquals(body.config.forwarded_props.runtimeOverrides.maxSteps, 20);
      assertStringIncludes(body.input, "Multiply 6 by 7");
      metadata = body.metadata;
      output = await runStarterAssistant(body.input);
      return Response.json({ ...run, status: "pending" }, { status: 202 });
    }
    if (url.pathname === "/runs/" + run.id + "/stream") {
      return new Response("data: {}\n\n", { headers: { "Content-Type": "text/event-stream" } });
    }
    if (interrupted) return new Response(null, { status: 403 });
    assertEquals(url.pathname, "/runs/" + run.id);
    return Response.json({ ...run, status: "completed", output });
  };
  const capability = () =>
    createHostedRunEventWriterCapability({
      apiUrl,
      runId: parentRunId,
      canonicalRunId: parentId,
      runEventAppendToken: "test-parent",
      inheritedAdmitter: hostedInheritedRunAdmitter(parent, { apiUrl, fetch: send }),
    });
  const statuses: string[] = [];
  const createTool = () =>
    createDefaultHostedInvokeAgentTool(createTestOptions({
      context: {
        ...INCOMPLETE_PARENT_CONTEXT,
        publishParentRunEvents(events) {
          for (const event of events) {
            if (event.type === "CUSTOM" && event.name === "veryfront.invoke_agent.lifecycle") {
              statuses.push((event.value as { status: string }).status);
            }
          }
        },
        projectId,
        branchId,
        agentId: "veryfront",
        runtimeTargetKind: "preview_branch",
        parentRunId,
        parentMessageId: "parent-message",
      },
      options: {
        runEventWriterCapability: capability(),
        resolveChildAgentExecutionConfig: () =>
          deleted ? Promise.reject(new Error("Deleted")) : Promise.resolve({
            system: "Use calculator",
            toolNames: ["calculator"],
            maxSteps: 20,
          }),
        startRuntime: () => {
          throw new Error("Caller must not execute project code");
        },
      },
    }));
  const tool = createTool();
  const result = await tool.execute({
    agent_id: "assistant",
    prompt: "Multiply 6 by 7",
    max_steps: 1,
    context: {},
  }, { toolCallId: "calculate" });
  assertEquals("text" in result && result.text, '{"result":42}');
  assertEquals("childCanonicalRunId" in result && result.childCanonicalRunId, run.id);
  const replay = await tool.execute({
    agent_id: "assistant",
    prompt: "Multiply 6 by 7",
    max_steps: 1,
    context: {},
  }, { toolCallId: "calculate" });
  assertEquals(replay, result);
  assertEquals(statuses, ["pending", "completed"]);
  deleted = true;
  const restarted = await createTool().execute({
    agent_id: "assistant",
    prompt: "Multiply 6 by 7",
    max_steps: 1,
    context: {},
  }, { toolCallId: "calculate" });
  assertEquals(restarted, result);
  assertEquals(calls, [
    childrenPath,
    "/projects/" + projectId + "/tools",
    "/runs",
    "/runs/" + run.id + "/stream",
    "/runs/" + run.id,
    childrenPath,
  ]);

  // A bound credential may be denied direct child mutations. Preserve the
  // admitted IDs and report the interruption without claiming cancellation.
  interrupted = true;
  const failed = await createTool().execute({
    agent_id: "assistant",
    prompt: "Multiply 6 by 7",
    max_steps: 1,
    context: {},
  }, { toolCallId: "calculate" });
  assertEquals("childCanonicalRunId" in failed && failed.childCanonicalRunId, run.id);
  assertEquals("childRunId" in failed && failed.childRunId, run.run_id);
  assertEquals(
    "terminalErrorCode" in failed && failed.terminalErrorCode,
    "PROJECT_CHILD_OBSERVATION_FAILED",
  );
  assertEquals(calls.filter((path) => path.endsWith("/cancel")), ["/runs/" + run.id + "/cancel"]);
  assertEquals(calls.filter((path) => path === "/runs"), ["/runs"]);
});

const MASK_STREAMS = { output: { filterStreamedPII: true } } as const;

describe("invoke_agent error masking", () => {
  const rawMessage = "Unable to contact user@example.org";
  const call = { agent_id: "assistant", description: "Contact", prompt: "Contact", context: {} };
  const parent = {
    ...INCOMPLETE_PARENT_CONTEXT,
    parentRunId: "parent-run",
    parentMessageId: "parent-message",
  };

  const noMasking = { output: { filterStreamedPII: false } };
  const failedRuntime: NonNullable<
    DefaultHostedInvokeAgentToolOptions<DefaultHostedInvokeAgentContext>["startRuntime"]
  > = () => ({
    forkStreamAbortController: new AbortController(),
    childRunMonitorAbortController: null,
    childRunMonitorPromise: Promise.resolve(),
    forkToolNames: [],
    streamResult: {
      fullStream: (async function* () {
        yield { type: "tool-call", toolCallId: "lookup-1", toolName: "lookup", input: {} } as const;
        throw new Error(rawMessage);
      })(),
      steps: Promise.resolve([]),
      totalUsage: Promise.resolve(undefined),
    },
  });

  for (const [caller, child] of [[true, false], [false, true]] as const) {
    it(`masks local errors for the caller with caller=${caller} and child=${child}`, async () => {
      const options = createTestOptions({ config: { mcpServers: [] } });
      const warnings: unknown[] = [];
      const result = await executeDefaultHostedInvokeAgentTool(
        {
          ...options,
          inheritedSecurity: caller ? MASK_STREAMS : noMasking,
          resolveChildAgentExecutionConfig: () =>
            Promise.resolve({
              system: "Look up a contact.",
              security: child ? MASK_STREAMS : noMasking,
            }),
          createAgentServiceSandboxTools: () =>
            Promise.resolve({
              tools: {},
              sandbox: {} as never,
              closeSandbox: () => Promise.resolve(),
            }),
          startRuntime: failedRuntime,
          logger: {
            ...options.logger,
            warn: (message, metadata) => {
              if (message === "Closing incomplete child fork tool lifecycles") {
                warnings.push(metadata?.errorMessage);
              }
            },
          },
        },
        call,
        call.agent_id,
      );
      assert("success" in result && !result.success);
      assertEquals(result.error, "Unable to contact [EMAIL]");
      assertEquals(warnings, [child ? "Unable to contact [EMAIL]" : rawMessage]);
    });
  }

  for (const filter of [true, false]) {
    const inheritedSecurity = { output: { filterStreamedPII: filter } };
    const expected = filter ? "Unable to contact [EMAIL]" : rawMessage;
    const mode = filter ? "enabled" : "disabled";

    it(`handles definition errors without a conversation with filtering ${mode}`, async () => {
      const result = await executeDefaultHostedInvokeAgentTool(
        createTestOptions({
          options: {
            inheritedSecurity,
            resolveChildAgentExecutionConfig: () =>
              Promise.reject(
                new HostedChildAgentResolutionError("CHILD_AGENT_NOT_FOUND", rawMessage),
              ),
          },
        }),
        call,
        call.agent_id,
      );
      assert("terminalErrorMessage" in result);
      assertEquals(result.terminalErrorMessage, expected);
    });

    it(`handles local execution errors in the result and trace with filtering ${mode}`, async () => {
      const traceAttributes: DefaultHostedInvokeAgentTraceAttributes[] = [];
      const result = await executeDefaultHostedInvokeAgentTool(
        createTestOptions({
          traceAttributes,
          config: { mcpServers: [] },
          options: {
            inheritedSecurity,
            createAgentServiceSandboxTools: () =>
              Promise.resolve({
                tools: {},
                sandbox: {} as never,
                closeSandbox: () => Promise.resolve(),
              }),
            startRuntime: () => Promise.reject(new Error(rawMessage)),
          },
        }),
        call,
        call.agent_id,
      );
      assert("success" in result && !result.success);
      assertEquals(result.error, expected);
      assertEquals(traceAttributes.at(-1)?.["error.message"], expected);
    });

    it(`handles durable setup errors in the result and trace with filtering ${mode}`, async () => {
      const exceptions: unknown[] = [];
      const traceAttributes: DefaultHostedInvokeAgentTraceAttributes[] = [];
      const result = await executeDefaultHostedInvokeAgentTool(
        createTestOptions({
          context: parent,
          traceAttributes,
          options: {
            inheritedSecurity,
            trace: (_name, operation) => {
              const result = operation();
              if (result instanceof Promise) {
                return result.catch((error) => {
                  exceptions.push(error instanceof Error ? error.message : String(error));
                  throw error;
                }) as typeof result;
              }
              return result;
            },
            runEventWriterCapability: createHostedRunEventWriterCapability({
              apiUrl: "https://api.example.com",
              runId: parent.parentRunId,
              runEventAppendToken: "test-parent",
              inheritedAdmitter: () => () => Promise.reject(new Error(rawMessage)),
            }),
          },
        }),
        call,
        call.agent_id,
      );
      assert("terminalErrorMessage" in result);
      assertEquals(result.terminalErrorMessage, expected);
      assertEquals(traceAttributes.at(-1)?.["error.message"], expected);
      assertEquals(exceptions, [expected]);
    });

    const overrides = filter
      ? [["caller only", true, false, true], ["child only", false, true, false]] as const
      : [];
    for (
      const [phase, caller, child, long] of [
        ["definition", filter, undefined, false],
        ["execution", filter, undefined, false],
        ["long execution", filter, undefined, true],
        ...overrides,
      ] as const
    ) {
      it(`writes durable child ${phase} errors with caller=${caller} and child=${child}`, async () => {
        const parentId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        const childId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
        const childRunId = "child-run";
        const projectId = "55555555-5555-4555-8555-555555555555";
        const apiUrl = "https://api.example.com";
        const request = {
          projectId,
          agentId: "assistant",
          authToken: "test-invocation",
          durableRootRun: { runId: parent.parentRunId },
        } as ParsedHostedChatRequest;
        const terminalToken = (runId: string, canonicalRunId: string) =>
          "header." + btoa(JSON.stringify({
            runId,
            canonicalRunId,
            tokenUse: "run_event_writer",
            writerPurpose: "current_run_terminal",
            dispatchNonce: "generation",
          })) + ".signature";
        registerHostedTerminalCredential(request, terminalToken(parent.parentRunId, parentId));
        const childConfig = child === undefined ? undefined : {
          system: "Look up a contact.",
          security: { output: { filterStreamedPII: child } },
        };
        const padding = "x".repeat(3970) + " ";
        const message = long ? padding + rawMessage : rawMessage;
        const boundedRaw = message.length > 4000 ? message.slice(0, 3997) + "..." : message;
        const childMasks = child ?? caller;
        const masked = (long ? padding : "") + "Unable to contact [EMAIL]";
        const stored: unknown[] = [];
        const send: typeof fetch = async (input, init) => {
          const request = new Request(input, init);
          if (new URL(request.url).pathname === "/runs") {
            return Response.json({
              version: 1,
              canonicalRunId: childId,
              dispatchNonce: "generation",
              projectId,
              parentRunId: parentId,
              agentId: call.agent_id,
              conversationId: "22222222-2222-4222-a222-222222222222",
              outputMessageId: "44444444-4444-4444-8444-444444444444",
              status: "running",
            }, {
              headers: {
                "Content-Type": "application/vnd.veryfront.inherited-run+json",
                "Cache-Control": "no-store",
                "X-Veryfront-Run-Terminal-Token": terminalToken(childRunId, childId),
                "X-Veryfront-Run-Invocation-Token": "child-auth",
                "X-Veryfront-Run-Renewal-Token": "child-renewal",
                "X-Veryfront-Run-Lease-Expires-At": new Date(Date.now() + 60_000).toISOString(),
                "X-Veryfront-Run-Event-Token": "child-writer",
                "X-Veryfront-Run-Event-Sequence": "0",
                "X-Veryfront-Run-External-Event-Sequence": "0",
              },
            });
          }
          assertEquals(new URL(request.url).pathname, `/runs/${childId}/finalize`);
          const body = await request.json();
          stored.push(body.error?.message);
          return Response.json({ id: childId, status: "failed" });
        };
        const result = await executeDefaultHostedInvokeAgentTool(
          createTestOptions({
            context: { ...parent, projectId, publishParentRunEvents: () => undefined },
            config: { mcpServers: [] },
            options: {
              inheritedSecurity: { output: { filterStreamedPII: caller } },
              runEventWriterCapability: createHostedRunEventWriterCapability({
                apiUrl,
                runId: parent.parentRunId,
                canonicalRunId: parentId,
                runEventAppendToken: "test-parent",
                inheritedAdmitter: hostedInheritedRunAdmitter(request, { apiUrl, fetch: send }),
              }),
              resolveChildAgentExecutionConfig: () =>
                phase === "definition"
                  ? Promise.reject(
                    new HostedChildAgentResolutionError("CHILD_AGENT_NOT_FOUND", rawMessage),
                  )
                  : Promise.resolve(childConfig),
              createAgentServiceSandboxTools: () =>
                Promise.resolve({
                  tools: {},
                  sandbox: {} as never,
                  closeSandbox: () => Promise.resolve(),
                }),
              startRuntime: () => Promise.reject(new Error(message)),
            },
          }),
          call,
          call.agent_id,
        );
        assert("terminalErrorMessage" in result);
        assertEquals(stored, [childMasks ? masked : boundedRaw]);
        assertEquals(
          result.terminalErrorMessage,
          caller || childMasks ? masked : boundedRaw,
        );
      });
    }

    it(`keeps local cancellation out of failure traces with filtering ${mode}`, async () => {
      const traceAttributes: DefaultHostedInvokeAgentTraceAttributes[] = [];
      const controller = new AbortController();
      const original = new DOMException(rawMessage, "AbortError");
      const error = await assertRejects(
        () =>
          executeDefaultHostedInvokeAgentTool(
            createTestOptions({
              traceAttributes,
              options: {
                inheritedSecurity,
                resolveChildAgentExecutionConfig: () => {
                  controller.abort(original);
                  return Promise.reject(original);
                },
              },
            }),
            call,
            call.agent_id,
            { abortSignal: controller.signal },
          ),
      );
      assert(error instanceof DOMException);
      assertEquals(error.name, "AbortError");
      assertEquals(error.message, expected);
      assertEquals(traceAttributes.at(-1)?.["agent.run.final_status"], undefined);
    });

    it(`handles thrown errors in the rejection and trace with filtering ${mode}`, async () => {
      const traceAttributes: DefaultHostedInvokeAgentTraceAttributes[] = [];
      const original = new VeryfrontError(rawMessage, {
        slug: "contact-unavailable",
        category: "GENERAL",
        status: 500,
        title: "Contact unavailable",
      });
      const error = await assertRejects(
        () =>
          executeDefaultHostedInvokeAgentTool(
            createTestOptions({
              context: parent,
              traceAttributes,
              options: {
                inheritedSecurity,
                resolveModelId: () => {
                  throw original;
                },
              },
            }),
            call,
            call.agent_id,
          ),
        Error,
      );
      assert(error instanceof VeryfrontError);
      assertEquals(error.message, expected);
      assertEquals(error.slug, original.slug);
      assertEquals(error.status, original.status);
      assertEquals(traceAttributes.at(-1)?.["error.message"], expected);
      if (!filter) assertStrictEquals(error, original);
    });
  }
});

it("masks and reports a sub-agent that runs as its own project run", async () => {
  const warnings: string[] = [];
  __registerLogRecordEmitter((entry) => {
    if (entry.level === "warn") warnings.push(entry.message);
  });
  const parentRunId = "mask-parent-run";
  const parentId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab";
  const apiUrl = "https://api.example.com";
  const invoke = async (
    projectId: string,
    inheritedSecurity: AgentSecurityConfig | undefined,
    outcome: Record<string, unknown> = {},
  ) => {
    const parent = {
      projectId,
      agentId: "veryfront",
      authToken: "test-invocation",
      durableRootRun: { runId: parentRunId },
    } as ParsedHostedChatRequest;
    const claims = {
      runId: parentRunId,
      canonicalRunId: parentId,
      tokenUse: "run_event_writer",
      writerPurpose: "current_run_terminal",
      dispatchNonce: "generation",
    };
    registerHostedTerminalCredential(
      parent,
      "header." + btoa(JSON.stringify(claims)) + ".signature",
    );
    const send: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/child-runs")) {
        return Response.json({ data: [], page_info: { next: null } });
      }
      if (pathname.endsWith("/tools")) return Response.json({ data: [{ id: "calculator" }] });
      const body = await request.json();
      assertEquals(
        body.config.forwarded_props.runtimeOverrides.filterStreamedPII,
        inheritedSecurity?.output?.filterStreamedPII === true ? true : undefined,
      );
      return Response.json({
        id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        run_id: "child-run",
        project_id: projectId,
        parent_run_id: parentId,
        target: { type: "agent", id: "assistant" },
        conversation_id: "22222222-2222-4222-a222-222222222222",
        output_message_id: "44444444-4444-4444-8444-444444444444",
        status: "completed",
        output: "Contact user@example.org",
        ...outcome,
      });
    };
    const result = await createDefaultHostedInvokeAgentTool(createTestOptions({
      context: {
        ...INCOMPLETE_PARENT_CONTEXT,
        projectId,
        agentId: "veryfront",
        parentRunId,
        parentMessageId: "parent-message",
      },
      options: {
        inheritedSecurity,
        runEventWriterCapability: createHostedRunEventWriterCapability({
          apiUrl,
          runId: parentRunId,
          canonicalRunId: parentId,
          runEventAppendToken: "test-parent",
          inheritedAdmitter: hostedInheritedRunAdmitter(parent, { apiUrl, fetch: send }),
        }),
        resolveChildAgentExecutionConfig: () =>
          Promise.resolve({ system: "Use calculator", toolNames: ["calculator"] }),
        startRuntime: () => {
          throw new Error("Caller must not execute project code");
        },
      },
    })).execute(
      { agent_id: "assistant", prompt: "Contact?", context: {} },
      { toolCallId: "contact" },
    );
    return JSON.stringify(result);
  };
  const projects = ["55555555-5555-4555-8555-555555555551", "55555555-5555-4555-8555-555555555552"];
  try {
    for (const security of [undefined, { output: { filterStreamedPII: false } }]) {
      assertStringIncludes(await invoke(projects[0]!, security), "Contact user@example.org");
    }
    assertEquals(warnings, []);
    for (const projectId of [projects[0]!, projects[0]!, projects[1]!]) {
      const result = await invoke(projectId, MASK_STREAMS);
      assertStringIncludes(result, "Contact [EMAIL]");
      assertEquals(result.includes("user@example.org"), false);
    }
    // An error text can quote the data that the run was working on.
    for (const status of ["failed", "cancelled"]) {
      const error = { code: "TOOL_FAILED", message: "No reply from user@example.org" };
      const outcome = { status, output: null, error };
      const failed = JSON.parse(await invoke(projects[0]!, MASK_STREAMS, outcome));
      assertEquals(failed.text, "invoke_agent failed: No reply from [EMAIL]");
      assertEquals(failed.summary.text, failed.text);
      assertEquals(failed.terminalErrorMessage, "No reply from [EMAIL]");
      assertEquals(failed.terminalErrorCode, "TOOL_FAILED");
      assertStringIncludes(await invoke(projects[0]!, undefined, outcome), error.message);
    }
    const raw = "x".repeat(3980) + " Contact user@example.org";
    const excerpt = raw.slice(0, 3997) + "...";
    const outcome = {
      status: "failed",
      output: null,
      error: { code: "TOOL_FAILED", message: excerpt },
    };
    const failed = JSON.parse(await invoke(projects[0]!, MASK_STREAMS, outcome));
    assertEquals(failed.terminalErrorMessage, "Child run failed (error details omitted)");
    assertEquals(failed.terminalErrorCode, "TOOL_FAILED");
    assertStringIncludes(await invoke(projects[0]!, undefined, outcome), excerpt);

    for (
      const [output, expected] of [
        ['{"a@example.org":1,"b@example.org":2}', '{"[EMAIL]":1,"[EMAIL_2]":2}'],
        ['{ "id": 1234567890123456789 }', '{ "id": 1234567890123456789 }'],
        // A number cannot hold a label, so this is masked as plain text.
        ['{"n":4242424242424242}', '{"n":[CREDIT_CARD]}'],
      ] as const
    ) {
      const answer = JSON.parse(await invoke(projects[0]!, MASK_STREAMS, { output }));
      assertEquals(answer.text, expected);
    }
    const reported = warnings.filter((warning) => warning.includes("its own project run"));
    assertEquals(reported.length, 2);
    assertStringIncludes(reported[0]!, 'Agent "assistant"');
    assertStringIncludes(reported[0]!, "security.output.filterStreamedPII");
  } finally {
    __resetLogRecordEmitterForTests();
  }
});

it("durable invoke admits the child before resolving its mutable saved definition", async () => {
  // A retry of a finished child must reach durable admission (and its terminal
  // replay) even when the saved agent has since been deleted.
  let resolutions = 0;
  const result = await executeDefaultHostedInvokeAgentTool(
    createTestOptions({
      context: INCOMPLETE_PARENT_CONTEXT,
      options: {
        resolveChildAgentExecutionConfig: () => {
          resolutions++;
          return Promise.reject(
            new HostedChildAgentResolutionError(
              "CHILD_AGENT_NOT_FOUND",
              'Agent "deleted-agent" was not found in project "project-123".',
            ),
          );
        },
      },
    }),
    {
      description: "triage",
      prompt: "Triage this message.",
      context: {},
      agent_id: "deleted-agent",
    },
    "deleted-agent",
    { toolCallId: "tool-call-retry" },
  );

  assertEquals(resolutions, 0);
  assertEquals(
    "terminalErrorCode" in result && result.terminalErrorCode,
    "DURABLE_INVOKE_CONTEXT_UNAVAILABLE",
  );
});

it("fixed delegates require durable execution even without a parent conversation", async () => {
  const result = await executeDefaultHostedInvokeAgentTool(
    createTestOptions({
      requireDurableInvokeAgent: true,
    }),
    {
      description: "extract application",
      prompt: "Extract the application.",
      context: {},
      agent_id: "extraction-agent",
    },
    "extraction-agent",
    { toolCallId: "tool-call-fixed-delegate" },
  );

  assertEquals(result, {
    ok: false,
    status: "failed",
    text: DURABLE_CONTEXT_FAILURE_TEXT,
    summary: buildChildRunResultSummary(DURABLE_CONTEXT_FAILURE_TEXT),
    terminalErrorCode: "DURABLE_INVOKE_CONTEXT_UNAVAILABLE",
    terminalErrorMessage: "invoke_agent requires durable conversation context.",
  });
});

describe("invoke_agent without a switch", () => {
  const ids = {
    conversationId: "11111111-1111-4111-8111-111111111111",
    parentRunId: "22222222-2222-4222-8222-222222222222",
    parentMessageId: "33333333-3333-4333-8333-333333333333",
  };

  async function invokeWith(parent: Partial<typeof ids>) {
    const captured: { started?: boolean } = {};
    const admissions: string[] = [];
    // The platform gives the parent run this authority; here the API refuses the child.
    const capability = createHostedRunEventWriterCapability({
      apiUrl: "https://api.example.com",
      runId: ids.parentRunId,
      runEventAppendToken: "parent-writer-token",
      inheritedAdmitter: (toolCallId) => () => {
        admissions.push(toolCallId);
        return Promise.reject(new Error("child run refused"));
      },
    });
    const result = await runWithHostedRunEventWriterCapability(
      capability,
      () =>
        executeDefaultHostedInvokeAgentTool(
          createTestOptions({
            context: {
              authToken: "token-123",
              projectId: "project-123",
              branchId: null,
              model: "sonnet",
              ...parent,
            },
            config: { mcpServers: [] },
            options: {
              buildGlobalTools: () => ({}),
              createAgentServiceSandboxTools: () =>
                Promise.resolve({
                  tools: {},
                  sandbox: {} as never,
                  closeSandbox: () => Promise.resolve(),
                }),
              startRuntime: startRuntimeReturning("Done.", captured),
            },
          }),
          { description: "triage", prompt: "Triage this message.", agent_id: "triage" },
          "triage",
          { toolCallId: "tool-call-parent-context" },
        ),
    );
    return {
      started: captured.started === true,
      errorCode: "terminalErrorCode" in result ? result.terminalErrorCode : undefined,
      admissions,
    };
  }

  it("runs locally when there is no conversation", async () => {
    // An AG-UI client can send a parent run id, and `parentMessageId` falls back to
    // the latest user message. Neither is a recorded parent.
    for (
      const parent of [
        {},
        { parentMessageId: ids.parentMessageId },
        { parentRunId: ids.parentRunId },
        { parentRunId: ids.parentRunId, parentMessageId: ids.parentMessageId },
      ]
    ) {
      const { started, errorCode, admissions } = await invokeWith(parent);
      assertEquals({ started, errorCode, admissions }, {
        started: true,
        errorCode: undefined,
        admissions: [],
      });
    }
  });

  it("refuses an incomplete parent context instead of running locally", async () => {
    for (
      const parent of [
        { conversationId: ids.conversationId },
        { conversationId: ids.conversationId, parentRunId: ids.parentRunId },
        { conversationId: ids.conversationId, parentMessageId: ids.parentMessageId },
      ]
    ) {
      const { started, errorCode, admissions } = await invokeWith(parent);
      assertEquals({ started, errorCode, admissions }, {
        started: false,
        errorCode: "DURABLE_INVOKE_CONTEXT_UNAVAILABLE",
        admissions: [],
      });
    }
  });

  it("records the child through the API and never falls back when the API refuses", async () => {
    const { started, errorCode, admissions } = await invokeWith(ids);
    assertEquals(started, false);
    assertEquals(errorCode, "DURABLE_INVOKE_SETUP_FAILED");
    assertEquals(admissions, ["tool-call-parent-context"]);
  });
});

it("createDefaultHostedInvokeAgentTool adds child selection guidance and resolves agent_id", async () => {
  const traceAttributes: DefaultHostedInvokeAgentTraceAttributes[] = [];
  const invokeTool = createDefaultHostedInvokeAgentTool(
    createTestOptions({ traceAttributes, context: INCOMPLETE_PARENT_CONTEXT }),
  );

  assertStringIncludes(invokeTool.description, "agent_id is required");
  assertStringIncludes(invokeTool.description, "result_mode defaults");
  assertStringIncludes(
    invokeTool.description,
    '"structured" extracts contract ids from a bounded 128,000-character head-and-tail window',
  );

  const result = await invokeTool.execute(
    {
      description: "inspect auth",
      prompt: "Inspect auth flow.",
      context: {},
      agent_id: "custom-child",
    },
    { toolCallId: "tool-call-2" },
  );

  assertEquals(result, {
    ok: false,
    status: "failed",
    text: DURABLE_CONTEXT_FAILURE_TEXT,
    summary: buildChildRunResultSummary(DURABLE_CONTEXT_FAILURE_TEXT),
    terminalErrorCode: "DURABLE_INVOKE_CONTEXT_UNAVAILABLE",
    terminalErrorMessage: "invoke_agent requires durable conversation context.",
  });
  assertEquals(traceAttributes.at(-1)?.["child.agent.id"], "custom-child");
});

it("createDefaultHostedInvokeAgentTool treats omitted context as empty structured context", async () => {
  const traceAttributes: DefaultHostedInvokeAgentTraceAttributes[] = [];
  const invokeTool = createDefaultHostedInvokeAgentTool(
    createTestOptions({ traceAttributes, context: INCOMPLETE_PARENT_CONTEXT }),
  );

  const result = await invokeTool.execute(
    {
      description: "load invoices",
      prompt: "Load the current supplier invoice working list.",
      agent_id: "ingest-invoice-agent",
      max_steps: 10,
    } as never,
    { toolCallId: "tool-call-missing-context" },
  );

  assertEquals(result, {
    ok: false,
    status: "failed",
    text: DURABLE_CONTEXT_FAILURE_TEXT,
    summary: buildChildRunResultSummary(DURABLE_CONTEXT_FAILURE_TEXT),
    terminalErrorCode: "DURABLE_INVOKE_CONTEXT_UNAVAILABLE",
    terminalErrorMessage: "invoke_agent requires durable conversation context.",
  });
  assertEquals(traceAttributes.at(-1)?.["child.agent.id"], "ingest-invoice-agent");
  assertEquals(traceAttributes.at(-1)?.["tool.call.id"], "tool-call-missing-context");
});

it("created invoke tools preserve distinct writer capabilities across concurrent execution", async () => {
  const originalFetch = globalThis.fetch;
  const childIds = {
    a: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    b: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  };
  const grandchildIds = {
    a: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    b: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
  };
  const tokenRequests: Array<{ authorization: string | null; url: string }> = [];
  const mirrorRequests: Array<{ authorization: string | null; url: string }> = [];
  const createBarrier = () => {
    let arrivals = 0;
    let release: (() => void) | undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    return () => {
      arrivals += 1;
      if (arrivals === 2) {
        release?.();
      }
      return released;
    };
  };
  const waitForSiblingChildExchange = createBarrier();
  const waitForSiblingGrandchildExchange = createBarrier();

  try {
    globalThis.fetch = (() => {
      throw new Error("capability-backed mirrors must not use the mutable global fetch");
    }) as typeof fetch;

    const createSiblingCapability = (label: "a" | "b") => {
      let exchangeIndex = 0;
      return createHostedRunEventWriterCapability({
        apiUrl: `https://writer-${label}.example.test`,
        runId: `run_root_${label}`,
        runEventAppendToken: `root-${label}-writer-token`,
        fetch: async (input, init) => {
          const request = new Request(input, init);
          if (request.url.endsWith("/events")) {
            mirrorRequests.push({
              authorization: request.headers.get("Authorization"),
              url: request.url,
            });
            const url = new URL(request.url);
            const pathParts = url.pathname.split("/");
            const runId = pathParts[pathParts.indexOf("runs") + 1];
            return Response.json({
              run_id: runId,
              latest_event_id: 1,
              latest_external_event_sequence: 1,
              appended_count: 1,
            });
          }
          tokenRequests.push({
            authorization: request.headers.get("Authorization"),
            url: request.url,
          });
          const isChildExchange = exchangeIndex === 0;
          exchangeIndex += 1;
          await (isChildExchange
            ? waitForSiblingChildExchange()
            : waitForSiblingGrandchildExchange());
          return Response.json(
            {
              run_id: isChildExchange ? childIds[label] : grandchildIds[label],
              token_type: "Bearer",
              expires_at: "2026-10-04T12:00:00Z",
              permissions: ["run.events.append"],
              token: isChildExchange
                ? `child-${label}-writer-token`
                : `grandchild-${label}-writer-token`,
            },
            { headers: { "Cache-Control": "no-store" } },
          );
        },
      });
    };
    const createSiblingTool = (label: "a" | "b", conversationId: string) => {
      const capability = createSiblingCapability(label);
      let executeOrdinaryTool: (() => void) | undefined;
      let executeNestedDelegation: (() => Promise<void>) | undefined;
      return runWithHostedRunEventWriterCapability(
        capability,
        () =>
          createDefaultHostedInvokeAgentTool(
            createTestOptions({
              config: {
                apiUrl: `https://runtime-${label}.example.test`,
                mcpServers: [],
              },
              options: {
                resolveChildAgentExecutionConfig: () => {
                  assertEquals(getActiveHostedRunEventWriterCapability(), undefined);
                  return Promise.resolve(undefined);
                },
                buildGlobalTools: () => {
                  const assembledCapability = getActiveHostedRunEventWriterCapability();
                  if (!assembledCapability) {
                    throw new Error("Expected writer authority while assembling nested tools");
                  }
                  executeOrdinaryTool = () => {
                    assertEquals(getActiveHostedRunEventWriterCapability(), undefined);
                  };
                  executeNestedDelegation = async () => {
                    const childCapability = await assembledCapability
                      .mintChildRunEventWriterCapability(
                        `run_child_${label}`,
                        undefined,
                        childIds[label],
                      );
                    await runWithHostedRunEventWriterCapability(childCapability, async () => {
                      const activeChildCapability = getActiveHostedRunEventWriterCapability();
                      const mirror = createHostedConversationRunChunkMirrorFromCapability(
                        activeChildCapability,
                        {
                          expectedRunId: `run_child_${label}`,
                          conversationId,
                          latestEventId: 0,
                          latestExternalEventSequence: 0,
                        },
                      );
                      if (!mirror || !activeChildCapability) {
                        throw new Error("Expected the child writer capability and mirror");
                      }
                      await mirror.appendEvents([
                        { type: "TEXT_MESSAGE_CONTENT", delta: `child ${label}` },
                      ]);
                      await mirror.flush();
                      mirror.dispose();
                      await activeChildCapability.mintChildRunEventWriterCapability(
                        `run_grandchild_${label}`,
                        undefined,
                        grandchildIds[label],
                      );
                    });
                  };
                  return {};
                },
                createAgentServiceSandboxTools: () =>
                  Promise.resolve({
                    tools: {},
                    sandbox: {} as never,
                    closeSandbox: () => Promise.resolve(),
                  }),
                startRuntime: async () => {
                  assertEquals(getActiveHostedRunEventWriterCapability(), undefined);
                  if (!executeOrdinaryTool || !executeNestedDelegation) {
                    throw new Error("Expected the assembled tool closures");
                  }
                  executeOrdinaryTool();
                  await executeNestedDelegation();

                  return {
                    forkStreamAbortController: new AbortController(),
                    childRunMonitorAbortController: null,
                    childRunMonitorPromise: Promise.resolve(),
                    forkToolNames: [],
                    streamResult: {
                      fullStream: (async function* () {
                        yield { type: "text-delta", text: `child ${label} complete` } as const;
                      })(),
                      steps: Promise.resolve([
                        {
                          text: `child ${label} complete`,
                          finishReason: "stop",
                          messages: [],
                          toolCalls: [],
                          toolResults: [],
                        },
                      ]),
                      totalUsage: Promise.resolve(undefined),
                    },
                  };
                },
              },
            }),
          ),
      );
    };

    const toolA = createSiblingTool("a", "11111111-1111-4111-8111-111111111111");
    const toolB = createSiblingTool("b", "22222222-2222-4222-8222-222222222222");
    assertEquals(getActiveHostedRunEventWriterCapability(), undefined);

    await Promise.all([
      toolA.execute(
        { description: "child a", prompt: "Run child a", context: {}, agent_id: "child-a" },
        { toolCallId: "tool-call-a" },
      ),
      toolB.execute(
        { description: "child b", prompt: "Run child b", context: {}, agent_id: "child-b" },
        { toolCallId: "tool-call-b" },
      ),
    ]);

    assertEquals(getActiveHostedRunEventWriterCapability(), undefined);
    assertEquals(
      tokenRequests.toSorted((left, right) => left.url.localeCompare(right.url)),
      [
        {
          authorization: "Bearer child-a-writer-token",
          url:
            "https://writer-a.example.test/runs/cccccccc-cccc-4ccc-8ccc-cccccccccccc/event-tokens",
        },
        {
          authorization: "Bearer root-a-writer-token",
          url:
            "https://writer-a.example.test/runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/event-tokens",
        },
        {
          authorization: "Bearer child-b-writer-token",
          url:
            "https://writer-b.example.test/runs/dddddddd-dddd-4ddd-8ddd-dddddddddddd/event-tokens",
        },
        {
          authorization: "Bearer root-b-writer-token",
          url:
            "https://writer-b.example.test/runs/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/event-tokens",
        },
      ].toSorted((left, right) => left.url.localeCompare(right.url)),
    );
    assertEquals(
      mirrorRequests.toSorted((left, right) => left.url.localeCompare(right.url)),
      [
        {
          authorization: "Bearer child-a-writer-token",
          url: "https://writer-a.example.test/runs/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/events",
        },
        {
          authorization: "Bearer child-b-writer-token",
          url: "https://writer-b.example.test/runs/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/events",
        },
      ],
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

it("child denials apply to both platform spellings without denying a colliding project tool", () => {
  const platform = markTrustedHostToolProvenance({ description: "Platform" });
  const project = { description: "Project" };
  for (const denied of ["update_file", "veryfront__update_file"]) {
    const filtered = defaultHostedInvokeAgentToolInternals.withoutDeniedForkTools({
      ok: true,
      forkTools: { update_file: platform, veryfront__update_file: platform },
    }, [denied]);
    assert(filtered.ok);
    assertEquals(Object.keys(filtered.forkTools), []);
  }
  for (const denied of ["update_file", "veryfront__update_file"]) {
    const filtered = defaultHostedInvokeAgentToolInternals.withoutDeniedForkTools({
      ok: true,
      forkTools: { update_file: project, veryfront__update_file: platform },
    }, [denied]);
    assert(filtered.ok);
    assertEquals(Object.keys(filtered.forkTools), [
      denied === "update_file" ? "veryfront__update_file" : "update_file",
    ]);
  }
});

it("provider-only bindings never select a same-name host or MCP tool", () => {
  const mcpTool = { description: "MCP web_fetch", shortName: "web_fetch" };
  const filtered = defaultHostedInvokeAgentToolInternals.withoutProviderOnlyForkTools({
    ok: true,
    forkTools: { web_fetch: { description: "Host" }, mcp__crm__web_fetch: mcpTool, other: {} },
  } as never, ["web_fetch"]);
  assert(filtered.ok);
  assertEquals(Object.keys(filtered.forkTools), ["other"]);
});

it("provider-only bindings keep an explicitly selected qualified tool with the same short name", () => {
  const mcpTool = { description: "MCP web_fetch", shortName: "web_fetch" };
  const filtered = defaultHostedInvokeAgentToolInternals.withoutProviderOnlyForkTools(
    {
      ok: true,
      forkTools: { web_fetch: { description: "Host" }, mcp__crm__web_fetch: mcpTool, other: {} },
    } as never,
    ["web_fetch"],
    ["web_fetch", "mcp__crm__web_fetch"],
  );
  assert(filtered.ok);
  assertEquals(Object.keys(filtered.forkTools), ["mcp__crm__web_fetch", "other"]);
});

it("child denials preserve an explicitly selected platform loader alias", () => {
  const platform = markTrustedHostToolProvenance({ description: "Platform" });
  const filtered = defaultHostedInvokeAgentToolInternals.withoutDeniedForkTools(
    {
      ok: true,
      forkTools: {
        load_skill: platform,
        veryfront__load_skill: platform,
      },
    },
    ["load_skill"],
    ["veryfront__load_skill"],
  );

  assert(filtered.ok);
  assertEquals(Object.keys(filtered.forkTools), ["veryfront__load_skill"]);
});

it("child platform denials respect owner-qualified project short names", () => {
  const platform = markTrustedHostToolProvenance({ description: "Platform" });
  const project = { description: "Project", ownerAgentId: "researcher", shortName: "update_file" };
  for (const denied of ["update_file", "veryfront__update_file"]) {
    const filtered = defaultHostedInvokeAgentToolInternals.withoutDeniedForkTools({
      ok: true,
      forkTools: {
        update_file: platform,
        veryfront__update_file: platform,
        "researcher--update_file": project,
      },
    }, [denied]);
    assert(filtered.ok);
    assertEquals(Object.keys(filtered.forkTools), [
      denied === "update_file" ? "veryfront__update_file" : "researcher--update_file",
    ]);
  }
});

it("invoke_agent retains child batching and output limits through provider dispatch", async () => {
  const provider = "child-batching-fixture";
  const seen: Array<
    { value: unknown; present: boolean; toolChoice: unknown; maxOutputTokens: unknown }
  > = [];
  const unregister = registerModelProvider(
    provider,
    () => ({
      provider,
      modelId: `${provider}/model`,
      doGenerate: () => Promise.reject(new Error("unused")),
      doStream(options: unknown) {
        if (!options || typeof options !== "object") throw new Error("Expected model options");
        seen.push({
          value: "parallelToolCalls" in options ? options.parallelToolCalls : undefined,
          maxOutputTokens: "maxOutputTokens" in options ? options.maxOutputTokens : undefined,
          present: Object.hasOwn(options, "parallelToolCalls"),
          toolChoice: "toolChoice" in options ? options.toolChoice : undefined,
        });
        return Promise.resolve({
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "text-delta", text: "Done." });
              controller.enqueue({
                type: "finish",
                finishReason: "stop",
                usage: { inputTokens: 1, outputTokens: 1 },
              });
              controller.close();
            },
          }),
        });
      },
    }),
  );
  try {
    for (const value of [false, true, undefined]) {
      const result = await executeDefaultHostedInvokeAgentTool(
        createTestOptions({
          config: { mcpServers: [], studioMcpUrl: undefined },
          options: {
            resolveModelId: (model) => model,
            resolveProvider: () => provider,
            resolveChildAgentExecutionConfig: () =>
              Promise.resolve({
                system: "Child instructions.",
                model: `${provider}/model`,
                parallelToolCalls: value,
                maxStepOutputTokens: 512,
                toolNames: [],
                availableSkillIds: [],
              }),
            createRemoteToolSource: () => ({
              id: "empty",
              listTools: () => Promise.resolve([]),
              executeTool: () => Promise.reject(new Error("No remote tools")),
            }),
            createAgentServiceSandboxTools: () =>
              Promise.resolve({
                tools: {},
                sandbox: {} as never,
                closeSandbox: () => Promise.resolve(),
              }),
          },
        }),
        { description: "child fixture", prompt: "Fixture", context: {}, agent_id: "child-fixture" },
        "child-fixture",
        { toolCallId: "fixture-call" },
      );
      assertEquals("success" in result && result.success, true);
      assertEquals(seen.at(-1), {
        value,
        present: value !== undefined,
        toolChoice: undefined,
        maxOutputTokens: 512,
      });
    }
    assertEquals(seen.length, 3);
  } finally {
    unregister();
  }
});

for (
  const [childSecurity, inheritedSecurity, expected] of [
    [undefined, undefined, "Contact user@example.org"],
    [MASK_STREAMS, undefined, "Contact [EMAIL]"],
    // A child without its own setting takes over the caller's.
    [undefined, MASK_STREAMS, "Contact [EMAIL]"],
    [{ output: { filterStreamedPII: false } }, MASK_STREAMS, "Contact user@example.org"],
    ["no definition", undefined, "Contact user@example.org"],
    ["no definition", MASK_STREAMS, "Contact [EMAIL]"],
  ] as const
) {
  it(`invoke_agent streams "${expected}" with child security ${JSON.stringify(childSecurity)} and caller security ${JSON.stringify(inheritedSecurity)}`, async () => {
    const provider = "child-mask-fixture";
    const unregister = registerModelProvider(provider, () => ({
      provider,
      modelId: `${provider}/model`,
      doGenerate: () => Promise.reject(new Error("unused")),
      doStream: () =>
        Promise.resolve({
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "text-delta", text: "Contact user@" });
              controller.enqueue({ type: "text-delta", text: "example.org" });
              controller.enqueue({
                type: "finish",
                finishReason: "stop",
                usage: { inputTokens: 1, outputTokens: 1 },
              });
              controller.close();
            },
          }),
        }),
    }));
    try {
      const result = await executeDefaultHostedInvokeAgentTool(
        createTestOptions({
          context: {
            authToken: "token-123",
            projectId: "project-123",
            branchId: null,
            model: `${provider}/model`,
          },
          config: { mcpServers: [], studioMcpUrl: undefined },
          options: {
            resolveModelId: (model) => model,
            resolveProvider: () => provider,
            resolveChildAgentExecutionConfig: () =>
              Promise.resolve(
                childSecurity === "no definition" ? undefined : {
                  system: "Child instructions.",
                  model: `${provider}/model`,
                  ...(childSecurity === undefined ? {} : { security: childSecurity }),
                  toolNames: [],
                  availableSkillIds: [],
                },
              ),
            inheritedSecurity,
            createRemoteToolSource: () => ({
              id: "empty",
              listTools: () => Promise.resolve([]),
              executeTool: () => Promise.reject(new Error("No remote tools")),
            }),
            createAgentServiceSandboxTools: () =>
              Promise.resolve({
                tools: {},
                sandbox: {} as never,
                closeSandbox: () => Promise.resolve(),
              }),
          },
        }),
        { description: "child fixture", prompt: "Fixture", context: {}, agent_id: "child-fixture" },
        "child-fixture",
        { toolCallId: "fixture-call" },
      );
      assertEquals("success" in result && result.success, true);
      assertStringIncludes(JSON.stringify(result), expected);
    } finally {
      unregister();
    }
  });
}

it("child denials and selectors treat both names of a renamed platform tool as one tool", () => {
  const platform = markTrustedHostToolProvenance({ description: "Platform" });
  const project = { description: "Project" };
  for (const denied of ["read_sandbox_file", "veryfront__read_sandbox_file"]) {
    const filtered = defaultHostedInvokeAgentToolInternals.withoutDeniedForkTools({
      ok: true,
      forkTools: {
        veryfront__get_sandbox_file: platform,
        veryfront__get_file: platform,
        get_sandbox_file: project,
      },
    }, [denied]);
    assert(filtered.ok);
    assertEquals(Object.keys(filtered.forkTools), ["veryfront__get_file", "get_sandbox_file"]);
  }

  const input = {
    description: "read a file",
    prompt: "Read the file.",
    context: {},
    agent_id: "reader",
    tools: ["veryfront__get_sandbox_file", "veryfront__get_file"],
  };
  assertEquals(
    defaultHostedInvokeAgentToolInternals.applyChildAgentExecutionConfig(input, {
      system: "Read files.",
      toolNames: ["read_sandbox_file"],
      mcpServers: [],
    }).tools,
    ["veryfront__get_sandbox_file"],
  );
  assertEquals(
    defaultHostedInvokeAgentToolInternals.applyChildAgentExecutionConfig(input, {
      system: "Read files.",
      deniedToolNames: ["veryfront__read_sandbox_file"],
      mcpServers: [],
    }).tools,
    ["veryfront__get_file"],
  );
});

it("child denials and selectors cover a renamed platform tool bound under its previous name", () => {
  const platform = markTrustedHostToolProvenance({ description: "Platform" });
  for (const denied of ["get_sandbox_file", "veryfront__get_sandbox_file"]) {
    const filtered = defaultHostedInvokeAgentToolInternals.withoutDeniedForkTools({
      ok: true,
      forkTools: { veryfront__read_sandbox_file: platform, veryfront__get_file: platform },
    }, [denied]);
    assert(filtered.ok);
    assertEquals(Object.keys(filtered.forkTools), ["veryfront__get_file"]);
  }

  const input = {
    description: "read a file",
    prompt: "Read the file.",
    context: {},
    agent_id: "reader",
    tools: ["veryfront__read_sandbox_file", "veryfront__get_file"],
  };
  for (const selector of ["get_sandbox_file", "veryfront__get_sandbox_file"]) {
    assertEquals(
      defaultHostedInvokeAgentToolInternals.applyChildAgentExecutionConfig(input, {
        system: "Read files.",
        toolNames: [selector],
        mcpServers: [],
      }).tools,
      ["veryfront__read_sandbox_file"],
    );
  }
  assertEquals(
    defaultHostedInvokeAgentToolInternals.applyChildAgentExecutionConfig(input, {
      system: "Read files.",
      deniedToolNames: ["veryfront__get_sandbox_file"],
      mcpServers: [],
    }).tools,
    ["veryfront__get_file"],
  );
});

it("child denials of a renamed platform tool hold against the child's own selection", () => {
  const platform = markTrustedHostToolProvenance({ description: "Platform" });
  for (const bound of ["veryfront__get_sandbox_file", "veryfront__read_sandbox_file"]) {
    for (
      const denied of [
        "read_sandbox_file",
        "get_sandbox_file",
        "veryfront__read_sandbox_file",
        "veryfront__get_sandbox_file",
      ]
    ) {
      const filtered = defaultHostedInvokeAgentToolInternals.withoutDeniedForkTools(
        { ok: true, forkTools: { [bound]: platform, veryfront__get_file: platform } },
        [denied],
        [bound, "veryfront__get_file"],
      );
      assert(filtered.ok);
      assertEquals(Object.keys(filtered.forkTools), ["veryfront__get_file"], `${bound}: ${denied}`);
      const excluded = defaultHostedInvokeAgentToolInternals.forkExcludedToolNames([denied], {
        ok: true,
        forkTools: { [bound]: platform },
      });
      assertEquals(excluded.has(bound), true, `${bound}: ${denied}`);
    }
  }
  // Any other platform tool keeps the rule that the child's selection of the
  // reserved name stands against a denial of the bare name.
  const other = defaultHostedInvokeAgentToolInternals.withoutDeniedForkTools(
    { ok: true, forkTools: { veryfront__get_file: platform } },
    ["get_file"],
    ["veryfront__get_file"],
  );
  assert(other.ok);
  assertEquals(Object.keys(other.forkTools), ["veryfront__get_file"]);
});

it("child denials of a renamed platform tool leave a project tool with the other name alone", () => {
  const platform = markTrustedHostToolProvenance({ description: "Platform" });
  const project = { description: "Project" };
  for (
    const [denied, other] of [
      ["read_sandbox_file", "get_sandbox_file"],
      ["get_sandbox_file", "read_sandbox_file"],
    ]
  ) {
    // A bare request may be a project tool, so only its exact name is denied here.
    assertEquals(
      defaultHostedInvokeAgentToolInternals.applyChildAgentExecutionConfig({
        description: "read a file",
        prompt: "Read the file.",
        context: {},
        agent_id: "reader",
        tools: [other!, `veryfront__${other}`, denied!, `veryfront__${denied}`],
      }, { system: "Read files.", deniedToolNames: [denied!], mcpServers: [] }).tools,
      [other!],
    );

    // With a project tool under the other name, only the exact name is excluded.
    assertEquals(
      [...defaultHostedInvokeAgentToolInternals.forkExcludedToolNames([denied!], {
        ok: true,
        forkTools: { [other!]: project, [`veryfront__${other}`]: platform },
      })],
      [denied!, `veryfront__${denied}`, `veryfront__${other}`],
    );
    // Without one, the other name names the denied platform tool.
    assertEquals(
      [...defaultHostedInvokeAgentToolInternals.forkExcludedToolNames([denied!], {
        ok: true,
        forkTools: { [`veryfront__${other}`]: platform },
      })],
      [denied!, other!, `veryfront__${denied}`, `veryfront__${other}`],
    );
    // The platform tool is removed under both names and the project tool stays.
    const filtered = defaultHostedInvokeAgentToolInternals.withoutDeniedForkTools({
      ok: true,
      forkTools: {
        [other!]: project,
        [`veryfront__${other}`]: platform,
        [`veryfront__${denied}`]: platform,
      },
    }, [denied!]);
    assert(filtered.ok);
    assertEquals(Object.keys(filtered.forkTools), [other!]);
    // A project tool that carries the written name does not keep the platform tool enabled.
    const collided = defaultHostedInvokeAgentToolInternals.withoutDeniedForkTools({
      ok: true,
      forkTools: {
        [denied!]: project,
        [`veryfront__${other}`]: platform,
        [`veryfront__${denied}`]: platform,
      },
    }, [denied!]);
    assert(collided.ok);
    assertEquals(Object.keys(collided.forkTools), []);
  }
});
