import { defineSchema } from "#veryfront/schemas/index.ts";
import type { InferSchema, SchemaValidator } from "#veryfront/extensions/schema/index.ts";

export const getModelProviderSchema = defineSchema((v) =>
  v.enum(["openai", "anthropic", "google", "local"] as const)
);

export const getAgentStatusSchema = defineSchema((v) =>
  v.enum(
    [
      "idle",
      "thinking",
      "tool_execution",
      "streaming",
      "completed",
      "error",
    ] as const,
  )
);

export const getMemoryConfigSchema = defineSchema((v) =>
  v.object({
    type: v.enum(["conversation", "buffer", "summary"] as const),
    maxTokens: v.number().int().positive().optional(),
    maxMessages: v.number().int().positive().optional(),
    // Persist history across calls on the agent instance. Defaults to true when
    // a memory config is provided; set false to keep every call isolated.
    enabled: v.boolean().optional(),
  })
);

export const getEdgeConfigSchema = defineSchema((v) =>
  v.object({
    enabled: v.boolean(),
    maxSteps: v.number().int().positive().optional(),
    timeoutMs: v.number().int().positive().optional(),
    streaming: v.boolean().optional(),
  })
);

export const getToolCallPartWithArgsSchema = defineSchema((v) =>
  v.object({
    type: v.string().regex(/^tool-.+$/),
    toolCallId: v.string(),
    toolName: v.string(),
    args: v.record(v.string(), v.unknown()),
    inputText: v.string().optional(),
    providerExecuted: v.boolean().optional(),
    supportsDeferredResults: v.boolean().optional(),
  })
);

export const getToolCallPartWithInputSchema = defineSchema((v) =>
  v.object({
    type: v.string().regex(/^tool-.+$/),
    toolCallId: v.string(),
    toolName: v.string(),
    input: v.record(v.string(), v.unknown()),
    inputText: v.string().optional(),
    providerExecuted: v.boolean().optional(),
    supportsDeferredResults: v.boolean().optional(),
  })
);

export const getToolCallPartSchema = defineSchema((v) =>
  v.union([
    getToolCallPartWithArgsSchema(),
    getToolCallPartWithInputSchema(),
  ])
);

export const getToolResultPartSchema = defineSchema((v) =>
  v.object({
    type: v.literal("tool-result"),
    toolCallId: v.string(),
    toolName: v.string(),
    result: v.unknown(),
    providerExecuted: v.boolean().optional(),
  })
);

/** Compatibility policy for the legacy inline tool-call message part. */
export const AGENT_SCHEMA_LEGACY_TOOL_CALL_PART_POLICY = {
  status: "compatibility-retained",
  legacyShape: '{ type: "tool-call", toolCallId, toolName, args }',
  canonicalShape: 'tool-prefixed message parts with "args" or "input"',
  removalGate:
    "Remove only in a planned breaking release after migration guidance and stored-message backfill coverage exist.",
} as const;

// Helper for the inline tool-call alternative within MessagePartSchema.
// Keep this branch in sync with AGENT_SCHEMA_LEGACY_TOOL_CALL_PART_POLICY.
const inlineToolCallPartShape = (v: SchemaValidator) =>
  v.object({
    type: v.literal("tool-call"),
    toolCallId: v.string(),
    toolName: v.string(),
    args: v.record(v.string(), v.unknown()),
  });

const sourceUrlPartShape = (v: SchemaValidator) =>
  v.object({
    type: v.literal("source-url"),
    sourceId: v.string(),
    url: v.string(),
    title: v.string().optional(),
  });

const sourceDocumentPartShape = (v: SchemaValidator) =>
  v.object({
    type: v.literal("source-document"),
    sourceId: v.string(),
    title: v.string(),
    mediaType: v.string().optional(),
    filename: v.string().optional(),
    page: v.number().int().min(1).optional(),
    passage: v.string().max(2_000).optional(),
  });

