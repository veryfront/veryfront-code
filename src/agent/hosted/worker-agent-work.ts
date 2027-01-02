/**
 * Agent handler of a project worker: describes the agents, tools, resources and prompts a project
 * module exports, and runs their code when the server's agent loop asks.
 *
 * @module agent/hosted/worker-agent-work
 */

import { signalFields } from "#veryfront/utils/legacy-signal.ts";
import { INVALID_ARGUMENT, NOT_SUPPORTED } from "#veryfront/errors";
import { ensureBuiltinSchemaValidator } from "#veryfront/extensions/builtin-schema-validator.ts";
import { CANONICAL_INVOKE_AGENT_TOOL_ID } from "#veryfront/agent/runtime/agent-delegation.ts";
import { AGENT_DELEGATE_TOOL_PREFIX } from "#veryfront/agent/runtime/agent-delegation-names.ts";
import { getAgentExecutionConfig } from "#veryfront/agent/runtime/execution-config.ts";
import { refuseHostModelsForAgents } from "#veryfront/agent/runtime/host-model-resolver.ts";
import type { Agent } from "#veryfront/agent/types.ts";
import type { ProjectWorkHandler } from "#veryfront/security/sandbox/project-work-handler.ts";
import { callWorkerHost, holdWorkerRequest } from "#veryfront/security/sandbox/worker-host-call.ts";
import type { Prompt } from "#veryfront/prompt";
import type { Resource } from "#veryfront/resource";
import { declaredResourcePattern } from "#veryfront/resource/factory.ts";
import { getMcpConfigSchema } from "#veryfront/resource/schemas/index.ts";
import { getPromptMCPConfigSchema } from "#veryfront/prompt/schemas/prompt.schema.ts";
import { resolveJsonSchemaDocument } from "#veryfront/schemas/schema-identity.ts";
import { compileJsonSchemaValidator } from "#veryfront/schemas/json-schema.ts";
import {
  isCallableContractSchema,
  snapshotJsonSchemaObject,
} from "#veryfront/schemas/schema-input.ts";
import { leaveSkillSelectorsUnresolved } from "#veryfront/skill/registry.ts";
import { isPerCallToolApprovalPolicy } from "#veryfront/tool/approval.ts";
import { hasTrustedHostToolProvenance } from "#veryfront/tool/host-tool-provenance.ts";
import { toolToProviderDefinition } from "#veryfront/tool/registry.ts";
import type { Tool, ToolExecutionContext } from "#veryfront/tool/types.ts";
import type { JsonValue } from "#veryfront/schemas/index.ts";
import { callAgentHostService, MAX_ORDINARY_HOST_CALLS } from "./worker-agent-host-service.ts";
import {
  callDecidedTool,
  decideWorkerToolApproval,
  hasCallableApproval,
} from "./worker-agent-approval-work.ts";
import { callWorkerAgentHook } from "./worker-agent-hook-work.ts";
import { describeMiddleware, runWorkerAgentMiddleware } from "./worker-agent-middleware-work.ts";
import { NotJsonError, toJson } from "./worker-agent-json.ts";
import { describeMcpServers, resolveWorkerMcpValues } from "./worker-agent-mcp-work.ts";
import { checkWorkerAgentOutput, isUsableOutputSchema } from "./worker-agent-output-work.ts";
import {
  AGENT_TOOL_DATA_EVENT_SERVICE,
  AGENT_TOOL_PLATFORM_CALL_SERVICE,
  getWorkerAgentWorkInputSchema,
  getWorkerToolNamesSchema,
  isWorkerAgentHookName,
  type WorkerAgentHookName,
  type WorkerAgentModuleDescription,
  type WorkerAgentToolDescription,
  type WorkerAgentWorkInput,
} from "./worker-agent-work-protocol.ts";
import { enableWorkerProjectApis } from "./worker-project-apis.ts";

type ToolCall = Extract<WorkerAgentWorkInput, { op: "call-tool" }>;
type ModuleItem = WorkerAgentModuleDescription["items"][number];

// Project modules define schemas while they are evaluated. The worker loads this
// handler first, so the validator is there for them.
ensureBuiltinSchemaValidator();
leaveSkillSelectorsUnresolved();
enableWorkerProjectApis();
refuseHostModelsForAgents(
  "A tool in a project worker cannot call an agent directly. Let the agent that uses the tool delegate to it",
);

// Captured before project code runs, which shares these globals.
const { entries: objectEntries, hasOwn } = Object;
const { stringify } = JSON;
const NativePromise = Promise;

/** Described on their own, so they never count as settings that cannot leave the process. */
const SEPARATE_AGENT_SETTINGS: ReadonlySet<string> = new Set([
  "system",
  "tools",
  "outputSchema",
  "middleware",
]);

