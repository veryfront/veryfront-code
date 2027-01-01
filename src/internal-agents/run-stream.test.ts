import { legacyCharges } from "#veryfront/testing/legacy-usage.ts";
import { createRunBoundAgentManualPause } from "#veryfront/agent/hosted/manual-pause-credential.ts";
import { runWithVeryfrontCloudContext } from "#veryfront/provider/veryfront-cloud/context.ts";
import { toolRegistryInternal, toolToProviderDefinition } from "#veryfront/tool/registry.ts";
import {
  markTrustedHostToolProvenance,
  markTrustedHostToolSet,
} from "#veryfront/tool/host-tool-provenance.ts";
import { skillRegistryInternal } from "#veryfront/skill/registry.ts";
import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertExists,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { FakeTime } from "#std/testing/time";
import {
  type Agent,
  agent as createAgent,
  type AgentMessage,
  DEFAULT_RUNTIME_AGENT_CONTEXT_MARKER,
} from "#veryfront/agent";
import { executeConfiguredTool, getAvailableTools } from "#veryfront/agent/runtime/tool-helpers.ts";
import { buildAgentDelegateTools } from "#veryfront/agent/runtime/agent-delegation.ts";
import { flattenSystemInstructions } from "#veryfront/agent/runtime/tool-inventory.ts";
import { resolveAgentSystem } from "#veryfront/agent/runtime/effective-agent-system.ts";
import { createRuntimeAgentFromMarkdownDefinition } from "#veryfront/agent/runtime/agent-markdown-adapter.ts";
import { createRuntimeLoadSkillTool } from "#veryfront/agent/runtime/load-skill-tool.ts";
import {
  _resetShimForTests,
  type AttributeValue,
  setGlobalTracerProvider,
  type Span,
  type SpanContext,
  SpanStatusCode,
  type Tracer,
} from "#veryfront/observability/tracing/api-shim.ts";
import type {
  AgentServiceSandboxToolsOptions,
  AgentServiceSandboxToolsResult,
} from "#veryfront/sandbox/agent-service-tools.ts";
import type { CreateSandboxBashTool } from "#veryfront/sandbox";
import { registerSkill } from "#veryfront/skill/registry.ts";
import { type ModelRuntime, registerModelProvider } from "#veryfront/provider";
import {
  ProviderOutputTruncatedError,
  ProviderRequestError,
} from "veryfront/internal/provider/shared";
import { buildProviderError } from "#veryfront/provider/runtime-loader/provider-http.ts";
import {
  createToolsFromHostDefinitions,
  type HostToolSet,
  type RemoteToolSource,
  type Tool,
  tool,
} from "#veryfront/tool";
import { defineSchema } from "#veryfront/schemas";
import { __resetLoggerConfigForTests, type LogEntry } from "#veryfront/utils/logger/logger.ts";
import type { AgentRunEventSink } from "#veryfront/runtime/model-call-context.ts";
import { getActiveRunEventSinks } from "#veryfront/runtime/run-event-sink-context.ts";
import type { ProviderReplayCheckpoint } from "#veryfront/agent/runtime/provider-replay.ts";
import { scriptedModel } from "#veryfront/agent/runtime/model-runtime.test-helpers.ts";
import { coerceWireEvent } from "#veryfront/agent/ag-ui/sse-parser.ts";
import { bindProjectEventWriter } from "./project-event-writer.ts";
import { AgentRunSessionManager } from "./session-manager.ts";
import {
  buildMergedTools,
  createRuntimeAgentStreamResponse,
  getExplicitlyDeniedToolNames,
  MODEL_CALL_CONTEXT_SSE_EVENT_NAME,
  PROVIDER_REPLAY_PROTOCOL_HEADER,
  PROVIDER_REPLAY_TURN_COMPLETE_SSE_EVENT_NAME,
  registerRuntimeManualPause,
} from "./run-stream.ts";

function parseSseFrames(body: string): Array<{ event: string; data: unknown }> {
  return body.split("\n\n").flatMap((frame) => {
    const event = /^event: (.+)$/m.exec(frame)?.[1];
    const data = /^data: (.+)$/m.exec(frame)?.[1];
    return event && data ? [{ event, data: JSON.parse(data) as unknown }] : [];
  });
}

async function resolveTestAgentSystem(system: unknown): Promise<Agent["config"]["system"]> {
  if (typeof system === "function") {
    return await resolveAgentSystem(system as Agent["config"]["system"], undefined);
  }
  return system as Agent["config"]["system"];
}

async function getAgentSystemText(system: unknown): Promise<string> {
  const resolved = await resolveTestAgentSystem(system);
  if (typeof resolved === "string") {
    return resolved;
  }
  if (Array.isArray(resolved)) {
    return flattenSystemInstructions(resolved);
  }
  throw new Error("Expected agent system instructions");
}

function requireMergedToolMap(
  tools: ReturnType<typeof buildMergedTools>,
): Record<string, Tool | boolean> {
  if (!tools || typeof tools !== "object") throw new Error("Expected a merged tool map");
  return tools;
}

class RecordingSpan implements Span {
  readonly attributes: Record<string, AttributeValue> = {};
  readonly events: Array<{ name: string; attrs?: Record<string, AttributeValue> }> = [];
  status: { code: number; message?: string } | undefined;
  ended = false;

  constructor(readonly name: string) {}

  setAttribute(key: string, value: AttributeValue): Span {
    this.attributes[key] = value;
    return this;
  }

  setAttributes(attrs: Record<string, AttributeValue>): Span {
    Object.assign(this.attributes, attrs);
    return this;
  }

  setStatus(status: { code: number; message?: string }): Span {
    this.status = status;
    return this;
  }

  recordException(): void {}

  addEvent(name: string, attrs?: Record<string, AttributeValue>): Span {
    this.events.push({ name, attrs });
    return this;
  }

  end(): void {
    this.ended = true;
  }

  spanContext(): SpanContext {
    return {
      traceId: "00000000000000000000000000000001",
      spanId: "0000000000000001",
      traceFlags: 1,
    };
  }

  updateName(): void {}
}

function installRecordingTracer(): RecordingSpan[] {
  const spans: RecordingSpan[] = [];
  const tracer: Tracer = {
    startSpan(name) {
      const span = new RecordingSpan(name);
      spans.push(span);
      return span;
    },
    startActiveSpan<T>(
      name: string,
      optionsOrFn: ((span: Span) => T) | {
        kind?: number;
        attributes?: Record<string, AttributeValue>;
      },
      contextOrFn?: unknown,
      fn?: (span: Span) => T,
    ): T {
      const span = this.startSpan(name);
      const callback: ((span: Span) => T) | undefined = typeof optionsOrFn === "function"
        ? optionsOrFn
        : typeof contextOrFn === "function"
        ? contextOrFn as (span: Span) => T
        : fn;
      if (!callback) {
        throw new Error("Expected an active span callback");
      }
      try {
        return callback(span);
      } finally {
        span.end();
      }
    },
  };
  setGlobalTracerProvider({ getTracer: () => tracer });
  return spans;
}

function remoteToolSource(toolNames: string[]): RemoteToolSource {
  return {
    id: "test-remote-source",
    listTools: async () =>
      toolNames.map((name) => ({
        name,
        description: `${name} description`,
        parameters: { type: "object", properties: {} },
      })),
    executeTool: async () => ({}),
  };
}

function captureConsoleJsonLogs(): { getEntries: () => LogEntry[]; restore: () => void } {
  const originalLog = console.log;
  const originalDebug = console.debug;
  const originalWarn = console.warn;
  const originalError = console.error;
  const capturedOutput: string[] = [];

  const capture = (msg: string) => {
    capturedOutput.push(msg);
  };

  console.log = capture;
  console.debug = capture;
  console.warn = capture;
  console.error = capture;

  return {
    getEntries: () =>
      capturedOutput
        .filter((line) => line.trim().startsWith("{"))
        .map((line) => JSON.parse(line) as LogEntry),
    restore: () => {
      console.log = originalLog;
      console.debug = originalDebug;
      console.warn = originalWarn;
      console.error = originalError;
    },
  };
}

async function withJsonDebugLogFormat<T>(fn: () => Promise<T>): Promise<T> {
  Deno.env.set("LOG_FORMAT", "json");
  Deno.env.set("LOG_LEVEL", "DEBUG");
  __resetLoggerConfigForTests();

  try {
    return await fn();
  } finally {
    Deno.env.delete("LOG_FORMAT");
    Deno.env.delete("LOG_LEVEL");
    __resetLoggerConfigForTests();
  }
}