const attachmentMetadataFields = (v: SchemaValidator) => ({
  filename: v.string().optional(),
  uploadId: v.string().optional(),
  estimatedTokens: v.number().int().nonnegative().optional(),
  upload_id: v.string().optional(),
  uploadPath: v.string().optional(),
  upload_path: v.string().optional(),
});

export const getMessagePartSchema = defineSchema((v) =>
  v.union([
    v.object({
      type: v.literal("text"),
      text: v.string(),
    }),
    v.object({
      type: v.literal("reasoning"),
      text: v.string().optional(),
      signature: v.string().optional(),
      redactedData: v.string().optional(),
    }),
    getToolCallPartSchema(),
    inlineToolCallPartShape(v),
    getToolResultPartSchema(),
    sourceUrlPartShape(v),
    sourceDocumentPartShape(v),
    v.object({
      type: v.literal("image"),
      url: v.string(),
      mediaType: v.string(),
      ...attachmentMetadataFields(v),
    }),
    v.object({
      type: v.literal("file"),
      url: v.string(),
      mediaType: v.string(),
      ...attachmentMetadataFields(v),
    }),
  ])
);

export const getMessageSchema = defineSchema((v) =>
  v.object({
    id: v.string(),
    role: v.enum(["user", "assistant", "system", "tool"] as const),
    parts: v.array(getMessagePartSchema()),
    timestamp: v.number().int().nonnegative().optional(),
    metadata: v.record(v.string(), v.unknown()).optional(),
  })
);

export const getStreamToolCallSchema = defineSchema((v) =>
  v.object({
    id: v.string(),
    name: v.string(),
    arguments: v.record(v.string(), v.unknown()),
  })
);

export const getToolCallSchema = defineSchema((v) =>
  v.object({
    id: v.string(),
    name: v.string(),
    args: v.record(v.string(), v.unknown()),
    inputText: v.string().optional(),
    status: v.enum(["pending", "executing", "completed", "error"] as const),
    result: v.unknown().optional(),
    error: v.string().optional(),
    executionTime: v.number().nonnegative().optional(),
  })
);

export const getAgentResponseSchema = defineSchema((v) =>
  v.object({
    text: v.string(),
    messages: v.array(getMessageSchema()),
    toolCalls: v.array(getToolCallSchema()),
    status: getAgentStatusSchema(),
    thinking: v.string().optional(),
    // Parsed `outputSchema` value. Typed precisely by `AgentResponse<TOutput>`;
    // the runtime schema only has to accept it.
    data: v.unknown().optional(),
    object: v.unknown().optional(),
    usage: v
      .object({
        promptTokens: v.number().int().nonnegative(),
        completionTokens: v.number().int().nonnegative(),
        totalTokens: v.number().int().nonnegative(),
        cachedInputTokens: v.number().int().nonnegative().optional(),
        cacheCreationInputTokens: v.number().int().nonnegative().optional(),
        cacheCreation1hInputTokens: v.number().int().nonnegative().optional(),
        cacheReadInputTokens: v.number().int().nonnegative().optional(),
        reasoningTokens: v.number().int().nonnegative().optional(),
        billableInputTokens: v.number().int().nonnegative().optional(),
        billableOutputTokens: v.number().int().nonnegative().optional(),
        /** Internal provider cost in USD, not a customer charge. Report usage with `costCredits`. */
        costUsd: v.number().nonnegative().optional(),
        /** Internal provider input cost in USD. Report usage with `costCredits`. */
        providerInputCostUsd: v.number().nonnegative().optional(),
        /** Internal provider output cost in USD. Report usage with `costCredits`. */
        providerOutputCostUsd: v.number().nonnegative().optional(),
        /** Internal provider cost in USD. Report usage with `costCredits`. */
        providerCostUsd: v.number().nonnegative().optional(),
        /** @deprecated No longer populated. Report usage with `costCredits`. */
        veryfrontInputChargeUsd: v.number().nonnegative().optional(),
        /** @deprecated No longer populated. Report usage with `costCredits`. */
        veryfrontOutputChargeUsd: v.number().nonnegative().optional(),
        /** @deprecated No longer populated. Report usage with `costCredits`. */
        veryfrontChargeUsd: v.number().nonnegative().optional(),
        /** @deprecated No longer populated. Report usage with `costCredits`. */
        veryfrontBilledUsd: v.number().nonnegative().optional(),
        costCredits: v.number().nonnegative().optional(),
        costSource: v.enum(["gateway", "missing", "partial"] as const).optional(),
        billingMode: v.enum(["direct", "deferred"] as const).optional(),
        usageCaptureStatus: v.enum(["complete", "partial", "missing"] as const).optional(),
      })
      .optional(),
    metadata: v.record(v.string(), v.unknown()).optional(),
  })
);

