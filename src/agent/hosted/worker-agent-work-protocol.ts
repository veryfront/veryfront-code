/**
 * JSON protocol between the server's agent loop and the agent handler of a
 * project worker.
 *
 * The server runs the agent loop, model calls, approvals and persistence. The
 * worker evaluates one project module per request: it describes the agents,
 * tools, resources and prompts the module exports, runs a tool call, reads a resource,
 * renders a prompt, resolves a system prompt function, calls a hook of an agent,
 * runs the middleware of an agent around a turn,
 * resolves URLs and credentials of MCP servers, asks the approval function of a tool
 * or checks an answer with the output schema of an agent.
 *
 * @module agent/hosted/worker-agent-work-protocol
 */

import type { InferSchema } from "#veryfront/extensions/schema/index.ts";
import { defineSchema, getJsonValueSchema } from "#veryfront/schemas/index.ts";
import {
  JSON_VALUE_MAX_STRING_BYTES,
  snapshotBoundedJsonValue,
} from "#veryfront/schemas/json-value.ts";
import { MAX_REMOTE_INTEGRATION_TOOL_NAME_LENGTH } from "#veryfront/integrations/limits.ts";
import { getMcpConfigSchema } from "#veryfront/resource/schemas/index.ts";
import { getPromptMCPConfigSchema } from "#veryfront/prompt/schemas/prompt.schema.ts";
import {
  ACTS_FOR_PERSON_NAME_MAX_LENGTH,
  ACTS_FOR_PERSON_NAMES_MAX,
} from "#veryfront/tool/acts-for-person.ts";
import { getExecutorProjectCallContextSchema } from "./executor-project-context.ts";

/** Host service that receives the data events a tool publishes while it runs. */
export const AGENT_TOOL_DATA_EVENT_SERVICE = "agent-tool-data-event";

/** Host service that searches the knowledge of the run's project. */
export const AGENT_KNOWLEDGE_SEARCH_SERVICE = "agent-knowledge-search";

export const getWorkerKnowledgeSearchSchema = defineSchema((v) =>
  v.object({
    input: v.record(v.string(), getJsonValueSchema()),
    config: v.object({
      contentDir: v.string().max(4096).optional(),
      scope: getJsonValueSchema().optional(),
    }).strict(),
  }).strict()
);

/** Host service that sends one sandbox API request with the run's credential. */
export const AGENT_SANDBOX_REQUEST_SERVICE = "agent-sandbox-request";

/** Host service that cancels a sandbox API request by its id. */
export const AGENT_SANDBOX_CANCEL_SERVICE = "agent-sandbox-cancel";

export const getWorkerSandboxRequestIdSchema = defineSchema((v) =>
  v.object({ id: v.string().uuid() }).strict()
);

export const getWorkerSandboxRequestSchema = defineSchema((v) =>
  v.object({
    method: v.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
    path: v.string().max(16_384),
    body: v.string().optional(),
  }).strict()
);

/** Host service that runs a platform operation the calling tool declares. */
export const AGENT_TOOL_PLATFORM_CALL_SERVICE = "agent-tool-platform-call";

export const getWorkerPlatformCallSchema = defineSchema((v) =>
  v.object({
    name: v.string().min(1).max(1024),
    input: v.record(v.string(), getJsonValueSchema()),
  }).strict()
);

/** Host service that runs an integration tool the calling tool declares. */
export const AGENT_INTEGRATION_CALL_SERVICE = "agent-integration-call";

export const getWorkerIntegrationCallSchema = defineSchema((v) =>
  v.object({
    id: v.string().uuid(),
    name: v.string().min(1).max(MAX_REMOTE_INTEGRATION_TOOL_NAME_LENGTH),
    input: v.record(v.string(), getJsonValueSchema()),
  }).strict()
);

/** Host service that lists the integration tools the calling tool may run. */
export const AGENT_INTEGRATION_LIST_SERVICE = "agent-integration-list";

/** Host service that cancels an integration call or listing by its id. */
export const AGENT_INTEGRATION_CANCEL_SERVICE = "agent-integration-cancel";

