import type { Agent, AgentMessage as Message, AgentResponse } from "#veryfront/agent";
import { generateAgentRequest } from "#veryfront/agent/factory.ts";
import { fromError, getErrorMessage } from "#veryfront/errors";
import type { HandlerContext } from "#veryfront/types";
import { serverLogger } from "#veryfront/utils";
import { defineSchema, lazySchema } from "#veryfront/schemas/index.ts";
import type { InferSchema } from "#veryfront/extensions/schema/index.ts";
import {
  getAgent as getRegisteredAgent,
  getAllAgentIds as getRegisteredAgentIds,
} from "../agent/composition/composition.ts";
import type { RuntimeAgentDiscoveryDeps } from "./control-plane.ts";
import { isAgentIsolationEnabled } from "#veryfront/security/sandbox/worker-pool.ts";
import { assertWorkerAgentSupported } from "#veryfront/agent/hosted/worker-agent-stand-ins.ts";
import {
  assertAgentsListable,
  assertModulesDescribed,
  discoverProjectAgents,
} from "#veryfront/server/handlers/request/api/project-agents.ts";
import { ensureProjectDiscovery as ensureProjectDiscoveryForProject } from "#veryfront/server/handlers/request/api/project-discovery.ts";

const logger = serverLogger.component("channels-invoke");

const getRawHistoryPartSchema = defineSchema((v) =>
  v.object({
    type: v.string(),
  }).passthrough()
);
const _rawHistoryPartSchema = lazySchema(getRawHistoryPartSchema);

const getChannelAttachmentSchema = defineSchema((v) =>
  v.object({
    id: v.string(),
    kind: v.enum(["image", "file"]),
    filename: v.string().optional(),
    mediaType: v.string().optional(),
    privateUrl: v.string().optional(),
  })
);

const getChannelInvokeHistoryMessageSchema = defineSchema((v) =>
  v.object({
    id: v.string(),
    role: v.enum(["user", "assistant", "system", "tool"] as const),
    parts: v.array(getRawHistoryPartSchema()),
    metadata: v.record(v.string(), v.unknown()).optional(),
    createdAt: v.string().optional(),
  })
);

const getChannelInvokeRequestWireSchema = defineSchema((v) =>
  v.object({
    dispatchId: v.string().min(1),
    conversationId: v.string().min(1),
    projectId: v.string().min(1),
    assistantId: v.string().min(1),
    platform: v.literal("slack"),
    inboundMessage: v.object({
      text: v.string(),
      userId: v.string(),
      userName: v.string(),
      isDirectMessage: v.boolean(),
      attachments: v.array(getChannelAttachmentSchema()).optional(),
    }),
    conversationHistory: v.array(getChannelInvokeHistoryMessageSchema()),
    generation: v.object({
      maxResponseTokens: v.number().int().positive().max(16384).optional(),
    }).optional(),
  })
);

/** Zod schema for get channel invoke request. */
export const getChannelInvokeRequestSchema = getChannelInvokeRequestWireSchema;
/** Zod schema for channel invoke request. */
export const ChannelInvokeRequestSchema = lazySchema(getChannelInvokeRequestSchema);

/** Zod schema for get channel assistants request. */
export const getChannelAssistantsRequestSchema = defineSchema((v) =>
  v.object({
    requestId: v.string().min(1),
    projectId: v.string().min(1),
    platform: v.literal("slack"),
  })
);
/** Zod schema for channel assistants request. */
export const ChannelAssistantsRequestSchema = lazySchema(getChannelAssistantsRequestSchema);

/** Zod schema for get channel assistant. */
export const getChannelAssistantSchema = defineSchema((v) =>
  v.object({
    id: v.string().min(1),
    name: v.string().min(1),
    description: v.string().nullable().optional(),
    model: v.string().nullable().optional(),
  })
);
/** Zod schema for channel assistant. */
export const ChannelAssistantSchema = lazySchema(getChannelAssistantSchema);