export const getAgentContextSchema = defineSchema((v) =>
  v.object({
    agentId: v.string(),
    model: v.string().optional(),
    input: v.union([v.string(), v.array(getMessageSchema())]),
    data: v.record(v.string(), v.unknown()).optional(),
    platform: v.any(), // Platform type is complex
    metadata: v.record(v.string(), v.unknown()).optional(),
  })
);

// Inferred types
/** Public API contract for model provider. */
export type ModelProvider = InferSchema<ReturnType<typeof getModelProviderSchema>>;
/** Public API contract for agent status. */
export type AgentStatus = InferSchema<ReturnType<typeof getAgentStatusSchema>>;
/** Configuration used by memory. */
export type MemoryConfig = InferSchema<ReturnType<typeof getMemoryConfigSchema>>;
/** Configuration used by edge. */
export type EdgeConfig = InferSchema<ReturnType<typeof getEdgeConfigSchema>>;
/** Tool-call message part that stores arguments. */
export type ToolCallPartWithArgs = InferSchema<ReturnType<typeof getToolCallPartWithArgsSchema>>;
/** Tool-call message part that stores input. */
export type ToolCallPartWithInput = InferSchema<ReturnType<typeof getToolCallPartWithInputSchema>>;
/** Agent message part for a tool call. */
export type ToolCallPart = InferSchema<ReturnType<typeof getToolCallPartSchema>>;
/** Agent message part for a tool result. */
export type ToolResultPart = InferSchema<ReturnType<typeof getToolResultPartSchema>>;
/** Public API contract for message part. */
export type MessagePart = InferSchema<ReturnType<typeof getMessagePartSchema>>;
/** Message exchanged with an agent. */
export type Message = InferSchema<ReturnType<typeof getMessageSchema>>;
/** Public API contract for stream tool call. */
export type StreamToolCall = InferSchema<ReturnType<typeof getStreamToolCallSchema>>;
/** Public API contract for tool call. */
export type ToolCall = InferSchema<ReturnType<typeof getToolCallSchema>>;
/** Response payload for agent, before structured-output typing. */
export type BaseAgentResponse = InferSchema<ReturnType<typeof getAgentResponseSchema>>;

/**
 * Optional presence and type of structured aliases for a given output type.
 *
 * `never` is the no-`outputSchema` case and yields no value. A configured
 * schema may still omit both aliases when max-step parsing fails; the detail is
 * recorded in `metadata.outputSchemaError`. `any` is the erasure used by slots
 * that hold agents of any output type and remains assignable from every branch.
 */
type AgentResponseObject<TOutput> = [TOutput] extends [never]
  ? { data?: undefined; object?: undefined }
  : 0 extends 1 & TOutput ? { data?: unknown; object?: unknown }
  : { data?: TOutput; object?: TOutput };

/**
 * Response payload for agent.
 *
 * `TOutput` is the type parsed out of the agent's `outputSchema`. Without one,
 * the response carries no `object`.
 */
// deno-lint-ignore no-explicit-any -- generic erasure: must accept any concrete AgentResponse instantiation
export type AgentResponse<TOutput = any> =
  & BaseAgentResponse
  & AgentResponseObject<TOutput>;
/** Context for agent. */
export type AgentContext = InferSchema<ReturnType<typeof getAgentContextSchema>>;
