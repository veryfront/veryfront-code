/**
 * Server side of agents whose project code runs in the project worker.
 *
 * Discovery receives stand-ins instead of the project's own objects. A
 * stand-in is an ordinary agent, tool, resource or prompt built from the
 * worker's description. The server runs the agent loop, approvals and
 * persistence. Tool calls, resource reads, prompt functions, agent hooks,
 * agent middleware and output schemas run in the worker.
 *
 * A description is project data. It is parsed, and only settings listed here
 * take effect. An agent or tool that needs anything else is still listed, but
 * a run of it is refused with the settings it needs.
 *
 * @module agent/hosted/worker-agent-stand-ins
 */

import { readSignal } from "#veryfront/utils/legacy-signal.ts";
import type { RuntimeAgentConfig } from "#veryfront/agent/runtime-agent-config.ts";
import { INVALID_ARGUMENT, NOT_SUPPORTED, PERMISSION_DENIED } from "#veryfront/errors";
import { agent as createAgent } from "#veryfront/agent/factory.ts";
import { isNativeRunEventName } from "#veryfront/agent/ag-ui/native-run-events.ts";
import { agUiSseEventTypes } from "#veryfront/agent/ag-ui/sse-parser.ts";
import { getAgent } from "#veryfront/agent/composition/index.ts";
import { getAgentRequestCalls, registerAgentRequestCalls } from "#veryfront/agent/request-calls.ts";
import { resolveVisibleRegistryTool } from "#veryfront/agent/runtime/tool-helpers.ts";
import { getEdgeConfigSchema, getMemoryConfigSchema } from "#veryfront/agent/schemas/index.ts";
import type { Agent, AgentConfig, AgentSystem } from "#veryfront/agent/types.ts";
import type { Prompt } from "#veryfront/prompt";
import { prompt as createPrompt } from "#veryfront/prompt/factory.ts";
import { resource as createResource } from "#veryfront/resource/factory.ts";
import type { Resource } from "#veryfront/resource";
import { defineSchema, type JsonValue } from "#veryfront/schemas/index.ts";
import { snapshotBoundedJsonValue } from "#veryfront/schemas/json-value.ts";
import { nameEnclosingToolCall } from "#veryfront/integrations/integration-transport.ts";
import { AsyncLocalStorage } from "#veryfront/platform/compat/async-context.ts";
import type { HostWaitClock } from "#veryfront/security/sandbox/host-wait-guard.ts";
import type { NameToolCall, WorkerHostServices } from "#veryfront/security/sandbox/worker-types.ts";
import { markWorkerAgentRefusal, setAgentStartCheck } from "./worker-agent-refusal.ts";
import { confirmToolStart } from "#veryfront/tool/approval-start-gate.ts";
import { isToolVisibleTo } from "#veryfront/tool/executor.ts";
import { dynamicTool, type DynamicToolConfig } from "#veryfront/tool/factory.ts";
import { toolRegistry } from "#veryfront/tool/registry.ts";
import type { Tool, ToolExecutionContext, ToolExecutionDataEvent } from "#veryfront/tool/types.ts";
import { captureExecutorProjectCallContext } from "./executor-project-context.ts";
import { createWorkerToolApproval } from "./worker-agent-approval.ts";
import { createAgentHostService } from "./worker-agent-host-service.ts";
import {
  createWorkerMcpServers,
  type DescribedServers,
  getWorkerAgentMcpServersSchema,
} from "./worker-agent-mcp-servers.ts";
import { createWorkerAgentSandbox, getWorkerAgentSandboxSchema } from "./worker-agent-sandbox.ts";
import { createToolIntegrations } from "./worker-agent-integrations.ts";
import {
  createWorkerAgentHooks,
  type HookOptions,
  readWorkerHookState,
} from "./worker-agent-hooks.ts";
import { createWorkerAgentMiddleware } from "./worker-agent-middleware.ts";
import { createWorkerOutputSchema } from "./worker-agent-output.ts";
import { createProjectApiServices } from "./worker-agent-project-services.ts";
import {
  AGENT_TOOL_DATA_EVENT_SERVICE,
  AGENT_TOOL_PLATFORM_CALL_SERVICE,
  getWorkerAgentModuleDescriptionSchema,
  getWorkerPlatformCallSchema,
  getWorkerPromptRenderResultSchema,
  getWorkerResourceReadResultSchema,
  getWorkerSystemPromptResultSchema,
  getWorkerSystemPromptSchema,
  type WorkerAgentModuleDescription,
  type WorkerAgentToolContext,
  type WorkerAgentToolDescription,
  type WorkerAgentWorkInput,
} from "./worker-agent-work-protocol.ts";