/** Zod schema for get channel assistants response. */
export const getChannelAssistantsResponseSchema = defineSchema((v) =>
  v.object({
    assistants: v.array(getChannelAssistantSchema()),
  })
);
/** Zod schema for channel assistants response. */
export const ChannelAssistantsResponseSchema = lazySchema(getChannelAssistantsResponseSchema);

const getChannelTextPartSchema = defineSchema((v) =>
  v.object({
    type: v.literal("text"),
    text: v.string(),
  })
);
const channelTextPartSchema = lazySchema(getChannelTextPartSchema);

const getChannelToolCallPartSchema = defineSchema((v) =>
  v.object({
    type: v.literal("tool_call"),
    id: v.string(),
    name: v.string(),
    input: v.record(v.string(), v.unknown()),
    state: v.enum(["streaming", "pending", "completed", "error"]),
  })
);
const channelToolCallPartSchema = lazySchema(getChannelToolCallPartSchema);

const getChannelToolResultPartSchema = defineSchema((v) =>
  v.object({
    type: v.literal("tool_result"),
    tool_call_id: v.string(),
    output: v.unknown(),
    is_error: v.boolean().optional(),
  })
);
const channelToolResultPartSchema = lazySchema(getChannelToolResultPartSchema);

const getChannelReasoningPartSchema = defineSchema((v) =>
  v.object({
    type: v.literal("reasoning"),
    text: v.string(),
  })
);
const channelReasoningPartSchema = lazySchema(getChannelReasoningPartSchema);

const getChannelErrorPartSchema = defineSchema((v) =>
  v.object({
    type: v.literal("error"),
    code: v.string(),
    message: v.string(),
  })
);
const _channelErrorPartSchema = lazySchema(getChannelErrorPartSchema);

/** Zod schema for get channel response part. */
export const getChannelResponsePartSchema = defineSchema((v) =>
  v.discriminatedUnion("type", [
    getChannelTextPartSchema(),
    getChannelToolCallPartSchema(),
    getChannelToolResultPartSchema(),
    getChannelReasoningPartSchema(),
    getChannelErrorPartSchema(),
  ])
);
/** Zod schema for channel response part. */
export const ChannelResponsePartSchema = lazySchema(getChannelResponsePartSchema);

/** Zod schema for get channel invoke response. */
export const getChannelInvokeResponseSchema = defineSchema((v) =>
  v.object({
    ignored: v.boolean(),
    responseParts: v.array(getChannelResponsePartSchema()).optional(),
    tokenUsage: v.object({
      inputTokens: v.number().int().nonnegative().optional(),
      outputTokens: v.number().int().nonnegative().optional(),
      totalTokens: v.number().int().nonnegative().optional(),
      cachedInputTokens: v.number().int().nonnegative().optional(),
      cacheCreationInputTokens: v.number().int().nonnegative().optional(),
      cacheCreation1hInputTokens: v.number().int().nonnegative().optional(),
      cacheReadInputTokens: v.number().int().nonnegative().optional(),
      reasoningTokens: v.number().int().nonnegative().optional(),
    }).optional(),
    error: v.object({
      code: v.enum(["provider_error", "internal_error"]),
      retryable: v.boolean(),
    }).optional(),
  })
);
/** Zod schema for channel invoke response. */
export const ChannelInvokeResponseSchema = lazySchema(getChannelInvokeResponseSchema);

/** Request payload for channel invoke. */
export type ChannelInvokeRequest = InferSchema<ReturnType<typeof getChannelInvokeRequestSchema>>;
/** Response payload for channel invoke. */
export type ChannelInvokeResponse = InferSchema<ReturnType<typeof getChannelInvokeResponseSchema>>;
/** Request payload for channel assistants. */
export type ChannelAssistantsRequest = InferSchema<
  ReturnType<typeof getChannelAssistantsRequestSchema>