/** Tools the framework builds into an agent, by the name it gives them. */
const SKILL_TOOL_NAMES: ReadonlySet<string> = new Set([
  "veryfront__load_skill",
  "veryfront__load_skill_reference",
  "veryfront__execute_skill_script",
]);
const SERVER_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...SKILL_TOOL_NAMES,
  "veryfront__search_knowledge",
  CANONICAL_INVOKE_AGENT_TOOL_ID,
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function isTool(value: unknown): value is Tool {
  return isRecord(value) && typeof value.execute === "function";
}

function isAgent(value: unknown): value is Agent {
  return isRecord(value) && typeof value.generate === "function" && isRecord(value.config);
}

function isResource(value: unknown): value is Resource {
  return isRecord(value) && typeof value.load === "function" &&
    typeof value.description === "string" && typeof value.pattern === "string" &&
    isRecord(value.paramsSchema) && typeof value.paramsSchema.parse === "function";
}

function isPrompt(value: unknown): value is Prompt {
  return isRecord(value) && typeof value.getContent === "function";
}

/** The JSON form of `value`, or undefined with its `name` added to `unsupported`. */
function describeValue(
  name: string,
  value: unknown,
  unsupported: string[],
): JsonValue | undefined {
  if (value === undefined) return undefined;
  try {
    return toJson(value);
  } catch (error) {
    if (!(error instanceof NotJsonError)) throw error;
    unsupported.push(name);
    return undefined;
  }
}

function describeTool(tool: Tool): WorkerAgentToolDescription {
  const definition = toolToProviderDefinition(tool);
  const generatedId = tool.__veryfrontGeneratedId;
  const hasOwnId = typeof tool.id === "string" && tool.id !== "" && tool.id !== generatedId;
  const unsupported: string[] = [];
  const describeRecord = (name: string, value: unknown) =>
    describeValue(name, value, unsupported) as Record<string, JsonValue> | undefined;
  let approval: Record<string, JsonValue> | undefined;
  const decidesApproval = hasCallableApproval(tool);
  if (tool.approval && !decidesApproval) {
    if (isPerCallToolApprovalPolicy(tool.approval)) unsupported.push("approval function");
    else approval = describeRecord("approval", tool.approval);
  }
  let delegatedIntegrationTools: string[] | undefined;
  const declared = tool.delegatedIntegrationTools;
  if (declared !== undefined) {
    // Keep an invalid declaration out of the module description without losing the refusal.
    const names = getWorkerToolNamesSchema().safeParse(declared);
    if (names.success) delegatedIntegrationTools = names.data;
    else unsupported.push("delegatedIntegrationTools");
  }
  // The answer travels as JSON, which leaves out what is undefined.
  return {
    id: hasOwnId ? tool.id : undefined,
    description: tool.description ?? "",
    parameters: describeRecord("parameters", definition.parameters) ?? {},
    parsesInput: isCallableContractSchema(tool.inputSchema),
    outputSchema: describeRecord("outputSchema", definition.outputSchema),
    discovery: describeRecord("discovery", definition.discovery),
    display: describeRecord("display", definition.display),
    mcp: describeRecord("mcp", tool.mcp),
    sensitiveArguments: tool.sensitiveArguments && [...tool.sensitiveArguments],
    env: tool.env?.map(({ name, required, secret }) => ({ name, required, secret })),
    delegatedPlatformTools: tool.delegatedPlatformTools && [...tool.delegatedPlatformTools],
    delegatedIntegrationTools,
    actsForPerson: tool.actsForPerson && [...tool.actsForPerson],
    approval,
    decidesApproval,
    unsupported,
  };
}

/** Whether the framework added this tool to an agent. The server adds its own. */
function isFrameworkTool(name: string, value: unknown, delegates: string[] = []): boolean {
  if (typeof value !== "object") return false;
  return SERVER_TOOL_NAMES.has(name) && hasTrustedHostToolProvenance(value) ||
    delegates.some((id) => name === `${AGENT_DELEGATE_TOOL_PREFIX}${id}`);
}

/** The agent's settings that have a JSON form, and the names of those that have none. */
function describeSettings(settings: ReturnType<typeof getAgentExecutionConfig>) {
  const config: Record<string, JsonValue> = {};
  const unsupported: string[] = [];
  const hooks: WorkerAgentHookName[] = [];
  for (const [key, value] of objectEntries(settings)) {
    if (value === undefined || SEPARATE_AGENT_SETTINGS.has(key)) continue;
    if (isWorkerAgentHookName(key) && typeof value === "function") {
      hooks.push(key);
      continue;
    }
    const plain = key === "mcpServers" ? describeMcpServers(value) : value;
    const described = describeValue(key, plain, unsupported);
    if (described !== undefined) config[key] = described;
  }
  return { config, unsupported, hooks };
}