/** Runs one request against the project module that discovery is loading. */
export type RunWorkerAgentWork = (
  work: WorkerAgentWorkInput,
  options?: {
    signal?: AbortSignal;
    hostServices?: WorkerHostServices;
    nameToolCall?: NameToolCall;
    offline?: boolean;
    /** The time for the work, with the wait for a worker. The runner has a default. */
    timeoutMs?: number;
    /** Tells when the work has nothing to do until the host answers. */
    hostWait?: HostWaitClock;
  },
) => Promise<unknown>;

type ModuleItem = WorkerAgentModuleDescription["items"][number];
type AgentDescription = Extract<ModuleItem, { kind: "agent" }>;
type PromptDescription = Extract<ModuleItem, { kind: "prompt" }>["prompt"];
type ResourceDescription = Extract<ModuleItem, { kind: "resource" }>["resource"];

/** Settings a stand-in needs and does not have. Copies of an agent or tool keep it. */
const UNSUPPORTED = Symbol("veryfront.project-worker.unsupported");

/** Checks the input of a tool in the project's process. Copies of the tool keep it. */
const CHECK_INPUT = Symbol("veryfront.project-worker.check-input");

/** Only the host marks direct tests and eval examples. The marker stays out of worker JSON. */
const TOOL_TEST = Symbol("veryfront.project-worker.tool-test");
export const toolTestContext = Object.freeze({ [TOOL_TEST]: true });

/** Agent settings that act the same when the server applies them for the project. */
const SUPPORTED_AGENT_SETTINGS: ReadonlySet<string> = new Set(
  [
    "id",
    "actsForPeople",
    "name",
    "avatarUrl",
    "avatar_url",
    "description",
    "visibility",
    "listed",
    "model",
    "allowedModels",
    "system",
    "tools",
    "toolLoading",
    "eagerTools",
    "bootstrapTools",
    "optionalEagerTools",
    "optionalBootstrapTools",
    "toolResultContext",
    "toolApproval",
    "knowledge",
    "knowledgeSearchFirst",
    "delegates",
    "providerTools",
    "maxSteps",
    "maxStepOutputTokens",
    // Read by the workflow steps that run the agent, which ask the server for one of them.
    "answers",
    "temperature",
    "parallelToolCalls",
    "thinking",
    "streaming",
    "multimodal",
    "security",
    "skills",
    "eagerSkills",
    "bootstrapSkill",
    // Only shown in listings.
    "suggestions",
    "version",
  ] satisfies (keyof RuntimeAgentConfig | "version")[],
);

const getProjectContextSchema = defineSchema((v) =>
  v.object({ projectId: v.string(), branchId: v.string().nullable().optional() })
);
const getEnvironmentContextSchema = defineSchema((v) => v.string());

/** Supported settings that take effect only in the form given here. Any other form is refused. */
const CHECKED_AGENT_SETTINGS = {
  memory: getMemoryConfigSchema,
  edge: getEdgeConfigSchema,
  projectContext: getProjectContextSchema,
  environmentContext: getEnvironmentContextSchema,
  // An empty list turns the default servers off, so it differs from no list.
  mcpServers: getWorkerAgentMcpServersSchema,
  sandbox: getWorkerAgentSandboxSchema,
} satisfies { [Key in keyof AgentConfig]?: unknown };

function isCheckedSetting(key: string): key is keyof typeof CHECKED_AGENT_SETTINGS {
  return Object.hasOwn(CHECKED_AGENT_SETTINGS, key);
}

function readUnsupported(value: Agent | Tool): readonly string[] {
  return (value as { [UNSUPPORTED]?: readonly string[] })[UNSUPPORTED] ?? [];
}