/** The id only tells the requests of one tool call apart. */
export const getWorkerIntegrationRequestIdSchema = defineSchema((v) =>
  v.object({ id: v.string().uuid() }).strict()
);

const getNameSchema = defineSchema((v) => v.string().min(1).max(1024));
export const getWorkerToolNamesSchema = defineSchema((v) => v.array(getNameSchema()).max(1024));

/** Hooks of an agent that run in the project worker. */
const WORKER_AGENT_HOOKS = ["onToolResult", "resolveRuntimeState"] as const;
export type WorkerAgentHookName = typeof WORKER_AGENT_HOOKS[number];

export function isWorkerAgentHookName(name: string): name is WorkerAgentHookName {
  return name === "onToolResult" || name === "resolveRuntimeState";
}

/** Settings of an MCP server that a function may give when the server needs them. */
const WORKER_MCP_FIELDS = ["transport.url", "auth.token", "auth.headers"] as const;
export type WorkerMcpField = typeof WORKER_MCP_FIELDS[number];

/** The time one function has, so that one that hangs does not hold a worker for long. */
export const MCP_FUNCTION_TIMEOUT_MS = 10_000;

export function describeWorkerMcpField(field: WorkerMcpField, serverId: string): string {
  return `The ${field} function of MCP server "${serverId}"`;
}

/** The functions of an agent's MCP servers that one request asks. */
const getWorkerMcpCallsSchema = defineSchema((v) =>
  v.array(
    v.object({
      /** Place of the server in the agent's `mcpServers`, and its id. */
      server: v.number().int().min(0),
      serverId: getNameSchema(),
      field: v.enum(WORKER_MCP_FIELDS),
    }).strict(),
  ).min(1).max(64)
);
export type WorkerMcpCall = InferSchema<ReturnType<typeof getWorkerMcpCallsSchema>>[number];

/** One answer for each call, in order. Each is checked on its own, so none spoils another. */
export const getWorkerMcpAnswersSchema = defineSchema((v) =>
  v.object({ answers: v.array(v.unknown()).max(64) }).strict()
);

/** `value` is absent when the function returned undefined. */
export const getWorkerMcpAnswerSchema = defineSchema((v) =>
  v.union([
    v.object({ failure: v.enum(["missing", "failed", "timeout"]) }).strict(),
    v.object({ value: getJsonValueSchema().optional() }).strict(),
  ])
);
export type WorkerMcpAnswer = InferSchema<ReturnType<typeof getWorkerMcpAnswerSchema>>;

/** What the approval function of a tool reads about one call, without the signal. */
const getWorkerApprovalRequestSchema = defineSchema((v) => {
  const text = () => v.string().max(1024);
  return v.object({
    toolName: text(),
    /** The whole input of the call. */
    input: getJsonValueSchema(),
    userId: text().optional(),
    agentId: text().optional(),
    environmentName: text().nullable().optional(),
  }).strict();
});

/** What the function answered, if its answer has a JSON form, or why the tool refuses the input. */
export const getWorkerApprovalDecisionSchema = defineSchema((v) =>
  v.union([
    v.object({ invalidInput: v.string() }).strict(),
    v.object({ answer: getJsonValueSchema().optional() }).strict(),
  ])
);

/**
 * What a tool learns about its call. It names the run and never carries a
 * credential of it.
 */
export const getWorkerAgentToolContextSchema = defineSchema((v) => {
  const text = () => v.string().max(1024);
  return v.object({
    agentId: text().optional(),
    runId: text().optional(),
    toolCallId: text().optional(),
    projectId: text().optional(),
    projectSlug: text().optional(),
    userId: text().optional(),
    productionMode: v.boolean().optional(),
    releaseId: text().nullable().optional(),
    branch: text().nullable().optional(),
    environmentName: text().nullable().optional(),
    progressToken: v.union([text(), v.number()]).optional(),
    skill: getExecutorProjectCallContextSchema().optional(),
    /** Fields that the agent's own `resolveRuntimeState` added to the context of the run. */
    state: v.record(v.string(), getJsonValueSchema()).optional(),
  }).strict();
});
export type WorkerAgentToolContext = InferSchema<
  ReturnType<typeof getWorkerAgentToolContextSchema>