/** The schema as a listing shows it. Null when it is declared and has no JSON Schema form. */
function describeOutputSchema(schema: unknown): Record<string, JsonValue> | boolean | null {
  if (typeof schema === "boolean") return schema;
  try {
    const document = resolveJsonSchemaDocument(schema);
    return document ? toJson(document) as Record<string, JsonValue> : null;
  } catch {
    // Not every schema of a project can be converted. The listing then leaves it out.
    return null;
  }
}

function describeResource(resource: Resource, exportNames: string[]): ModuleItem {
  return {
    kind: "resource",
    exportNames,
    resource: {
      pattern: declaredResourcePattern(resource),
      description: resource.description,
      title: resource.title,
      mcp: resource.mcp === undefined ? undefined : getMcpConfigSchema().parse(resource.mcp),
    },
  };
}

function describePrompt(prompt: Prompt, exportNames: string[]): ModuleItem {
  const { id, description, suggestion } = prompt;
  const mcp = getPromptMCPConfigSchema().safeParse(prompt.mcp);
  const hasOwnId = typeof id === "string" && id !== prompt.__veryfrontGeneratedId;
  return {
    kind: "prompt",
    exportNames,
    // Any export with a `getContent` function counts as a prompt, so nothing else is certain.
    prompt: {
      id: hasOwnId && id ? id : undefined,
      description: typeof description === "string" ? description : "",
      suggestion: typeof suggestion === "string" ? suggestion : undefined,
      mcp: mcp.success ? mcp.data : undefined,
    },
  };
}

function describeAgent(agent: Agent, exportNames: string[]): ModuleItem {
  const settings = getAgentExecutionConfig(agent.config);
  const { config, unsupported, hooks } = describeSettings(settings);
  const inlineTools: Record<string, WorkerAgentToolDescription> = {};
  const middleware = describeMiddleware(settings.middleware, unsupported);

  const systemFunction = typeof settings.system === "function";
  const system = systemFunction ? undefined : describeValue("system", settings.system, unsupported);
  if (system !== undefined) config.system = system;

  const { outputSchema } = settings;
  const declaresOutput = outputSchema !== undefined && outputSchema !== null;
  if (declaresOutput && !isUsableOutputSchema(outputSchema)) unsupported.push("outputSchema");

  if (typeof settings.tools === "boolean") {
    config.tools = settings.tools;
  } else if (settings.tools) {
    const selected: Record<string, JsonValue> = {};
    for (const [name, value] of objectEntries(settings.tools)) {
      if (isFrameworkTool(name, value, settings.delegates)) {
        // Kept as a selection where the agent asked for the tool itself.
        if (
          name === CANONICAL_INVOKE_AGENT_TOOL_ID ||
          SKILL_TOOL_NAMES.has(name) && settings.skills === undefined
        ) selected[name] = true;
      } else if (isTool(value)) inlineTools[name] = describeTool(value);
      else if (typeof value === "boolean") selected[name] = value;
      else unsupported.push(`tools.${name}`);
    }
    config.tools = selected;
  }
  return {
    kind: "agent",
    exportNames,
    config,
    systemFunction,
    inlineTools,
    outputSchema: declaresOutput ? describeOutputSchema(outputSchema) : undefined,
    hooks,
    middleware,
    unsupported,
  };
}

/** Describe what a module exports, once per object however many names it has. */
function describeModule(exports: ModuleExports): WorkerAgentModuleDescription {
  const items: ModuleItem[] = [];
  const values: unknown[] = [];
  for (const [name, value] of objectEntries(exports)) {
    if (!isTool(value) && !isAgent(value) && !isPrompt(value) && !isResource(value)) continue;
    const known = values.indexOf(value);
    if (known !== -1) {
      items[known]!.exportNames.push(name);
      continue;
    }
    values.push(value);
    if (isAgent(value)) items.push(describeAgent(value, [name]));
    else if (isTool(value)) {
      items.push({ kind: "tool", exportNames: [name], tool: describeTool(value) });
    } else if (isPrompt(value)) items.push(describePrompt(value, [name]));
    else if (isResource(value)) items.push(describeResource(value, [name]));
  }
  return { items };
}

type ModuleExports = Readonly<Record<string, unknown>>;

function readExport(module: ModuleExports, name: string): unknown {
  return hasOwn(module, name) ? module[name] : undefined;
}