>;
/** Response payload for channel assistants. */
export type ChannelAssistantsResponse = InferSchema<
  ReturnType<typeof getChannelAssistantsResponseSchema>
>;

/** Public API contract for channel response part. */
type ChannelResponsePart = InferSchema<ReturnType<typeof getChannelResponsePartSchema>>;
/** Public API contract for channel invoke deps. */
export interface ChannelInvokeDeps extends RuntimeAgentDiscoveryDeps {}

/** Shared default channel invoke deps value. */
export const defaultChannelInvokeDeps: ChannelInvokeDeps = {
  ensureProjectDiscovery: ensureProjectDiscoveryForProject,
  getAgent: getRegisteredAgent,
  getAllAgentIds: getRegisteredAgentIds,
};

/** List channel assistants. */
export async function listChannelAssistants(
  ctx: HandlerContext,
  deps: ChannelInvokeDeps,
): Promise<ChannelAssistantsResponse> {
  // Read the four fields from config directly: the full runtime listing would
  // render each agent's prompt starters, which this response never includes.
  assertAgentsListable(
    await discoverProjectAgents(ctx, (context) => deps.ensureProjectDiscovery(context)),
  );
  const assistants = deps.getAllAgentIds()
    .flatMap((id) => {
      const config = deps.getAgent(id)?.config;
      if (!config) return [];
      return [ChannelAssistantSchema.parse({
        id,
        name: typeof config.name === "string" && config.name.trim().length > 0 ? config.name : id,
        description: typeof config.description === "string" ? config.description : null,
        model: config.model ?? null,
      })];
    })
    .sort((left, right) => left.name.localeCompare(right.name));

  return ChannelAssistantsResponseSchema.parse({ assistants });
}
export { verifyDispatchJws, verifyDispatchJwsSignature } from "./control-plane.ts";

function normalizeConversationPart(
  part: InferSchema<ReturnType<typeof getRawHistoryPartSchema>>,
  toolNamesById: ReadonlyMap<string, string> = new Map(),
): Message["parts"][number] | null {
  if (part.type === "text" && typeof part.text === "string") {
    return { type: "text", text: part.text };
  }

  if (
    part.type === "tool_call" &&
    typeof part.id === "string" &&
    typeof part.name === "string" &&
    part.input &&
    typeof part.input === "object" &&
    !Array.isArray(part.input)
  ) {
    return {
      type: `tool-${part.name}`,
      toolCallId: part.id,
      toolName: part.name,
      args: part.input as Record<string, unknown>,
    };
  }

  if (part.type === "tool_result" && typeof part.tool_call_id === "string") {
    return {
      type: "tool-result",
      toolCallId: part.tool_call_id,
      toolName: typeof part.tool_name === "string"
        ? part.tool_name
        : toolNamesById.get(part.tool_call_id) ?? "unknown",
      result: "output" in part ? part.output : undefined,
    };
  }

  return null;
}

/** Normalizes conversation history for runtime. */
export function normalizeConversationHistoryForRuntime(
  messages: ChannelInvokeRequest["conversationHistory"],
): Message[] {
  const toolNamesById = new Map<string, string>();

  return messages.map((message): Message => {
    if (message.role === "user" || message.role === "system") {
      toolNamesById.clear();
    }

    const parts = message.parts
      .map((part) => {
        const normalizedPart = normalizeConversationPart(part, toolNamesById);
        if (
          normalizedPart?.type !== "tool-result" && normalizedPart && "toolCallId" in normalizedPart
        ) {
          toolNamesById.set(normalizedPart.toolCallId, normalizedPart.toolName);
        }
        return normalizedPart;
      })
      .filter((part): part is NonNullable<typeof part> => part !== null);

    return {
      id: message.id,
      role: message.role,
      parts,
      ...(message.createdAt ? { timestamp: Date.parse(message.createdAt) || undefined } : {}),
      ...(message.metadata ? { metadata: message.metadata } : {}),
    };
  });
}