function toToolContext(context: ToolExecutionContext | undefined): WorkerAgentToolContext {
  if (!context) return {};
  const skill = captureExecutorProjectCallContext(context);
  const state = readWorkerHookState(context);
  // Named one by one: the context also holds the run's credentials.
  return {
    agentId: context.agentId,
    runId: context.runId,
    toolCallId: context.toolCallId,
    projectId: context.projectId,
    projectSlug: context.projectSlug,
    userId: context.userId,
    productionMode: context.productionMode,
    releaseId: context.releaseId,
    branch: context.branch,
    environmentName: context.environmentName,
    progressToken: context.progressToken,
    ...(skill ? { skill } : {}),
    ...(state ? { state } : {}),
  };
}

// Reserve both SSE wire names (RunStarted) and stored types (RUN_STARTED).
const serverEvents = new Set<string>(
  Object.entries(agUiSseEventTypes).flatMap(([key, type]) => [
    key.charAt(0).toUpperCase() + key.slice(1),
    type,
  ]),
);

function isProjectEventName(name: unknown): name is string {
  return typeof name === "string" && name.length > 0 && !name.startsWith("veryfront.") &&
    !isNativeRunEventName(name) && !serverEvents.has(name);
}

function isProjectToolEvent(event: unknown): event is ToolExecutionDataEvent {
  if (!event || typeof event !== "object" || !("type" in event)) return false;
  // Host services dispatch on type, while the stream bridge routes named data
  // by name and reads model metadata from unnamed data.
  return isProjectEventName(event.type) &&
    ("name" in event ? isProjectEventName(event.name) : !("model" in event));
}

function createToolHostServices(
  context: ToolExecutionContext | undefined,
  offline: boolean,
): WorkerHostServices {
  // The runtime grants this function to one call of one tool. It checks the
  // tool's declaration, the run's grant and the approval rules on every use.
  const executePlatformTool = offline ? undefined : context?.executePlatformTool;
  return {
    ...(offline ? {} : createProjectApiServices(context)),
    [AGENT_TOOL_PLATFORM_CALL_SERVICE]: createAgentHostService(async (input) => {
      const call = getWorkerPlatformCallSchema().safeParse(input);
      if (!call.success) throw INVALID_ARGUMENT.create({ detail: "Invalid platform call" });
      if (!executePlatformTool) {
        throw PERMISSION_DENIED.create({
          detail: `Platform operation "${call.data.name}" is not admitted for this tool call`,
        });
      }
      return await executePlatformTool(call.data.name, call.data.input);
    }),
    [AGENT_TOOL_DATA_EVENT_SERVICE]: async (payload) => {
      const event: unknown = typeof payload === "string" ? JSON.parse(payload) : undefined;
      if (!isProjectToolEvent(event)) {
        throw INVALID_ARGUMENT.create({ detail: "Invalid tool data event" });
      }
      await context?.publishDataEvent?.(event);
      return null;
    },
  };
}

const isToolTest = (context: ToolExecutionContext | undefined): boolean =>
  context !== undefined && Object.hasOwn(context, TOOL_TEST);