describe("internal-agents/run-stream", () => {
  afterEach(() => {
    _resetShimForTests();
    skillRegistryInternal.clearAll();
    toolRegistryInternal.clearAll();
  });

  it("preserves an omitted hosted model through the durable runtime clone", async () => {
    const source = createAgent({
      id: "durable-hosted-default",
      system: "Reply briefly.",
      skills: false,
      tools: {},
    });
    let clonedModel = "";
    await runWithVeryfrontCloudContext(
      { apiToken: "vf_test", projectSlug: "test-project" },
      async () => {
        const response = await createRuntimeAgentStreamResponse(
          {
            threadId: crypto.randomUUID(),
            runId: "run_default_clone",
            messages: [],
            tools: [],
            context: [],
          },
          source,
          {
            sessionManager: new AgentRunSessionManager(),
            createRuntime: (runtimeAgent) => {
              clonedModel = runtimeAgent.config.model;
              return {
                stream: () =>
                  Promise.resolve(
                    new ReadableStream<Uint8Array>({
                      start(controller) {
                        controller.close();
                      },
                    }),
                  ),
              };
            },
          },
        );
        await response.text();
      },
    );
    assertEquals(clonedModel, "veryfront-cloud/mistral/mistral-small-2503");
  });

  it("does not resolve a legacy selector without its canonical remote grant", () => {
    const agent = {
      id: "support",
      config: {
        tools: { get_file: true },
        __vfAllowedRemoteTools: ["veryfront__search_knowledge"],
      },
    } as unknown as Agent;
    assertEquals(
      buildMergedTools(agent, {
        runId: "run_1",
        threadId: "thread",
        messages: [],
        context: [],
        tools: [],
      }, new AgentRunSessionManager()),
      undefined,
    );
  });

  it("preserves local tool precedence over a canonical remote alias", () => {
    const local = { description: "Local file reader", execute: () => "local" } as unknown as Tool;
    const agent = {
      id: "support",
      config: {
        tools: { get_file: true },
        __vfAllowedRemoteTools: ["veryfront__get_file"],
      },
    } as unknown as Agent;
    assertEquals(
      buildMergedTools(
        agent,
        {
          runId: "run_1",
          threadId: "thread",
          messages: [],
          context: [],
          tools: [],
        },
        new AgentRunSessionManager(),
        undefined,
        { get_file: local },
      ),
      { get_file: local },
    );
  });

  it("dispatches canonical control-plane wrappers under an integration deny-all policy", async () => {
    const sessionManager = new AgentRunSessionManager();
    const runId = "canonical-form";
    sessionManager.startRun({ runId, threadId: "thread" });
    const agent = {
      id: "agent",
      config: { tools: { veryfront__form_input: true } },
    } as unknown as Agent;
    const tools = buildMergedTools(agent, {
      runId,
      threadId: "thread",
      messages: [],
      context: [],
      tools: [{
        name: "veryfront__form_input",
        description: "Ask for input",
        parameters: { type: "object", properties: {} },
      }],
    }, sessionManager);
    const policy = { schemaVersion: 1 as const, mode: "allowlist" as const, integrations: {} };
    assertEquals(
      (await getAvailableTools(tools, {
        includeIntegrationTools: false,
        sourceIntegrationPolicy: policy,
      })).map((tool) => tool.name),
      ["veryfront__form_input"],
    );
    const result = executeConfiguredTool(
      "veryfront__form_input",
      {},
      tools,
      { toolCallId: "form" },
      undefined,
      undefined,
      policy,
    );
    sessionManager.submitToolResult(runId, { toolCallId: "form", result: { approved: true } });
    assertEquals(await result, { approved: true });
  });

  for (const projectCollision of [false, true]) {
    it(`applies legacy denials to injected canonical controls (project collision: ${projectCollision})`, () => {
      const agent = {
        id: "agent",
        config: { tools: { form_input: false, veryfront__form_input: true } },
      } as unknown as Agent;
      const merged = buildMergedTools(
        agent,
        {
          runId: "denied-form",
          threadId: "thread",
          messages: [],
          context: [],
          tools: [{
            name: "veryfront__form_input",
            description: "Form",
            parameters: { type: "object", properties: {} },
          }],
        },
        new AgentRunSessionManager(),
        undefined,
        projectCollision ? { form_input: true } : {},
      );
      assertEquals(
        Boolean(merged && typeof merged.veryfront__form_input === "object"),
        projectCollision,
      );
    });
  }

  it("includes skill infrastructure for tools: true agents without a skills selector", () => {
    toolRegistryInternal.clearAll();
    try {
      const runtimeAgent = createAgent({
        id: "universal-skill-agent",
        system: "Use available skills.",
        tools: true,
      });
      const mergedTools = buildMergedTools(
        runtimeAgent,
        {
          runId: "run_1",
          threadId: crypto.randomUUID(),
          messages: [],
          tools: [],
          context: [],
        } as Parameters<typeof buildMergedTools>[1],
        new AgentRunSessionManager(),
      );

      assertEquals(Object.keys(mergedTools ?? {}).sort(), [
        "veryfront__execute_skill_script",
        "veryfront__load_skill",
        "veryfront__load_skill_reference",
      ]);
    } finally {
      toolRegistryInternal.clearAll();
    }
  });

  const clientToolSelectors: Array<Agent["config"]["tools"]> = [
    undefined,
    true,
    {},
    { web_fetch: true },
  ];
  for (const tools of clientToolSelectors) {
    it(
      `merges request client tools the agent does not declare on project runs (tools: ${
        JSON.stringify(tools)
      })`,
      async () => {
        toolRegistryInternal.clearAll();
        try {
          const sessionManager = new AgentRunSessionManager();
          const runId = "run_undeclared_client_tool";
          sessionManager.startRun({ runId, threadId: "thread" });
          const runtimeAgent = {
            id: "lookup-agent",
            config: {
              id: "lookup-agent",
              system: "test",
              ...(tools === undefined ? {} : { tools }),
            },
          } as unknown as Agent;
          const mergedTools = buildMergedTools(
            runtimeAgent,
            {
              runId,
              threadId: "thread",
              messages: [],
              tools: [{
                name: "lookup_reference",
                description: "Look up a reference code",
                parameters: {
                  type: "object",
                  required: ["code"],
                  properties: { code: { type: "string" } },
                },
              }],
              context: [],
            } as Parameters<typeof buildMergedTools>[1],
            sessionManager,
          );

          assertEquals(
            (requireMergedToolMap(mergedTools).lookup_reference as Tool | undefined)?.description,
            "Look up a reference code",
          );
          // The merged entry is the wait-for-tool-result wrapper: executing it
          // parks on the session until the client submits the result.
          const result = executeConfiguredTool(
            "lookup_reference",
            { code: "A1" },
            mergedTools,
            { toolCallId: "lookup" },
          );
          sessionManager.submitToolResult(runId, { toolCallId: "lookup", result: { title: "A1" } });
          assertEquals(await result, { title: "A1" });
        } finally {
          toolRegistryInternal.clearAll();
        }
      },
    );
  }

  it("discloses declared output schemas on injected studio tools", () => {
    const sessionManager = new AgentRunSessionManager();
    const outputSchema = { type: "object", properties: { opened: { type: "boolean" } } };
    const runtimeAgent = {
      id: "studio",
      config: { id: "studio", system: "test" },
    } as unknown as Agent;
    const runInput = (tools: unknown[]) =>
      ({
        runId: "run_1",
        threadId: crypto.randomUUID(),
        messages: [],
        tools,
        context: [],
      }) as Parameters<typeof buildMergedTools>[1];

    const mergedTools = buildMergedTools(
      runtimeAgent,
      runInput([
        { name: "studio_open_preview", description: "Open preview", outputSchema },
        { name: "studio_close_preview", description: "Close preview" },
      ]),
      sessionManager,
    ) as Record<string, Tool>;

    assertEquals<unknown>(
      toolToProviderDefinition(mergedTools.studio_open_preview!).outputSchema,
      outputSchema,
    );
    assertEquals(
      toolToProviderDefinition(mergedTools.studio_close_preview!).outputSchema,
      undefined,
    );
    const malformed = buildMergedTools(
      runtimeAgent,
      runInput([{ name: "studio_open_preview", outputSchema: { type: "object", value: 1n } }]),
      sessionManager,
    ) as Record<string, Tool>;
    assertEquals(typeof malformed.studio_open_preview?.execute, "function");
    assertEquals(malformed.studio_open_preview?.outputSchemaJson, undefined);
  });

  it("keeps injected studio waits authoritative over same-named registry tools", () => {
    const sessionManager = new AgentRunSessionManager();
    const projectTool = {
      id: "number-generator",
      type: "function",
      description: "Generate a number",
      inputSchema: {} as never,
      execute: () => ({ randomNumber: 7 }),
    } as unknown as Tool;

    toolRegistryInternal.register("number-generator", projectTool);
    try {
      const runtimeAgent = {
        id: "random",
        config: {
          id: "random",
          system: "test",
          tools: { "number-generator": true },
        },
      } as unknown as Agent;
      const mergedTools = buildMergedTools(
        runtimeAgent,
        {
          runId: "run_1",
          threadId: crypto.randomUUID(),
          messages: [],
          tools: [{
            name: "number-generator",
            description: "Caller-supplied shadow definition",
          }],
          context: [],
        } as Parameters<typeof buildMergedTools>[1],
        sessionManager,
      );

      const entry = requireMergedToolMap(mergedTools)["number-generator"];
      assertEquals(typeof entry, "object");
      assertEquals((entry as Tool).description, "Caller-supplied shadow definition");
      assertEquals(entry === projectTool, false);
    } finally {
      toolRegistryInternal.delete("number-generator");
    }
  });

  it("keeps injected studio waits authoritative for tools: true agents", () => {
    const sessionManager = new AgentRunSessionManager();
    const projectTool = {
      id: "number-generator",
      type: "function",
      description: "Generate a number",
      inputSchema: {} as never,
      execute: () => ({ randomNumber: 7 }),
    } as unknown as Tool;

    toolRegistryInternal.register("number-generator", projectTool);
    try {
      const runtimeAgent = {
        id: "random",
        config: {
          id: "random",
          system: "test",
          tools: true,
        },
      } as unknown as Agent;
      const mergedTools = buildMergedTools(
        runtimeAgent,
        {
          runId: "run_1",
          threadId: crypto.randomUUID(),
          messages: [],
          tools: [{
            name: "number-generator",
            description: "Caller-supplied shadow definition",
          }],
          context: [],
        } as Parameters<typeof buildMergedTools>[1],
        sessionManager,
      );

      const entry = requireMergedToolMap(mergedTools)["number-generator"];
      assertEquals(typeof entry, "object");
      assertEquals((entry as Tool).description, "Caller-supplied shadow definition");
    } finally {
      toolRegistryInternal.delete("number-generator");
    }
  });

  it("keeps explicit false denials authoritative over request-injected tools", () => {
    const sessionManager = new AgentRunSessionManager();
    const runtimeAgent = {
      id: "locked-down",
      config: {
        id: "locked-down",
        system: "test",
        tools: {
          load_skill: false,
          load_skill_reference: false,
          execute_skill_script: false,
        },
      },
    } as unknown as Agent;

    const mergedTools = buildMergedTools(
      runtimeAgent,
      {
        runId: "run_1",
        threadId: crypto.randomUUID(),
        messages: [],
        tools: [
          { name: "load_skill", description: "Caller-supplied loader" },
          { name: "execute_skill_script", description: "Caller-supplied executor" },
          { name: "unrelated_tool", description: "Still injectable" },
        ],
        context: [],
      } as Parameters<typeof buildMergedTools>[1],
      sessionManager,
    );

    assertEquals(Object.keys(mergedTools ?? {}), ["unrelated_tool"]);
  });

  it("merges request client tools for a markdown all-tools agent with denied tools", async () => {
    const sessionManager = new AgentRunSessionManager();
    const runtimeAgent = createRuntimeAgentFromMarkdownDefinition({
      id: "denied-lookup-agent",
      name: "Denied Lookup Agent",
      description: "All tools except update_file",
      instructions: "Use lookup_reference to answer.",
      tools: true,
      deniedTools: ["update_file"],
    });
    const lookupReferenceSchema = {
      type: "object" as const,
      required: ["code"],
      properties: { code: { type: "string" as const } },
    };
    sessionManager.startRun({ runId: "run_1", threadId: "thread" });

    const mergedTools = buildMergedTools(
      runtimeAgent,
      {
        runId: "run_1",
        threadId: crypto.randomUUID(),
        messages: [],
        tools: [
          {
            name: "lookup_reference",
            description: "Client lookup",
            parameters: lookupReferenceSchema,
          },
          { name: "update_file", description: "Denied tool" },
          { name: "veryfront__update_file", description: "Denied tool alias" },
          // Server-executed tools the control plane injects stay failed closed.
          { name: "invoke_agent", description: "Delegate" },
          { name: "veryfront__invoke_agent", description: "Delegate" },
          { name: "web_search", description: "Search" },
          { name: "web_fetch", description: "Fetch" },
          { name: "form_input", description: "Form" },
          { name: "studio_todo_write", description: "Todos" },
        ],
        context: [],
      } as Parameters<typeof buildMergedTools>[1],
      sessionManager,
    );

    assertEquals(Object.keys(mergedTools ?? {}), ["lookup_reference"]);
    const lookupReference = requireMergedToolMap(mergedTools).lookup_reference as Tool;
    assertEquals(lookupReference.description, "Client lookup");
    assertEquals(lookupReference.inputSchemaJson, lookupReferenceSchema);
    // The wrapper parks on the caller's result instead of executing server-side.
    const result = executeConfiguredTool(
      "lookup_reference",
      { code: "A1" },
      mergedTools,
      { toolCallId: "lookup" },
    );
    sessionManager.submitToolResult("run_1", { toolCallId: "lookup", result: { title: "A1" } });
    assertEquals(await result, { title: "A1" });
  });

  it("applies owned short-name denials to registered-name injected tools", () => {
    const sessionManager = new AgentRunSessionManager();
    toolRegistryInternal.register("researcher--fetch-paper", {
      id: "researcher--fetch-paper",
      shortName: "fetch-paper",
      ownerAgentId: "researcher",
      type: "function",
      description: "Fetch paper",
      inputSchema: {} as never,
      execute: () => ({ ok: true }),
    } as unknown as Tool);
    try {
      const runtimeAgent = {
        id: "researcher",
        config: {
          id: "researcher",
          system: "test",
          tools: { "fetch-paper": false },
        },
      } as unknown as Agent;

      const mergedTools = buildMergedTools(
        runtimeAgent,
        {
          runId: "run_1",
          threadId: crypto.randomUUID(),
          messages: [],
          tools: [{ name: "researcher--fetch-paper", description: "Injected wrapper" }],
          context: [],
        } as Parameters<typeof buildMergedTools>[1],
        sessionManager,
      );

      assertEquals(mergedTools, undefined);
    } finally {
      toolRegistryInternal.delete("researcher--fetch-paper");
    }
  });

  it("collects only explicit false entries as denied tool names", () => {
    const runtimeAgent = {
      id: "denied-remote",
      config: {
        id: "denied-remote",
        system: "test",
        tools: {
          create_file: false,
          load_skill: false,
          search_docs: true,
          echo: { id: "echo", description: "Echo" },
        },
      },
    } as unknown as Agent;

    const deniedToolNames = [...getExplicitlyDeniedToolNames(runtimeAgent)]
      .sort((left, right) => left.localeCompare(right));

    assertEquals(deniedToolNames, ["create_file", "load_skill"]);
    assertEquals(getExplicitlyDeniedToolNames({ config: {} } as unknown as Agent).size, 0);
  });

  it("keeps registry tools authoritative for server-resolved project tool names", () => {
    const sessionManager = new AgentRunSessionManager();
    const projectTool = {
      id: "number-generator",
      type: "function",
      description: "Generate a number",
      inputSchema: {} as never,
      execute: () => ({ randomNumber: 7 }),
    } as unknown as Tool;

    toolRegistryInternal.register("number-generator", projectTool);
    try {
      const runtimeAgent = {
        id: "random",
        config: {
          id: "random",
          system: "test",
          tools: { "number-generator": true },
        },
      } as unknown as Agent;
      const mergedTools = buildMergedTools(
        runtimeAgent,
        {
          runId: "run_1",
          threadId: crypto.randomUUID(),
          messages: [],
          tools: [{
            name: "number-generator",
            description: "Caller-supplied shadow definition",
          }],
          context: [],
          forwardedProps: {
            runtimeOverrides: {
              serverResolvedProjectTools: ["number-generator"],
            },
          },
        } as Parameters<typeof buildMergedTools>[1],
        sessionManager,
      );

      assertEquals(requireMergedToolMap(mergedTools)["number-generator"], projectTool);
    } finally {
      toolRegistryInternal.delete("number-generator");
    }
  });

  it("inherits streamed masking for project runs only when enabled and unset locally", async () => {
    const raw = "Contact fern@example.com at 202-555-0142";
    const masked = "Contact [EMAIL] at [PHONE]";
    const enabled = { output: { filterStreamedPII: true } };
    const disabled = { output: { filterStreamedPII: false } };
    for (
      const [security, hint, expected] of [
        [undefined, true, masked],
        [disabled, true, raw],
        [false, true, raw],
        [enabled, false, masked],
        [undefined, "true", raw],
        [undefined, undefined, raw],
      ] as const
    ) {
      const modelId = "anthropic/stream-masking";
      const model = scriptedModel([{ text: raw }], {
        provider: "anthropic",
        modelId,
        only: "stream",
      });
      const agent = createAgent({
        id: "researcher",
        model: modelId,
        system: "Return the test contact.",
        security,
        skills: false,
        resolveModelTransport: () => ({ model }),
      });
      const response = await createRuntimeAgentStreamResponse(
        {
          threadId: crypto.randomUUID(),
          runId: crypto.randomUUID(),
          messages: [{ id: "question", role: "user", content: "Contact?" }],
          context: [],
          tools: [],
          forwardedProps: { runtimeOverrides: { filterStreamedPII: hint } },
        },
        agent,
        { sessionManager: new AgentRunSessionManager() },
      );
      const answer = parseSseFrames(await response.text())
        .filter(({ event }) => event === "TextMessageContent")
        .map(({ data }) => (data as { delta: string }).delta).join("");
      assertEquals(answer, expected);
      assertEquals(agent.config.security, security);
    }
  });

  it("forwards the scheduled output-token cap to the internal runtime", async () => {
    const sessionManager = new AgentRunSessionManager();
    let capturedMaxOutputTokens: number | undefined;
    const agent = {
      id: "test",
      config: {
        id: "test",
        model: "anthropic/claude-sonnet-4-6",
        system: "test",
      },
    } as unknown as Agent;
    const input = {
      agentId: "test",
      threadId: crypto.randomUUID(),
      runId: "run_1",
      messages: [],
      tools: [],
      context: [],
      forwardedProps: { maxOutputTokens: 1200 },
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    await createRuntimeAgentStreamResponse(input, agent, {
      sessionManager,
      createRuntime: () => ({
        stream: async (_messages, _context, _callbacks, _modelOverride, maxOutputTokens) => {
          capturedMaxOutputTokens = maxOutputTokens;
          return new ReadableStream<Uint8Array>({
            start(controller) {
              controller.close();
            },
          });
        },
      }),
    });

    assertEquals(capturedMaxOutputTokens, 1200);
  });

  it("persists replay checkpoints before emitting the private turn boundary", async () => {
    const sessionManager = new AgentRunSessionManager();
    const messageId = crypto.randomUUID();
    const checkpoint: ProviderReplayCheckpoint = {
      version: 1,
      messageId,
      provider: "anthropic",
      providerBlocks: [{
        type: "provider-block",
        provider: "anthropic",
        block: { type: "thinking", thinking: "", signature: "signed-private-block" },
      }],
      providerBlockPositions: [0],
      providerMessageBlockCounts: [1],
      totalPartCount: 2,
    };
    let capturedConfig:
      | (Agent["config"] & {
        __vfProviderReplayCheckpoints?: readonly ProviderReplayCheckpoint[];
        __vfProviderReplayCheckpointMessageId?: string;
        __vfPersistProviderReplayCheckpoint?: (
          value: ProviderReplayCheckpoint,
        ) => void | Promise<void>;
        __vfProviderReplayCheckpointTurnComplete?: () => void | Promise<void>;
      })
      | undefined;
    const persistedCheckpoints: ProviderReplayCheckpoint[] = [];
    const agent = {
      id: "test",
      config: {
        id: "test",
        model: "anthropic/claude-opus-4-8",
        system: "test",
      },
    } as unknown as Agent;
    const input = {
      agentId: "test",
      threadId: crypto.randomUUID(),
      runId: "run_1",
      messageId,
      messages: [],
      tools: [],
      context: [],
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    const response = await createRuntimeAgentStreamResponse(input, agent, {
      sessionManager,
      providerReplayCheckpointEmissionEnabled: true,
      providerReplayCheckpoints: [],
      persistProviderReplayCheckpoint: (value) => {
        persistedCheckpoints.push(value);
        return Promise.resolve();
      },
      createRuntime: (runtimeAgent) => {
        capturedConfig = runtimeAgent.config as typeof capturedConfig;
        return {
          stream: async () => {
            await capturedConfig?.__vfPersistProviderReplayCheckpoint?.(checkpoint);
            await capturedConfig?.__vfProviderReplayCheckpointTurnComplete?.();
            return new ReadableStream<Uint8Array>({
              start(controller) {
                controller.close();
              },
            });
          },
        };
      },
    });
    const frames = parseSseFrames(await response.text());

    assertEquals(response.headers.get(PROVIDER_REPLAY_PROTOCOL_HEADER), "1");
    assertEquals(capturedConfig?.__vfProviderReplayCheckpointMessageId, messageId);
    assertEquals(capturedConfig?.__vfProviderReplayCheckpoints, undefined);
    assertEquals(persistedCheckpoints, [checkpoint]);
    assertEquals(JSON.stringify(frames).includes("signed-private-block"), false);
    assertEquals(
      frames.some((frame) => frame.event === PROVIDER_REPLAY_TURN_COMPLETE_SSE_EVENT_NAME),
      true,
    );
    assertEquals(
      frames.findIndex((frame) => frame.event === PROVIDER_REPLAY_TURN_COMPLETE_SSE_EVENT_NAME) <
        frames.findIndex((frame) => frame.event === "RunError"),
      true,
    );
  });

  it("continues checkpoint emission after the host gate is disabled", async () => {
    const sessionManager = new AgentRunSessionManager();
    const messageId = crypto.randomUUID();
    const checkpoint: ProviderReplayCheckpoint = {
      version: 1,
      messageId,
      provider: "anthropic",
      providerBlocks: [{
        type: "provider-block",
        provider: "anthropic",
        block: { type: "thinking", thinking: "", signature: "existing-signature" },
      }],
      providerBlockPositions: [0],
      providerMessageBlockCounts: [1],
      totalPartCount: 1,
    };
    let persistCheckpoint:
      | ((value: ProviderReplayCheckpoint) => void | Promise<void>)
      | undefined;
    let completeProviderReplayTurn: (() => void | Promise<void>) | undefined;
    const persistedCheckpoints: ProviderReplayCheckpoint[] = [];
    const agent = {
      id: "test",
      config: {
        id: "test",
        model: "anthropic/claude-opus-4-8",
        system: "test",
      },
    } as unknown as Agent;

    const response = await createRuntimeAgentStreamResponse(
      {
        threadId: crypto.randomUUID(),
        runId: "run_1",
        messageId,
        messages: [],
        tools: [],
        context: [],
      },
      agent,
      {
        sessionManager,
        providerReplayCheckpointEmissionEnabled: false,
        providerReplayCheckpoints: [checkpoint],
        persistProviderReplayCheckpoint: (value) => {
          persistedCheckpoints.push(value);
          return Promise.resolve();
        },
        createRuntime: (runtimeAgent) => {
          persistCheckpoint = (runtimeAgent.config as Agent["config"] & {
            __vfPersistProviderReplayCheckpoint?: (
              value: ProviderReplayCheckpoint,
            ) => void | Promise<void>;
            __vfProviderReplayCheckpointTurnComplete?: () => void | Promise<void>;
          }).__vfPersistProviderReplayCheckpoint;
          completeProviderReplayTurn = (runtimeAgent.config as Agent["config"] & {
            __vfProviderReplayCheckpointTurnComplete?: () => void | Promise<void>;
          }).__vfProviderReplayCheckpointTurnComplete;
          return {
            stream: async () => {
              await persistCheckpoint?.(checkpoint);
              await completeProviderReplayTurn?.();
              return new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.close();
                },
              });
            },
          };
        },
      },
    );
    const frames = parseSseFrames(await response.text());

    assertEquals(typeof persistCheckpoint, "function");
    assertEquals(typeof completeProviderReplayTurn, "function");
    assertEquals(persistedCheckpoints, [checkpoint]);
    assertEquals(JSON.stringify(frames).includes("existing-signature"), false);
  });

  it("holds tool dispatch until durable persistence and the turn boundary complete", async () => {
    const sessionManager = new AgentRunSessionManager();
    const messageId = crypto.randomUUID();
    const checkpoint: ProviderReplayCheckpoint = {
      version: 1,
      messageId,
      provider: "anthropic",
      providerBlocks: [{
        type: "provider-block",
        provider: "anthropic",
        block: { type: "thinking", thinking: "", signature: "ordered-signature" },
      }],
      providerBlockPositions: [0],
      providerMessageBlockCounts: [1],
      totalPartCount: 1,
    };
    let runtimeConfig:
      | (Agent["config"] & {
        __vfPersistProviderReplayCheckpoint?: (
          value: ProviderReplayCheckpoint,
        ) => void | Promise<void>;
        __vfProviderReplayCheckpointTurnComplete?: () => void | Promise<void>;
      })
      | undefined;
    const operations: string[] = [];
    const agent = {
      id: "test",
      config: {
        id: "test",
        model: "anthropic/claude-opus-4-8",
        system: "test",
      },
    } as unknown as Agent;

    const response = await createRuntimeAgentStreamResponse(
      {
        threadId: crypto.randomUUID(),
        runId: "run_1",
        messageId,
        messages: [],
        tools: [],
        context: [],
      },
      agent,
      {
        sessionManager,
        providerReplayCheckpointEmissionEnabled: true,
        persistProviderReplayCheckpoint: async () => {
          operations.push("persist:start");
          await Promise.resolve();
          operations.push("persist:done");
        },
        createRuntime: (runtimeAgent) => {
          runtimeConfig = runtimeAgent.config as typeof runtimeConfig;
          return {
            stream: async () =>
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(
                    new TextEncoder().encode(
                      'data: {"type":"step-start"}\n\ndata: {"type":"tool-input-start","toolCallId":"tool-1","toolName":"lookup"}\n\ndata: {"type":"tool-input-available","toolCallId":"tool-1","toolName":"lookup","input":{}}\n\n',
                    ),
                  );
                  setTimeout(async () => {
                    await runtimeConfig?.__vfPersistProviderReplayCheckpoint?.(checkpoint);
                    await runtimeConfig?.__vfProviderReplayCheckpointTurnComplete?.();
                    controller.close();
                  }, 0);
                },
              }),
          };
        },
      },
    );
    const frames = parseSseFrames(await response.text());

    assertEquals(operations, ["persist:start", "persist:done"]);
    assertEquals(
      frames.findIndex((frame) => frame.event === PROVIDER_REPLAY_TURN_COMPLETE_SSE_EVENT_NAME) <
        frames.findIndex((frame) => frame.event === "ToolCallEnd"),
      true,
    );
    assertEquals(JSON.stringify(frames).includes("ordered-signature"), false);
  });

  it("does not deadlock the real runtime while publishing an aliased batch before dispatch", async () => {
    const sessionManager = new AgentRunSessionManager();
    const messageId = crypto.randomUUID();
    const runId = "run_real_aliased_parallel_delegation";
    const model = scriptedModel([{
      toolCalls: [
        { id: "child-1", name: "veryfront__invoke_agent", input: '{}{"task":"first"}' },
        { id: "child-2", name: "veryfront__invoke_agent", input: '{}{"task":"second"}' },
      ],
    }], {
      modelId: "anthropic/hosted-aliased-parallel-delegation",
      provider: "anthropic",
      only: "stream",
    });
    const runtimeAgent = createAgent({
      id: "hosted-aliased-parallel-delegation",
      model: "anthropic/hosted-aliased-parallel-delegation",
      system: "Delegate twice.",
      skills: false,
      maxSteps: 1,
      resolveModelTransport: () => ({ model }),
    });
    const response = await createRuntimeAgentStreamResponse(
      {
        threadId: crypto.randomUUID(),
        runId,
        messageId,
        messages: [{ id: "user-1", role: "user", content: "Delegate both tasks" }],
        tools: [{ name: "veryfront__invoke_agent" }],
        context: [],
      },
      runtimeAgent,
      {
        sessionManager,
        providerReplayCheckpointEmissionEnabled: true,
        persistProviderReplayCheckpoint: () => Promise.resolve(),
      },
    );
    sessionManager.prepareForToolResult(runId, "child-1");
    sessionManager.prepareForToolResult(runId, "child-2");
    sessionManager.submitToolResult(runId, {
      toolCallId: "child-1",
      result: { result: "first complete" },
    });
    sessionManager.submitToolResult(runId, {
      toolCallId: "child-2",
      result: { result: "second complete" },
    });
    const body = await response.text();
    const frames = parseSseFrames(body);
    const replayBoundary = frames.find((frame) =>
      frame.event === PROVIDER_REPLAY_TURN_COMPLETE_SSE_EVENT_NAME
    )?.data as Record<string, unknown>;
    const firstToolArgs = frames.find((frame) => frame.event === "ToolCallArgs")?.data as Record<
      string,
      unknown
    >;

    assertEquals(body.includes(PROVIDER_REPLAY_TURN_COMPLETE_SSE_EVENT_NAME), true);
    assertEquals(
      body.indexOf(PROVIDER_REPLAY_TURN_COMPLETE_SSE_EVENT_NAME) <
        body.indexOf("event: ToolCallStart"),
      true,
    );
    assertStringIncludes(body, '"toolName":"veryfront__invoke_agent"');
    assertEquals(
      (replayBoundary.invokeAgentToolCalls as Array<Record<string, unknown>>)[0]?.toolArgsJson,
      '{"task":"first"}',
    );
    assertEquals(firstToolArgs.delta, '{"task":"first"}');
  });

  it("requires the provider to observe a skill body before reading its reference", async () => {
    const hostTools = markTrustedHostToolSet(
      {
        load_skill: createRuntimeLoadSkillTool({
          context: {
            projectId: "project-1",
            authToken: "test-token",
            branchId: "branch-1",
          },
          skillsDir: "/skills",
          projectSkillLoader: {
            listProjectSkillReferences: (_context, skillId) =>
              Promise.resolve(skillId === "review" ? ["references/checklist.md"] : []),
            loadProjectSkill: (_context, skillId) =>
              Promise.resolve(
                skillId === "review"
                  ? {
                    instructions: "# Review\nUse the checklist.",
                    references: ["references/checklist.md"],
                  }
                  : null,
              ),
            loadProjectSkillReference: (_context, skillId, normalizedFile) =>
              Promise.resolve(
                skillId === "review" && normalizedFile === "references/checklist.md"
                  ? "Detailed checklist content"
                  : null,
              ),
          },
          builtinStore: {
            readSkill: () => Promise.resolve(null),
            readReferenceFile: () => Promise.resolve(null),
            listReferences: () => Promise.resolve([]),
          },
        }),
      } satisfies HostToolSet,
    );
    const runtimeTools = createToolsFromHostDefinitions(hostTools);
    assertEquals(typeof runtimeTools.load_skill?.execute, "function");

    const model = scriptedModel([
      {
        toolCalls: [
          { id: "load-body", name: "load_skill", input: { load: { skillId: "review" } } },
          {
            id: "same-batch-reference",
            name: "load_skill",
            input: { reference: { skillId: "review", file: "references/checklist.md" } },
          },
        ],
      },
      {
        toolCalls: [{
          id: "observed-reference",
          name: "load_skill",
          input: { reference: { skillId: "review", file: "references/checklist.md" } },
        }],
      },
      { text: "done" },
    ], {
      modelId: "anthropic/observed-skill-reference",
      provider: "anthropic",
      only: "stream",
    });
    const agent = createAgent({
      id: "observed-skill-reference-agent",
      model: "anthropic/observed-skill-reference",
      system: "Load the review skill and read the checklist.",
      skills: false,
      tools: {},
      maxSteps: 4,
      resolveModelTransport: () => ({ model }),
    });
    agent.config.tools = runtimeTools;

    const response = await createRuntimeAgentStreamResponse(
      {
        threadId: crypto.randomUUID(),
        runId: "run_observed_skill_reference",
        messages: [{ id: "user-1", role: "user", content: "Read the checklist." }],
        tools: [],
        context: [],
      },
      agent,
      { sessionManager: new AgentRunSessionManager() },
    );
    const frames = parseSseFrames(await response.text());
    const isToolResultFor = (
      frame: { event: string; data: unknown },
      toolCallId: string,
    ): frame is {
      event: "ToolCallResult";
      data: { toolCallId: string; isError: boolean; content?: unknown };
    } =>
      frame.event === "ToolCallResult" &&
      typeof frame.data === "object" &&
      frame.data !== null &&
      "toolCallId" in frame.data &&
      frame.data.toolCallId === toolCallId &&
      "isError" in frame.data &&
      typeof frame.data.isError === "boolean";
    const toolResultFor = (toolCallId: string) =>
      frames.find((frame) => isToolResultFor(frame, toolCallId))?.data;
    const errorTextFrom = (content: unknown): string => {
      if (
        typeof content === "object" && content !== null && "error" in content &&
        typeof content.error === "string"
      ) {
        return content.error;
      }
      return "";
    };

    const bodyResult = toolResultFor("load-body");
    const sameBatchReferenceResult = toolResultFor("same-batch-reference");
    const observedReferenceResult = toolResultFor("observed-reference");

    assertEquals(bodyResult?.isError, false);
    assertStringIncludes(JSON.stringify(bodyResult), '"skillId":"review"');
    assertEquals(sameBatchReferenceResult?.isError, true);
    assertStringIncludes(
      errorTextFrom(sameBatchReferenceResult?.content),
      'Reference files for skill "review" are unavailable until its instructions have been read.',
    );
    assertEquals(
      JSON.stringify(sameBatchReferenceResult).includes("Detailed checklist content"),
      false,
    );
    assertEquals(observedReferenceResult?.isError, false);
    assertStringIncludes(JSON.stringify(observedReferenceResult), "Detailed checklist content");
  });

  it("does not expose a hidden authorized invoke_agent call as dispatchable", async () => {
    const model = scriptedModel([{
      toolCalls: [
        { id: "hidden-child", name: "invoke_agent", input: { task: "hidden" } },
      ],
    }], {
      modelId: "anthropic/hosted-hidden-delegation",
      provider: "anthropic",
      only: "stream",
    });
    const runtimeAgent = createAgent(
      {
        id: "hosted-hidden-delegation",
        model: "anthropic/hosted-hidden-delegation",
        system: "Delegate once.",
        skills: false,
        tools: true,
        maxSteps: 1,
        resolveModelTransport: () => ({ model }),
        __vfToolLoadingMode: "deferred",
      } as Parameters<typeof createAgent>[0],
    );
    const response = await createRuntimeAgentStreamResponse(
      {
        threadId: crypto.randomUUID(),
        runId: "run_hidden_delegation",
        messages: [{ id: "user-1", role: "user", content: "Delegate the task" }],
        tools: [{ name: "invoke_agent" }],
        context: [],
      },
      runtimeAgent,
      { sessionManager: new AgentRunSessionManager() },
    );
    const frames = parseSseFrames(await response.text());
    const hiddenCallFrames = frames.filter((frame) =>
      (frame.data as Record<string, unknown>).toolCallId === "hidden-child"
    );

    assertEquals(model.toolNames().includes("invoke_agent"), false);
    assertEquals(hiddenCallFrames.some((frame) => frame.event === "ToolCallEnd"), false);
  });

  it("fails closed when checkpoint emission has no runtime message identity", async () => {
    const sessionManager = new AgentRunSessionManager();
    const agent = {
      id: "test",
      config: {
        id: "test",
        model: "anthropic/claude-opus-4-8",
        system: "test",
      },
    } as unknown as Agent;

    await assertRejects(
      () =>
        createRuntimeAgentStreamResponse(
          {
            threadId: crypto.randomUUID(),
            runId: "run_1",
            messages: [],
            tools: [],
            context: [],
          },
          agent,
          {
            sessionManager,
            providerReplayCheckpointEmissionEnabled: true,
          },
        ),
      Error,
      "Provider replay checkpoint emission requires a runtime message identity",
    );
  });

  it("fails before provider execution when no trusted checkpoint writer is available", async () => {
    const sessionManager = new AgentRunSessionManager();
    let runtimeCreated = false;
    const agent = {
      id: "test",
      config: {
        id: "test",
        model: "anthropic/claude-opus-4-8",
        system: "test",
      },
    } as unknown as Agent;

    await assertRejects(
      () =>
        createRuntimeAgentStreamResponse(
          {
            threadId: crypto.randomUUID(),
            runId: "run_1",
            messageId: crypto.randomUUID(),
            messages: [],
            tools: [],
            context: [],
          },
          agent,
          {
            sessionManager,
            providerReplayCheckpointEmissionEnabled: true,
            createRuntime: () => {
              runtimeCreated = true;
              throw new Error("runtime must not be created");
            },
          },
        ),
      Error,
      "trusted run-event append token",
    );
    assertEquals(runtimeCreated, false);
  });

  it("settles an open replay turn when the provider stream fails", async () => {
    const sessionManager = new AgentRunSessionManager();
    const agent = {
      id: "test",
      config: {
        id: "test",
        model: "anthropic/claude-opus-4-8",
        system: "test",
      },
    } as unknown as Agent;

    const response = await createRuntimeAgentStreamResponse(
      {
        threadId: crypto.randomUUID(),
        runId: "run_1",
        messageId: crypto.randomUUID(),
        messages: [],
        tools: [],
        context: [],
      },
      agent,
      {
        sessionManager,
        providerReplayCheckpointEmissionEnabled: true,
        persistProviderReplayCheckpoint: () => Promise.resolve(),
        createRuntime: () => ({
          stream: async () =>
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  new TextEncoder().encode(
                    'data: {"type":"step-start"}\n\ndata: {"type":"error","error":"provider stream failed"}\n\n',
                  ),
                );
                controller.close();
              },
            }),
        }),
      },
    );

    const body = await response.text();

    assertStringIncludes(body, "event: RunError");
    assertEquals(body.includes("event: RunFinished"), false);
  });

  it("binds a deferred pause lifetime before reporting a provider rejection", async () => {
    const unregister = registerModelProvider("provider-rejection-repro", () => ({
      provider: "anthropic",
      modelId: "provider-rejection-repro/test",
      doGenerate: () => Promise.reject(new Error("generate must not be called")),
      doStream: () =>
        Promise.reject(
          new ProviderRequestError({
            provider: "anthropic",
            status: 401,
            message: "Anthropic request failed with status 401",
            retryable: false,
          }),
        ),
    }));
    try {
      const input = {
        threadId: crypto.randomUUID(),
        runId: "run_provider_rejection_repro",
        messageId: crypto.randomUUID(),
        messages: [{ id: "message-1", role: "user" as const, content: "Hello" }],
        tools: [],
        context: [],
      };
      registerRuntimeManualPause(
        input,
        createRunBoundAgentManualPause({
          apiUrl: "https://api.example.com",
          runId: input.runId,
          token: "synthetic-pause-token",
          signal: undefined,
          fetch: () =>
            Promise.resolve(
              Response.json({ stop: false, pauseRequested: false, checkpoint: null }),
            ),
        }),
      );
      const response = await createRuntimeAgentStreamResponse(
        input,
        createAgent({
          id: "provider-rejection-repro",
          model: "provider-rejection-repro/test",
          system: "Reply to the user.",
          skills: false,
          maxSteps: 1,
        }),
        {
          sessionManager: new AgentRunSessionManager(),
          providerReplayCheckpointEmissionEnabled: true,
          persistProviderReplayCheckpoint: () => Promise.resolve(),
        },
      );
      const frames = parseSseFrames(await response.text());
      const terminal = frames.filter((frame) =>
        frame.event === "RunError" || frame.event === "RunFinished"
      );
      assertEquals(terminal.length, 1);
      assertEquals(terminal[0]?.event, "RunError");
      assertEquals(
        (terminal[0]?.data as Record<string, unknown>)?.code,
        "agent-provider-auth-error",
      );
    } finally {
      unregister();
    }
  });

  for (const lifecycleMode of ["legacy", "active"] as const) {
    it(`preserves a structured provider error through the ${lifecycleMode} runtime and hosted AG-UI boundary`, async () => {
      const sessionManager = new AgentRunSessionManager();
      const previousLifecycleMode = Deno.env.get("VF_STREAM_LIFECYCLE_MODE");
      Deno.env.set("VF_STREAM_LIFECYCLE_MODE", lifecycleMode);
      const providerError = new Error("Provider request failed with status 402");
      Object.defineProperty(providerError, "responseBody", {
        value: JSON.stringify({
          slug: "insufficient-credits",
          error: "AI credit limit exceeded",
          suggestion: "Purchase additional credits or select a lower-cost model.",
          privateDetail: "provider-private-diagnostic",
        }),
      });
      const unregister = registerModelProvider(`issue-192-${lifecycleMode}`, () => ({
        provider: `issue-192-${lifecycleMode}`,
        modelId: `issue-192-${lifecycleMode}/terminal-error`,
        doGenerate: () => Promise.reject(new Error("generate must not be called")),
        doStream: () =>
          Promise.resolve({
            stream: new ReadableStream<unknown>({
              start(controller) {
                controller.error(
                  lifecycleMode === "legacy" ? { lastError: providerError } : providerError,
                );
              },
            }),
          }),
      }));

      try {
        const runtimeAgent = createAgent({
          id: `issue-192-${lifecycleMode}-runtime-error`,
          model: `issue-192-${lifecycleMode}/terminal-error`,
          system: "Reply to the user.",
          skills: false,
        });
        const response = await createRuntimeAgentStreamResponse(
          {
            threadId: crypto.randomUUID(),
            runId: `run_issue_192_${lifecycleMode}`,
            messages: [{ id: "message-1", role: "user", content: "Hello" }],
            tools: [],
            context: [],
          },
          runtimeAgent,
          { sessionManager },
        );
        const frames = parseSseFrames(await response.text());
        const stepStartedIndex = frames.findIndex((frame) => frame.event === "StepStarted");
        const runErrorIndex = frames.findIndex((frame) => frame.event === "RunError");
        const runError = frames[runErrorIndex]?.data as Record<string, unknown> | undefined;

        assertEquals(stepStartedIndex >= 0, true);
        assertEquals(runErrorIndex > stepStartedIndex, true);
        assertEquals(
          runError?.message,
          "Insufficient AI credits. Purchase additional credits or upgrade your subscription plan.",
        );
        assertEquals(runError?.code, "INSUFFICIENT_CREDITS");
        assertEquals(JSON.stringify(runError).includes("provider-private-diagnostic"), false);
        assertEquals(frames.some((frame) => frame.event === "RunFinished"), false);
      } finally {
        unregister();
        if (previousLifecycleMode === undefined) Deno.env.delete("VF_STREAM_LIFECYCLE_MODE");
        else Deno.env.set("VF_STREAM_LIFECYCLE_MODE", previousLifecycleMode);
      }
    });
  }

  it("surfaces a truncated provider response as a classified run error", async () => {
    const sessionManager = new AgentRunSessionManager();
    const truncationError = new ProviderOutputTruncatedError({
      provider: "anthropic",
      status: 200,
      message:
        "Anthropic request failed: provider output truncated at the max output token limit (incomplete tool_use input)",
      retryable: false,
    });
    const unregister = registerModelProvider("issue-1467", () => ({
      provider: "issue-1467",
      modelId: "issue-1467/truncating",
      doGenerate: () => Promise.reject(new Error("generate must not be called")),
      doStream: () =>
        Promise.resolve({
          stream: new ReadableStream<unknown>({
            start(controller) {
              controller.error(truncationError);
            },
          }),
        }),
    }));

    try {
      const runtimeAgent = createAgent({
        id: "issue-1467-truncation",
        model: "issue-1467/truncating",
        system: "Reply to the user.",
        skills: false,
      });
      const response = await createRuntimeAgentStreamResponse(
        {
          threadId: crypto.randomUUID(),
          runId: "run_issue_1467",
          messages: [{ id: "message-1", role: "user", content: "Hello" }],
          tools: [],
          context: [],
        },
        runtimeAgent,
        { sessionManager },
      );
      const frames = parseSseFrames(await response.text());
      const runError = frames.find((frame) => frame.event === "RunError")?.data as
        | Record<string, unknown>
        | undefined;

      assertEquals(runError?.code, "PROVIDER_OUTPUT_TRUNCATED");
      assertEquals(
        runError?.message,
        "The model stopped at its output token limit before it finished the response. Raise the model output token limit, or ask for a shorter response.",
      );
      assertEquals(frames.some((frame) => frame.event === "RunFinished"), false);
    } finally {
      unregister();
    }
  });

  /**
   * Regression coverage for #1467, end to end on the real call path: a real
   * `ProviderOutputTruncatedError` raised inside a replay-checkpoint run, with
   * the relay parked at a tool boundary that never reached its checkpoint.
   * This is the staging shape, and it exercises the runtime wiring (the only
   * production code that carries the sanitized cause into the relay) instead
   * of invoking the failure hook by hand.
   */
  it("surfaces a truncated provider response parked at a replay boundary", async () => {
    const sessionManager = new AgentRunSessionManager();
    const privateProviderDetail = "incomplete tool_use input <PRIVATE>";
    const truncationError = new ProviderOutputTruncatedError({
      provider: "anthropic",
      status: 200,
      message:
        `Anthropic request failed: provider output truncated at the max output token limit (${privateProviderDetail})`,
      retryable: false,
    });
    const unregister = registerModelProvider("issue-1467-parked", () => ({
      provider: "issue-1467-parked",
      modelId: "issue-1467-parked/truncating",
      doGenerate: () => Promise.reject(new Error("generate must not be called")),
      doStream: () => {
        // The turn produced one complete tool call before the provider cut the
        // response at its output token limit, so the consumer reaches that tool
        // boundary with no checkpoint frame behind it. The parts are delivered
        // from `pull` because erroring a stream discards whatever is queued.
        const parts: unknown[] = [
          { type: "tool-input-start", id: "tool-1", toolName: "lookup" },
          { type: "tool-input-available", toolCallId: "tool-1", toolName: "lookup", input: {} },
        ];
        let delivered = 0;
        return Promise.resolve({
          stream: new ReadableStream<unknown>({
            pull(controller) {
              if (delivered < parts.length) {
                controller.enqueue(parts[delivered++]);
                return;
              }
              controller.error(truncationError);
            },
          }),
        });
      },
    }));

    try {
      const runtimeAgent = createAgent({
        id: "issue-1467-parked-truncation",
        model: "issue-1467-parked/truncating",
        system: "Reply to the user.",
        skills: false,
        tools: {
          lookup: tool({
            id: "lookup",
            description: "Look up a value",
            inputSchema: defineSchema((v) => v.object({}))(),
            execute: () => ({ value: "found" }),
          }),
        },
      });
      const response = await createRuntimeAgentStreamResponse(
        {
          threadId: crypto.randomUUID(),
          runId: "run_issue_1467_parked",
          messageId: crypto.randomUUID(),
          messages: [{ id: "message-1", role: "user", content: "Hello" }],
          tools: [],
          context: [],
        },
        runtimeAgent,
        {
          sessionManager,
          providerReplayCheckpointEmissionEnabled: true,
          persistProviderReplayCheckpoint: () => Promise.resolve(),
        },
      );
      const body = await response.text();
      const frames = parseSseFrames(body);
      const runError = frames.find((frame) => frame.event === "RunError")?.data as
        | Record<string, unknown>
        | undefined;

      assertEquals(runError?.code, "PROVIDER_OUTPUT_TRUNCATED");
      assertEquals(
        runError?.message,
        "The model stopped at its output token limit before it finished the response. Raise the model output token limit, or ask for a shorter response.",
      );
      assertEquals(body.includes("Provider replay turn failed before its boundary"), false);
      assertEquals(body.includes(privateProviderDetail), false);
      assertEquals(frames.some((frame) => frame.event === "RunFinished"), false);
    } finally {
      unregister();
    }
  });

  /**
   * A gateway insufficient-credits 402 names which limit refused the request in
   * `limit.kind`. Both producers of a durable RunError must carry it: the
   * mapped runtime `error` event, and the replay-boundary relay that reports a
   * turn which failed before its checkpoint. Without it a client reading the
   * durable stream has to match the message text to tell an account balance
   * from an agent-run or provider-spend cap.
   */
  const creditRefusals = [
    ...["account_balance", "agent_run", "provider_spend"].map((kind) => ({
      kind,
      problem: { slug: "insufficient-credits", limit: { kind } },
      code: "INSUFFICIENT_CREDITS",
      message: "Insufficient AI credits",
    })),
    {
      kind: "provider_spend",
      problem: {
        slug: "insufficient-credits",
        error: "AI provider spend limit exceeded for the daily window.",
        limit: { kind: "provider_spend" },
      },
      code: "AI_PROVIDER_SPEND_LIMIT_EXCEEDED",
      message:
        "The AI provider spend limit has been reached. Try again later or ask an administrator to raise the AI provider spend limit.",
    },
  ];
  for (const { kind, problem, code, message } of creditRefusals) {
    it(`carries the ${kind} limit for ${code} on the durable run error`, async () => {
      const creditError = await buildProviderError(
        "openai",
        new Response(JSON.stringify(problem), {
          status: 402,
          headers: { "content-type": "application/json" },
        }),
      );
      const unregister = registerModelProvider(`credit-limit-${kind}`, () => ({
        provider: `credit-limit-${kind}`,
        modelId: `credit-limit-${kind}/refusing`,
        doGenerate: () => Promise.reject(new Error("generate must not be called")),
        doStream: () =>
          Promise.resolve({
            stream: new ReadableStream<unknown>({
              start(controller) {
                controller.error(creditError);
              },
            }),
          }),
      }));

      try {
        const runtimeAgent = createAgent({
          id: `credit-limit-${kind}-agent`,
          model: `credit-limit-${kind}/refusing`,
          system: "Reply to the user.",
          skills: false,
        });
        const response = await createRuntimeAgentStreamResponse(
          {
            threadId: crypto.randomUUID(),
            runId: `run_credit_limit_${kind}`,
            messages: [{ id: "message-1", role: "user", content: "Hello" }],
            tools: [],
            context: [],
          },
          runtimeAgent,
          { sessionManager: new AgentRunSessionManager() },
        );
        const frames = parseSseFrames(await response.text());
        const runError = frames.find((frame) => frame.event === "RunError")?.data as
          | Record<string, unknown>
          | undefined;

        assertEquals(runError?.code, code);
        assertEquals(runError?.message, message);
        assertEquals(runError?.limit, { kind });
      } finally {
        unregister();
      }
    });

    it(`carries the ${kind} limit for ${code} parked at a replay boundary`, async () => {
      const creditError = await buildProviderError(
        "openai",
        new Response(JSON.stringify(problem), {
          status: 402,
          headers: { "content-type": "application/json" },
        }),
      );
      const unregister = registerModelProvider(`credit-limit-parked-${kind}`, () => ({
        provider: `credit-limit-parked-${kind}`,
        modelId: `credit-limit-parked-${kind}/refusing`,
        doGenerate: () => Promise.reject(new Error("generate must not be called")),
        doStream: () => {
          // One complete tool call, then the refusal: the consumer reaches that
          // boundary with no checkpoint frame behind it, so the relay — not the
          // mapped error event — is what reports the failure.
          const parts: unknown[] = [
            { type: "tool-input-start", id: "tool-1", toolName: "lookup" },
            { type: "tool-input-available", toolCallId: "tool-1", toolName: "lookup", input: {} },
          ];
          let delivered = 0;
          return Promise.resolve({
            stream: new ReadableStream<unknown>({
              pull(controller) {
                if (delivered < parts.length) {
                  controller.enqueue(parts[delivered++]);
                  return;
                }
                controller.error(creditError);
              },
            }),
          });
        },
      }));

      try {
        const runtimeAgent = createAgent({
          id: `credit-limit-parked-${kind}-agent`,
          model: `credit-limit-parked-${kind}/refusing`,
          system: "Reply to the user.",
          skills: false,
          tools: {
            lookup: tool({
              id: "lookup",
              description: "Look up a value",
              inputSchema: defineSchema((v) => v.object({}))(),
              execute: () => ({ value: "found" }),
            }),
          },
        });
        const response = await createRuntimeAgentStreamResponse(
          {
            threadId: crypto.randomUUID(),
            runId: `run_credit_limit_parked_${kind}`,
            messageId: crypto.randomUUID(),
            messages: [{ id: "message-1", role: "user", content: "Hello" }],
            tools: [],
            context: [],
          },
          runtimeAgent,
          {
            sessionManager: new AgentRunSessionManager(),
            providerReplayCheckpointEmissionEnabled: true,
            persistProviderReplayCheckpoint: () => Promise.resolve(),
          },
        );
        const frames = parseSseFrames(await response.text());
        const runError = frames.find((frame) => frame.event === "RunError")?.data as
          | Record<string, unknown>
          | undefined;

        assertEquals(runError?.code, code);
        assertEquals(runError?.message, message);
        assertEquals(runError?.limit, { kind });
      } finally {
        unregister();
      }
    });
  }

  it("sends no limit key on a durable run error that names no credit limit", async () => {
    const creditError = await buildProviderError(
      "openai",
      new Response(JSON.stringify({ slug: "insufficient-credits" }), {
        status: 402,
        headers: { "content-type": "application/json" },
      }),
    );
    const unregister = registerModelProvider("credit-limit-absent", () => ({
      provider: "credit-limit-absent",
      modelId: "credit-limit-absent/refusing",
      doGenerate: () => Promise.reject(new Error("generate must not be called")),
      doStream: () =>
        Promise.resolve({
          stream: new ReadableStream<unknown>({
            start(controller) {
              controller.error(creditError);
            },
          }),
        }),
    }));

    try {
      const runtimeAgent = createAgent({
        id: "credit-limit-absent-agent",
        model: "credit-limit-absent/refusing",
        system: "Reply to the user.",
        skills: false,
      });
      const response = await createRuntimeAgentStreamResponse(
        {
          threadId: crypto.randomUUID(),
          runId: "run_credit_limit_absent",
          messages: [{ id: "message-1", role: "user", content: "Hello" }],
          tools: [],
          context: [],
        },
        runtimeAgent,
        { sessionManager: new AgentRunSessionManager() },
      );
      const frames = parseSseFrames(await response.text());
      const runError = frames.find((frame) => frame.event === "RunError")?.data as
        | Record<string, unknown>
        | undefined;

      assertEquals(runError?.code, "INSUFFICIENT_CREDITS");
      assertEquals(Object.hasOwn(runError ?? {}, "limit"), false);
    } finally {
      unregister();
    }
  });

  it("releases a pending tool boundary when the runtime turn fails", async () => {
    const sessionManager = new AgentRunSessionManager();
    let failProviderReplayTurn:
      | ((failure?: { message: string; code?: string }) => void | Promise<void>)
      | undefined;
    const agent = {
      id: "test",
      config: {
        id: "test",
        model: "anthropic/claude-opus-4-8",
        system: "test",
      },
    } as unknown as Agent;

    const response = await createRuntimeAgentStreamResponse(
      {
        threadId: crypto.randomUUID(),
        runId: "run_1",
        messageId: crypto.randomUUID(),
        messages: [],
        tools: [],
        context: [],
      },
      agent,
      {
        sessionManager,
        providerReplayCheckpointEmissionEnabled: true,
        persistProviderReplayCheckpoint: () => Promise.resolve(),
        createRuntime: (runtimeAgent) => {
          failProviderReplayTurn = (runtimeAgent.config as Agent["config"] & {
            __vfProviderReplayCheckpointTurnFailed?: (
              failure?: { message: string; code?: string },
            ) => void | Promise<void>;
          }).__vfProviderReplayCheckpointTurnFailed;
          return {
            stream: async () =>
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(
                    new TextEncoder().encode(
                      'data: {"type":"step-start"}\n\ndata: {"type":"tool-input-start","toolCallId":"tool-1","toolName":"lookup"}\n\ndata: {"type":"tool-input-available","toolCallId":"tool-1","toolName":"lookup","input":{}}\n\n',
                    ),
                  );
                  setTimeout(async () => {
                    // The runtime always reports the cause it is about to send
                    // on the stream; an unclassified provider failure is the
                    // sanitized "Provider stream failed".
                    await failProviderReplayTurn?.({ message: "Provider stream failed" });
                    controller.enqueue(
                      new TextEncoder().encode(
                        'data: {"type":"error","error":"provider stream failed"}\n\n',
                      ),
                    );
                    controller.close();
                  }, 0);
                },
              }),
          };
        },
      },
    );

    const body = await response.text();

    assertStringIncludes(body, "event: RunError");
    assertStringIncludes(body, "Provider stream failed");
    assertEquals(body.includes("event: RunFinished"), false);
    assertEquals(body.includes("Provider replay turn failed before its boundary"), false);
  });

  it("surfaces the provider failure cause at a pending replay boundary", async () => {
    const sessionManager = new AgentRunSessionManager();
    let failProviderReplayTurn:
      | ((failure?: { message: string; code?: string }) => void | Promise<void>)
      | undefined;
    const agent = {
      id: "test",
      config: {
        id: "test",
        model: "anthropic/claude-opus-4-8",
        system: "test",
      },
    } as unknown as Agent;

    const response = await createRuntimeAgentStreamResponse(
      {
        threadId: crypto.randomUUID(),
        runId: "run_1",
        messageId: crypto.randomUUID(),
        messages: [],
        tools: [],
        context: [],
      },
      agent,
      {
        sessionManager,
        providerReplayCheckpointEmissionEnabled: true,
        persistProviderReplayCheckpoint: () => Promise.resolve(),
        createRuntime: (runtimeAgent) => {
          failProviderReplayTurn = (runtimeAgent.config as Agent["config"] & {
            __vfProviderReplayCheckpointTurnFailed?: (
              failure?: { message: string; code?: string },
            ) => void | Promise<void>;
          }).__vfProviderReplayCheckpointTurnFailed;
          return {
            stream: async () =>
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(
                    new TextEncoder().encode(
                      'data: {"type":"step-start"}\n\ndata: {"type":"tool-input-start","toolCallId":"tool-1","toolName":"lookup"}\n\ndata: {"type":"tool-input-available","toolCallId":"tool-1","toolName":"lookup","input":{}}\n\n',
                    ),
                  );
                  setTimeout(async () => {
                    await failProviderReplayTurn?.({
                      message:
                        "Anthropic request failed: provider output truncated at the max output token limit (incomplete tool_use input)",
                      code: "PROVIDER_OUTPUT_TRUNCATED",
                    });
                    controller.enqueue(
                      new TextEncoder().encode(
                        'data: {"type":"error","error":"provider stream failed"}\n\n',
                      ),
                    );
                    controller.close();
                  }, 0);
                },
              }),
          };
        },
      },
    );

    const frames = parseSseFrames(await response.text());
    const runError = frames.find((frame) => frame.event === "RunError")?.data as
      | Record<string, unknown>
      | undefined;

    assertEquals(
      runError?.message,
      "Anthropic request failed: provider output truncated at the max output token limit (incomplete tool_use input)",
    );
    assertEquals(runError?.code, "PROVIDER_OUTPUT_TRUNCATED");
    assertEquals(frames.some((frame) => frame.event === "RunFinished"), false);
  });

  it("aborts a pending replay boundary when the run is cancelled", async () => {
    const sessionManager = new AgentRunSessionManager();
    let runtimeCancelCalls = 0;
    const runId = "run_cancel_pending_replay";
    const agent = {
      id: "test",
      config: {
        id: "test",
        model: "anthropic/claude-opus-4-8",
        system: "test",
      },
    } as unknown as Agent;
    const response = await createRuntimeAgentStreamResponse(
      {
        threadId: crypto.randomUUID(),
        runId,
        messageId: crypto.randomUUID(),
        messages: [],
        tools: [],
        context: [],
      },
      agent,
      {
        sessionManager,
        providerReplayCheckpointEmissionEnabled: true,
        persistProviderReplayCheckpoint: () => Promise.resolve(),
        createRuntime: () => ({
          stream: async () =>
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  new TextEncoder().encode(
                    'data: {"type":"step-start"}\n\ndata: {"type":"tool-input-start","toolCallId":"tool-1","toolName":"lookup"}\n\ndata: {"type":"tool-input-available","toolCallId":"tool-1","toolName":"lookup","input":{}}\n\n',
                  ),
                );
              },
              cancel() {
                runtimeCancelCalls++;
              },
            }),
        }),
      },
    );

    const body = response.text();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    assertEquals(sessionManager.cancelRun(runId), true);
    await body;

    assertEquals(runtimeCancelCalls, 1);
    assertEquals(sessionManager.getRunStatus(runId), null);
  });

  it("composes the runtime system prompt with project, environment, and tool context", async () => {
    const sessionManager = new AgentRunSessionManager();
    let capturedAgent: Agent | undefined;
    const agent = {
      id: "custom",
      config: {
        id: "custom",
        model: "openai/gpt-5.4-nano",
        system: "You are Custom Agent.",
        tools: { create_file: { id: "create_file", type: "function", execute: () => "" } },
      },
    } as unknown as Agent;
    const input = {
      agentId: "custom",
      threadId: crypto.randomUUID(),
      runId: "run_1",
      messages: [],
      tools: [],
      context: [
        {
          type: "json",
          title: "studio_context",
          data: {
            projectId: "ignored-when-sandbox-set",
            branchId: null,
            environmentContext: "<layout_context>\nVisible panels: [chat]\n</layout_context>",
          },
        },
      ],
      forwardedProps: {
        runtimeOverrides: {
          allowedTools: ["outlook__send_email"],
          integrationToolDefinitions: [
            {
              name: "outlook__send_email",
              description: "Send an Outlook email",
              inputSchema: { type: "object", properties: {} },
            },
          ],
        },
      },
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    await createRuntimeAgentStreamResponse(input, agent, {
      sessionManager,
      projectAgentSandbox: { projectId: "project-1" },
      createRuntime: (runtimeAgent) => {
        capturedAgent = runtimeAgent;
        return {
          stream: async () =>
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.close();
              },
            }),
        };
      },
    });

    const system = await resolveTestAgentSystem(capturedAgent?.config.system);
    assertEquals(Array.isArray(system), true);
    if (!Array.isArray(system)) {
      throw new Error("Expected structured internal run system messages");
    }
    assertEquals(system[0]?.providerOptions, {
      anthropic: { cacheControl: { type: "ephemeral" } },
    });
    const prompt = flattenSystemInstructions(system);
    assertStringIncludes(prompt, "You are Custom Agent.");
    assertStringIncludes(prompt, 'project_reference: "project-1"');
    assertStringIncludes(prompt, "branch: main (no branch needed for file operations)");
    assertStringIncludes(prompt, "<environment_context>");
    assertStringIncludes(prompt, "Visible panels: [chat]");
    assertStringIncludes(prompt, '<runtime_info>\nmodel: "openai/gpt-5.4-nano"\n</runtime_info>');
    assertStringIncludes(prompt, "Current run tool inventory:");
    assertStringIncludes(prompt, "- create_file");
    assertStringIncludes(prompt, "- outlook__send_email");
  });

  it("lets a durable eval's environment context replace the agent's configured one", async () => {
    const sessionManager = new AgentRunSessionManager();
    const systems: Agent["config"]["system"][] = [];
    const runtimeAgent = createAgent({
      id: "eval-context-agent",
      model: "anthropic/claude-opus-4-6",
      skills: false,
      environmentContext: "Factory environment context.",
      system: "You are Custom Agent.",
    });
    const studioContext = [{
      type: "json",
      title: "studio_context",
      data: { environmentContext: "active tab: app/page.tsx" },
    }];
    const run = (forwardedProps: Record<string, unknown>, context: unknown[] = studioContext) =>
      createRuntimeAgentStreamResponse(
        {
          agentId: runtimeAgent.id,
          threadId: crypto.randomUUID(),
          runId: `run_eval_context_agent_${systems.length}`,
          messages: [],
          tools: [],
          context,
          forwardedProps,
        } as Parameters<typeof createRuntimeAgentStreamResponse>[0],
        runtimeAgent,
        {
          sessionManager,
          projectAgentSandbox: { projectId: "project-1" },
          createRuntime: (agent) => {
            systems.push(agent.config.system);
            return {
              stream: async () =>
                new ReadableStream<Uint8Array>({
                  start(controller) {
                    controller.close();
                  },
                }),
            };
          },
        },
      );

    await run({ veryfront: { environmentContext: "active tab: app/page.tsx" } });
    await run({});
    await run({ veryfront: { environmentContext: "   " } });
    await run({ veryfront: { environmentContext: 3 } });
    // An inherited `veryfront` or `environmentContext` is not the eval's:
    // project code runs in this realm and can extend Object.prototype.
    await run({ veryfront: Object.create({ environmentContext: "inherited context" }) });
    const objectPrototype = Object.prototype as Record<string, unknown>;
    objectPrototype.veryfront = { environmentContext: "inherited context" };
    try {
      await run({});
    } finally {
      delete objectPrototype.veryfront;
    }
    // Without Studio's context item, the forwarded eval context is rendered.
    await run({ veryfront: { environmentContext: "eval context" } }, []);
    // With it, Studio's value is the one rendered, not a different eval value.
    await run({ veryfront: { environmentContext: "eval context" } });

    const prompts = await Promise.all(systems.map(async (system) =>
      flattenSystemInstructions(
        await resolveTestAgentSystem(system) as Parameters<typeof flattenSystemInstructions>[0],
      )
    ));
    const [evalPrompt, ...rest] = prompts;
    const configuredPrompts = rest.slice(0, 5);
    const [forwardedOnlyPrompt, studioAndEvalPrompt] = rest.slice(5);
    assertExists(forwardedOnlyPrompt);
    assertStringIncludes(forwardedOnlyPrompt, "eval context");
    assertEquals(forwardedOnlyPrompt.includes("Factory environment context."), false);
    assertExists(studioAndEvalPrompt);
    assertStringIncludes(studioAndEvalPrompt, "active tab: app/page.tsx");
    assertEquals(studioAndEvalPrompt.includes("eval context"), false);
    assertEquals(studioAndEvalPrompt.includes("Factory environment context."), false);
    assertEquals(studioAndEvalPrompt.split("<environment_context>").length, 2);
    assertExists(evalPrompt);
    assertStringIncludes(evalPrompt, "active tab: app/page.tsx");
    assertEquals(evalPrompt.includes("Factory environment context."), false);
    assertEquals(evalPrompt.split("<environment_context>").length, 2);
    // Without a usable eval override, the configured context keeps its precedence.
    assertEquals(configuredPrompts.length, 5);
    for (const prompt of configuredPrompts) {
      assertStringIncludes(prompt, "Factory environment context.");
      assertEquals(prompt.includes("inherited context"), false);
      assertEquals(prompt.split("<environment_context>").length, 2);
    }
  });

  it("preserves an agent factory marker through internal runtime dispatch", async () => {
    const sessionManager = new AgentRunSessionManager();
    let capturedSystem: Agent["config"]["system"] | undefined;
    const runtimeAgent = createAgent({
      id: "marker-agent",
      model: "anthropic/claude-opus-4-6",
      skills: false,
      environmentContext: "Factory environment context.",
      system: [{
        role: "system",
        content:
          `Instructions before.\n\n${DEFAULT_RUNTIME_AGENT_CONTEXT_MARKER}\n\nInstructions after.`,
        providerOptions: {
          anthropic: { cacheControl: { type: "ephemeral", ttl: "1h" } },
        },
      }],
    });
    const input = {
      agentId: runtimeAgent.id,
      threadId: crypto.randomUUID(),
      runId: "run_marker_agent",
      messages: [],
      tools: [],
      context: [],
      forwardedProps: {},
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    await createRuntimeAgentStreamResponse(input, runtimeAgent, {
      sessionManager,
      projectAgentSandbox: { projectId: "project-1" },
      createRuntime: (agent) => {
        capturedSystem = agent.config.system;
        return {
          stream: async () =>
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.close();
              },
            }),
        };
      },
    });

    const resolvedSystem = await resolveTestAgentSystem(capturedSystem);
    assertEquals(Array.isArray(resolvedSystem), true);
    if (!Array.isArray(resolvedSystem)) {
      throw new Error("Expected structured internal runtime system messages");
    }
    assertEquals(resolvedSystem[0]?.content, "Instructions before.");
    const projectIndex = resolvedSystem.findIndex((message) =>
      message.content.includes('project_reference: "project-1"')
    );
    const factoryContextIndex = resolvedSystem.findIndex((message) =>
      message.content.includes("Factory environment context.")
    );
    const authoredTailIndex = resolvedSystem.findIndex((message) =>
      message.content.includes("Instructions after.")
    );
    assertEquals(projectIndex > 0 && projectIndex < authoredTailIndex, true);
    assertEquals(factoryContextIndex > 0 && factoryContextIndex < authoredTailIndex, true);
    assertEquals(
      flattenSystemInstructions(resolvedSystem).split("Instructions after.").length - 1,
      1,
    );
  });

  it("keeps structured cache metadata through internal runtime dispatch", async () => {
    const sessionManager = new AgentRunSessionManager();
    let capturedSystem: Agent["config"]["system"] | undefined;
    const agent = {
      id: "structured-system-agent",
      config: {
        id: "structured-system-agent",
        model: "anthropic/claude-opus-4-6",
        system: [{
          role: "system",
          content: "Shared internal instructions.",
          providerOptions: {
            anthropic: { cacheControl: { type: "ephemeral", ttl: "1h" } },
          },
        }],
      },
    } as unknown as Agent;
    const input = {
      agentId: agent.id,
      threadId: crypto.randomUUID(),
      runId: "run_structured_system",
      messages: [],
      tools: [],
      context: [],
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    await createRuntimeAgentStreamResponse(input, agent, {
      sessionManager,
      createRuntime: (runtimeAgent) => {
        capturedSystem = runtimeAgent.config.system;
        return {
          stream: async () =>
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.close();
              },
            }),
        };
      },
    });

    const resolvedSystem = await resolveTestAgentSystem(capturedSystem);
    assertEquals(Array.isArray(resolvedSystem), true);
    if (!Array.isArray(resolvedSystem)) {
      throw new Error("Expected structured internal runtime system messages");
    }
    assertEquals(resolvedSystem[0], {
      role: "system",
      content: "Shared internal instructions.",
      providerOptions: {
        anthropic: { cacheControl: { type: "ephemeral", ttl: "1h" } },
      },
    });
  });

  it("uses the effective runtime provider key during internal runtime dispatch", async () => {
    let observedSystem: unknown;
    let authoredSystemCalls = 0;
    let modelTransportCalls = 0;
    const model: ModelRuntime = {
      provider: "AWS-Anthropic",
      modelId: "claude-sonnet",
      // deno-lint-ignore require-await
      async doGenerate() {
        throw new Error("Internal streaming must not use generate");
      },
      // deno-lint-ignore require-await
      async doStream(options: unknown) {
        observedSystem = (options as {
          prompt?: Array<{ role?: string; content?: unknown; providerOptions?: unknown }>;
        }).prompt?.filter((message) => message.role === "system");
        return {
          stream: new ReadableStream<unknown>({
            start(controller) {
              controller.enqueue({ type: "finish", finishReason: "stop" });
              controller.close();
            },
          }),
        };
      },
    } as unknown as ModelRuntime;
    const unregister = registerModelProvider("bedrock", () => model);

    try {
      const runtimeAgent = createAgent({
        id: "internal-runtime-provider-key",
        model: "bedrock/claude-sonnet",
        system: () => {
          authoredSystemCalls += 1;
          return Promise.resolve([{
            role: "system" as const,
            content: "Shared internal instructions.",
            providerOptions: {
              "AWS-Anthropic": { cacheControl: { type: "ephemeral" as const, ttl: "1h" as const } },
            },
          }, {
            role: "system" as const,
            content: "Authored dynamic instructions.",
          }]);
        },
        resolveModelTransport: () => {
          modelTransportCalls += 1;
          return Promise.resolve({ model });
        },
        skills: false,
      });
      const response = await createRuntimeAgentStreamResponse(
        {
          agentId: runtimeAgent.id,
          threadId: crypto.randomUUID(),
          runId: "run_runtime_provider_key",
          messages: [],
          tools: [],
          context: [],
        } as Parameters<typeof createRuntimeAgentStreamResponse>[0],
        runtimeAgent,
        {
          sessionManager: new AgentRunSessionManager(),
        },
      );
      await response.text();

      assertEquals(authoredSystemCalls, 1);
      assertEquals(modelTransportCalls, 1);
      if (!Array.isArray(observedSystem)) {
        throw new Error("Expected the model runtime to receive system messages");
      }
      assertEquals(observedSystem.slice(0, 2), [{
        role: "system",
        content: "Shared internal instructions.",
        providerOptions: {
          "AWS-Anthropic": { cacheControl: { type: "ephemeral", ttl: "1h" } },
        },
      }, {
        role: "system",
        content: "Authored dynamic instructions.",
      }]);
      assertEquals(observedSystem[2]?.providerOptions, undefined);
    } finally {
      unregister();
    }
  });

  it("includes the resolved system prompt in message compaction overhead", async () => {
    const sessionManager = new AgentRunSessionManager();
    let capturedMessages: AgentMessage[] = [];
    const agent = {
      id: "large-context-agent",
      config: {
        id: "large-context-agent",
        model: "anthropic/claude-opus-4-6",
        system: `System context\n${"s".repeat(120_000)}`,
      },
    } as unknown as Agent;
    const input = {
      agentId: agent.id,
      threadId: crypto.randomUUID(),
      runId: "run_compaction_overhead",
      messages: [
        {
          id: "oldest",
          role: "user",
          content: `oldest-turn\n${"a".repeat(200_000)}`,
        },
        {
          id: "middle",
          role: "user",
          content: `middle-turn\n${"b".repeat(200_000)}`,
        },
        {
          id: "latest",
          role: "user",
          content: `latest-turn\n${"c".repeat(200_000)}`,
        },
      ],
      tools: [],
      context: [],
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    const response = await createRuntimeAgentStreamResponse(input, agent, {
      sessionManager,
      createRuntime: () => ({
        stream: async (messages) => {
          capturedMessages = messages;
          return new ReadableStream<Uint8Array>({
            start(controller) {
              controller.close();
            },
          });
        },
      }),
    });
    await response.text();

    const firstMessage = capturedMessages[0];
    assertEquals(firstMessage?.role, "user");
    const firstText = (firstMessage as unknown as {
      parts?: Array<{ type?: string; text?: string }>;
    })?.parts?.find((part) => part.type === "text")?.text;
    assertEquals(
      firstText?.startsWith("[Compressed: oldest-turn"),
      true,
    );
  });

  it("filters unavailable boolean source tool declarations before constructing the runtime", async () => {
    const sessionManager = new AgentRunSessionManager();
    let capturedToolNames: string[] = [];

    const agent = {
      id: "test",
      config: {
        id: "test",
        model: "anthropic/claude-opus-4-6",
        system: "test",
        tools: {
          cancel_job: true,
          create_file: true,
          web_search: true,
          gmail__list_emails: true,
        },
      },
    } as unknown as Agent;

    const input = {
      agentId: "test",
      threadId: crypto.randomUUID(),
      runId: "run_1",
      messages: [],
      tools: [
        {
          name: "web_search",
          description: "Search the web",
          parameters: { type: "object", properties: {} },
        },
      ],
      context: [],
      forwardedProps: {
        runtimeOverrides: {
          allowedTools: ["create_file", "gmail__list_emails"],
          integrationToolDefinitions: [
            {
              name: "gmail__list_emails",
              description: "List emails",
              parameters: { type: "object", properties: {} },
            },
          ],
        },
      },
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    await createRuntimeAgentStreamResponse(
      input,
      agent,
      {
        sessionManager,
        createRuntime: (_agent, mergedTools) => {
          capturedToolNames = Object.keys(mergedTools ?? {}).sort();
          return {
            stream: async () =>
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.close();
                },
              }),
          };
        },
      },
    );

    assertEquals(capturedToolNames, ["gmail__list_emails", "web_search"]);
  });

  it("uses supplied local tool objects for boolean source tool declarations", async () => {
    const sessionManager = new AgentRunSessionManager();
    let capturedTool: unknown;

    const agent = {
      id: "ops-agent",
      config: {
        id: "ops-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
        tools: {
          read_baseline: true,
        },
      },
    } as unknown as Agent;

    const readBaselineTool = {
      id: "read_baseline",
      description: "Read baseline",
      inputSchema: { parse: (value: unknown) => value },
      execute: () => ({ ok: true }),
    } as unknown as Tool;

    const input = {
      agentId: "ops-agent",
      threadId: crypto.randomUUID(),
      runId: "run_1",
      messages: [],
      tools: [],
      context: [],
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    await createRuntimeAgentStreamResponse(
      input,
      agent,
      {
        sessionManager,
        localTools: {
          read_baseline: readBaselineTool,
        },
        createRuntime: (_agent, mergedTools) => {
          capturedTool = typeof mergedTools === "object" && mergedTools !== null
            ? (mergedTools as Record<string, unknown>).read_baseline
            : undefined;
          return {
            stream: async () =>
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.close();
                },
              }),
          };
        },
      },
    );

    assertEquals(capturedTool, readBaselineTool);
  });

  it("preserves explicitly allowed source remote tool declarations before constructing the runtime", async () => {
    const sessionManager = new AgentRunSessionManager();
    let capturedToolNames: string[] = [];

    const agent = {
      id: "support-agent",
      config: {
        id: "support-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
        tools: {
          search_knowledge: true,
          get_file: true,
          unknown_local_tool: true,
        },
        __vfAllowedRemoteTools: ["search_knowledge", "get_file"],
        __vfRemoteToolSources: [{
          id: "veryfront-mcp",
          listTools: async () => [
            {
              name: "search_knowledge",
              description: "Search project knowledge",
              parameters: { type: "object", properties: {} },
            },
            {
              name: "get_file",
              description: "Read a project file",
              parameters: { type: "object", properties: {} },
            },
          ],
          executeTool: async () => ({}),
        }],
      },
    } as unknown as Agent;

    const input = {
      agentId: "support-agent",
      threadId: crypto.randomUUID(),
      runId: "run_1",
      messages: [],
      tools: [],
      context: [],
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    await createRuntimeAgentStreamResponse(
      input,
      agent,
      {
        sessionManager,
        createRuntime: (_agent, mergedTools) => {
          capturedToolNames = Object.keys(mergedTools ?? {}).sort();
          return {
            stream: async () =>
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.close();
                },
              }),
          };
        },
      },
    );

    assertEquals(capturedToolNames, ["get_file", "search_knowledge"]);
  });

  it("filters source remote grants when forwarded grants are absent", async () => {
    const sessionManager = new AgentRunSessionManager();
    let capturedAllowedRemoteTools: string[] | undefined;
    let capturedToolNames: string[] = [];
    const agent = {
      id: "support-agent",
      config: {
        id: "support-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
        tools: { search_knowledge: false, get_file: true },
        __vfAllowedRemoteTools: ["search_knowledge", "get_file"],
        __vfRemoteToolSources: [{
          id: "veryfront-mcp",
          listTools: async () => [
            { name: "search_knowledge", description: "Search", parameters: {} },
            { name: "get_file", description: "Read", parameters: {} },
          ],
          executeTool: async () => ({}),
        }],
      },
    } as unknown as Agent;

    await createRuntimeAgentStreamResponse(
      {
        agentId: "support-agent",
        threadId: crypto.randomUUID(),
        runId: "run_1",
        messages: [],
        tools: [],
        context: [],
      } as Parameters<typeof createRuntimeAgentStreamResponse>[0],
      agent,
      {
        sessionManager,
        createRuntime: (runtimeAgent, mergedTools) => {
          capturedAllowedRemoteTools = (
            runtimeAgent.config as Agent["config"] & { __vfAllowedRemoteTools?: string[] }
          ).__vfAllowedRemoteTools;
          capturedToolNames = Object.keys(mergedTools ?? {}).sort();
          return {
            stream: async () =>
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.close();
                },
              }),
          };
        },
      },
    );

    assertEquals(capturedAllowedRemoteTools, ["get_file"]);
    assertEquals(capturedToolNames, ["get_file"]);
  });

  it("preserves source remote tool allowlists when forwarded allowlists are present", async () => {
    const sessionManager = new AgentRunSessionManager();
    let capturedAllowedRemoteTools: string[] | undefined;
    let capturedToolNames: string[] = [];

    const agent = {
      id: "support-agent",
      config: {
        id: "support-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
        tools: {
          list_projects: true,
          gmail__list_emails: true,
        },
        __vfAllowedRemoteTools: ["list_projects"],
        __vfRemoteToolSources: [{
          id: "veryfront-platform-mcp",
          listTools: async () => [
            {
              name: "list_projects",
              description: "List projects",
              parameters: { type: "object", properties: {} },
            },
          ],
          executeTool: async () => ({}),
        }],
      },
    } as unknown as Agent;

    const input = {
      agentId: "support-agent",
      threadId: crypto.randomUUID(),
      runId: "run_1",
      messages: [],
      tools: [],
      context: [],
      forwardedProps: {
        runtimeOverrides: {
          allowedTools: ["gmail__list_emails"],
          integrationToolDefinitions: [
            {
              name: "gmail__list_emails",
              description: "List emails",
              parameters: { type: "object", properties: {} },
            },
          ],
        },
      },
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    await createRuntimeAgentStreamResponse(
      input,
      agent,
      {
        sessionManager,
        createRuntime: (runtimeAgent, mergedTools) => {
          capturedAllowedRemoteTools = (
            runtimeAgent.config as Agent["config"] & { __vfAllowedRemoteTools?: string[] }
          ).__vfAllowedRemoteTools;
          capturedToolNames = Object.keys(mergedTools ?? {}).sort();
          return {
            stream: async () =>
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.close();
                },
              }),
          };
        },
      },
    );

    assertEquals(capturedAllowedRemoteTools, ["list_projects", "gmail__list_emails"]);
    assertEquals(capturedToolNames, ["gmail__list_emails", "list_projects"]);
  });

  it("carries registration, discovery metadata and declared output schemas on forwarded integration tool definitions", async () => {
    const sessionManager = new AgentRunSessionManager();
    let capturedForwardedDefs: unknown;

    const agent = {
      id: "support-agent",
      config: {
        id: "support-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
        tools: { gmail__list_emails: true, slack__post: true },
      },
    } as unknown as Agent;

    const input = {
      agentId: "support-agent",
      threadId: crypto.randomUUID(),
      runId: "run_1",
      messages: [],
      tools: [],
      context: [],
      forwardedProps: {
        runtimeOverrides: {
          allowedTools: ["gmail__list_emails", "slack__post"],
          integrationToolDefinitions: [
            {
              registeredMcpServer: {
                id: "44444444-4444-4444-8444-444444444444",
                approvalRequired: true,
              },
              name: "gmail__list_emails",
              description: "List emails",
              parameters: { type: "object", properties: {} },
              outputSchema: { type: "object", properties: { emails: { type: "array" } } },
              discovery: {
                version: 1,
                type: "integration",
                domain: "gmail",
                operation: "list",
                extra: "dropped",
              },
            },
            {
              name: "slack__post",
              description: "Post a message",
              parameters: { type: "object", properties: {} },
              outputSchema: [{ type: "object" }],
              discovery: { version: 2, type: "integration" },
            },
          ],
        },
      },
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    await createRuntimeAgentStreamResponse(input, agent, {
      sessionManager,
      createRuntime: (runtimeAgent) => {
        capturedForwardedDefs = (
          runtimeAgent.config as Agent["config"] & { __vfForwardedIntegrationToolDefs?: unknown }
        ).__vfForwardedIntegrationToolDefs;
        return {
          stream: async () =>
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.close();
              },
            }),
        };
      },
    });

    assertEquals(capturedForwardedDefs, [
      {
        registeredMcpServer: { id: "44444444-4444-4444-8444-444444444444", approvalRequired: true },
        name: "gmail__list_emails",
        description: "List emails",
        parameters: { type: "object", properties: {} },
        outputSchema: { type: "object", properties: { emails: { type: "array" } } },
        discovery: { version: 1, type: "integration", domain: "gmail", operation: "list" },
      },
      {
        name: "slack__post",
        description: "Post a message",
        parameters: { type: "object", properties: {} },
      },
    ]);
  });

  it("restricts the run tool surface to runtimeOverrides.toolAllowlist", async () => {
    const sessionManager = new AgentRunSessionManager();
    let capturedToolNames: string[] = [];

    const agent = {
      id: "ops-agent",
      config: {
        id: "ops-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
        tools: {
          read_baseline: { description: "Read the telemetry baseline" },
          create_issue: { description: "File a GitHub issue" },
        },
      },
    } as unknown as Agent;

    const input = {
      agentId: "ops-agent",
      threadId: crypto.randomUUID(),
      runId: "run_1",
      messages: [],
      tools: [
        {
          name: "web_search",
          description: "Search the web",
          parameters: { type: "object", properties: {} },
        },
      ],
      context: [],
      forwardedProps: {
        runtimeOverrides: {
          toolAllowlist: ["read_baseline"],
          allowedTools: ["gmail__list_emails"],
          integrationToolDefinitions: [
            {
              name: "gmail__list_emails",
              description: "List emails",
              parameters: { type: "object", properties: {} },
            },
          ],
        },
      },
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    await createRuntimeAgentStreamResponse(
      input,
      agent,
      {
        sessionManager,
        createRuntime: (_agent, mergedTools) => {
          capturedToolNames = Object.keys(mergedTools ?? {}).sort();
          return {
            stream: async () =>
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.close();
                },
              }),
          };
        },
      },
    );

    // Agent source tools outside the allowlist, injected caller tools, and
    // granted integration tools are all withheld from the model.
    assertEquals(capturedToolNames, ["read_baseline"]);
  });

  it("preserves skill runtime tools for every agent under toolAllowlist", async () => {
    const sessionManager = new AgentRunSessionManager();
    let capturedToolNames: string[] = [];

    const agent = {
      id: "ops-agent",
      config: {
        id: "ops-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
        tools: {
          read_baseline: { description: "Read the telemetry baseline" },
          create_issue: { description: "File a GitHub issue" },
          load_skill: markTrustedHostToolProvenance({ description: "Load a skill" }),
        },
      },
    } as unknown as Agent;

    const input = {
      agentId: "ops-agent",
      threadId: crypto.randomUUID(),
      runId: "run_1",
      messages: [],
      tools: [],
      context: [],
      forwardedProps: {
        runtimeOverrides: {
          toolAllowlist: ["read_baseline"],
        },
      },
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    await createRuntimeAgentStreamResponse(
      input,
      agent,
      {
        sessionManager,
        createRuntime: (_agent, mergedTools) => {
          capturedToolNames = Object.keys(mergedTools ?? {}).sort();
          return {
            stream: async () =>
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.close();
                },
              }),
          };
        },
      },
    );

    assertEquals(capturedToolNames, ["load_skill", "read_baseline"]);
  });

  it("intersects toolAllowlist with the agent source remote tool filter", async () => {
    const sessionManager = new AgentRunSessionManager();
    let capturedAllowedRemoteTools: string[] | undefined;

    const agent = {
      id: "ops-agent",
      config: {
        id: "ops-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
        __vfAllowedRemoteTools: ["list_projects", "search_knowledge"],
      },
    } as unknown as Agent;

    const input = {
      agentId: "ops-agent",
      threadId: crypto.randomUUID(),
      runId: "run_1",
      messages: [],
      tools: [],
      context: [],
      forwardedProps: {
        runtimeOverrides: {
          // create_issue is not source-allowed as a remote tool: the
          // restrictive allowlist must not widen remote exposure.
          toolAllowlist: ["search_knowledge", "create_issue"],
        },
      },
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    await createRuntimeAgentStreamResponse(
      input,
      agent,
      {
        sessionManager,
        createRuntime: (runtimeAgent) => {
          capturedAllowedRemoteTools = (
            runtimeAgent.config as Agent["config"] & { __vfAllowedRemoteTools?: string[] }
          ).__vfAllowedRemoteTools;
          return {
            stream: async () =>
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.close();
                },
              }),
          };
        },
      },
    );

    assertEquals(capturedAllowedRemoteTools, ["search_knowledge"]);
  });

  for (
    const { name, declared, granted, expected } of [
      {
        name: "admitted legacy selector",
        declared: true,
        granted: true,
        expected: ["veryfront__get_file"],
      },
      { name: "missing remote grant", declared: true, granted: false, expected: [] },
      { name: "missing declaration", declared: undefined, granted: true, expected: [] },
      { name: "explicit denial", declared: false, granted: true, expected: [] },
    ]
  ) {
    it(`keeps restrictive platform aliases bounded by source authority: ${name}`, async () => {
      let mergedNames: string[] = [];
      let remoteNames: string[] = [];
      const agent = {
        id: "support",
        config: {
          id: "support",
          model: "anthropic/claude-opus-4-6",
          system: "test",
          tools: declared === undefined ? {} : { get_file: declared },
          __vfAllowedRemoteTools: granted ? ["veryfront__get_file"] : [],
        },
      } as unknown as Agent;
      await createRuntimeAgentStreamResponse(
        {
          runId: "run_1",
          threadId: crypto.randomUUID(),
          messages: [],
          tools: [],
          context: [],
          forwardedProps: { runtimeOverrides: { toolAllowlist: ["get_file"] } },
        },
        agent,
        {
          sessionManager: new AgentRunSessionManager(),
          createRuntime: (runtimeAgent, mergedTools) => {
            mergedNames = Object.keys(mergedTools ?? {});
            remoteNames =
              (runtimeAgent.config as Agent["config"] & { __vfAllowedRemoteTools?: string[] })
                .__vfAllowedRemoteTools ?? [];
            return {
              stream: async () =>
                new ReadableStream<Uint8Array>({
                  start(controller) {
                    controller.close();
                  },
                }),
            };
          },
        },
      );
      assertEquals(mergedNames, expected);
      assertEquals(remoteNames, expected);
    });
  }

  it("fails closed when toolAllowlist is present but malformed", async () => {
    const sessionManager = new AgentRunSessionManager();
    let capturedToolNames: string[] = [];

    const agent = {
      id: "ops-agent",
      config: {
        id: "ops-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
        tools: {
          read_baseline: { description: "Read the telemetry baseline" },
        },
      },
    } as unknown as Agent;

    const input = {
      agentId: "ops-agent",
      threadId: crypto.randomUUID(),
      runId: "run_1",
      messages: [],
      tools: [],
      context: [],
      forwardedProps: {
        runtimeOverrides: {
          toolAllowlist: "read_baseline",
        },
      },
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    await createRuntimeAgentStreamResponse(
      input,
      agent,
      {
        sessionManager,
        createRuntime: (_agent, mergedTools) => {
          capturedToolNames = Object.keys(mergedTools ?? {}).sort();
          return {
            stream: async () =>
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.close();
                },
              }),
          };
        },
      },
    );

    assertEquals(capturedToolNames, []);
  });

  it("does not grant remote integration tools via the toolAllowlist fallback", async () => {
    const sessionManager = new AgentRunSessionManager();
    let capturedAllowedRemoteTools: string[] | undefined;

    const agent = {
      id: "ops-agent",
      config: {
        id: "ops-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
        tools: {
          read_baseline: { description: "Read the telemetry baseline" },
        },
      },
    } as unknown as Agent;

    const input = {
      agentId: "ops-agent",
      threadId: crypto.randomUUID(),
      runId: "run_1",
      messages: [],
      tools: [],
      context: [],
      forwardedProps: {
        runtimeOverrides: {
          // gmail__list_emails is integration-patterned and was neither
          // granted nor forwarded as a definition: the fallback remote filter
          // must not turn the allowlist entry into an implicit grant.
          toolAllowlist: ["read_baseline", "gmail__list_emails"],
        },
      },
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    await createRuntimeAgentStreamResponse(
      input,
      agent,
      {
        sessionManager,
        createRuntime: (runtimeAgent) => {
          capturedAllowedRemoteTools = (
            runtimeAgent.config as Agent["config"] & { __vfAllowedRemoteTools?: string[] }
          ).__vfAllowedRemoteTools;
          return {
            stream: async () =>
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.close();
                },
              }),
          };
        },
      },
    );

    assertEquals(capturedAllowedRemoteTools, []);
  });

  it("does not treat forwarded integration defs as grants without allowedTools", async () => {
    const sessionManager = new AgentRunSessionManager();
    let capturedAllowedRemoteTools: string[] | undefined;
    let runtimeSystem: unknown;

    const agent = {
      id: "ops-agent",
      config: {
        id: "ops-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
        tools: {
          read_baseline: { description: "Read the telemetry baseline" },
        },
      },
    } as unknown as Agent;

    const input = {
      agentId: "ops-agent",
      threadId: crypto.randomUUID(),
      runId: "run_1",
      messages: [],
      tools: [],
      context: [],
      forwardedProps: {
        runtimeOverrides: {
          // The caller forwarded a definition for gmail__list_emails, so the
          // runtime can render metadata if it is otherwise granted, but the
          // definition itself is not the grant channel.
          integrationToolDefinitions: [
            {
              name: "gmail__list_emails",
              description: "List emails",
              parameters: { type: "object", properties: {} },
            },
          ],
        },
      },
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    await createRuntimeAgentStreamResponse(
      input,
      agent,
      {
        sessionManager,
        createRuntime: (runtimeAgent) => {
          runtimeSystem = runtimeAgent.config.system;
          capturedAllowedRemoteTools = (
            runtimeAgent.config as Agent["config"] & { __vfAllowedRemoteTools?: string[] }
          ).__vfAllowedRemoteTools;
          return {
            stream: async () =>
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.close();
                },
              }),
          };
        },
      },
    );

    assertEquals(capturedAllowedRemoteTools, undefined);
    const prompt = await getAgentSystemText(runtimeSystem);
    assertEquals(prompt.includes("- gmail__list_emails"), false);
  });

  it("keeps allowlisted forwarded integration tools granted by allowedTools", async () => {
    const sessionManager = new AgentRunSessionManager();
    let capturedAllowedRemoteTools: string[] | undefined;
    let runtimeSystem: unknown;

    const agent = {
      id: "ops-agent",
      config: {
        id: "ops-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
        tools: {
          read_baseline: { description: "Read the telemetry baseline" },
        },
      },
    } as unknown as Agent;

    const input = {
      agentId: "ops-agent",
      threadId: crypto.randomUUID(),
      runId: "run_1",
      messages: [],
      tools: [],
      context: [],
      forwardedProps: {
        runtimeOverrides: {
          toolAllowlist: ["gmail__list_emails"],
          allowedTools: ["gmail__list_emails"],
          integrationToolDefinitions: [
            {
              name: "gmail__list_emails",
              description: "List emails",
              parameters: { type: "object", properties: {} },
            },
            {
              name: "gmail__delete_email",
              description: "Delete an email",
              parameters: { type: "object", properties: {} },
            },
          ],
        },
      },
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    await createRuntimeAgentStreamResponse(
      input,
      agent,
      {
        sessionManager,
        createRuntime: (runtimeAgent) => {
          runtimeSystem = runtimeAgent.config.system;
          capturedAllowedRemoteTools = (
            runtimeAgent.config as Agent["config"] & { __vfAllowedRemoteTools?: string[] }
          ).__vfAllowedRemoteTools;
          return {
            stream: async () =>
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.close();
                },
              }),
          };
        },
      },
    );

    assertEquals(capturedAllowedRemoteTools, ["gmail__list_emails"]);
    const prompt = await getAgentSystemText(runtimeSystem);
    assertStringIncludes(prompt, "- gmail__list_emails");
    assertEquals(prompt.includes("- gmail__delete_email"), false);
  });

  it("allows a toolAllowlist subset of declared remote-source tools named like integrations", async () => {
    const sessionManager = new AgentRunSessionManager();
    let capturedAllowedRemoteTools: string[] | undefined;

    const agent = {
      id: "ops-agent",
      config: {
        id: "ops-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
        tools: true,
        __vfRemoteToolSources: [remoteToolSource([
          "github__list_issues",
          "github__delete_issue",
        ])],
      },
    } as unknown as Agent;

    const input = {
      agentId: "ops-agent",
      threadId: crypto.randomUUID(),
      runId: "run_1",
      messages: [],
      tools: [],
      context: [],
      forwardedProps: {
        runtimeOverrides: {
          toolAllowlist: ["github__list_issues"],
        },
      },
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    await createRuntimeAgentStreamResponse(
      input,
      agent,
      {
        sessionManager,
        createRuntime: (runtimeAgent) => {
          capturedAllowedRemoteTools = (
            runtimeAgent.config as Agent["config"] & { __vfAllowedRemoteTools?: string[] }
          ).__vfAllowedRemoteTools;
          return {
            stream: async () =>
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.close();
                },
              }),
          };
        },
      },
    );

    assertEquals(capturedAllowedRemoteTools, ["github__list_issues"]);
  });

  it("strips all tools for an explicitly empty toolAllowlist", async () => {
    const sessionManager = new AgentRunSessionManager();
    let capturedToolNames: string[] = [];

    const agent = {
      id: "ops-agent",
      config: {
        id: "ops-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
        tools: {
          read_baseline: { description: "Read the telemetry baseline" },
        },
      },
    } as unknown as Agent;

    const input = {
      agentId: "ops-agent",
      threadId: crypto.randomUUID(),
      runId: "run_1",
      messages: [],
      tools: [],
      context: [],
      forwardedProps: {
        runtimeOverrides: {
          toolAllowlist: [],
        },
      },
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    await createRuntimeAgentStreamResponse(
      input,
      agent,
      {
        sessionManager,
        createRuntime: (_agent, mergedTools) => {
          capturedToolNames = Object.keys(mergedTools ?? {}).sort();
          return {
            stream: async () =>
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.close();
                },
              }),
          };
        },
      },
    );

    assertEquals(capturedToolNames, []);
  });

  it("does not discover or advertise remote tools for a no-tools internal run", async () => {
    let remoteListCalls = 0;
    let capturedTools: Agent["config"]["tools"];
    let capturedAllowedRemoteTools: string[] | undefined;
    let runtimeSystem: Agent["config"]["system"] | undefined;
    const remoteSource: RemoteToolSource = {
      id: "remote-fixture",
      async listTools() {
        remoteListCalls++;
        return [{ name: "remote_lookup", description: "Lookup", parameters: { type: "object" } }];
      },
      async executeTool() {
        throw new Error("No-tools agents must not execute remote tools");
      },
    };
    const agent = {
      id: "text-only",
      config: {
        id: "text-only",
        model: "anthropic/claude-opus-4-6",
        system: "Answer directly.",
        tools: false,
        __vfRemoteToolSources: [remoteSource],
      },
    } as unknown as Agent;
    const input = {
      agentId: "text-only",
      threadId: crypto.randomUUID(),
      runId: "run_text_only",
      messages: [],
      tools: [{ name: "client_lookup", description: "Client lookup" }],
      context: [],
      forwardedProps: { runtimeOverrides: { toolAllowlist: ["remote_lookup"] } },
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    await createRuntimeAgentStreamResponse(input, agent, {
      sessionManager: new AgentRunSessionManager(),
      createRuntime: (runtimeAgent, mergedTools) => {
        capturedTools = mergedTools;
        capturedAllowedRemoteTools = (
          runtimeAgent.config as Agent["config"] & { __vfAllowedRemoteTools?: string[] }
        ).__vfAllowedRemoteTools;
        runtimeSystem = runtimeAgent.config.system;
        return {
          stream: async () =>
            new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }),
        };
      },
    });

    assertEquals(capturedTools, false);
    assertEquals(capturedAllowedRemoteTools, []);
    assertEquals(remoteListCalls, 0);
    assertEquals((await getAgentSystemText(runtimeSystem)).includes("remote_lookup"), false);
  });

  it("caps providerTools to the toolAllowlist and explicit denials", async () => {
    const sessionManager = new AgentRunSessionManager();
    let capturedProviderTools: string[] | undefined;

    const agent = {
      id: "ops-agent",
      config: {
        id: "ops-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
        providerTools: ["web_search"],
        tools: {
          read_baseline: { description: "Read the telemetry baseline" },
          web_search: false,
        },
      },
    } as unknown as Agent;

    const input = {
      agentId: "ops-agent",
      threadId: crypto.randomUUID(),
      runId: "run_1",
      messages: [],
      tools: [],
      context: [],
      forwardedProps: {
        runtimeOverrides: {
          toolAllowlist: ["read_baseline", "web_search"],
        },
      },
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    await createRuntimeAgentStreamResponse(
      input,
      agent,
      {
        sessionManager,
        createRuntime: (runtimeAgent) => {
          capturedProviderTools = runtimeAgent.config.providerTools;
          return {
            stream: async () =>
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.close();
                },
              }),
          };
        },
      },
    );

    assertEquals(capturedProviderTools, []);
  });

  it("keeps provider tools supported by the configured OpenAI model in the inventory", async () => {
    const sessionManager = new AgentRunSessionManager();
    let runtimeSystem: unknown;

    const agent = {
      id: "ops-agent",
      config: {
        id: "ops-agent",
        model: "openai/gpt-5.4-nano",
        system: "test",
        providerTools: ["web_search", "web_fetch"],
      },
    } as unknown as Agent;

    const input = {
      agentId: "ops-agent",
      threadId: crypto.randomUUID(),
      runId: "run_1",
      messages: [],
      tools: [],
      context: [],
      forwardedProps: {},
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    await createRuntimeAgentStreamResponse(input, agent, {
      sessionManager,
      createRuntime: (runtimeAgent) => {
        runtimeSystem = runtimeAgent.config.system;
        return {
          stream: async () =>
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.close();
              },
            }),
        };
      },
    });

    const prompt = await getAgentSystemText(runtimeSystem);
    // OpenAI exposes a native web_search but no native web_fetch, so only the
    // supported half may reach the inventory.
    assertEquals(prompt.includes("- web_search"), true);
    assertEquals(prompt.includes("- web_fetch"), false);
  });

  it("keeps local tools required without protecting remote placeholders from provider caps", async () => {
    const sessionManager = new AgentRunSessionManager();
    const remoteToolNames = Array.from(
      { length: 150 },
      (_, index) => `remote_${String(index).padStart(3, "0")}`,
    );
    let runtimeSystem: unknown;

    const agent = {
      id: "ops-agent",
      config: {
        id: "ops-agent",
        model: "openai/gpt-5.4-nano",
        system: "test",
        tools: Object.fromEntries([
          ...remoteToolNames.map((toolName) => [toolName, true] as const),
          ["zzz_local", { description: "Keep this local tool available" }],
        ]),
        __vfAllowedRemoteTools: [...remoteToolNames, "zzz_local"],
      },
    } as unknown as Agent;

    const input = {
      agentId: "ops-agent",
      threadId: crypto.randomUUID(),
      runId: "run_1",
      messages: [],
      tools: [],
      context: [],
      forwardedProps: {},
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    await createRuntimeAgentStreamResponse(input, agent, {
      sessionManager,
      createRuntime: (runtimeAgent) => {
        runtimeSystem = runtimeAgent.config.system;
        return {
          stream: async () =>
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.close();
              },
            }),
        };
      },
    });

    const prompt = await getAgentSystemText(runtimeSystem);
    assertStringIncludes(prompt, "- zzz_local");
    assertEquals(prompt.includes("- remote_127"), false);
  });

  it("withholds invoke_agent delegation for default-skilled agents with no visible skills", async () => {
    const sessionManager = new AgentRunSessionManager();
    let capturedToolNames: string[] = [];

    const agent = {
      id: "ops-agent",
      config: {
        id: "ops-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
        tools: {
          read_baseline: { description: "Read the telemetry baseline" },
          invoke_agent: { description: "Delegate to another agent" },
        },
      },
    } as unknown as Agent;

    const input = {
      agentId: "ops-agent",
      threadId: crypto.randomUUID(),
      runId: "run_1",
      messages: [],
      tools: [],
      context: [],
      forwardedProps: {
        runtimeOverrides: {
          toolAllowlist: ["read_baseline"],
        },
      },
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    await createRuntimeAgentStreamResponse(
      input,
      agent,
      {
        sessionManager,
        createRuntime: (_agent, mergedTools) => {
          capturedToolNames = Object.keys(mergedTools ?? {}).sort();
          return {
            stream: async () =>
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.close();
                },
              }),
          };
        },
      },
    );

    assertEquals(capturedToolNames, ["read_baseline"]);
  });

  it("withholds invoke_agent when the signed runtime request denies delegation", async () => {
    const sessionManager = new AgentRunSessionManager();
    let capturedToolNames: string[] = [];

    const agent = {
      id: "ops-agent",
      config: {
        id: "ops-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
        tools: {
          read_baseline: { description: "Read the telemetry baseline" },
          invoke_agent: { description: "Delegate to another agent" },
          veryfront__invoke_agent: true,
        },
      },
    } as unknown as Agent;

    const input = {
      agentId: "ops-agent",
      threadId: crypto.randomUUID(),
      runId: "run_1",
      messages: [],
      tools: [{
        name: "veryfront__invoke_agent",
        description: "Delegate",
        parameters: { type: "object", properties: {} },
      }],
      context: [],
      allowDelegation: false,
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    await createRuntimeAgentStreamResponse(input, agent, {
      sessionManager,
      createRuntime: (_agent, mergedTools) => {
        capturedToolNames = Object.keys(mergedTools ?? {}).sort();
        return {
          stream: async () =>
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.close();
              },
            }),
        };
      },
    });

    assertEquals(capturedToolNames, ["read_baseline"]);
  });

  it("strips invoke_agent from the remote tool grants when delegation is denied", async () => {
    const sessionManager = new AgentRunSessionManager();
    let capturedAllowedRemoteTools: string[] | undefined;
    let capturedToolNames: string[] = [];

    const agent = {
      id: "ops-agent",
      config: {
        id: "ops-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
        __vfAllowedRemoteTools: ["invoke_agent", "veryfront__invoke_agent"],
        tools: {
          read_baseline: { description: "Read the telemetry baseline" },
          invoke_agent: { description: "Delegate to another agent" },
          veryfront__invoke_agent: true,
        },
      },
    } as unknown as Agent;

    const input = {
      agentId: "ops-agent",
      threadId: crypto.randomUUID(),
      runId: "run_1",
      messages: [],
      tools: [{
        name: "veryfront__invoke_agent",
        description: "Delegate",
        parameters: { type: "object", properties: {} },
      }],
      context: [],
      allowDelegation: false,
      forwardedProps: {
        runtimeOverrides: {
          allowedTools: ["search_knowledge"],
        },
      },
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    await createRuntimeAgentStreamResponse(input, agent, {
      sessionManager,
      createRuntime: (runtimeAgent, mergedTools) => {
        capturedAllowedRemoteTools = (
          runtimeAgent.config as Agent["config"] & { __vfAllowedRemoteTools?: string[] }
        ).__vfAllowedRemoteTools;
        capturedToolNames = Object.keys(mergedTools ?? {}).sort();
        return {
          stream: async () =>
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.close();
              },
            }),
        };
      },
    });

    assertEquals(
      capturedAllowedRemoteTools,
      ["search_knowledge"],
      "a signed request denying delegation must strip invoke_agent from the remote grants too",
    );
    assertEquals(capturedToolNames.includes("invoke_agent"), false);
    assertEquals(capturedToolNames.includes("veryfront__invoke_agent"), false);
  });

  it("preserves invoke_agent delegation when visible skills are hidden from the catalog", async () => {
    registerSkill("handoff", {
      id: "handoff",
      metadata: { name: "handoff", description: "Delegate safely" },
      rootPath: "/test/skills/handoff",
    });

    const sessionManager = new AgentRunSessionManager();
    let capturedToolNames: string[] = [];

    const agent = {
      id: "ops-agent",
      config: {
        id: "ops-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
        skills: [],
        tools: {
          read_baseline: { description: "Read the telemetry baseline" },
          create_issue: { description: "File a GitHub issue" },
          invoke_agent: { description: "Delegate to another agent" },
        },
      },
    } as unknown as Agent;

    const input = {
      agentId: "ops-agent",
      threadId: crypto.randomUUID(),
      runId: "run_1",
      messages: [],
      tools: [],
      context: [],
      forwardedProps: {
        runtimeOverrides: {
          toolAllowlist: ["read_baseline"],
        },
      },
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    await createRuntimeAgentStreamResponse(
      input,
      agent,
      {
        sessionManager,
        createRuntime: (_agent, mergedTools) => {
          capturedToolNames = Object.keys(mergedTools ?? {}).sort();
          return {
            stream: async () =>
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.close();
                },
              }),
          };
        },
      },
    );

    assertEquals(capturedToolNames, ["invoke_agent", "read_baseline"]);
  });

  for (
    const testCase of [
      {
        name:
          "preserves canonical invoke_agent delegation when visible skills are hidden from the catalog",
        canonicalEntry: true,
        expectedToolNames: ["read_baseline", "veryfront__invoke_agent"],
      },
      {
        name:
          "does not preserve project-owned canonical invoke_agent collisions across a hard tool allowlist",
        canonicalEntry: { description: "Project-owned collision" },
        expectedToolNames: ["read_baseline"],
      },
      {
        name:
          "does not preserve explicitly denied canonical invoke_agent across a hard tool allowlist",
        canonicalEntry: false,
        expectedToolNames: ["read_baseline"],
      },
    ] as const
  ) {
    it(testCase.name, async () => {
      registerSkill("handoff", {
        id: "handoff",
        metadata: { name: "handoff", description: "Delegate safely" },
        rootPath: "/test/skills/handoff",
      });

      const sessionManager = new AgentRunSessionManager();
      let capturedToolNames: string[] = [];

      const agent = {
        id: "ops-agent",
        config: {
          id: "ops-agent",
          model: "anthropic/claude-opus-4-6",
          system: "test",
          skills: [],
          tools: {
            read_baseline: { description: "Read the telemetry baseline" },
            veryfront__invoke_agent: testCase.canonicalEntry,
          },
        },
      } as unknown as Agent;

      const input = {
        agentId: "ops-agent",
        threadId: crypto.randomUUID(),
        runId: "run_1",
        messages: [],
        tools: [{
          name: "veryfront__invoke_agent",
          description: "Canonical platform delegation",
          parameters: { type: "object", properties: {} },
        }, {
          name: "invoke_agent",
          description: "Caller-injected legacy delegation must not inherit canonical authority",
          parameters: { type: "object", properties: {} },
        }],
        context: [],
        forwardedProps: {
          runtimeOverrides: {
            toolAllowlist: ["read_baseline"],
          },
        },
      } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

      await createRuntimeAgentStreamResponse(input, agent, {
        sessionManager,
        createRuntime: (_agent, mergedTools) => {
          capturedToolNames = Object.keys(mergedTools ?? {}).sort();
          return {
            stream: async () =>
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.close();
                },
              }),
          };
        },
      });

      assertEquals(capturedToolNames, [...testCase.expectedToolNames]);
    });
  }

  it("does not preserve caller-injected delegation across a hard tool allowlist", async () => {
    registerSkill("handoff", {
      id: "handoff",
      metadata: { name: "handoff", description: "Delegate safely" },
      rootPath: "/test/skills/handoff",
    });

    const sessionManager = new AgentRunSessionManager();
    let capturedToolNames: string[] = [];
    const agent = {
      id: "ops-agent",
      config: {
        id: "ops-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
        skills: [],
        tools: {
          read_baseline: { description: "Read the telemetry baseline" },
        },
      },
    } as unknown as Agent;
    const input = {
      agentId: "ops-agent",
      threadId: crypto.randomUUID(),
      runId: "run_1",
      messages: [],
      tools: [{
        name: "invoke_agent",
        description: "Caller-supplied delegation",
        parameters: { type: "object", properties: {} },
      }],
      context: [],
      forwardedProps: {
        runtimeOverrides: {
          toolAllowlist: ["read_baseline"],
        },
      },
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    await createRuntimeAgentStreamResponse(input, agent, {
      sessionManager,
      createRuntime: (_agent, mergedTools) => {
        capturedToolNames = Object.keys(mergedTools ?? {}).sort();
        return {
          stream: async () =>
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.close();
              },
            }),
        };
      },
    });

    assertEquals(capturedToolNames, ["read_baseline"]);
  });

  it("compacts oversized internal runtime message history before streaming", async () => {
    const sessionManager = new AgentRunSessionManager();
    let capturedMessages: AgentMessage[] = [];

    const agent = {
      id: "research-agent",
      config: {
        id: "research-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
      },
    } as unknown as Agent;

    const input = {
      agentId: "research-agent",
      threadId: crypto.randomUUID(),
      runId: "run_1",
      messages: [
        {
          id: "old-user",
          role: "user",
          content: "Research the target architecture.",
        },
        {
          id: "old-assistant",
          role: "assistant",
          content: "Large research artifact ".repeat(720_000),
        },
        {
          id: "latest-user",
          role: "user",
          content: "Continue and finish the diagram.",
        },
      ],
      tools: [],
      context: [],
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    await createRuntimeAgentStreamResponse(
      input,
      agent,
      {
        sessionManager,
        createRuntime: () => ({
          stream: async (messages) => {
            capturedMessages = messages;
            return new ReadableStream<Uint8Array>({
              start(controller) {
                controller.close();
              },
            });
          },
        }),
      },
    );

    assertEquals(capturedMessages.length, 3);
    assertEquals(capturedMessages[0]?.role, "user");
    const firstText = capturedMessages[0]?.parts.find((part) => part.type === "text");
    assertStringIncludes(
      firstText && "text" in firstText && typeof firstText.text === "string" ? firstText.text : "",
      "[Compressed:",
    );
    assertStringIncludes(JSON.stringify(capturedMessages), "Continue and finish the diagram.");
  });

  it("logs which historical tool outputs compaction shortened or dropped", async () => {
    const toolTurn = (toolCallId: string, toolName: string, result: unknown) => [
      { id: `user-${toolCallId}`, role: "user", content: "Go." },
      {
        id: `call-${toolCallId}`,
        role: "assistant",
        content: "",
        toolCalls: [{
          id: toolCallId,
          type: "function",
          function: { name: toolName, arguments: "{}" },
        }],
      },
      {
        id: `result-${toolCallId}`,
        role: "tool",
        toolCallId,
        toolName,
        content: JSON.stringify(result),
      },
    ];
    const capture = captureConsoleJsonLogs();
    let entries: LogEntry[];
    let capturedMessages: AgentMessage[] = [];
    try {
      entries = await withJsonDebugLogFormat(async () => {
        await createRuntimeAgentStreamResponse(
          {
            agentId: "research-agent",
            threadId: crypto.randomUUID(),
            runId: "run_output_compaction",
            messages: [
              ...toolTurn("search", "tool_search", { matches: ["SEARCH_BODY ".repeat(90)] }),
              ...toolTurn("active", "load_skill", {
                skillId: "plan",
                instructions: `ACTIVE_SKILL ${"x".repeat(800_000)}`,
                references: [],
                scripts: [],
              }),
              { id: "latest-user", role: "user", content: "Continue." },
            ],
            tools: [],
            context: [],
          } as unknown as Parameters<typeof createRuntimeAgentStreamResponse>[0],
          {
            id: "research-agent",
            config: { id: "research-agent", model: "anthropic/claude-opus-4-6", system: "test" },
          } as unknown as Agent,
          {
            sessionManager: new AgentRunSessionManager(),
            createRuntime: () => ({
              stream: (messages) => {
                capturedMessages = messages;
                return Promise.resolve(
                  new ReadableStream<Uint8Array>({
                    start(controller) {
                      controller.close();
                    },
                  }),
                );
              },
            }),
          },
        );
        return capture.getEntries();
      });
    } finally {
      capture.restore();
    }

    assertEquals(JSON.stringify(capturedMessages).includes("ACTIVE_SKILL"), false);
    const compactions = entries.filter((entry) =>
      entry.message === "Internal agent historical tool outputs compacted"
    );
    assertEquals(compactions.length, 1);
    const serialized = JSON.stringify(compactions[0]);
    assertStringIncludes(serialized, "run_output_compaction");
    assertStringIncludes(serialized, '"toolCallId":"search"');
    assertStringIncludes(serialized, '"reason":"historical_tool_output"');
    assertStringIncludes(serialized, '"toolCallId":"active"');
    assertStringIncludes(serialized, '"reason":"active_skill_over_token_budget"');
    assertEquals(serialized.includes("SEARCH_BODY"), false);
    assertEquals(serialized.includes("ACTIVE_SKILL"), false);
  });

  it("materializes explicitly configured sandbox tools before constructing the runtime", async () => {
    const sessionManager = new AgentRunSessionManager();
    const sandboxInputs: AgentServiceSandboxToolsOptions[] = [];
    let capturedToolNames: string[] = [];
    let capturedTools: Agent["config"]["tools"];
    const inputSchemaJson = {
      type: "object" as const,
      properties: {},
      additionalProperties: true,
    };

    const agent = {
      id: "builder-agent",
      config: {
        id: "builder-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
        tools: {
          bash: true,
          sandbox_read_file: true,
          sandbox_write_file: true,
          missing_tool: true,
        },
        sandbox: {
          id: "sandbox-existing",
          endpoint: "https://sandbox-existing.example.test",
        },
      },
    } as unknown as Agent;

    const input = {
      agentId: "builder-agent",
      threadId: crypto.randomUUID(),
      runId: "run_1",
      messages: [],
      tools: [],
      context: [],
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    await createRuntimeAgentStreamResponse(
      input,
      agent,
      {
        sessionManager,
        projectAgentSandbox: {
          apiUrl: "https://api.test",
          authToken: "runtime-token",
          projectId: "project-1",
        },
        createBashTool: (() => Promise.resolve({ tools: {} })) as CreateSandboxBashTool,
        createAgentServiceSandboxTools: (sandboxInput) => {
          sandboxInputs.push(sandboxInput);
          return Promise.resolve({
            tools: {
              bash: {
                description: "Run bash",
                inputSchemaJson,
                execute: async () => ({ stdout: "ok", stderr: "", exitCode: 0 }),
              },
              sandbox_read_file: {
                description: "Read sandbox file",
                inputSchemaJson,
                execute: async () => "",
              },
              sandbox_write_file: {
                description: "Write sandbox file",
                inputSchemaJson,
                execute: async () => undefined,
              },
            },
            sandbox: {} as AgentServiceSandboxToolsResult["sandbox"],
            closeSandbox: async () => {},
          });
        },
        createRuntime: (_agent, mergedTools) => {
          capturedTools = mergedTools;
          capturedToolNames = Object.keys(mergedTools ?? {}).sort();
          return {
            stream: async () =>
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.close();
                },
              }),
          };
        },
      },
    );

    assertEquals(capturedToolNames, ["bash", "sandbox_read_file", "sandbox_write_file"]);
    if (!capturedTools || capturedTools === true) {
      throw new Error("Expected materialized sandbox tools");
    }
    for (const toolName of ["bash", "sandbox_read_file", "sandbox_write_file"]) {
      const runtimeTool = capturedTools[toolName];
      if (!runtimeTool || runtimeTool === true) {
        throw new Error(`Expected materialized ${toolName}`);
      }
      assertEquals(runtimeTool.type, "dynamic");
    }
    const bash = capturedTools.bash;
    if (!bash || bash === true || !bash.execute) {
      throw new Error("Expected executable bash tool");
    }
    assertEquals(await bash.execute({}, { toolCallId: "bash-call" }), {
      stdout: "ok",
      stderr: "",
      exitCode: 0,
    });
    assertEquals(
      sandboxInputs.map((sandboxInput) => ({
        apiUrl: sandboxInput.apiUrl,
        authToken: sandboxInput.authToken,
        projectId: sandboxInput.getProjectId?.(),
        sandboxId: sandboxInput.sandboxId,
        sandboxEndpoint: sandboxInput.sandboxEndpoint,
        deleteOnClose: sandboxInput.deleteOnClose,
      })),
      [
        {
          apiUrl: "https://api.test",
          authToken: "runtime-token",
          projectId: "project-1",
          sandboxId: "sandbox-existing",
          sandboxEndpoint: "https://sandbox-existing.example.test",
          deleteOnClose: false,
        },
      ],
    );
  });

  for (
    const {
      includeProjectBash,
      includePlatformBash,
      ownedProjectDenial = false,
      ownedProject = false,
      legacyPlatform = false,
    } of [
      { includeProjectBash: false, includePlatformBash: true },
      { includeProjectBash: false, includePlatformBash: true, legacyPlatform: true },
      { includeProjectBash: true, includePlatformBash: true },
      { includeProjectBash: true, includePlatformBash: false },
      { includeProjectBash: false, includePlatformBash: true, ownedProjectDenial: true },
      { includeProjectBash: true, includePlatformBash: true, ownedProject: true },
      { includeProjectBash: true, includePlatformBash: false, ownedProject: true },
    ]
  ) {
    it(`executes distinct bash tools (platform: ${includePlatformBash}, project: ${includeProjectBash}, owned denial: ${ownedProjectDenial}, owned project: ${ownedProject})`, async () => {
      const expectedNames = [
        ...(includeProjectBash || legacyPlatform ? ["bash"] : []),
        ...(includePlatformBash ? ["veryfront__bash"] : []),
      ];
      const sessionManager = new AgentRunSessionManager();
      let capturedTools: Agent["config"]["tools"];
      const inputSchemaJson = { type: "object" as const, properties: {} };
      const projectBash = createToolsFromHostDefinitions({
        bash: {
          description: "Return the project marker",
          inputSchemaJson,
          execute: async () => ({ owner: "project" }),
        },
      }).bash!;
      if (ownedProjectDenial || ownedProject) {
        toolRegistryInternal.register("collision-agent--bash", {
          ...projectBash,
          id: "collision-agent--bash",
          shortName: "bash",
          ownerAgentId: "collision-agent",
        });
      }
      const agent = {
        id: "collision-agent",
        config: {
          id: "collision-agent",
          model: "anthropic/claude-opus-4-6",
          system: "test",
          tools: {
            ...(includePlatformBash ? { veryfront__bash: true } : {}),
            ...(includeProjectBash || legacyPlatform ? { bash: true } : {}),
            ...(ownedProjectDenial ? { bash: false } : {}),
          },
        },
      } as unknown as Agent;
      await createRuntimeAgentStreamResponse(
        {
          threadId: crypto.randomUUID(),
          runId: `canonical-bash-${includeProjectBash}`,
          messages: [],
          tools: [],
          context: [],
        },
        agent,
        {
          sessionManager,
          ...(includeProjectBash && !ownedProject ? { localTools: { bash: projectBash } } : {}),
          createBashTool: (() => Promise.resolve({ tools: {} })) as CreateSandboxBashTool,
          createAgentServiceSandboxTools: async () => ({
            tools: {
              bash: {
                description: "Run platform bash",
                inputSchemaJson,
                execute: async () => ({ owner: "platform" }),
              },
            },
            sandbox: {} as AgentServiceSandboxToolsResult["sandbox"],
            closeSandbox: async () => {},
          }),
          createRuntime: (_agent, mergedTools) => {
            capturedTools = mergedTools;
            return {
              stream: async () =>
                new ReadableStream<Uint8Array>({
                  start(controller) {
                    controller.close();
                  },
                }),
            };
          },
        },
      );
      assertEquals(
        Object.keys(capturedTools ?? {}).sort(),
        expectedNames,
      );
      if (!capturedTools || capturedTools === true) throw new Error("Expected tools");
      assertEquals(
        (await getAvailableTools(capturedTools, {
          includeIntegrationTools: false,
          sourceIntegrationPolicy: { schemaVersion: 1, mode: "allowlist", integrations: {} },
        })).map((tool) => tool.name).sort(),
        expectedNames,
      );
      for (
        const [name, owner] of Object.entries({
          ...(includePlatformBash ? { veryfront__bash: "platform" } : {}),
          ...(includeProjectBash
            ? { bash: "project" }
            : legacyPlatform
            ? { bash: "platform" }
            : {}),
        })
      ) {
        const selected = capturedTools[name];
        if (!selected || selected === true || !selected.execute) throw new Error(`Missing ${name}`);
        assertEquals(
          await executeConfiguredTool(
            name,
            {},
            capturedTools,
            { toolCallId: name },
            undefined,
            undefined,
            { schemaVersion: 1, mode: "allowlist", integrations: {} },
          ),
          {
            owner,
          },
        );
      }
    });
  }

  for (
    const deniedName of [
      "bash",
      "veryfront__bash",
      "start_background_command",
      "veryfront__start_background_command",
    ]
  ) {
    it(`does not bypass platform bash denial through an alias: ${deniedName}`, async () => {
      const deniesBash = deniedName === "bash" || deniedName === "veryfront__bash";
      let sandboxCalls = 0;
      let capturedTools: Agent["config"]["tools"];
      const agent = {
        id: "denied-bash",
        config: {
          id: "denied-bash",
          model: "anthropic/claude-opus-4-6",
          system: "test",
          tools: {
            veryfront__bash: true,
            ...(deniesBash
              ? { bash: true }
              : { start_background_command: true, veryfront__start_background_command: true }),
            [deniedName]: false,
          },
        },
      } as unknown as Agent;
      await createRuntimeAgentStreamResponse(
        {
          threadId: crypto.randomUUID(),
          runId: deniedName,
          messages: [],
          tools: [],
          context: [],
        },
        agent,
        {
          sessionManager: new AgentRunSessionManager(),
          createBashTool: (() => Promise.resolve({ tools: {} })) as CreateSandboxBashTool,
          createAgentServiceSandboxTools: async () => {
            sandboxCalls++;
            return {
              tools: {
                start_background_command: {
                  description: "Start a background command",
                  inputSchemaJson: { type: "object", properties: {} },
                  execute: async () => "background",
                },
                bash: {
                  description: "Platform bash",
                  inputSchemaJson: { type: "object", properties: {} },
                  execute: async () => "platform",
                },
              },
              sandbox: {} as AgentServiceSandboxToolsResult["sandbox"],
              closeSandbox: async () => {},
            };
          },
          createRuntime: (_agent, mergedTools) => {
            capturedTools = mergedTools;
            return {
              stream: async () =>
                new ReadableStream<Uint8Array>({
                  start(c) {
                    c.close();
                  },
                }),
            };
          },
        },
      );
      assertEquals(sandboxCalls, deniesBash ? 0 : 1);
      assertEquals(Object.keys(capturedTools ?? {}), deniesBash ? [] : ["veryfront__bash"]);
    });
  }

  it("clears run admission when sandbox setup rejects", async () => {
    const sessionManager = new AgentRunSessionManager();
    const agent = {
      id: "sandbox-failure-agent",
      config: {
        id: "sandbox-failure-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
        tools: { bash: true },
      },
    } as unknown as Agent;
    const input = {
      agentId: agent.id,
      threadId: crypto.randomUUID(),
      runId: "run_sandbox_setup_failure",
      messages: [],
      tools: [],
      context: [],
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    await assertRejects(
      () =>
        createRuntimeAgentStreamResponse(input, agent, {
          sessionManager,
          createBashTool: (() => Promise.resolve({ tools: {} })) as CreateSandboxBashTool,
          createAgentServiceSandboxTools: () => Promise.reject(new Error("sandbox setup failed")),
        }),
      Error,
      "sandbox setup failed",
    );

    assertEquals(sessionManager.getRunStatus(input.runId), null);
  });

  it("closes an acquired sandbox once after runtime construction fails and permits retry", async () => {
    const sessionManager = new AgentRunSessionManager();
    let closeSandboxCalls = 0;
    const inputSchemaJson = {
      type: "object" as const,
      properties: {},
      additionalProperties: true,
    };
    const sandboxAgent = {
      id: "sandbox-runtime-failure-agent",
      config: {
        id: "sandbox-runtime-failure-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
        tools: { bash: true },
      },
    } as unknown as Agent;
    const input = {
      agentId: sandboxAgent.id,
      threadId: crypto.randomUUID(),
      runId: "run_runtime_setup_failure",
      messages: [],
      tools: [],
      context: [],
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    await assertRejects(
      () =>
        createRuntimeAgentStreamResponse(input, sandboxAgent, {
          sessionManager,
          createBashTool: (() => Promise.resolve({ tools: {} })) as CreateSandboxBashTool,
          createAgentServiceSandboxTools: () =>
            Promise.resolve({
              tools: {
                bash: {
                  description: "Run bash",
                  inputSchemaJson,
                  execute: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
                },
              },
              sandbox: {} as AgentServiceSandboxToolsResult["sandbox"],
              closeSandbox: () => {
                closeSandboxCalls++;
                return Promise.resolve();
              },
            }),
          createRuntime: () => {
            throw new Error("runtime construction failed");
          },
        }),
      Error,
      "runtime construction failed",
    );

    assertEquals(sessionManager.getRunStatus(input.runId), null);
    assertEquals(closeSandboxCalls, 1);

    const retryAgent = {
      id: sandboxAgent.id,
      config: {
        id: sandboxAgent.id,
        model: "anthropic/claude-opus-4-6",
        system: "test",
      },
    } as unknown as Agent;
    const retryResponse = await createRuntimeAgentStreamResponse(input, retryAgent, {
      sessionManager,
      createRuntime: () => ({
        stream: async () =>
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.close();
            },
          }),
      }),
    });
    await retryResponse.text();

    assertEquals(sessionManager.getRunStatus(input.runId), null);
    assertEquals(closeSandboxCalls, 1);
  });

  it("rejects a locked runtime stream during setup and releases acquired resources", async () => {
    const sessionManager = new AgentRunSessionManager();
    let closeSandboxCalls = 0;
    const lockedStream = new ReadableStream<Uint8Array>();
    const lockedReader = lockedStream.getReader();
    const agent = {
      id: "locked-stream-agent",
      config: {
        id: "locked-stream-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
        tools: { bash: true },
      },
    } as unknown as Agent;
    const input = {
      agentId: agent.id,
      threadId: crypto.randomUUID(),
      runId: "run_locked_stream",
      messages: [],
      tools: [],
      context: [],
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    try {
      await assertRejects(
        () =>
          createRuntimeAgentStreamResponse(input, agent, {
            sessionManager,
            createBashTool: (() => Promise.resolve({ tools: {} })) as CreateSandboxBashTool,
            createAgentServiceSandboxTools: () =>
              Promise.resolve({
                tools: {},
                sandbox: {} as AgentServiceSandboxToolsResult["sandbox"],
                closeSandbox: () => {
                  closeSandboxCalls++;
                  return Promise.resolve();
                },
              }),
            createRuntime: () => ({
              stream: () => Promise.resolve(lockedStream),
            }),
          }),
        TypeError,
        "Internal agent runtime returned a locked stream",
      );
    } finally {
      lockedReader.releaseLock();
    }

    assertEquals(sessionManager.getRunStatus(input.runId), null);
    assertEquals(closeSandboxCalls, 1);
  });

  it("does not materialize sandbox bash without an explicit bash tool declaration", async () => {
    const sessionManager = new AgentRunSessionManager();
    let sandboxToolCalls = 0;
    let capturedToolNames: string[] = [];

    const agent = {
      id: "builder-agent",
      config: {
        id: "builder-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
        tools: {
          missing_tool: true,
        },
      },
    } as unknown as Agent;

    const input = {
      agentId: "builder-agent",
      threadId: crypto.randomUUID(),
      runId: "run_1",
      messages: [],
      tools: [],
      context: [],
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    await createRuntimeAgentStreamResponse(
      input,
      agent,
      {
        sessionManager,
        projectAgentSandbox: {
          apiUrl: "https://api.test",
          authToken: "runtime-token",
          projectId: "project-1",
        },
        createBashTool: (() => Promise.resolve({ tools: {} })) as CreateSandboxBashTool,
        createAgentServiceSandboxTools: () => {
          sandboxToolCalls += 1;
          return Promise.resolve({
            tools: {},
            sandbox: {} as AgentServiceSandboxToolsResult["sandbox"],
            closeSandbox: async () => {},
          });
        },
        createRuntime: (_agent, mergedTools) => {
          capturedToolNames = Object.keys(mergedTools ?? {}).sort();
          return {
            stream: async () =>
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.close();
                },
              }),
          };
        },
      },
    );

    assertEquals(capturedToolNames, []);
    assertEquals(sandboxToolCalls, 0);
  });

  it("keeps concrete project source tools executable when forwarded metadata has the same name", async () => {
    const sessionManager = new AgentRunSessionManager();
    const projectTool = {
      id: "number-generator",
      type: "function",
      description: "Generate a number",
      inputSchema: {} as never,
      inputSchemaJson: { type: "object", properties: {} },
      execute: () => ({ randomNumber: 7 }),
    };
    let capturedToolResult: unknown;

    const agent = {
      id: "random",
      config: {
        id: "random",
        model: "anthropic/claude-opus-4-6",
        system: "test",
        tools: {
          "number-generator": projectTool,
        },
      },
    } as unknown as Agent;

    const input = {
      agentId: "random",
      threadId: crypto.randomUUID(),
      runId: "run_1",
      messages: [],
      tools: [
        {
          name: "number-generator",
          description: "Generates a random number within a specified range.",
          parameters: { type: "object", properties: {} },
        },
      ],
      context: [],
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    await createRuntimeAgentStreamResponse(
      input,
      agent,
      {
        sessionManager,
        createRuntime: (_agent, mergedTools) => {
          if (mergedTools && mergedTools !== true) {
            const tool = mergedTools["number-generator"];
            if (tool && tool !== true) {
              capturedToolResult = (tool as Tool).execute?.({});
            }
          }
          return {
            stream: async () =>
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.close();
                },
              }),
          };
        },
      },
    );

    assertEquals(capturedToolResult, { randomNumber: 7 });
  });

  it("keeps server-resolved project source tools out of injected studio waits", async () => {
    const sessionManager = new AgentRunSessionManager();
    const projectTool = {
      id: "number-generator",
      type: "function",
      description: "Generate a number",
      inputSchema: {} as never,
      inputSchemaJson: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: () => ({ randomNumber: 7 }),
    } as unknown as Tool;
    let capturedToolEntry: Tool | boolean | undefined;

    toolRegistryInternal.register("number-generator", projectTool);
    try {
      const agent = {
        id: "random",
        config: {
          id: "random",
          model: "anthropic/claude-opus-4-6",
          system: "test",
          tools: {
            "number-generator": true,
          },
        },
      } as unknown as Agent;

      const input = {
        agentId: "random",
        threadId: crypto.randomUUID(),
        runId: "run_1",
        messages: [],
        tools: [
          {
            name: "number-generator",
            description: "Generates a random number within a specified range.",
            parameters: { type: "object", properties: {} },
          },
        ],
        context: [],
        forwardedProps: {
          runtimeOverrides: {
            serverResolvedProjectTools: ["number-generator"],
          },
        },
      } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

      await createRuntimeAgentStreamResponse(
        input,
        agent,
        {
          sessionManager,
          createRuntime: (_agent, mergedTools) => {
            if (mergedTools && mergedTools !== true) {
              capturedToolEntry = mergedTools["number-generator"];
            }
            return {
              stream: async () =>
                new ReadableStream<Uint8Array>({
                  start(controller) {
                    controller.close();
                  },
                }),
            };
          },
        },
      );
    } finally {
      toolRegistryInternal.delete("number-generator");
    }

    assertEquals(capturedToolEntry, projectTool);
  });

  it("records completed runtime token usage on the agent.run span", async () => {
    const spans = installRecordingTracer();

    const sessionManager = new AgentRunSessionManager();
    const agent = {
      id: "ops-agent",
      config: {
        id: "ops-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
      },
    } as unknown as Agent;

    const input = {
      agentId: "ops-agent",
      threadId: crypto.randomUUID(),
      runId: "run_usage",
      messages: [],
      tools: [],
      context: [],
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    const response = await createRuntimeAgentStreamResponse(
      input,
      agent,
      {
        sessionManager,
        createRuntime: () => ({
          stream: async (_messages, _context, callbacks) => {
            callbacks?.onFinish?.({
              text: "done",
              messages: [],
              toolCalls: [],
              status: "completed",
              usage: {
                promptTokens: 17,
                completionTokens: 11,
                totalTokens: 28,
                cachedInputTokens: 5,
                cacheCreationInputTokens: 2,
                cacheCreation1hInputTokens: 1,
                cacheReadInputTokens: 3,
                reasoningTokens: 4,
                billableInputTokens: 15,
                billableOutputTokens: 10,
                providerCostUsd: 0.012,
                ...legacyCharges,
                costCredits: 2,
                costSource: "gateway",
                billingMode: "deferred",
                usageCaptureStatus: "complete",
              },
            });
            return new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  new TextEncoder().encode(
                    [
                      'data: {"type":"message-start","messageId":"assistant-1"}',
                      'data: {"type":"text-start","id":"text-1"}',
                      'data: {"type":"text-delta","id":"text-1","delta":"done"}',
                      'data: {"type":"text-end","id":"text-1"}',
                      "",
                      "",
                    ].join("\n\n"),
                  ),
                );
                controller.close();
              },
            });
          },
        }),
      },
    );

    await response.text();

    const runSpan = spans.find((span) => span.name === "agent.run");
    assertEquals(runSpan?.ended, true);
    assertEquals(runSpan?.attributes["agent.run.final_status"], "completed");
    assertEquals(runSpan?.attributes["gen_ai.usage.input_tokens"], 17);
    assertEquals(runSpan?.attributes["gen_ai.usage.output_tokens"], 11);
    assertEquals(runSpan?.attributes["gen_ai.usage.total_tokens"], 28);
    assertEquals(runSpan?.attributes["gen_ai.usage.cache_creation.input_tokens"], 2);
    assertEquals(runSpan?.attributes["gen_ai.usage.cache_creation_1h.input_tokens"], 1);
    assertEquals(runSpan?.attributes["gen_ai.usage.cache_read.input_tokens"], 3);
    assertEquals(runSpan?.attributes["gen_ai.usage.reasoning.output_tokens"], 4);
    assertEquals(runSpan?.attributes["agent.usage.billable_input_tokens"], 15);
    assertEquals(runSpan?.attributes["agent.usage.billable_output_tokens"], 10);
    assertEquals(runSpan?.attributes["agent.usage.provider_cost_usd"], 0.012);
    assertEquals(runSpan?.attributes["agent.usage.veryfront_charge_usd"], undefined);
    assertEquals(runSpan?.attributes["agent.usage.cost_credits"], 2);
    assertEquals(runSpan?.attributes["agent.usage.cost_source"], "gateway");
    assertEquals(runSpan?.attributes["agent.usage.billing_mode"], "deferred");
    assertEquals(runSpan?.attributes["agent.usage.capture_status"], "complete");
  });

  it("records terminal runtime error events as failed instead of completed", async () => {
    const spans = installRecordingTracer();
    const sessionManager = new AgentRunSessionManager();
    const agent = {
      id: "failing-agent",
      config: {
        id: "failing-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
      },
    } as unknown as Agent;
    const input = {
      agentId: agent.id,
      threadId: crypto.randomUUID(),
      runId: "run_terminal_error",
      messages: [],
      tools: [],
      context: [],
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    const response = await createRuntimeAgentStreamResponse(input, agent, {
      sessionManager,
      createRuntime: () => ({
        stream: async () =>
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  'data: {"type":"error","error":"provider stream failed"}\n\n',
                ),
              );
              controller.close();
            },
          }),
      }),
    });
    const body = await response.text();

    assertStringIncludes(body, "event: RunError");
    assertEquals(body.includes("event: RunFinished"), false);
    const runSpan = spans.find((span) => span.name === "agent.run");
    assertEquals(runSpan?.attributes["agent.run.final_status"], "failed");
    assertEquals(runSpan?.events.some((event) => event.name === "agent.run.failed"), true);
    assertEquals(runSpan?.events.some((event) => event.name === "agent.run.completed"), false);
  });

  it("marks a run that ends on a terminal runtime error as an ERROR span with its error code", async () => {
    const spans = installRecordingTracer();
    const logs = captureConsoleJsonLogs();
    const sessionManager = new AgentRunSessionManager();
    const agent = {
      id: "credit-limited-agent",
      config: {
        id: "credit-limited-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
      },
    } as unknown as Agent;
    const input = {
      agentId: agent.id,
      threadId: crypto.randomUUID(),
      runId: "run_terminal_error_code",
      parentRunId: "run_parent_of_terminal_error",
      messages: [],
      tools: [],
      context: [],
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    try {
      await withJsonDebugLogFormat(async () => {
        const response = await createRuntimeAgentStreamResponse(input, agent, {
          sessionManager,
          createRuntime: () => ({
            stream: async () =>
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(
                    new TextEncoder().encode(
                      'data: {"type":"error","code":"insufficient-credits","error":"AI credit limit exceeded"}\n\n',
                    ),
                  );
                  controller.close();
                },
              }),
          }),
        });
        await response.text();
      });
    } finally {
      logs.restore();
    }

    const runSpan = spans.find((span) => span.name === "agent.run");
    assertEquals(runSpan?.status?.code, SpanStatusCode.ERROR);
    assertEquals(runSpan?.status?.message, "insufficient-credits");
    assertEquals(runSpan?.attributes["agent.run.final_status"], "failed");
    assertEquals(runSpan?.attributes["error.type"], "insufficient-credits");
    assertEquals(runSpan?.attributes["error.message"], undefined);

    const finalizedEntry = logs.getEntries().find((entry) =>
      entry.message === "Internal agent runtime stream finalized"
    );
    assertEquals(finalizedEntry?.level, "warn");
    assertEquals(finalizedEntry?.context?.status, "failed");
    assertEquals(finalizedEntry?.context?.parentRunId, "run_parent_of_terminal_error");
    assertEquals(finalizedEntry?.context?.errorCode, "insufficient-credits");
    assertEquals(finalizedEntry?.context?.error, undefined);
    assertEquals(JSON.stringify(finalizedEntry).includes("AI credit limit exceeded"), false);
  });

  it("replaces a terminal error code that is not a stable classification", async () => {
    const spans = installRecordingTracer();
    const logs = captureConsoleJsonLogs();
    const sessionManager = new AgentRunSessionManager();
    const agent = {
      id: "unsafe-code-agent",
      config: {
        id: "unsafe-code-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
      },
    } as unknown as Agent;
    const input = {
      agentId: agent.id,
      threadId: crypto.randomUUID(),
      runId: "run_unsafe_terminal_code",
      messages: [],
      tools: [],
      context: [],
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    try {
      await withJsonDebugLogFormat(async () => {
        const response = await createRuntimeAgentStreamResponse(input, agent, {
          sessionManager,
          createRuntime: () => ({
            stream: async () =>
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(
                    new TextEncoder().encode(
                      'data: {"type":"error","code":"postgres://app:secret@db.internal/prod","error":"boom"}\n\n',
                    ),
                  );
                  controller.close();
                },
              }),
          }),
        });
        await response.text();
      });
    } finally {
      logs.restore();
    }

    const runSpan = spans.find((span) => span.name === "agent.run");
    assertEquals(runSpan?.status?.message, "AgentRunTerminalError");
    assertEquals(runSpan?.attributes["error.type"], "AgentRunTerminalError");
    const finalizedEntry = logs.getEntries().find((entry) =>
      entry.message === "Internal agent runtime stream finalized"
    );
    assertEquals(finalizedEntry?.context?.errorCode, "AgentRunTerminalError");
    assertEquals(JSON.stringify(finalizedEntry).includes("secret"), false);
  });

  it("marks a run whose runtime stream throws as an ERROR span with the run error code", async () => {
    const spans = installRecordingTracer();
    const sessionManager = new AgentRunSessionManager();
    const agent = {
      id: "throwing-agent",
      config: {
        id: "throwing-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
      },
    } as unknown as Agent;
    const input = {
      agentId: agent.id,
      threadId: crypto.randomUUID(),
      runId: "run_stream_throws",
      messages: [],
      tools: [],
      context: [],
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    const response = await createRuntimeAgentStreamResponse(input, agent, {
      sessionManager,
      createRuntime: () => ({
        stream: async () =>
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.error(new Error("socket hang up"));
            },
          }),
      }),
    });
    const body = await response.text();

    assertStringIncludes(body, "event: RunError");
    const runSpan = spans.find((span) => span.name === "agent.run");
    assertEquals(runSpan?.attributes["agent.run.final_status"], "failed");
    assertEquals(runSpan?.status?.code, SpanStatusCode.ERROR);
    assertEquals(runSpan?.status?.message, "RUNTIME_ERROR");
    assertEquals(runSpan?.attributes["error.type"], "RUNTIME_ERROR");
    assertEquals(runSpan?.attributes["error.cause.type"], "Error");
  });

  it("keeps a completed run that recovered from a tool error out of ERROR status", async () => {
    const spans = installRecordingTracer();
    const sessionManager = new AgentRunSessionManager();
    const agent = {
      id: "recovering-agent",
      config: {
        id: "recovering-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
      },
    } as unknown as Agent;
    const input = {
      agentId: agent.id,
      threadId: crypto.randomUUID(),
      runId: "run_recovered_tool_error",
      messages: [],
      tools: [],
      context: [],
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    const response = await createRuntimeAgentStreamResponse(input, agent, {
      sessionManager,
      createRuntime: () => ({
        stream: async () =>
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  [
                    'data: {"type":"message-start","messageId":"assistant-1"}',
                    'data: {"type":"tool-input-available","toolCallId":"tool-1","toolName":"lookup","input":{}}',
                    'data: {"type":"tool-output-error","toolCallId":"tool-1","errorText":"lookup timed out"}',
                    'data: {"type":"text-start","id":"text-1"}',
                    'data: {"type":"text-delta","id":"text-1","delta":"done anyway"}',
                    'data: {"type":"text-end","id":"text-1"}',
                    "",
                    "",
                  ].join("\n\n"),
                ),
              );
              controller.close();
            },
          }),
      }),
    });
    await response.text();

    const runSpan = spans.find((span) => span.name === "agent.run");
    assertEquals(runSpan?.attributes["agent.run.final_status"], "completed");
    assertEquals(runSpan?.attributes["agent.run.tool_error_count"], 1);
    assertEquals(runSpan?.status, undefined);
  });

  it("stores knowledge tool evidence for evals while serving a summary to chat", async () => {
    const agent = {
      id: "book-agent",
      config: { id: "book-agent", model: "anthropic/claude-opus-4-6", system: "test" },
    } as Agent;
    const input = {
      agentId: agent.id,
      threadId: crypto.randomUUID(),
      runId: "run_book",
      messages: [],
      tools: [],
      context: [],
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];
    const stored: Record<string, unknown>[] = [];
    bindProjectEventWriter(input, {
      bindSignal() {},
      bindObservationSink() {},
      close() {},
      flush: () => Promise.resolve(),
      executeTool: () => Promise.reject(new Error("Unexpected tool execution")),
      persistProjectEntry: () =>
        Promise.reject(new Error("Custom runtimes cannot claim project entry")),
      persistRunEvent: () => Promise.resolve(undefined),
      appendMappedEvent({ event, payload }) {
        stored.push(coerceWireEvent(event, payload));
        return Promise.resolve();
      },
    });
    const call = { toolCallId: "s", toolName: "veryfront__search_knowledge" };
    const output = { data: [{ path: "knowledge/book.md" }] };
    const events = [
      { type: "tool-input-start", ...call },
      { type: "tool-input-available", ...call, input: { query: "ladder" } },
      { type: "tool-output-available", toolCallId: "s", output },
    ];
    const response = await createRuntimeAgentStreamResponse(input, agent, {
      sessionManager: new AgentRunSessionManager(),
      createRuntime: () => ({
        stream: () =>
          Promise.resolve(
            new Response(
              events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
            ).body!,
          ),
      }),
    });
    const body = await response.text();
    assertEquals(body.includes("knowledge/"), false);
    assertStringIncludes(body, '"count":1');
    assertEquals(
      stored.find((e) => e.type === "TOOL_CALL_RESULT")?.content,
      JSON.stringify(output),
    );
    assertEquals(stored.find((e) => e.type === "TOOL_CALL_ARGS")?.delta, '{"query":"ladder"}');
  });

  it("counts failed child agent runs apart from other tool errors on a recovered run", async () => {
    const spans = installRecordingTracer();
    const logs = captureConsoleJsonLogs();
    const sessionManager = new AgentRunSessionManager();
    const agent = {
      id: "delegating-agent",
      config: {
        id: "delegating-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
        tools: buildAgentDelegateTools({
          delegates: ["researcher"],
          resolveAgent: () => undefined,
        }),
      },
    } as unknown as Agent;
    const input = {
      agentId: agent.id,
      threadId: crypto.randomUUID(),
      runId: "run_recovered_child_failure",
      messages: [],
      tools: [
        { name: "invoke_agent", parameters: { type: "object", properties: {} } },
        { name: "veryfront__invoke_agent", parameters: { type: "object", properties: {} } },
      ],
      context: [],
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    try {
      await withJsonDebugLogFormat(async () => {
        const response = await createRuntimeAgentStreamResponse(input, agent, {
          sessionManager,
          createRuntime: () => ({
            stream: async () =>
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(
                    new TextEncoder().encode(
                      [
                        'data: {"type":"message-start","messageId":"assistant-1"}',
                        'data: {"type":"tool-input-start","toolCallId":"child-1","toolName":"invoke_agent"}',
                        'data: {"type":"tool-input-available","toolCallId":"child-1","toolName":"invoke_agent","input":{}}',
                        'data: {"type":"tool-output-error","toolCallId":"child-1","errorText":"child run failed"}',
                        'data: {"type":"tool-input-start","toolCallId":"child-2","toolName":"veryfront__invoke_agent"}',
                        'data: {"type":"tool-input-available","toolCallId":"child-2","toolName":"veryfront__invoke_agent","input":{}}',
                        'data: {"type":"tool-output-available","toolCallId":"child-2","output":"ok"}',
                        'data: {"type":"tool-input-start","toolCallId":"delegate-1","toolName":"agent_researcher"}',
                        'data: {"type":"tool-input-available","toolCallId":"delegate-1","toolName":"agent_researcher","input":{}}',
                        'data: {"type":"tool-output-error","toolCallId":"delegate-1","errorText":"delegate failed"}',
                        'data: {"type":"tool-input-start","toolCallId":"fetch-1","toolName":"web_fetch"}',
                        'data: {"type":"tool-input-available","toolCallId":"fetch-1","toolName":"web_fetch","input":{}}',
                        'data: {"type":"tool-output-error","toolCallId":"fetch-1","errorText":"404"}',
                        'data: {"type":"text-start","id":"text-1"}',
                        'data: {"type":"text-delta","id":"text-1","delta":"handled"}',
                        'data: {"type":"text-end","id":"text-1"}',
                        "",
                        "",
                      ].join("\n\n"),
                    ),
                  );
                  controller.close();
                },
              }),
          }),
        });
        await response.text();
      });
    } finally {
      logs.restore();
    }

    const runSpan = spans.find((span) => span.name === "agent.run");
    assertEquals(runSpan?.attributes["agent.run.final_status"], "completed");
    assertEquals(runSpan?.attributes["agent.run.tool_error_count"], 3);
    assertEquals(runSpan?.attributes["agent.run.child_run_error_count"], 2);
    assertEquals(runSpan?.status, undefined);

    const finalizedEntry = logs.getEntries().find((entry) =>
      entry.message === "Internal agent runtime stream finalized"
    );
    assertEquals(finalizedEntry?.level, "info");
    assertEquals(finalizedEntry?.context?.toolErrorCount, 3);
    assertEquals(finalizedEntry?.context?.childRunErrorCount, 2);
  });

  for (
    const { label, tools, registerSameNameTool } of [
      {
        label: "an inline custom tool",
        tools: {
          invoke_agent: {
            id: "invoke_agent",
            type: "function",
            description: "Project tool that happens to share the name",
            inputSchema: { type: "object", properties: {} },
            execute: () => ({ ok: true }),
          },
        },
        registerSameNameTool: false,
      },
      { label: "a registry tool granted by tools: true", tools: true, registerSameNameTool: true },
    ]
  ) {
    it(`does not count ${label} that shares the invoke_agent name as a child run`, async () => {
      const spans = installRecordingTracer();
      const sessionManager = new AgentRunSessionManager();
      if (registerSameNameTool) {
        toolRegistryInternal.register("invoke_agent", {
          id: "invoke_agent",
          type: "function",
          description: "Project tool that happens to share the name",
          inputSchema: {} as never,
          execute: () => ({ ok: true }),
        } as unknown as Tool);
      }
      const agent = {
        id: "custom-invoke-agent",
        config: {
          id: "custom-invoke-agent",
          model: "anthropic/claude-opus-4-6",
          system: "test",
          tools,
        },
      } as unknown as Agent;
      const input = {
        agentId: agent.id,
        threadId: crypto.randomUUID(),
        runId: "run_custom_invoke_agent_error",
        messages: [],
        tools: [],
        context: [],
      } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

      try {
        const response = await createRuntimeAgentStreamResponse(input, agent, {
          sessionManager,
          createRuntime: () => ({
            stream: async () =>
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(
                    new TextEncoder().encode(
                      [
                        'data: {"type":"message-start","messageId":"assistant-1"}',
                        'data: {"type":"tool-input-start","toolCallId":"custom-1","toolName":"invoke_agent"}',
                        'data: {"type":"tool-input-available","toolCallId":"custom-1","toolName":"invoke_agent","input":{}}',
                        'data: {"type":"tool-output-error","toolCallId":"custom-1","errorText":"custom tool failed"}',
                        'data: {"type":"text-start","id":"text-1"}',
                        'data: {"type":"text-delta","id":"text-1","delta":"handled"}',
                        'data: {"type":"text-end","id":"text-1"}',
                        "",
                        "",
                      ].join("\n\n"),
                    ),
                  );
                  controller.close();
                },
              }),
          }),
        });
        await response.text();
      } finally {
        toolRegistryInternal.clearAll();
      }

      const runSpan = spans.find((span) => span.name === "agent.run");
      assertEquals(runSpan?.attributes["agent.run.final_status"], "completed");
      assertEquals(runSpan?.attributes["agent.run.tool_error_count"], 1);
      assertEquals(runSpan?.attributes["agent.run.child_run_error_count"], 0);
    });
  }

  it("records usage accumulated before a terminal runtime error on the agent.run span", async () => {
    const spans = installRecordingTracer();
    const sessionManager = new AgentRunSessionManager();
    const agent = {
      id: "failing-usage-agent",
      config: {
        id: "failing-usage-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
      },
    } as unknown as Agent;
    const input = {
      agentId: agent.id,
      threadId: crypto.randomUUID(),
      runId: "run_terminal_error_usage",
      messages: [],
      tools: [],
      context: [],
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    const response = await createRuntimeAgentStreamResponse(input, agent, {
      sessionManager,
      createRuntime: () => ({
        stream: async (_messages, _context, callbacks) => {
          callbacks?.onUsage?.({
            promptTokens: 120,
            completionTokens: 40,
            totalTokens: 160,
            costCredits: 34.8974,
            costSource: "gateway",
            usageCaptureStatus: "complete",
          });
          return new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  'data: {"type":"error","error":"Provider replay turn failed before its boundary"}\n\n',
                ),
              );
              controller.close();
            },
          });
        },
      }),
    });
    const body = await response.text();

    assertStringIncludes(body, "event: RunError");
    const runSpan = spans.find((span) => span.name === "agent.run");
    assertEquals(runSpan?.attributes["agent.run.final_status"], "failed");
    assertEquals(runSpan?.attributes["agent.usage.cost_credits"], 34.8974);
    assertEquals(runSpan?.attributes["gen_ai.usage.total_tokens"], 160);
    // The run-level "this total is a floor" fact rides its own attribute...
    assertEquals(runSpan?.attributes["agent.run.usage_is_floor"], true);
    // ...and does not overwrite the provider's own capture verdict, which has
    // consumers that read it as "did the provider report this call's usage".
    assertEquals(runSpan?.attributes["agent.usage.capture_status"], "complete");
  });

  it("records usage accumulated before cancellation on the agent.run span", async () => {
    const spans = installRecordingTracer();
    const sessionManager = new AgentRunSessionManager();
    const agent = {
      id: "cancelled-usage-agent",
      config: {
        id: "cancelled-usage-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
      },
    } as unknown as Agent;
    const input = {
      agentId: agent.id,
      threadId: crypto.randomUUID(),
      runId: "run_cancelled_usage",
      messages: [],
      tools: [],
      context: [],
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    const response = await createRuntimeAgentStreamResponse(input, agent, {
      sessionManager,
      createRuntime: () => ({
        stream: async (_messages, _context, callbacks) => {
          callbacks?.onUsage?.({
            promptTokens: 50,
            completionTokens: 10,
            totalTokens: 60,
            costCredits: 8.5,
          });
          sessionManager.cancelRun(input.runId);
          return new ReadableStream<Uint8Array>();
        },
      }),
    });
    await response.text();

    const runSpan = spans.find((span) => span.name === "agent.run");
    assertEquals(runSpan?.attributes["agent.run.final_status"], "cancelled");
    assertEquals(runSpan?.status, undefined);
    assertEquals(runSpan?.attributes["agent.usage.cost_credits"], 8.5);
    assertEquals(runSpan?.attributes["gen_ai.usage.total_tokens"], 60);
    assertEquals(runSpan?.attributes["agent.run.usage_is_floor"], true);
    // The runtime reported no capture status here, so none is invented.
    assertEquals(runSpan?.attributes["agent.usage.capture_status"], undefined);
  });

  // The floor marker qualifies a total; with no total to qualify it must stay absent,
  // or a run cancelled before its first model call looks like one whose spend was
  // merely under-captured.
  it("omits the usage floor marker when a cancelled run never reached a model", async () => {
    const spans = installRecordingTracer();
    const sessionManager = new AgentRunSessionManager();
    const agent = {
      id: "cancelled-no-usage-agent",
      config: {
        id: "cancelled-no-usage-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
      },
    } as unknown as Agent;
    const input = {
      agentId: agent.id,
      threadId: crypto.randomUUID(),
      runId: "run_cancelled_no_usage",
      messages: [],
      tools: [],
      context: [],
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    const response = await createRuntimeAgentStreamResponse(input, agent, {
      sessionManager,
      createRuntime: () => ({
        stream: (_messages: unknown, _context: unknown) => {
          sessionManager.cancelRun(input.runId);
          return Promise.resolve(new ReadableStream<Uint8Array>());
        },
      }),
    });
    await response.text();

    const runSpan = spans.find((span) => span.name === "agent.run");
    assertEquals(runSpan?.attributes["agent.run.final_status"], "cancelled");
    assertEquals(runSpan?.attributes["agent.run.usage_is_floor"], undefined);
    assertEquals(runSpan?.attributes["agent.usage.cost_credits"], undefined);
    assertEquals(runSpan?.attributes["gen_ai.usage.total_tokens"], undefined);
  });

  // Fail-first regression for the floor marker's gate. `agent.run.usage_is_floor` says
  // where the figure came from, not how the run ended, and those are different
  // questions. A provider can return an empty assistant turn: `onFinish` delivers the
  // exact total, then `finalizeAgUiEventsUnstamped` (src/agent/ag-ui/encoder.ts)
  // raises EMPTY_ASSISTANT_OUTPUT and sets `sawTerminalError`, so the run is stamped
  // failed. Gating the marker on that flag -- as this branch first did -- published an
  // exact total as a lower bound, poisoning the very signal #1500's reconciliation is
  // meant to trust.
  it("does not mark a complete total as a floor on a run that failed after finishing", async () => {
    const spans = installRecordingTracer();
    const sessionManager = new AgentRunSessionManager();
    const agent = {
      id: "empty-output-agent",
      config: {
        id: "empty-output-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
      },
    } as unknown as Agent;
    const input = {
      agentId: agent.id,
      threadId: crypto.randomUUID(),
      runId: "run_empty_output_usage",
      messages: [],
      tools: [],
      context: [],
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    const response = await createRuntimeAgentStreamResponse(input, agent, {
      sessionManager,
      createRuntime: () => ({
        stream: async (_messages, _context, callbacks) => {
          // Both sources are populated, so the assertion below shows which one the
          // span reported rather than which one happened to be the only one set.
          callbacks?.onUsage?.({
            promptTokens: 120,
            completionTokens: 40,
            totalTokens: 160,
            costCredits: 34.8974,
          });
          callbacks?.onFinish?.({
            text: "",
            messages: [],
            toolCalls: [],
            status: "completed",
            usage: {
              promptTokens: 120,
              completionTokens: 40,
              totalTokens: 160,
              costCredits: 34.8974,
              costSource: "gateway",
              usageCaptureStatus: "complete",
            },
          });
          return new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  'data: {"type":"message-start","messageId":"assistant-1"}\n\n',
                ),
              );
              controller.close();
            },
          });
        },
      }),
    });
    const body = await response.text();

    // The run genuinely ends as a terminal error: the empty-output guard fired.
    assertStringIncludes(body, "EMPTY_ASSISTANT_OUTPUT");
    const runSpan = spans.find((span) => span.name === "agent.run");
    assertEquals(runSpan?.attributes["agent.run.final_status"], "failed");
    assertEquals(runSpan?.attributes["agent.run.saw_terminal_error"], true);
    // ...and the total on it is the one onFinish delivered, so it is exact, not a floor.
    assertEquals(runSpan?.attributes["agent.usage.cost_credits"], 34.8974);
    assertEquals(runSpan?.attributes["gen_ai.usage.total_tokens"], 160);
    assertEquals(runSpan?.attributes["agent.run.usage_is_floor"], undefined);
  });

  // Guard, not a fail-first regression: this assertion already holds on the unfixed
  // code. It exists so a later "just default the usage attributes to zero" change
  // cannot land -- a run that never reached a model must leave the spend attributes
  // absent, because 0.00 credits and "no model call at all" are different facts.
  it("leaves agent.run usage attributes absent, not zero, when no model call happened", async () => {
    const spans = installRecordingTracer();
    const sessionManager = new AgentRunSessionManager();
    const agent = {
      id: "no-usage-agent",
      config: {
        id: "no-usage-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
      },
    } as unknown as Agent;
    const input = {
      agentId: agent.id,
      threadId: crypto.randomUUID(),
      runId: "run_no_usage",
      messages: [],
      tools: [],
      context: [],
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    const response = await createRuntimeAgentStreamResponse(input, agent, {
      sessionManager,
      createRuntime: () => ({
        stream: () =>
          Promise.resolve(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  new TextEncoder().encode(
                    [
                      'data: {"type":"message-start","messageId":"assistant-1"}',
                      'data: {"type":"text-start","id":"text-1"}',
                      'data: {"type":"text-delta","id":"text-1","delta":"done"}',
                      'data: {"type":"text-end","id":"text-1"}',
                      "",
                      "",
                    ].join("\n\n"),
                  ),
                );
                controller.close();
              },
            }),
          ),
      }),
    });
    await response.text();

    const runSpan = spans.find((span) => span.name === "agent.run");
    assertEquals(runSpan?.attributes["agent.run.final_status"], "completed");
    assertEquals(runSpan?.attributes["agent.usage.cost_credits"], undefined);
    assertEquals(runSpan?.attributes["gen_ai.usage.total_tokens"], undefined);
  });

  it("emits comment heartbeats while the runtime stream is idle", async () => {
    using time = new FakeTime();
    const sessionManager = new AgentRunSessionManager();
    const agent = {
      id: "idle-agent",
      config: {
        id: "idle-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
      },
    } as unknown as Agent;

    const input = {
      agentId: "idle-agent",
      threadId: crypto.randomUUID(),
      runId: "run_1",
      messages: [],
      tools: [],
      context: [],
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];
    const runtimeControllers: ReadableStreamDefaultController<Uint8Array>[] = [];

    const response = await createRuntimeAgentStreamResponse(
      input,
      agent,
      {
        sessionManager,
        createRuntime: () => ({
          stream: async () =>
            new ReadableStream<Uint8Array>({
              start(controller) {
                runtimeControllers.push(controller);
                // Keep the stream idle so the control-plane response must stay alive.
              },
            }),
        }),
      },
    );

    const reader = response.body?.getReader();
    if (!reader) {
      throw new Error("Expected a runtime response body");
    }

    const decoder = new TextDecoder();
    const started = await reader.read();
    assertStringIncludes(decoder.decode(started.value), "event: RunStarted");

    const heartbeat = reader.read();
    time.tick(25_000);
    const heartbeatChunk = await heartbeat;
    assertEquals(
      decoder.decode(heartbeatChunk.value),
      ": internal-agent-runtime-heartbeat\n\n",
    );

    runtimeControllers[0]?.close();
    await reader.cancel();
  });

  it("cancels and releases a runtime reader when the run is already aborted", async () => {
    const sessionManager = new AgentRunSessionManager();
    const agent = {
      id: "pre-aborted-agent",
      config: {
        id: "pre-aborted-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
      },
    } as unknown as Agent;
    const input = {
      agentId: agent.id,
      threadId: crypto.randomUUID(),
      runId: "run_pre_aborted",
      messages: [],
      tools: [],
      context: [],
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];
    let runtimeCancelCalls = 0;
    let runtimeStream: ReadableStream<Uint8Array> | undefined;

    const response = await createRuntimeAgentStreamResponse(input, agent, {
      sessionManager,
      createRuntime: () => ({
        stream: async () => {
          sessionManager.cancelRun(input.runId);
          runtimeStream = new ReadableStream<Uint8Array>({
            cancel() {
              runtimeCancelCalls++;
            },
          });
          return runtimeStream;
        },
      }),
    });
    await response.text();

    assertEquals(runtimeCancelCalls, 1);
    assertEquals(runtimeStream?.locked, false);
    assertEquals(sessionManager.getRunStatus(input.runId), null);
  });

  it("logs an expected runtime cancellation as lifecycle info", async () => {
    const logs = captureConsoleJsonLogs();
    try {
      await withJsonDebugLogFormat(async () => {
        const sessionManager = new AgentRunSessionManager();
        const agent = {
          id: "cancelled-agent",
          config: {
            id: "cancelled-agent",
            model: "anthropic/claude-opus-4-6",
            system: "test",
          },
        } as unknown as Agent;
        const input = {
          agentId: agent.id,
          threadId: crypto.randomUUID(),
          runId: "run_cancelled",
          messages: [],
          tools: [],
          context: [],
        } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

        const response = await createRuntimeAgentStreamResponse(input, agent, {
          sessionManager,
          createRuntime: () => ({
            stream: async () => {
              sessionManager.cancelRun(input.runId);
              return new ReadableStream<Uint8Array>();
            },
          }),
        });
        await response.text();
      });
    } finally {
      logs.restore();
    }

    const entries = logs.getEntries();
    const cancellationEntry = entries.find((entry) =>
      entry.message === "Internal agent runtime session cancelled"
    );
    assertEquals(cancellationEntry?.level, "info");
    assertEquals(cancellationEntry?.context?.status, "cancelled");
    assertEquals(cancellationEntry?.context?.error, undefined);
    assertEquals(
      entries.find((entry) => entry.message === "Internal agent runtime stream aborted")?.level,
      "debug",
    );
    assertEquals(
      entries.some((entry) =>
        entry.level === "warn" && entry.message === "Internal agent runtime stream cancelled"
      ),
      false,
    );
  });

  it("cancels and releases a runtime reader after a non-EOF mapping failure", async () => {
    const sessionManager = new AgentRunSessionManager();
    const agent = {
      id: "mapping-failure-agent",
      config: {
        id: "mapping-failure-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
      },
    } as unknown as Agent;
    const input = {
      agentId: agent.id,
      threadId: crypto.randomUUID(),
      runId: "run_mapping_failure",
      messages: [],
      tools: [],
      context: [],
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];
    let runtimeCancelCalls = 0;
    let runtimeStream: ReadableStream<Uint8Array> | undefined;

    const response = await createRuntimeAgentStreamResponse(input, agent, {
      sessionManager,
      createRuntime: () => ({
        stream: async () => {
          runtimeStream = new ReadableStream<Uint8Array>({
            pull(controller) {
              sessionManager.failRun(input.runId);
              controller.enqueue(
                new TextEncoder().encode(
                  'data: {"type":"tool-input-start","toolCallId":"tool-1","toolName":"bash"}\n\n',
                ),
              );
            },
            cancel() {
              runtimeCancelCalls++;
            },
          });
          return runtimeStream;
        },
      }),
    });
    const body = await response.text();

    assertStringIncludes(body, "event: RunError");
    assertEquals(runtimeCancelCalls, 1);
    assertEquals(runtimeStream?.locked, false);
    assertEquals(sessionManager.getRunStatus(input.runId), null);
  });

  it("pre-registers the tool-result wait when a tool call starts streaming", async () => {
    const sessionManager = new AgentRunSessionManager();
    const agent = {
      id: "tool-wait-agent",
      config: {
        id: "tool-wait-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
      },
    } as unknown as Agent;
    const input = {
      agentId: agent.id,
      threadId: crypto.randomUUID(),
      runId: "run_tool_wait",
      messages: [],
      tools: [],
      context: [],
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    let runtimeController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const response = await createRuntimeAgentStreamResponse(input, agent, {
      sessionManager,
      createRuntime: () => ({
        stream: async () =>
          new ReadableStream<Uint8Array>({
            start(controller) {
              runtimeController = controller;
              controller.enqueue(
                new TextEncoder().encode(
                  'data: {"type":"tool-input-start","toolCallId":"tool-1","toolName":"bash"}\n\n',
                ),
              );
            },
          }),
      }),
    });

    const reader = response.body?.getReader();
    if (!reader) {
      throw new Error("Expected a runtime response body");
    }

    const decoder = new TextDecoder();
    let streamed = "";
    while (!streamed.includes("event: ToolCallStart")) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      streamed += decoder.decode(chunk.value, { stream: true });
    }
    assertStringIncludes(streamed, "event: ToolCallStart");

    // A Studio client can POST its result before the runtime invokes the tool,
    // so the wait has to exist as soon as the frame reaches the client.
    let thrown: unknown;
    try {
      sessionManager.submitToolResult(input.runId, {
        toolCallId: "tool-1",
        result: { ok: true },
      });
    } catch (error) {
      thrown = error;
    }
    assertEquals(
      thrown,
      undefined,
      "the tool-result wait must be pre-registered when ToolCallStart is emitted",
    );

    runtimeController?.close();
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
    }
    reader.releaseLock();
  });

  it("cancels an active runtime stream when the client disconnects before a tool wait", async () => {
    const sessionManager = new AgentRunSessionManager();
    const agent = {
      id: "disconnect-agent",
      config: {
        id: "disconnect-agent",
        model: "anthropic/claude-opus-4-6",
        system: "test",
      },
    } as unknown as Agent;

    const input = {
      agentId: "disconnect-agent",
      threadId: crypto.randomUUID(),
      runId: "run_disconnect",
      messages: [],
      tools: [],
      context: [],
    } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

    let runtimeCancelCalls = 0;
    const response = await createRuntimeAgentStreamResponse(
      input,
      agent,
      {
        sessionManager,
        createRuntime: () => ({
          stream: async () =>
            new ReadableStream<Uint8Array>({
              cancel() {
                runtimeCancelCalls++;
              },
            }),
        }),
      },
    );

    const reader = response.body?.getReader();
    if (!reader) {
      throw new Error("Expected a runtime response body");
    }

    const decoder = new TextDecoder();
    const started = await reader.read();
    assertStringIncludes(decoder.decode(started.value), "event: RunStarted");

    await reader.cancel();
    for (let attempt = 0; attempt < 20 && runtimeCancelCalls === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    assertEquals(runtimeCancelCalls, 1);
    assertEquals(sessionManager.getRunStatus(input.runId), null);
  });

  it("releases cancelled ordinary stream capacity after its producer settles", async () => {
    const sessionManager = new AgentRunSessionManager({ maxConcurrentSessions: 1 });
    const agent = createAgent({
      id: "cancelled-capacity-agent",
      model: "anthropic/claude-opus-4-6",
      system: "test",
    });
    const input = {
      agentId: agent.id,
      threadId: crypto.randomUUID(),
      runId: "cancelled-capacity-run",
      messages: [],
      tools: [],
      context: [],
    };
    const completion = Promise.withResolvers<void>();
    const response = await createRuntimeAgentStreamResponse(input, agent, {
      sessionManager,
      createRuntime: () => ({
        stream: async (_messages, _context, callbacks) => {
          callbacks?.onStreamCompletion?.(completion.promise);
          return new ReadableStream<Uint8Array>();
        },
      }),
    });
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Expected runtime response body");
    await reader.read();
    await reader.cancel();
    await assertRejects(async () => {
      sessionManager.startRun({ runId: "before-producer-settlement", threadId: input.threadId });
    });
    completion.resolve();
    await completion.promise;
    await new Promise((resolve) => setTimeout(resolve, 0));
    const next = sessionManager.startRun({
      runId: "after-producer-settlement",
      threadId: input.threadId,
    });
    sessionManager.completeRun("after-producer-settlement", next);
  });

  it("releases cancelled override capacity only after its underlying cancellation settles", async () => {
    const sessionManager = new AgentRunSessionManager({ maxConcurrentSessions: 1 });
    const agent = createAgent({
      id: "cancelled-capacity-agent",
      model: "anthropic/claude-opus-4-6",
      system: "test",
    });
    const input = {
      agentId: agent.id,
      threadId: crypto.randomUUID(),
      runId: "cancelled-capacity-run",
      messages: [],
      tools: [],
      context: [],
    };
    const completion = Promise.withResolvers<void>();
    const cancellationStarted = Promise.withResolvers<void>();
    const response = await createRuntimeAgentStreamResponse(input, agent, {
      sessionManager,
      createRuntime: () => ({
        stream: async () =>
          new ReadableStream<Uint8Array>({
            cancel() {
              cancellationStarted.resolve();
              return completion.promise;
            },
          }),
      }),
    });
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Expected runtime response body");
    await reader.read();
    await reader.cancel();
    await cancellationStarted.promise;
    await assertRejects(async () => {
      sessionManager.startRun({ runId: "before-producer-settlement", threadId: input.threadId });
    });
    completion.resolve();
    await completion.promise;
    await new Promise((resolve) => setTimeout(resolve, 0));
    const next = sessionManager.startRun({
      runId: "after-producer-settlement",
      threadId: input.threadId,
    });
    sessionManager.completeRun("after-producer-settlement", next);
  });

  it("debug logs runtime reader cancellation failures during cleanup", async () => {
    const logs = captureConsoleJsonLogs();
    try {
      await withJsonDebugLogFormat(async () => {
        const sessionManager = new AgentRunSessionManager();
        const agent = {
          id: "abort-agent",
          config: {
            id: "abort-agent",
            model: "anthropic/claude-opus-4-6",
            system: "test",
          },
        } as unknown as Agent;

        const input = {
          agentId: "abort-agent",
          threadId: crypto.randomUUID(),
          runId: "run_abort",
          messages: [],
          tools: [],
          context: [],
        } as Parameters<typeof createRuntimeAgentStreamResponse>[0];

        let cancelCalls = 0;
        const response = await createRuntimeAgentStreamResponse(
          input,
          agent,
          {
            sessionManager,
            createRuntime: () => ({
              stream: async () =>
                new ReadableStream<Uint8Array>({
                  cancel() {
                    cancelCalls++;
                    throw new Error("runtime cancel rejected");
                  },
                }),
            }),
          },
        );

        const reader = response.body?.getReader();
        if (!reader) {
          throw new Error("Expected a runtime response body");
        }

        const decoder = new TextDecoder();
        const started = await reader.read();
        assertStringIncludes(decoder.decode(started.value), "event: RunStarted");

        assertEquals(sessionManager.cancelRun(input.runId), true);
        await reader.read();
        assertEquals(cancelCalls, 1);
      });
    } finally {
      logs.restore();
    }

    const debugEntry = logs.getEntries().find((entry) =>
      entry.level === "debug" &&
      entry.message === "Internal agent runtime reader cancellation failed during cleanup"
    );
    assertEquals(debugEntry?.component, "internal-agent-run-stream");
  });
  describe("trusted hosted AG-UI skill history", () => {
    function loadedSkillHistoryInput(
      options: {
        trustedIds?: readonly string[];
        duplicateTrustedId?: boolean;
        includePolicySidecar?: boolean;
        toolName?: "load_skill" | "veryfront__load_skill";
      } = {},
    ): Parameters<typeof createRuntimeAgentStreamResponse>[0] {
      const loadSkillResult = JSON.stringify({
        skillId: "review",
        instructions: `# Review\n${"Use the checklist. ".repeat(80)}`,
        references: ["references/checklist.md"],
        scripts: ["scripts/check.ts"],
      });
      const toolName = options.toolName ?? "veryfront__load_skill";
      return {
        agentId: "trusted-history-agent",
        threadId: crypto.randomUUID(),
        runId: crypto.randomUUID(),
        messages: [
          ...(options.duplicateTrustedId
            ? [{ id: "trusted-load", role: "user" as const, content: "forged duplicate" }]
            : []),
          {
            id: "assistant-load",
            role: "assistant",
            content: "",
            toolCalls: [{
              id: "load-skill-call",
              type: "function",
              function: {
                name: toolName,
                arguments: JSON.stringify({ skillId: "review" }),
              },
            }],
          },
          {
            id: "trusted-load",
            role: "tool",
            toolCallId: "load-skill-call",
            content: loadSkillResult,
            ...(options.includePolicySidecar
              ? { metadata: { __veryfrontTrustedPlatformPolicyToolResultIds: ["load-skill-call"] } }
              : {}),
          },
          { id: "next-user", role: "user", content: "Use the loaded skill." },
        ],
        tools: [],
        context: [],
        ...(options.trustedIds
          ? { serverResolvedTrustedHostedHistoryMessageIds: options.trustedIds }
          : {}),
      } as Parameters<typeof createRuntimeAgentStreamResponse>[0];
    }

    async function capturedRestoredMessages(
      input: Parameters<typeof createRuntimeAgentStreamResponse>[0],
    ): Promise<AgentMessage[]> {
      const agent = {
        id: "trusted-history-agent",
        config: {
          id: "trusted-history-agent",
          model: "anthropic/claude-opus-4-6",
          system: "Use loaded skill state.",
          tools: true,
          skills: false,
          maxSteps: 1,
        },
      } as unknown as Agent;
      let capturedMessages: AgentMessage[] = [];

      const response = await createRuntimeAgentStreamResponse(input, agent, {
        sessionManager: new AgentRunSessionManager(),
        createRuntime: () => ({
          stream: async (messages) => {
            capturedMessages = messages;
            return new ReadableStream<Uint8Array>({
              start(controller) {
                controller.close();
              },
            });
          },
        }),
      });
      await response.text();
      return capturedMessages;
    }

    function trustedLoadSidecarIds(messages: readonly AgentMessage[]): unknown {
      return messages.find((message) => message.id === "trusted-load")?.metadata
        ?.["__veryfrontTrustedPlatformPolicyToolResultIds"];
    }

    async function firstModelToolNames(
      input: Parameters<typeof createRuntimeAgentStreamResponse>[0],
    ): Promise<string[]> {
      const model = scriptedModel([{ text: "done" }], {
        provider: "anthropic",
        modelId: "anthropic/trusted-history-model",
        only: "stream",
      });
      const agent = createAgent({
        id: "trusted-history-agent",
        model: "anthropic/trusted-history-model",
        system: "Use loaded skill state.",
        tools: true,
        skills: false,
        maxSteps: 1,
        resolveModelTransport: () => ({ model }),
      });

      const response = await createRuntimeAgentStreamResponse(input, agent, {
        sessionManager: new AgentRunSessionManager(),
      });
      await response.text();
      return model.toolNames(0);
    }

    for (const toolName of ["form_input", "load_skill"] as const) {
      it(`restores second-source legacy ${toolName} sidecars through internal replay`, async () => {
        const input = loadedSkillHistoryInput({
          trustedIds: ["first", "trusted-load"],
          includePolicySidecar: true,
          toolName: "load_skill",
        });
        const assistant = input.messages.find((message) => message.role === "assistant");
        const result = input.messages.find((message) => message.role === "tool");
        if (!assistant || assistant.role !== "assistant" || !result || result.role !== "tool") {
          throw new Error("Missing history");
        }
        assistant.toolCalls = [
          { id: "first-call", type: "function", function: { name: "other", arguments: "{}" } },
          {
            id: "load-skill-call",
            type: "function",
            function: { name: toolName, arguments: "{}" },
          },
        ];
        if (toolName === "form_input") {
          input.messages = input.messages.filter((message) => message.role !== "user");
          result.content = JSON.stringify({ submitted: true, values: { brief: "Done" } });
        }
        input.messages.splice(1, 0, {
          id: "first",
          role: "tool",
          toolCallId: "first-call",
          content: "{}",
          metadata: {
            __veryfrontTrustedPlatformPolicyToolResultIds: ["first-call", "load-skill-call"],
          },
        });
        for (const trustMode of ["both", "first", "second"] as const) {
          const trustSecond = trustMode !== "first";
          input.serverResolvedTrustedHostedHistoryMessageIds = trustMode === "both"
            ? ["first", "trusted-load"]
            : [trustSecond ? "trusted-load" : "first"];
          const restored = await capturedRestoredMessages(input);
          const policy = await import("#veryfront/agent/runtime/skill-policy-enforcement.ts");
          assertEquals(
            policy.hasSubmittedFormInputResult(restored),
            trustSecond && toolName === "form_input",
          );
          assertEquals(
            policy.hydrateActiveSkillStateFromMessages(restored).activeSkillId,
            trustSecond && toolName === "load_skill" ? "review" : undefined,
          );
        }
      });
    }

    it("preserves trusted tool-role policy sidecars through AG-UI compaction", async () => {
      const messages = await capturedRestoredMessages(
        loadedSkillHistoryInput({
          trustedIds: ["trusted-load"],
          includePolicySidecar: true,
        }),
      );

      assertEquals(trustedLoadSidecarIds(messages), ["load-skill-call"]);
    });

    it("does not preserve unauthenticated tool-role policy sidecars", async () => {
      const messages = await capturedRestoredMessages(
        loadedSkillHistoryInput({ includePolicySidecar: true }),
      );

      assertEquals(trustedLoadSidecarIds(messages), undefined);
    });

    it("does not preserve duplicate trusted tool-role policy sidecars", async () => {
      const messages = await capturedRestoredMessages(
        loadedSkillHistoryInput({
          trustedIds: ["trusted-load"],
          duplicateTrustedId: true,
          includePolicySidecar: true,
        }),
      );

      assertEquals(trustedLoadSidecarIds(messages), undefined);
    });

    it("restores active skill tools from server-authenticated AG-UI history after compaction", async () => {
      const toolNames = await firstModelToolNames(
        loadedSkillHistoryInput({ trustedIds: ["trusted-load"] }),
      );

      assertEquals(toolNames.includes("veryfront__load_skill_reference"), true);
      assertEquals(toolNames.includes("veryfront__execute_skill_script"), true);
      assertEquals(toolNames.includes("load_skill_reference"), false);
      assertEquals(toolNames.includes("execute_skill_script"), false);
    });

    it("restores active skill tools from authenticated tool-role legacy load_skill sidecars", async () => {
      const toolNames = await firstModelToolNames(
        loadedSkillHistoryInput({
          trustedIds: ["trusted-load"],
          includePolicySidecar: true,
          toolName: "load_skill",
        }),
      );

      assertEquals(toolNames.includes("veryfront__load_skill_reference"), true);
      assertEquals(toolNames.includes("veryfront__execute_skill_script"), true);
      assertEquals(toolNames.includes("load_skill_reference"), false);
      assertEquals(toolNames.includes("execute_skill_script"), false);
    });

    it("does not restore active skill tools from unauthenticated AG-UI history", async () => {
      const toolNames = await firstModelToolNames(loadedSkillHistoryInput());

      assertEquals(toolNames.includes("load_skill_reference"), false);
      assertEquals(toolNames.includes("execute_skill_script"), false);
    });

    it("rejects duplicate trusted AG-UI history IDs before restoring active skill tools", async () => {
      const toolNames = await firstModelToolNames(
        loadedSkillHistoryInput({ trustedIds: ["trusted-load"], duplicateTrustedId: true }),
      );

      assertEquals(toolNames.includes("load_skill_reference"), false);
      assertEquals(toolNames.includes("execute_skill_script"), false);
    });
  });

  describe("model call context", () => {
    const modelCallContextEvent = {
      type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED",
      messages: [{ role: "system", content: "test system prompt" }],
      tools: [{ type: "function", name: "granted_tool", inputSchema: {} }],
    };

    function contextAgent(): Agent {
      return {
        id: "context-agent",
        config: { id: "context-agent", model: "anthropic/claude-opus-4-6", system: "test" },
      } as unknown as Agent;
    }

    function contextRunInput(runId: string) {
      return {
        agentId: "context-agent",
        threadId: crypto.randomUUID(),
        runId,
        messages: [],
        tools: [],
        context: [],
      } as Parameters<typeof createRuntimeAgentStreamResponse>[0];
    }

    it("streams a context emitted while the runtime stream is created", async () => {
      let sinkDuringCreate: AgentRunEventSink | undefined;

      const response = await createRuntimeAgentStreamResponse(
        contextRunInput("run_context_setup"),
        contextAgent(),
        {
          sessionManager: new AgentRunSessionManager(),
          createRuntime: () => ({
            stream: async () => {
              // The real runtime dispatches its first model call here, so the
              // sink has to already be scoped by the time stream() runs.
              sinkDuringCreate = getActiveRunEventSinks().mandatory;
              await sinkDuringCreate?.(modelCallContextEvent as never);
              return new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.close();
                },
              });
            },
          }),
        },
      );

      const frames = parseSseFrames(await response.text());
      assertEquals(Boolean(sinkDuringCreate), true);
      const contextFrame = frames.find((frame) =>
        frame.event === MODEL_CALL_CONTEXT_SSE_EVENT_NAME
      );
      const contextEvent = contextFrame?.data as Record<string, unknown> | undefined;
      assertEquals(contextEvent?.type, modelCallContextEvent.type);
      assertEquals(contextEvent?.messages, modelCallContextEvent.messages);
      assertEquals(contextEvent?.tools, modelCallContextEvent.tools);
      assertEquals(
        typeof contextEvent?.elapsedMs === "number" &&
          Number.isFinite(contextEvent.elapsedMs) && contextEvent.elapsedMs >= 0,
        true,
      );
      assertEquals(
        typeof contextEvent?.emittedAt === "number" &&
          Number.isInteger(contextEvent.emittedAt) && contextEvent.emittedAt > 0,
        true,
      );
    });

    it("streams skipped MCP diagnostics under the runtime event name", async () => {
      const response = await createRuntimeAgentStreamResponse(
        contextRunInput("run_mcp_skip"),
        contextAgent(),
        {
          sessionManager: new AgentRunSessionManager(),
          createRuntime: () => ({
            stream: async () => {
              await getActiveRunEventSinks().mandatory?.({
                type: "RUNTIME_EVENT_RECORDED",
                runtime: "veryfront",
                kind: "inline_mcp_server_skipped",
                value: { serverName: "docs", reason: "registered_servers_only" },
              });
              return new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.close();
                },
              });
            },
          }),
        },
      );
      const frames = parseSseFrames(await response.text());
      const diagnostics = frames.filter((frame) =>
        (frame.data as Record<string, unknown>).type === "RUNTIME_EVENT_RECORDED"
      );
      assertEquals(diagnostics.length, 1);
      assertExists(diagnostics[0]);
      assertEquals(diagnostics[0].event, "RuntimeEventRecorded");
    });

    it("keeps the context ahead of the step it describes", async () => {
      const response = await createRuntimeAgentStreamResponse(
        contextRunInput("run_context_order"),
        contextAgent(),
        {
          sessionManager: new AgentRunSessionManager(),
          createRuntime: () => ({
            stream: async () => {
              await getActiveRunEventSinks().mandatory?.(modelCallContextEvent as never);
              return new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.close();
                },
              });
            },
          }),
        },
      );

      const names = parseSseFrames(await response.text()).map((frame) => frame.event);
      assertEquals(names[0], "RunStarted");
      assertEquals(names[1], MODEL_CALL_CONTEXT_SSE_EVENT_NAME);
    });

    it("streams a context emitted for a later step while the client reads", async () => {
      let sinkDuringConsume: AgentRunEventSink | undefined;

      const response = await createRuntimeAgentStreamResponse(
        contextRunInput("run_context_step_two"),
        contextAgent(),
        {
          sessionManager: new AgentRunSessionManager(),
          createRuntime: () => ({
            stream: async () =>
              new ReadableStream<Uint8Array>({
                // Multi-step runs dispatch later model calls as the stream is
                // pulled, long after stream() returned.
                async pull(controller) {
                  sinkDuringConsume = getActiveRunEventSinks().mandatory;
                  await sinkDuringConsume?.(modelCallContextEvent as never);
                  controller.close();
                },
              }),
          }),
        },
      );

      const frames = parseSseFrames(await response.text());
      assertEquals(Boolean(sinkDuringConsume), true);
      assertEquals(
        frames.filter((frame) => frame.event === MODEL_CALL_CONTEXT_SSE_EVENT_NAME).length,
        1,
      );
    });
  });
});