/** Resolves channel invoke agent. */
export function resolveChannelInvokeAgent(
  assistantId: string,
  deps: Pick<ChannelInvokeDeps, "getAgent">,
): Agent | undefined {
  return deps.getAgent(assistantId);
}

function toChannelToolCallState(status: string): "pending" | "completed" | "error" {
  switch (status) {
    case "completed":
      return "completed";
    case "error":
      return "error";
    default:
      return "pending";
  }
}

function convertAssistantPartToChannelResponsePart(
  part: Message["parts"][number],
  knownToolCallIds: Set<string>,
): ChannelResponsePart | null {
  if (part.type === "text" && "text" in part) {
    return channelTextPartSchema.parse({
      type: "text",
      text: part.text,
    });
  }

  // A tool-call part carries `toolCallId`; `tool-result` and any future
  // `tool-*` parts that aren't calls do not. The structural check guards
  // against misclassifying new `tool-*` part types as tool calls.
  const isToolCallPart = (
    part.type === "tool-call" ||
    (part.type.startsWith("tool-") && part.type !== "tool-result")
  ) && "toolCallId" in part;
  if (
    isToolCallPart &&
    "toolCallId" in part &&
    "toolName" in part &&
    !knownToolCallIds.has(part.toolCallId)
  ) {
    return channelToolCallPartSchema.parse({
      type: "tool_call",
      id: part.toolCallId,
      name: part.toolName,
      input: "args" in part ? part.args : ("input" in part ? part.input : {}),
      state: "pending",
    });
  }

  return null;
}

function findLastAssistantMessage(messages: Message[]): Message | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "assistant") {
      return messages[index];
    }
  }

  return undefined;
}

/** Builds channel response parts. */
export function buildChannelResponseParts(response: AgentResponse): ChannelResponsePart[] {
  const responseParts: ChannelResponsePart[] = [];
  const knownToolCallIds = new Set<string>();

  if (response.thinking?.trim()) {
    responseParts.push(channelReasoningPartSchema.parse({
      type: "reasoning",
      text: response.thinking,
    }));
  }

  for (const toolCall of response.toolCalls) {
    knownToolCallIds.add(toolCall.id);
    responseParts.push(channelToolCallPartSchema.parse({
      type: "tool_call",
      id: toolCall.id,
      name: toolCall.name,
      input: toolCall.args,
      state: toChannelToolCallState(toolCall.status),
    }));

    if (toolCall.status === "completed" || toolCall.status === "error") {
      responseParts.push(channelToolResultPartSchema.parse({
        type: "tool_result",
        tool_call_id: toolCall.id,
        output: toolCall.status === "error"
          ? { error: toolCall.error ?? "Tool execution failed" }
          : toolCall.result,
        ...(toolCall.status === "error" ? { is_error: true } : {}),
      }));
    }
  }

  const lastAssistantMessage = findLastAssistantMessage(response.messages);
  if (lastAssistantMessage) {
    for (const part of lastAssistantMessage.parts) {
      const converted = convertAssistantPartToChannelResponsePart(part, knownToolCallIds);
      if (converted) {
        responseParts.push(converted);
      }
    }
  } else if (response.text.trim()) {
    responseParts.push(channelTextPartSchema.parse({
      type: "text",
      text: response.text,
    }));
  }

  return responseParts;
}

function classifyChannelInvokeError(error: unknown): ChannelInvokeResponse["error"] {
  const veryfrontError = fromError(error);

  if (veryfrontError?.type === "no_ai_available") {
    return { code: "provider_error", retryable: false };
  }

  if (veryfrontError?.type === "api" || veryfrontError?.type === "network") {
    return { code: "provider_error", retryable: true };
  }

  return { code: "internal_error", retryable: true };
}