function createToolStandIn(
  description: WorkerAgentToolDescription,
  source: { exportName: string; inlineName?: string },
  run: RunWorkerAgentWork,
): Tool {
  const { delegatedIntegrationTools, unsupported } = description;
  // A tool that cannot run asks nobody.
  const decidesApproval = description.decidesApproval === true &&
    description.approval === undefined && unsupported.length === 0;
  const standIn: Tool = Object.assign(
    dynamicTool({
      ...(description.id === undefined ? {} : { id: description.id }),
      description: description.description,
      inputSchema: undefined,
      inputSchemaJson: description.parameters,
      outputSchemaJson: description.outputSchema,
      discovery: description.discovery,
      display: description.display,
      mcp: description.mcp,
      sensitiveArguments: description.sensitiveArguments,
      delegatedPlatformTools: description.delegatedPlatformTools,
      actsForPerson: description.actsForPerson,
      approval: decidesApproval
        ? createWorkerToolApproval(source, run, isToolTest)
        : description.approval,
      execute: async (input: unknown, context?: ToolExecutionContext) => {
        const refusal = describeWorkerToolRefusal(standIn);
        if (refusal) throw NOT_SUPPORTED.create({ detail: refusal });
        // `dynamicTool` asked for the approval before it called this function, and confirmed the
        // start of a call that an approval function had approved.
        const approved = description.approval !== undefined;
        await confirmToolStart(description.id ?? source.exportName, approved, context);
        const offline = isToolTest(context);
        const inToolCall = AsyncLocalStorage.snapshot();
        const integrations = createToolIntegrations(context, {
          toolId: description.id ?? source.exportName,
          declared: delegatedIntegrationTools ?? [],
          offline,
        });
        const output = await run({
          op: "call-tool",
          ...source,
          input: input as never,
          approved,
          ...(decidesApproval ? { decided: true } : {}),
          context: toToolContext(context),
        }, {
          signal: readSignal(context),
          offline,
          hostServices: {
            ...createToolHostServices(context, offline),
            ...integrations.services,
          },
          nameToolCall: (target) => inToolCall(() => nameEnclosingToolCall(target)),
        }).catch(async (error: unknown) => {
          throw await integrations.describeFailure(error);
        });
        return (output as { result?: unknown }).result;
      },
    } as DynamicToolConfig),
    {
      ...(description.env ? { env: description.env } : {}),
      [UNSUPPORTED]: unsupported,
      [CHECK_INPUT]: async (input: unknown, signal?: AbortSignal): Promise<boolean> => {
        // A call checks it, once, including any transforms.
        if (description.parsesInput) return true;
        const output = await run(
          { op: "check-tool-input", ...source, input: input as never },
          { signal, offline: true },
        );
        return (output as { valid?: unknown }).valid === true;
      },
    },
  );
  if (delegatedIntegrationTools) {
    Object.defineProperty(standIn, "delegatedIntegrationTools", {
      value: Object.freeze([...delegatedIntegrationTools]),
      enumerable: true,
    });
  }
  return standIn;
}

type WorkerToolInputCheck = (input: unknown, signal?: AbortSignal) => Promise<boolean>;

/**
 * How to check an input against the schema of a tool that a project worker
 * runs. The schema is the project's, so the server does not evaluate it.
 */
export function getWorkerToolInputCheck(tool: Tool): WorkerToolInputCheck | undefined {
  return (tool as { [CHECK_INPUT]?: WorkerToolInputCheck })[CHECK_INPUT];
}

/** Why the project worker cannot run this tool, if it cannot. */
export function describeWorkerToolRefusal(tool: Tool): string | undefined {
  const unsupported = readUnsupported(tool);
  return unsupported.length > 0 ? `This tool ${cannotRun(unsupported)}` : undefined;
}

const getResourceStandInParamsSchema = defineSchema((v) => v.unknown());

const READ_RESOURCE = Symbol("veryfront.project-worker.read-resource");
type WorkerResourceRead = (params: unknown, signal?: AbortSignal) => Promise<unknown>;

/** The host can cancel an isolated resource read when its owning request ends. */
export function readWorkerResource(
  resource: Resource,
  params: unknown,
  signal: AbortSignal,
): Promise<unknown> {
  const read = (resource as { [READ_RESOURCE]?: WorkerResourceRead })[READ_RESOURCE];
  if (!read) {
    throw INVALID_ARGUMENT.create({ detail: "The resource does not run in a project worker" });
  }
  return read(params, signal);
}

function createResourceStandIn(
  description: ResourceDescription,
  exportName: string,
  run: RunWorkerAgentWork,
): Resource {
  const read: WorkerResourceRead = async (params, signal) => {
    const output = getWorkerResourceReadResultSchema().safeParse(
      await run({
        op: "read-resource",
        exportName,
        params: params as JsonValue,
      }, { signal }),
    );
    if (!output.success) throw INVALID_ARGUMENT.create({ detail: "Invalid resource result" });
    return output.data.result;
  };
  return Object.assign(
    createResource({
      ...description,
      // The resource's schema, including transforms, runs with the resource in its worker.
      paramsSchema: getResourceStandInParamsSchema(),
      load: (params) => read(params),
    }),
    { [READ_RESOURCE]: read },
  );
}