>;

/** Host service that goes on with the turn of an agent's middleware, as `next()` does. */
export const AGENT_MIDDLEWARE_NEXT_SERVICE = "agent-middleware-next";

/** Host service that checks an answer with the output schema of the turn. */
export const AGENT_MIDDLEWARE_PARSE_SERVICE = "agent-middleware-parse-output";

const MIDDLEWARE_HOST_CALLS = ["next", "parse"] as const;
export type WorkerMiddlewareHostCall = typeof MIDDLEWARE_HOST_CALLS[number];

/** A turn as the middleware of its agent sees it. The server builds it. */
const getWorkerMiddlewareTurnSchema = defineSchema((v) =>
  v.object({
    agentId: v.string(),
    model: v.string().optional(),
    platform: v.string(),
    input: v.union([v.string(), v.array(v.unknown())]),
    /** For each message, whether the server made up its id and its timestamp. */
    synthetic: v.array(v.object({ id: v.boolean(), timestamp: v.boolean() }).strict()),
    /** The turn belongs to a conversation with memory. */
    stateful: v.boolean(),
    outputSchemaKey: v.string(),
    /** Absent when the turn has no `data`. */
    context: getWorkerAgentToolContextSchema().optional(),
    /** Names of fields that the caller added to `data` and that stay in the server. */
    withheld: getWorkerToolNamesSchema(),
    /** Names of the server's own fields of `data`, which stay there too. */
    serverFields: getWorkerToolNamesSchema(),
  }).strict()
);
export type WorkerMiddlewareTurn = InferSchema<ReturnType<typeof getWorkerMiddlewareTurnSchema>>;

/** A response of an agent, on its way to or from middleware. */
const getWorkerMiddlewareResponseSchema = defineSchema((v) =>
  v.object({
    response: v.record(v.string(), v.unknown()),
    /** `object` is the same value as `data`, and left out. */
    aliased: v.boolean(),
    /** The response carries the check of the turn's output schema. */
    checked: v.boolean(),
  }).strict()
);
export type WorkerMiddlewareResponse = InferSchema<
  ReturnType<typeof getWorkerMiddlewareResponseSchema>
>;

/** `input` is absent when the middleware left the messages as they were. */
export const getWorkerMiddlewareNextSchema = defineSchema((v) =>
  v.object({ input: v.union([v.string(), v.array(v.unknown())]).optional() }).strict()
);
export type WorkerMiddlewareNext = InferSchema<ReturnType<typeof getWorkerMiddlewareNextSchema>>;

export const getWorkerMiddlewareParseSchema = defineSchema((v) =>
  v.object({ text: v.string() }).strict()
);

export const getWorkerMiddlewareAnswerSchema = defineSchema((v) =>
  v.discriminatedUnion("outcome", [
    v.object({
      outcome: v.literal("response"),
      answer: getWorkerMiddlewareResponseSchema(),
      /** The middleware called `next()` with an input that could go to the server. */
      continued: v.boolean(),
      input: v.union([v.string(), v.array(v.unknown())]).optional(),
    }).strict(),
    /** The middleware let an error of the server through. The server has the error itself. */
    v.object({
      outcome: v.literal("server-error"),
      call: v.enum(MIDDLEWARE_HOST_CALLS),
    }).strict(),
    v.object({ outcome: v.literal("error"), error: v.unknown() }).strict(),
  ])
);
export type WorkerMiddlewareAnswer = InferSchema<
  ReturnType<typeof getWorkerMiddlewareAnswerSchema>
>;