/** Why the project's process cannot run this agent, if it cannot. Another attempt will not help. */
function describeAgentRefusal(agent: Agent): string | undefined {
  if (!isAgentIsolationEnabled()) return undefined;
  try {
    assertWorkerAgentSupported(agent);
    return undefined;
  } catch (error) {
    return getErrorMessage(error);
  }
}

/** Execute channel invoke. */
export async function executeChannelInvoke(
  payload: ChannelInvokeRequest,
  ctx: HandlerContext,
  deps: ChannelInvokeDeps,
): Promise<ChannelInvokeResponse> {
  const discovery = await discoverProjectAgents(
    ctx,
    (context) => deps.ensureProjectDiscovery(context),
  );

  const agent = resolveChannelInvokeAgent(payload.assistantId, deps);
  if (!agent) {
    assertModulesDescribed(discovery, ["agent"]);
    logger.error("Channel invoke could not resolve a runtime agent for the request", {
      requestedAssistantId: payload.assistantId,
      discoveredAgentIds: deps.getAllAgentIds(),
      projectSlug: ctx.projectSlug,
      projectId: ctx.projectId,
    });
    return {
      ignored: false,
      error: {
        code: "internal_error",
        retryable: false,
      },
    };
  }

  // The agent would run without a tool that is missing here.
  assertModulesDescribed(discovery, ["tool"]);
  const refusal = describeAgentRefusal(agent);
  if (refusal !== undefined) {
    logger.warn("Channel invoke refused an agent the project's process cannot fully run", {
      reason: refusal,
      projectSlug: ctx.projectSlug,
      projectId: ctx.projectId,
      dispatchId: payload.dispatchId,
    });
    return ChannelInvokeResponseSchema.parse({
      ignored: false,
      responseParts: [{ type: "error", code: "agent_not_supported", message: refusal }],
      error: { code: "internal_error", retryable: false },
    });
  }

  const normalizedHistory = normalizeConversationHistoryForRuntime(payload.conversationHistory);
  try {
    const result = await generateAgentRequest(agent, {
      input: normalizedHistory,
      context: {
        requestId: payload.dispatchId,
        dispatchId: payload.dispatchId,
        conversationId: payload.conversationId,
        projectId: payload.projectId,
        assistantId: payload.assistantId,
        channel: payload.inboundMessage,
      },
      ...(payload.generation?.maxResponseTokens
        ? {
          maxOutputTokens: payload.generation.maxResponseTokens,
        }
        : {}),
    });

    return ChannelInvokeResponseSchema.parse({
      ignored: false,
      responseParts: buildChannelResponseParts(result),
      tokenUsage: result.usage
        ? {
          inputTokens: result.usage.promptTokens,
          outputTokens: result.usage.completionTokens,
          totalTokens: result.usage.totalTokens,
          ...(typeof result.usage.cachedInputTokens === "number"
            ? { cachedInputTokens: result.usage.cachedInputTokens }
            : {}),
          ...(typeof result.usage.cacheCreationInputTokens === "number"
            ? { cacheCreationInputTokens: result.usage.cacheCreationInputTokens }
            : {}),
          ...(typeof result.usage.cacheCreation1hInputTokens === "number"
            ? { cacheCreation1hInputTokens: result.usage.cacheCreation1hInputTokens }
            : {}),
          ...(typeof result.usage.cacheReadInputTokens === "number"
            ? { cacheReadInputTokens: result.usage.cacheReadInputTokens }
            : {}),
          ...(typeof result.usage.reasoningTokens === "number"
            ? { reasoningTokens: result.usage.reasoningTokens }
            : {}),
        }
        : undefined,
    });
  } catch (error) {
    logger.error("Channel invoke runtime execution failed", {
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
      projectSlug: ctx.projectSlug,
      projectId: ctx.projectId,
      dispatchId: payload.dispatchId,
    });

    return {
      ignored: false,
      error: classifyChannelInvokeError(error),
    };
  }
}