function createPromptStandIn(
  { id, ...shown }: PromptDescription,
  exportName: string,
  run: RunWorkerAgentWork,
): Prompt {
  return createPrompt({
    ...shown,
    id,
    generate: async (variables, context) => {
      const output = getWorkerPromptRenderResultSchema().safeParse(
        await run({
          op: "render-prompt",
          exportName,
          variables: variables as Record<string, JsonValue> | undefined,
          deadline: context?.deadline,
        }, { signal: readSignal(context) }),
      );
      if (!output.success) throw INVALID_ARGUMENT.create({ detail: "Invalid prompt result" });
      return output.data.content;
    },
  });
}

function createAgentStandIn(description: AgentDescription, run: RunWorkerAgentWork): Agent {
  const exportName = description.exportNames[0]!;
  const unsupported = [...description.unsupported];
  const { outputSchema } = description;
  const checksOutput = typeof outputSchema === "object" && outputSchema !== null &&
    !unsupported.includes("outputSchema");
  if (outputSchema !== undefined && !checksOutput && !unsupported.includes("outputSchema")) {
    unsupported.push("outputSchema");
  }
  const calls: HookOptions = {
    exportName,
    run,
    toContext: toToolContext,
    // A platform operation is granted to a call of a tool, and these run outside one.
    createHostServices: (context) =>
      createToolHostServices(context && { ...context, executePlatformTool: undefined }, false),
  };
  const config: Omit<Partial<AgentConfig>, "outputSchema"> & Record<string, unknown> = {};
  for (const [key, value] of Object.entries(description.config)) {
    if (SUPPORTED_AGENT_SETTINGS.has(key)) config[key] = value;
    else if (isCheckedSetting(key)) {
      const checked = CHECKED_AGENT_SETTINGS[key]().safeParse(value);
      if (!checked.success) unsupported.push(key);
      else if (key === "sandbox") config.sandbox = createWorkerAgentSandbox(checked.data);
      else if (key === "mcpServers") {
        config.mcpServers = createWorkerMcpServers(checked.data as DescribedServers, calls);
      } else Object.assign(config, { [key]: checked.data });
    } else if (!Array.isArray(value) || value.length > 0) {
      // An empty list of any other setting asks for nothing.
      unsupported.push(key);
    }
  }
  if (description.systemFunction) {
    config.system = async () => {
      const output = getWorkerSystemPromptResultSchema().safeParse(
        await run({ op: "resolve-system", exportName }),
      );
      if (!output.success) throw INVALID_ARGUMENT.create({ detail: "Invalid system prompt" });
      const value = output.data.system ?? null;
      // The size check is cheaper than the schema, so it goes first.
      const bounded = snapshotBoundedJsonValue(value);
      if (!bounded.success) {
        throw INVALID_ARGUMENT.create({ detail: "The system prompt exceeds the size limit" });
      }
      const system = getWorkerSystemPromptSchema().nullable().safeParse(bounded.value);
      if (!system.success) throw INVALID_ARGUMENT.create({ detail: "Invalid system prompt" });
      return system.data as AgentSystem;
    };
  }
  if (unsupported.length > 0) {
    // A copy of the agent builds its prompt first, so it does not go ahead without the settings.
    config.system = () =>
      Promise.reject(createRefusal(String(config.id ?? exportName), unsupported));
  }
  Object.assign(
    config,
    createWorkerAgentHooks(description.hooks ?? [], calls),
  );
  if (description.middleware) config.middleware = [createWorkerAgentMiddleware(calls)];
  if (checksOutput) {
    config.outputSchema = createWorkerOutputSchema(outputSchema, exportName, run);
  } else if (outputSchema !== undefined) {
    // Listings show it. A schema without a JSON form stays one that cannot be shown.
    config.outputSchema = outputSchema ?? (() => undefined);
  }
  const inlineTools = Object.entries(description.inlineTools);
  if (inlineTools.length > 0) {
    config.tools = {
      ...(config.tools as Record<string, boolean>),
      ...Object.fromEntries(
        inlineTools.map(([inlineName, tool]) => [
          inlineName,
          createToolStandIn(tool, { exportName, inlineName }, run),
        ]),
      ),
    };
  }
  return Object.assign(createAgent(config as AgentConfig), { [UNSUPPORTED]: unsupported });
}