export const getWorkerAgentWorkInputSchema = defineSchema((v) =>
  v.discriminatedUnion("op", [
    v.object({ op: v.literal("describe-module") }).strict(),
    v.object({ op: v.literal("resolve-system"), exportName: getNameSchema() }).strict(),
    v.object({
      op: v.literal("call-hook"),
      exportName: getNameSchema(),
      hook: v.enum(WORKER_AGENT_HOOKS),
      /** What the hook receives, without the context. The server builds it. */
      request: v.record(v.string(), v.unknown()),
      context: getWorkerAgentToolContextSchema().optional(),
    }).strict(),
    v.object({
      op: v.literal("resolve-mcp-values"),
      exportName: getNameSchema(),
      calls: getWorkerMcpCallsSchema(),
      context: getWorkerAgentToolContextSchema().optional(),
    }).strict(),
    v.object({
      op: v.literal("run-middleware"),
      exportName: getNameSchema(),
      turn: getWorkerMiddlewareTurnSchema(),
    }).strict(),
    v.object({
      op: v.literal("check-output"),
      exportName: getNameSchema(),
      value: v.unknown(),
    }).strict(),
    v.object({
      op: v.literal("read-resource"),
      exportName: getNameSchema(),
      params: getJsonValueSchema(),
    }).strict(),
    v.object({
      op: v.literal("render-prompt"),
      exportName: getNameSchema(),
      variables: v.record(v.string(), getJsonValueSchema()).optional(),
      deadline: v.number().optional(),
    }).strict(),
    v.object({
      op: v.literal("check-tool-input"),
      exportName: getNameSchema(),
      inlineName: getNameSchema().optional(),
      input: getJsonValueSchema(),
    }).strict(),
    v.object({
      op: v.literal("decide-approval"),
      exportName: getNameSchema(),
      inlineName: getNameSchema().optional(),
      request: getWorkerApprovalRequestSchema(),
    }).strict(),
    v.object({
      op: v.literal("call-tool"),
      /** The export that holds the tool: the tool itself, or the agent that defines it. */
      exportName: getNameSchema(),
      /** Name of the tool in its agent's `tools`, when an agent defines it. */
      inlineName: getNameSchema().optional(),
      input: getJsonValueSchema().optional(),
      /** The server asked for the tool's own approval and this call was approved. */
      approved: v.boolean(),
      /** The server asked the tool's approval function about this call, and the call may run. */
      decided: v.boolean().optional(),
      context: getWorkerAgentToolContextSchema(),
    }).strict(),
  ])
);
export type WorkerAgentWorkInput = InferSchema<ReturnType<typeof getWorkerAgentWorkInputSchema>>;

export const getWorkerResourceReadResultSchema = defineSchema((v) =>
  v.object({ result: getJsonValueSchema() }).strict()
);

export const getWorkerPromptRenderResultSchema = defineSchema((v) =>
  v.object({
    content: v.string().refine(
      (content) => snapshotBoundedJsonValue(content).success,
      { message: "Prompt result exceeds the size limit" },
    ),
  }).strict()
);

/** A function that returns no prompt leaves the agent its default one. */
export const getWorkerSystemPromptResultSchema = defineSchema((v) =>
  v.object({ system: v.unknown().optional() }).strict()
);

/**
 * The agent loop reads only the text and passes other properties on. It takes `false` and `0`,
 * as in `() => condition && "text"`, for an empty prompt.
 */
export const getWorkerSystemPromptSchema = defineSchema((v) =>
  v.union([
    v.string(),
    v.array(v.object({ content: v.string() }).passthrough()),
    v.literal(false),
    v.literal(0),
  ])
);

/** What `resolveRuntimeState` returned. A field that is absent keeps the state of the run. */
export const getWorkerRuntimeStateSchema = defineSchema((v) =>
  v.object({
    system: v.string().optional(),
    structuredSystem: v.array(
      v.object({
        role: v.literal("system"),
        content: v.string(),
        providerOptions: v.record(v.string(), getJsonValueSchema()).optional(),
      }).strict(),
    ).optional(),
    context: v.record(v.string(), getJsonValueSchema()).optional(),
  }).strict()
);
export type WorkerRuntimeState = InferSchema<ReturnType<typeof getWorkerRuntimeStateSchema>>;

export const getWorkerOutputCheckSchema = defineSchema((v) =>
  v.discriminatedUnion("success", [
    /** `data` is absent when the schema returned undefined. */
    v.object({ success: v.literal(true), data: getJsonValueSchema().optional() }).strict(),
    v.object({ success: v.literal(false), message: v.string() }).strict(),
  ])
);