function findTool(
  module: ModuleExports,
  call: Pick<ToolCall, "exportName" | "inlineName">,
): Tool {
  let value = readExport(module, call.exportName);
  if (call.inlineName !== undefined) {
    const tools = isAgent(value) ? value.config.tools : undefined;
    value = isRecord(tools) ? readExport(tools, call.inlineName) : undefined;
  }
  if (!isTool(value)) {
    throw INVALID_ARGUMENT.create({
      detail: `The module has no tool "${call.inlineName ?? call.exportName}"`,
    });
  }
  return value;
}

function findAgent(module: ModuleExports, exportName: string): Agent {
  const agent = readExport(module, exportName);
  if (!isAgent(agent)) {
    throw INVALID_ARGUMENT.create({ detail: "The module has no agent with that name" });
  }
  return agent;
}

function createToolContext(
  call: Pick<ToolCall, "approved" | "context">,
  signal: AbortSignal,
): ToolExecutionContext {
  const { skill, state, ...context } = call.context;
  let approved = call.approved;
  return {
    ...state,
    ...context,
    ...skill,
    ...signalFields(signal),
    // The server asked before it sent the call. The answer holds for this call once.
    requestToolApproval: () => {
      if (!approved) {
        return NativePromise.reject(
          NOT_SUPPORTED.create({
            detail: "A tool in a project worker cannot ask for an approval it did not declare",
          }),
        );
      }
      approved = false;
      return NativePromise.resolve({ approved: true, outcome: "approved" });
    },
    // A tool may leave an operation or an event unawaited. The call stays open until each settles.
    executePlatformTool: (name, input) => {
      const operation = callAgentHostService(AGENT_TOOL_PLATFORM_CALL_SERVICE, { name, input });
      holdWorkerRequest(operation);
      return operation;
    },
    publishDataEvent: (event) => {
      const published = callWorkerHost(
        AGENT_TOOL_DATA_EVENT_SERVICE,
        stringify(event),
        MAX_ORDINARY_HOST_CALLS,
      );
      holdWorkerRequest(published);
      return published.then(() => {});
    },
  };
}

/** Handle one agent work request inside the project worker. */
export const runWorkerAgentWork: ProjectWorkHandler = async ({ module, input, signal }) => {
  const parsed = getWorkerAgentWorkInputSchema().safeParse(input);
  if (!parsed.success) throw INVALID_ARGUMENT.create({ detail: "Invalid agent work request" });
  const work = parsed.data;
  switch (work.op) {
    case "describe-module":
      return describeModule(module);
    case "resolve-system": {
      const agent = readExport(module, work.exportName);
      if (!isAgent(agent) || typeof agent.config.system !== "function") {
        throw INVALID_ARGUMENT.create({ detail: "The agent has no system prompt function" });
      }
      return { system: await agent.config.system() };
    }
    case "call-hook":
      return await callWorkerAgentHook(
        getAgentExecutionConfig(findAgent(module, work.exportName).config),
        work,
        (context) => createToolContext({ approved: false, context }, signal),
      );
    case "resolve-mcp-values": {
      const { calls, context } = work;
      return await resolveWorkerMcpValues(
        getAgentExecutionConfig(findAgent(module, work.exportName).config).mcpServers,
        calls,
        () => context && createToolContext({ approved: false, context }, signal),
      );
    }
    case "run-middleware": {
      const { middleware } = getAgentExecutionConfig(findAgent(module, work.exportName).config);
      return await runWorkerAgentMiddleware(middleware, work.turn, signal);
    }
    case "check-output": {
      const { outputSchema } = getAgentExecutionConfig(findAgent(module, work.exportName).config);
      return await checkWorkerAgentOutput(outputSchema, work.value);
    }
    case "read-resource": {
      const resource = readExport(module, work.exportName);
      if (!isResource(resource)) {
        throw INVALID_ARGUMENT.create({ detail: "The module has no resource with that name" });
      }
      return { result: await resource.load(work.params) };
    }
    case "render-prompt": {
      const prompt = readExport(module, work.exportName);
      if (!isPrompt(prompt)) {
        throw INVALID_ARGUMENT.create({ detail: "The module has no prompt with that name" });
      }
      return {
        content: await prompt.getContent(work.variables, {
          ...signalFields(signal),
          deadline: work.deadline,
        }),
      };
    }
    case "check-tool-input": {
      const schema = snapshotJsonSchemaObject(findTool(module, work).inputSchema);
      if (!schema) throw INVALID_ARGUMENT.create({ detail: "Invalid tool input schema" });
      const { success } = await compileJsonSchemaValidator(schema)(work.input);
      return { valid: success };
    }
    case "decide-approval":
      return await decideWorkerToolApproval(findTool(module, work), work.request, signal);
    case "call-tool": {
      const tool = findTool(module, work);
      const context = createToolContext(work, signal);
      const result = work.decided
        ? callDecidedTool(tool, work.input, context)
        : tool.execute(work.input, context);
      return { result: await result };
    }
  }
};