/**
 * Check a discovered agent each time it is started directly. Whoever starts it
 * gets the same refusal as a hosted run.
 */
export function checkAgentWhenStarted(agent: Agent): void {
  setAgentStartCheck(agent, () => assertWorkerAgentSupported(agent));
  const { generate, stream, respond } = agent;
  const checked = <Input, Output>(start: (input: Input) => Promise<Output>) =>
  async (
    input: Input,
  ): Promise<Output> => {
    assertWorkerAgentSupported(agent);
    return await start(input);
  };
  Object.assign(agent, {
    generate: checked(generate),
    stream: checked(stream),
    respond: checked(respond),
  });
  // Steps and requests start an agent with memory through these instead.
  const calls = getAgentRequestCalls(agent);
  if (calls) {
    registerAgentRequestCalls(agent, {
      hasMemory: calls.hasMemory,
      generate: checked(calls.generate),
      stream: checked(calls.stream),
    });
  }
}

function createStandIn(
  item: ModuleItem,
  run: RunWorkerAgentWork,
): Agent | Prompt | Resource | Tool {
  switch (item.kind) {
    case "agent":
      return createAgentStandIn(item, run);
    case "resource":
      return createResourceStandIn(item.resource, item.exportNames[0]!, run);
    case "prompt":
      return createPromptStandIn(item.prompt, item.exportNames[0]!, run);
    case "tool":
      return createToolStandIn(item.tool, { exportName: item.exportNames[0]! }, run);
  }
}

/** Describe a project module in the worker, and return its exports as stand-ins. */
export async function loadWorkerAgentModule(
  run: RunWorkerAgentWork,
): Promise<Record<string, unknown>> {
  const parsed = getWorkerAgentModuleDescriptionSchema().safeParse(
    await run({ op: "describe-module" }),
  );
  if (!parsed.success) {
    throw INVALID_ARGUMENT.create({ detail: "The project module cannot be described" });
  }
  const exports: Record<string, unknown> = Object.create(null);
  for (const item of parsed.data.items) {
    const standIn = createStandIn(item, run);
    for (const name of item.exportNames) exports[name] = standIn;
  }
  return exports;
}

/** A client error, so its detail reaches whoever started the run. */
function createRefusal(agentName: string, settings: readonly string[]): Error {
  return markWorkerAgentRefusal(
    INVALID_ARGUMENT.create({ detail: `Agent "${agentName}" ${cannotRun(settings)}` }),
  );
}

function cannotRun(settings: readonly string[]): string {
  return `uses settings that cannot run in a project worker: ${settings.join(", ")}`;
}

/** The tools an agent may call, resolved as its runtime does. */
function selectedTools(agent: Agent): Map<string, Tool> {
  const selection = agent.config.tools;
  if (selection === true) {
    return new Map(
      [...toolRegistry.getAll()].filter(([, tool]) => isToolVisibleTo(tool, { agentId: agent.id })),
    );
  }
  const tools = new Map<string, Tool>();
  for (const [name, value] of Object.entries(selection || {})) {
    const byName = value === true ? resolveVisibleRegistryTool(name, agent.id) : undefined;
    const tool = typeof value === "object" ? value : byName;
    if (tool) tools.set(name, tool);
  }
  return tools;
}

/**
 * Refuse a run that needs settings the project worker cannot provide, before
 * the run starts. Covers the agent, its tools and the agents it delegates to.
 */
export function assertWorkerAgentSupported(agent: Agent): void {
  const seen = new Set<Agent>();
  const pending = [agent];
  for (let current = pending.pop(); current; current = pending.pop()) {
    if (seen.has(current)) continue;
    seen.add(current);
    const problems = [...readUnsupported(current)];
    for (const [name, tool] of selectedTools(current)) {
      const settings = readUnsupported(tool);
      if (settings.length > 0) problems.push(`${settings.join(", ")} of tool "${name}"`);
    }
    if (problems.length > 0) {
      throw createRefusal(current.id, problems);
    }
    for (const id of current.config.delegates ?? []) {
      const delegate = getAgent(id);
      if (delegate) pending.push(delegate);
    }
  }
}