const getToolDescriptionSchema = defineSchema((v) => {
  const record = () => v.record(v.string(), getJsonValueSchema());
  return v.object({
    /** Absent when the project gave no id and discovery names the tool. */
    id: getNameSchema().optional(),
    description: v.string(),
    parameters: record(),
    /** The tool checks its input when it is called. Otherwise `check-tool-input` does. */
    parsesInput: v.boolean(),
    outputSchema: record().optional(),
    discovery: record().optional(),
    display: record().optional(),
    mcp: record().optional(),
    sensitiveArguments: getWorkerToolNamesSchema().optional(),
    env: v.array(
      v.object({ name: getNameSchema(), required: v.boolean(), secret: v.boolean() }).strict(),
    ).max(1024).optional(),
    delegatedPlatformTools: getWorkerToolNamesSchema().optional(),
    delegatedIntegrationTools: getWorkerToolNamesSchema().optional(),
    /** Declaration metadata only; person access is not sent to project code. */
    actsForPerson: v.array(v.string().min(1).max(ACTS_FOR_PERSON_NAME_MAX_LENGTH))
      .max(ACTS_FOR_PERSON_NAMES_MAX).optional(),
    /** The approval policy the tool declares. */
    approval: record().optional(),
    /** The tool's approval is a function; `decide-approval` calls it. */
    decidesApproval: v.boolean().optional(),
    /** Settings of the tool that only work in the project's process. */
    unsupported: getWorkerToolNamesSchema(),
  }).strict();
});
export type WorkerAgentToolDescription = InferSchema<ReturnType<typeof getToolDescriptionSchema>>;

export const getWorkerAgentModuleDescriptionSchema = defineSchema((v) => {
  const exportNames = v.array(getNameSchema()).min(1).max(1024);
  return v.object({
    items: v.array(v.discriminatedUnion("kind", [
      v.object({
        kind: v.literal("tool"),
        exportNames,
        tool: getToolDescriptionSchema(),
      }).strict(),
      v.object({
        kind: v.literal("agent"),
        exportNames,
        config: v.record(v.string(), getJsonValueSchema()),
        /** The system prompt is a function; `resolve-system` runs it. */
        systemFunction: v.boolean(),
        /** Tools the agent defines in place. The others are in `config.tools`. */
        inlineTools: v.record(v.string(), getToolDescriptionSchema()),
        /** JSON Schema of the declared `outputSchema`, or null when it has no such form. */
        outputSchema: v.union([v.boolean(), v.record(v.string(), getJsonValueSchema())])
          .nullable().optional(),
        /** The hooks the agent declares; `call-hook` runs one. */
        hooks: v.array(v.enum(WORKER_AGENT_HOOKS)).max(WORKER_AGENT_HOOKS.length).optional(),
        /** The agent has middleware; `run-middleware` runs all of it around a turn. */
        middleware: v.boolean().optional(),
        unsupported: v.array(getNameSchema()).max(1024),
      }).strict(),
      v.object({
        kind: v.literal("resource"),
        exportNames,
        resource: v.object({
          /** Absent when discovery derives the resource address from its file. */
          pattern: v.string().max(4096).optional(),
          description: v.string().max(JSON_VALUE_MAX_STRING_BYTES),
          title: v.string().max(JSON_VALUE_MAX_STRING_BYTES).optional(),
          mcp: getMcpConfigSchema().optional(),
        }).strict(),
      }).strict(),
      v.object({
        kind: v.literal("prompt"),
        exportNames,
        /** What is shown about a prompt. Its content stays in the project's process. */
        prompt: v.object({
          /** Absent when the project gave no id and discovery names the prompt. */
          id: getNameSchema().optional(),
          description: v.string(),
          suggestion: v.string().optional(),
          mcp: getPromptMCPConfigSchema().optional(),
        }).strict(),
      }).strict(),
    ])).max(4096),
  }).strict();
});
export type WorkerAgentModuleDescription = InferSchema<
  ReturnType<typeof getWorkerAgentModuleDescriptionSchema>
>;
