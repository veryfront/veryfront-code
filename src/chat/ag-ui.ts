/**
 * AG-UI event schemas, decoding and message conversion for chat.
 *
 * @module chat/ag-ui
 * @beta
 */
import { toolApprovalStreamEvent } from "./tool-approval.ts";
import {
  mergeToolInputDelta,
  parseToolInputObject,
} from "#veryfront/agent/streaming/tool-input.ts";
import {
  formatToolErrorText,
  isRecord,
  mapFinishReason,
  parseSerializedToolResult,
  toRenderableCustomChunk,
} from "./ag-ui-helpers.ts";
import type { ChatStreamEvent } from "./protocol.ts";
// From the leaf, not `provider-errors.ts`: this module is a client bundle entry.
import { CREDIT_LIMIT_KINDS, isCreditLimitKind } from "./credit-limit.ts";
import { normalizeToolDisplay } from "#veryfront/tool/display.ts";
import {
  isCommentOnlySseFrame,
  MAX_SSE_FRAME_CHARS,
  normalizeNewlines,
  pendingSseSeparatorLength,
  splitSseFrames,
} from "#veryfront/utils/sse-frames.ts";
import type { ChatUiMessage, ChatUiMessagePart } from "./types.ts";
import { tryResolve } from "#veryfront/extensions/contracts.ts";
import { defineSchema } from "#veryfront/schemas/define.ts";
import type { InferSchema, SchemaValidator } from "#veryfront/extensions/schema/index.ts";

type JsonPatchOperation = {
  op: "add" | "remove" | "replace" | "move" | "copy" | "test";
  path: string;
  from?: string;
  value?: unknown;
};

/** State for tool call. */
type ToolCallState = {
  toolName: string;
  argsText: string;
};

/** Public API contract for AG-UI runtime tool call. */
export type AgUiRuntimeToolCall = {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
};

/** Message shape for AG-UI runtime. */
export type AgUiRuntimeMessage =
  | {
    id: string;
    role: "system";
    content: string;
  }
  | {
    id: string;
    role: "user";
    content: string;
  }
  | {
    id: string;
    role: "assistant";
    content?: string;
    toolCalls?: AgUiRuntimeToolCall[];
  }
  | {
    id: string;
    role: "tool";
    toolCallId: string;
    content: string;
    error?: string;
  };

/** Event emitted for parsed sse. */
export type ParsedSseEvent = {
  id: number | null;
  event: string | null;
  data: string;
};

/** Event emitted for AG-UI decoded. */
export type AgUiDecodedEvent = {
  eventId: number | null;
  wireEvent: AgUiWireEvent;
  chatEvents: ChatStreamEvent[];
};

/** Public API contract for AG-UI decoded chunk. */
export type AgUiDecodedChunk = {
  events: AgUiDecodedEvent[];
  remainder: string;
};

/** Public API contract for AG-UI decoder validation mode. */
export type AgUiDecoderValidationMode = "permissive" | "strict";

/** Default maximum characters retained for one AG-UI SSE frame. */
export const DEFAULT_AG_UI_MAX_FRAME_CHARS = MAX_SSE_FRAME_CHARS;

/** State for AG-UI chat event decoder. */
export type AgUiChatEventDecoderState = {
  remainder: string;
  lastEventId: number;
  maxFrameChars: number;
  toolCalls: Map<string, ToolCallState>;
  reasoningFallbackIndex: number;
  activeFallbackReasoningPartId: string | null;
  validationMode: AgUiDecoderValidationMode;
  onInvalidJson: ((details: { eventName: string | null; dataLength: number }) => void) | null;
};

const AG_UI_WIRE_EVENT_NAMES = [
  "RunStarted",
  "Custom",
  "TextMessageStart",
  "TextMessageContent",
  "TextMessageEnd",
  "ToolCallStart",
  "ToolCallArgs",
  "ToolCallChunk",
  "ToolCallEnd",
  "ToolCallResult",
  "ToolCallStatusChanged",
  "StateSnapshot",
  "MessagesSnapshot",
  "ReasoningMessageStart",
  "ReasoningMessageContent",
  "ReasoningMessageEnd",
  "StateDelta",
  "InputRequestCreated",
  "InputRequestUpdated",
  "ChildRunStatusChanged",
  "UrlCited",
  "DocumentCited",
  "FileAttached",
  "RuntimeEventRecorded",
  "RunFinished",
  "RunError",
] as const;

const AG_UI_WIRE_EVENT_NAME_SET = new Set<string>(AG_UI_WIRE_EVENT_NAMES);

type AgUiWireEventNameLiteral = typeof AG_UI_WIRE_EVENT_NAMES[number];

/** Zod schema for get AG-UI run finished metadata. */
export const getAgUiRunFinishedMetadataSchema = defineSchema((v) =>
  v.object({
    provider: v.string().optional(),
    model: v.string().optional(),
    inputTokens: v.number().int().nonnegative().optional(),
    outputTokens: v.number().int().nonnegative().optional(),
    totalTokens: v.number().int().nonnegative().optional(),
    cachedInputTokens: v.number().int().nonnegative().optional(),
    cacheCreationInputTokens: v.number().int().nonnegative().optional(),
    cacheCreation1hInputTokens: v.number().int().nonnegative().optional(),
    cacheReadInputTokens: v.number().int().nonnegative().optional(),
    reasoningTokens: v.number().int().nonnegative().optional(),
    finishReason: v.string().optional(),
    providerRequestId: v.string().optional(),
  })
);

/** Zod schema for get AG-UI snapshot tool call. */
export const getAgUiSnapshotToolCallSchema = defineSchema((v) =>
  v.object({
    id: v.string().min(1),
    type: v.literal("function"),
    function: v.object({
      name: v.string().min(1),
      arguments: v.string(),
    }),
    encryptedValue: v.string().optional(),
  })
);

const getAgUiUserInputContentSchema = defineSchema((v) =>
  v.discriminatedUnion("type", [
    v.object({
      type: v.literal("text"),
      text: v.string(),
    }),
    v.object({
      type: v.literal("binary"),
      mimeType: v.string(),
      id: v.string().optional(),
      url: v.string().optional(),
      data: v.string().optional(),
      filename: v.string().optional(),
    }),
  ])
);

/** Zod schema for get AG-UI snapshot message. */
export const getAgUiSnapshotMessageSchema = defineSchema((v) =>
  v.discriminatedUnion("role", [
    v.object({
      id: v.string(),
      role: v.literal("assistant"),
      content: v.string().optional(),
      name: v.string().optional(),
      encryptedValue: v.string().optional(),
      toolCalls: v.array(getAgUiSnapshotToolCallSchema()).optional(),
    }),
    v.object({
      id: v.string(),
      role: v.literal("user"),
      content: v.union([v.string(), v.array(getAgUiUserInputContentSchema())]),
      name: v.string().optional(),
      encryptedValue: v.string().optional(),
    }),
    v.object({
      id: v.string(),
      role: v.literal("tool"),
      toolCallId: v.string(),
      content: v.string(),
      error: v.string().optional(),
      encryptedValue: v.string().optional(),
    }),
    v.object({
      id: v.string(),
      role: v.literal("reasoning"),
      content: v.string(),
      name: v.string().optional(),
      encryptedValue: v.string().optional(),
    }),
  ])
);

/** Zod schema for get AG-UI wire event name. */
export const getAgUiWireEventNameSchema = defineSchema((v) => v.enum(AG_UI_WIRE_EVENT_NAMES));

function parseRuntimeToolInput(rawArguments: string): unknown {
  try {
    return JSON.parse(rawArguments);
  } catch {
    return { raw: rawArguments };
  }
}

function parseRuntimeToolOutput(rawContent: string): unknown {
  try {
    return JSON.parse(rawContent);
  } catch {
    return rawContent;
  }
}

function createRuntimeSystemMessage(
  message: Extract<AgUiRuntimeMessage, { role: "system" }>,
): ChatUiMessage {
  return {
    id: message.id,
    role: "system",
    parts: [{ type: "text", text: message.content }],
  };
}

function createRuntimeUserMessage(
  message: Extract<AgUiRuntimeMessage, { role: "user" }>,
): ChatUiMessage {
  return {
    id: message.id,
    role: "user",
    parts: [{ type: "text", text: message.content }],
  };
}

function createRuntimeAssistantMessage(
  message: Extract<AgUiRuntimeMessage, { role: "assistant" }>,
): ChatUiMessage | null {
  const parts: ChatUiMessagePart[] = [];

  if (typeof message.content === "string" && message.content.trim().length > 0) {
    parts.push({ type: "text", text: message.content });
  }

  for (const toolCall of message.toolCalls ?? []) {
    parts.push({
      type: "dynamic-tool",
      toolName: toolCall.function.name,
      toolCallId: toolCall.id,
      input: parseRuntimeToolInput(toolCall.function.arguments),
      state: "input-available",
    });
  }

  if (parts.length === 0) {
    return null;
  }

  return {
    id: message.id,
    role: "assistant",
    parts,
  };
}

function buildResolvedRuntimeToolPart(input: {
  toolName: string;
  toolCallId: string;
  toolInput: unknown;
  title?: string;
  providerExecuted?: boolean;
  error?: string;
  content: string;
}): ChatUiMessagePart {
  if (typeof input.error === "string" && input.error.length > 0) {
    return {
      type: "dynamic-tool",
      toolName: input.toolName,
      toolCallId: input.toolCallId,
      ...(input.title ? { title: input.title } : {}),
      ...(input.providerExecuted !== undefined ? { providerExecuted: input.providerExecuted } : {}),
      input: input.toolInput,
      state: "output-error",
      errorText: input.error,
    };
  }

  return {
    type: "dynamic-tool",
    toolName: input.toolName,
    toolCallId: input.toolCallId,
    ...(input.title ? { title: input.title } : {}),
    ...(input.providerExecuted !== undefined ? { providerExecuted: input.providerExecuted } : {}),
    input: input.toolInput,
    state: "output-available",
    output: parseRuntimeToolOutput(input.content),
  };
}

function applyRuntimeToolResultMessage(
  messages: ChatUiMessage[],
  message: Extract<AgUiRuntimeMessage, { role: "tool" }>,
): void {
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex -= 1) {
    const currentMessage = messages[messageIndex];
    if (!currentMessage || currentMessage.role !== "assistant") {
      continue;
    }

    const partIndex = currentMessage.parts.findIndex(
      (part) =>
        part.type === "dynamic-tool" &&
        part.toolCallId === message.toolCallId &&
        (part.state === "input-available" || part.state === "input-streaming"),
    );

    if (partIndex === -1) {
      continue;
    }

    const part = currentMessage.parts[partIndex];
    if (!part || part.type !== "dynamic-tool") {
      continue;
    }

    currentMessage.parts.splice(
      partIndex,
      1,
      buildResolvedRuntimeToolPart({
        toolName: part.toolName,
        toolCallId: part.toolCallId,
        ...(part.title ? { title: part.title } : {}),
        ...(part.providerExecuted !== undefined ? { providerExecuted: part.providerExecuted } : {}),
        toolInput: part.input,
        error: message.error,
        content: message.content,
      }),
    );
    return;
  }

  messages.push({
    id: message.id,
    role: "assistant",
    parts: [
      buildResolvedRuntimeToolPart({
        toolName: "unknown",
        toolCallId: message.toolCallId,
        toolInput: {},
        error: message.error,
        content: message.content,
      }),
    ],
  });
}

/** Map AG-UI runtime messages to chat UI messages. */
export function mapAgUiRuntimeMessagesToChatUiMessages(
  messages: AgUiRuntimeMessage[],
): ChatUiMessage[] {
  const mappedMessages: ChatUiMessage[] = [];

  for (const message of messages) {
    switch (message.role) {
      case "system":
        mappedMessages.push(createRuntimeSystemMessage(message));
        break;

      case "user":
        mappedMessages.push(createRuntimeUserMessage(message));
        break;

      case "assistant": {
        const assistantMessage = createRuntimeAssistantMessage(message);
        if (assistantMessage) {
          mappedMessages.push(assistantMessage);
        }
        break;
      }

      case "tool":
        applyRuntimeToolResultMessage(mappedMessages, message);
        break;
    }
  }

  return mappedMessages;
}

/** Zod schema for get AG-UI wire event. */
export const getAgUiWireEventSchema = defineSchema((v) =>
  v.discriminatedUnion("eventName", [
    v.object({
      eventName: v.literal("RunStarted"),
      payload: v.object({
        runId: v.string().optional(),
        threadId: v.string().optional(),
        agentId: v.string().optional(),
        agentName: v.string().optional(),
        agent_avatar_url: v.string().url().optional(),
      }),
    }),
    v.object({
      eventName: v.literal("Custom"),
      payload: v.object({ name: v.string(), value: v.unknown() }),
    }),
    v.object({
      eventName: v.literal("TextMessageStart"),
      payload: v.object({
        messageId: v.string().min(1),
        contentId: v.string().min(1),
        role: v.string().optional(),
      }),
    }),
    v.object({
      eventName: v.literal("TextMessageContent"),
      payload: v.object({
        messageId: v.string().min(1),
        contentId: v.string().min(1),
        delta: v.string(),
      }),
    }),
    v.object({
      eventName: v.literal("TextMessageEnd"),
      payload: v.object({
        messageId: v.string().min(1),
        contentId: v.string().min(1),
      }),
    }),
    v.object({
      eventName: v.literal("ToolCallStart"),
      payload: v.object({
        toolCallId: v.string().min(1),
        toolCallName: v.string().min(1),
        // Declared state labels travel with the call; the browser has no other
        // source for them. Validated loosely here and normalized on the way out.
        display: v.unknown().optional(),
      }).passthrough(),
    }),
    v.object({
      eventName: v.literal("ToolCallArgs"),
      payload: v.object({ toolCallId: v.string().min(1), delta: v.string() }),
    }),
    v.object({
      eventName: v.literal("ToolCallChunk"),
      payload: v.object({ toolCallId: v.string().min(1), delta: v.string() }),
    }),
    v.object({
      eventName: v.literal("ToolCallEnd"),
      payload: v.object({ toolCallId: v.string().min(1) }),
    }),
    v.object({
      eventName: v.literal("ToolCallResult"),
      payload: v.object({
        messageId: v.string().min(1).optional(),
        toolCallId: v.string().min(1),
        input: v.unknown().optional(),
        content: v.unknown().optional(),
        result: v.unknown().optional(),
        role: v.literal("tool").optional(),
        isError: v.boolean().optional(),
      }),
    }),
    v.object({
      eventName: v.literal("StateSnapshot"),
      payload: v.object({ snapshot: v.record(v.string(), v.unknown()) }),
    }),
    v.object({
      eventName: v.literal("MessagesSnapshot"),
      payload: v.object({ messages: v.array(getAgUiSnapshotMessageSchema()) }),
    }),
    v.object({
      eventName: v.literal("ReasoningMessageStart"),
      payload: v.object({
        id: v.string().optional(),
        messageId: v.string().min(1).optional(),
        contentId: v.string().min(1).optional(),
        role: v.string().optional(),
      }),
    }),
    v.object({
      eventName: v.literal("ReasoningMessageContent"),
      payload: v.object({
        id: v.string().optional(),
        messageId: v.string().min(1).optional(),
        contentId: v.string().min(1).optional(),
        delta: v.string(),
      }),
    }),
    v.object({
      eventName: v.literal("ReasoningMessageEnd"),
      payload: v.object({
        id: v.string().optional(),
        messageId: v.string().min(1).optional(),
        contentId: v.string().min(1).optional(),
      }),
    }),
    v.object({
      eventName: v.literal("StateDelta"),
      payload: v.object({
        delta: v.union([
          v.record(v.string(), v.unknown()),
          v.array(
            v.object({
              op: v.enum(["add", "remove", "replace", "move", "copy", "test"]),
              path: v.string().min(1),
              from: v.string().min(1).optional(),
              value: v.unknown().optional(),
            }),
          ),
        ]),
      }),
    }),
    v.object({
      eventName: v.literal("ToolCallStatusChanged"),
      payload: v.object({
        toolCallId: v.string().min(1),
        status: v.string().min(1),
        toolCallName: v.string().nullable().optional(),
      }).passthrough(),
    }),
    v.object({
      eventName: v.literal("InputRequestCreated"),
      payload: v.object({
        inputRequest: v.object({ id: v.string().min(1) }).passthrough(),
      }).passthrough(),
    }),
    v.object({
      eventName: v.literal("InputRequestUpdated"),
      payload: v.object({
        inputRequest: v.object({ id: v.string().min(1) }).passthrough(),
      }).passthrough(),
    }),
    v.object({
      eventName: v.literal("ChildRunStatusChanged"),
      payload: v.object({
        toolCallId: v.string().min(1),
        childRunId: v.string().min(1),
        status: v.string().min(1),
      }).passthrough(),
    }),
    v.object({
      eventName: v.literal("UrlCited"),
      payload: v.object({
        // toRenderableCustomChunk falls back to url when sourceId is absent
        // or empty, so sourceId is optional here too (unreachable from this
        // producer today -- buildUrlCitedEvent always sets it -- but the
        // mapping arm still needs to make the same call the twin did for a
        // replayed or hand-built frame). title is undeclared in the API
        // catalog and passed through unguarded like its DocumentCited and
        // FileAttached siblings, so it is unknown here too.
        sourceId: v.string().optional(),
        url: v.string().min(1),
        title: v.unknown().optional(),
      }).passthrough(),
    }),
    v.object({
      eventName: v.literal("DocumentCited"),
      payload: v.object({
        sourceId: v.string().min(1),
        mediaType: v.string().min(1),
        // The builders pass title/filename through unguarded, so these can
        // legitimately arrive as anything: an empty string, null, or even a
        // wrong-typed value the producer never meant to send. The legacy
        // `Custom` twin never rejected a frame over their type either — it
        // just checked `typeof value.title === "string"` when deciding
        // whether to render, and dropped the field otherwise. Constraining
        // the type here would reject a whole frame the twin would have
        // rendered (or gracefully fallen back on); the mapping arm below
        // makes the same typeof decision the twin made.
        title: v.unknown().optional(),
        filename: v.unknown().optional(),
      }).passthrough(),
    }),
    v.object({
      eventName: v.literal("FileAttached"),
      payload: v.object({
        mediaType: v.string().min(1),
        url: v.unknown().optional(),
        filename: v.unknown().optional(),
      }).passthrough(),
    }),
    v.object({
      eventName: v.literal("RuntimeEventRecorded"),
      payload: v.object({
        runtime: v.string().min(1),
        kind: v.string().min(1),
        value: v.unknown(),
      }).passthrough(),
    }),
    v.object({
      eventName: v.literal("RunFinished"),
      payload: v.object({
        metadata: getAgUiRunFinishedMetadataSchema().optional(),
        result: v.unknown().optional(),
      }),
    }),
    v.object({
      eventName: v.literal("RunError"),
      payload: v.object({
        code: v.string().optional(),
        message: v.string().optional(),
        // Keep the credit limit kind when decoding a durable RunError.
        // The emitter (`ag-ui-sse.ts`) declares the same closed set.
        limit: v.object({ kind: v.enum(CREDIT_LIMIT_KINDS) }).optional(),
      }),
    }),
  ])
);

/** Public API contract for AG-UI run finished metadata. */
export type AgUiRunFinishedMetadata = InferSchema<
  ReturnType<typeof getAgUiRunFinishedMetadataSchema>
>;
/** Message shape for AG-UI snapshot. */
export type AgUiSnapshotMessage = InferSchema<ReturnType<typeof getAgUiSnapshotMessageSchema>>;
/** Public API contract for AG-UI wire event name. */
export type AgUiWireEventName = InferSchema<ReturnType<typeof getAgUiWireEventNameSchema>>;
/** Event emitted for AG-UI wire. */
export type AgUiWireEvent = InferSchema<ReturnType<typeof getAgUiWireEventSchema>>;

function encodeReasoningPartIdComponent(value: string): string {
  return value.replaceAll("%", "%25").replaceAll(":", "%3A");
}

type ReasoningIdentity = Pick<
  Extract<AgUiWireEvent, { eventName: "ReasoningMessageStart" }>["payload"],
  "id" | "messageId" | "contentId"
>;

type ReasoningPartBinding = {
  identity: ReasoningIdentity;
  origin: "start" | "content" | "retained";
};

const activeReasoningPartsByDecoder = new WeakMap<
  AgUiChatEventDecoderState,
  Map<string, ReasoningPartBinding>
>();

const REASONING_IDENTITY_KEYS = [
  "id",
  "messageId",
  "contentId",
] satisfies (keyof ReasoningIdentity)[];

function mergeReasoningIdentity(
  retained: ReasoningIdentity,
  learned: ReasoningIdentity,
): ReasoningIdentity {
  return {
    id: retained.id ?? learned.id,
    messageId: retained.messageId ?? learned.messageId,
    contentId: retained.contentId ?? learned.contentId,
  };
}

function getReasoningPartId(
  state: AgUiChatEventDecoderState,
  payload: ReasoningIdentity,
  phase: "start" | "content" | "end",
): string | null {
  let activeParts = activeReasoningPartsByDecoder.get(state);
  if (!activeParts) {
    activeParts = new Map<string, ReasoningPartBinding>();
    if (state.activeFallbackReasoningPartId) {
      activeParts.set(state.activeFallbackReasoningPartId, { identity: {}, origin: "retained" });
    }
    activeReasoningPartsByDecoder.set(state, activeParts);
  }

  const identity = {
    id: payload.id || undefined,
    messageId: payload.messageId || undefined,
    contentId: payload.contentId || undefined,
  };

  if (phase !== "start" && activeParts.size > 0) {
    const hasIdentity = REASONING_IDENTITY_KEYS.some((key) => identity[key] !== undefined);
    const compatible = [...activeParts.entries()].filter(([, { identity: start }]) =>
      REASONING_IDENTITY_KEYS.every((key) =>
        identity[key] === undefined || start[key] === undefined || identity[key] === start[key]
      ) && (!hasIdentity ||
        REASONING_IDENTITY_KEYS.every((key) => start[key] === undefined) ||
        REASONING_IDENTITY_KEYS.some((key) =>
          identity[key] !== undefined && identity[key] === start[key]
        ))
    );
    const match = compatible.length === 1 ? compatible[0] : undefined;
    if (match) {
      const [partId, binding] = match;
      if (phase === "end") {
        activeParts.delete(partId);
        state.activeFallbackReasoningPartId = activeParts.size === 1
          ? activeParts.keys().next().value ?? null
          : null;
      } else {
        activeParts.set(partId, {
          identity: mergeReasoningIdentity(binding.identity, identity),
          origin: binding.origin,
        });
      }
      return partId;
    }
    // A content-only stream can establish another independently identified part.
    if (
      phase !== "content" || !hasIdentity || compatible.length !== 0 ||
      [...activeParts.values()].some((part) => part.origin !== "content")
    ) return null;
  }

  let partId: string;
  if (identity.id !== undefined) {
    partId = identity.id;
  } else if (identity.contentId !== undefined) {
    partId = identity.messageId !== undefined
      ? `agui-reasoning:${encodeReasoningPartIdComponent(identity.messageId)}:${
        encodeReasoningPartIdComponent(identity.contentId)
      }`
      : `agui-reasoning-content:${encodeReasoningPartIdComponent(identity.contentId)}`;
  } else if (identity.messageId !== undefined) {
    partId = `agui-reasoning:${encodeReasoningPartIdComponent(identity.messageId)}`;
  } else {
    state.reasoningFallbackIndex += 1;
    partId = `agui-reasoning:${state.reasoningFallbackIndex}`;
  }

  if (phase !== "end") {
    const existing = activeParts.get(partId);
    if (
      existing && REASONING_IDENTITY_KEYS.some((key) => existing.identity[key] !== identity[key])
    ) {
      return null;
    }
    activeParts.set(partId, { identity, origin: phase });
    state.activeFallbackReasoningPartId = activeParts.size === 1 ? partId : null;
  }
  return partId;
}

function isAgUiWireEventName(value: string | null): value is AgUiWireEventNameLiteral {
  return typeof value === "string" && AG_UI_WIRE_EVENT_NAME_SET.has(value);
}

function hasStringField(payload: Record<string, unknown>, key: string): boolean {
  return typeof payload[key] === "string" && payload[key].length > 0;
}

function hasOptionalStringField(payload: Record<string, unknown>, key: string): boolean {
  return payload[key] === undefined || typeof payload[key] === "string";
}

function hasOptionalNonEmptyStringField(payload: Record<string, unknown>, key: string): boolean {
  return payload[key] === undefined || hasStringField(payload, key);
}

/** Accept an absent credit limit, or one naming a registered kind. */
function hasOptionalCreditLimitField(payload: Record<string, unknown>, key: string): boolean {
  const limit = payload[key];
  return limit === undefined ||
    (isRecord(limit) && isCreditLimitKind((limit as { kind?: unknown }).kind));
}

function isValidAgUiPayload(
  eventName: AgUiWireEventNameLiteral,
  payload: Record<string, unknown>,
): boolean {
  switch (eventName) {
    case "RunStarted":
      return hasOptionalStringField(payload, "runId") &&
        hasOptionalStringField(payload, "threadId") &&
        hasOptionalStringField(payload, "agentId") &&
        hasOptionalStringField(payload, "agentName") &&
        hasOptionalStringField(payload, "agent_avatar_url");

    case "Custom":
      return hasStringField(payload, "name") && "value" in payload;

    case "TextMessageStart":
    case "TextMessageEnd":
      return hasStringField(payload, "messageId") &&
        hasStringField(payload, "contentId") &&
        hasOptionalStringField(payload, "role");

    case "TextMessageContent":
      return hasStringField(payload, "messageId") &&
        typeof payload.delta === "string" &&
        hasStringField(payload, "contentId");

    case "ToolCallStart":
      return hasStringField(payload, "toolCallId") && hasStringField(payload, "toolCallName");

    case "ToolCallArgs":
    case "ToolCallChunk":
      return hasStringField(payload, "toolCallId") && typeof payload.delta === "string";

    case "ToolCallEnd":
      return hasStringField(payload, "toolCallId");

    case "ToolCallStatusChanged":
      // Match the optional, nullable name accepted by the internal SSE formatter.
      return hasStringField(payload, "toolCallId") &&
        hasStringField(payload, "status") &&
        (payload.toolCallName === undefined || payload.toolCallName === null ||
          typeof payload.toolCallName === "string");

    case "InputRequestCreated":
    case "InputRequestUpdated":
      return isRecord(payload.inputRequest) && hasStringField(payload.inputRequest, "id");

    case "ChildRunStatusChanged":
      return hasStringField(payload, "toolCallId") &&
        hasStringField(payload, "childRunId") &&
        hasStringField(payload, "status");

    case "UrlCited":
      // sourceId is optional, like the schema variant: the mapping arm
      // falls back to url the way toRenderableCustomChunk did, so its type
      // (when present) is the only thing checked here.
      return hasOptionalStringField(payload, "sourceId") && hasStringField(payload, "url");

    case "DocumentCited":
      // title/filename are read but never type-checked here: the mapping
      // arm decides renderability with the same `typeof value === "string"`
      // test the legacy `Custom` twin used, so a wrong-typed or absent value
      // falls back gracefully instead of rejecting the whole frame.
      return hasStringField(payload, "sourceId") && hasStringField(payload, "mediaType");

    case "FileAttached":
      return hasStringField(payload, "mediaType");

    case "RuntimeEventRecorded":
      return hasStringField(payload, "runtime") && hasStringField(payload, "kind") &&
        "value" in payload;

    case "ToolCallResult":
      return hasStringField(payload, "toolCallId") &&
        (payload.messageId === undefined || hasStringField(payload, "messageId")) &&
        (payload.role === undefined || payload.role === "tool") &&
        (payload.isError === undefined || typeof payload.isError === "boolean");

    case "StateSnapshot":
      return isRecord(payload.snapshot);

    case "MessagesSnapshot":
      return Array.isArray(payload.messages);

    case "ReasoningMessageStart":
    case "ReasoningMessageEnd":
      return hasOptionalStringField(payload, "messageId") &&
        hasOptionalStringField(payload, "id") &&
        hasOptionalNonEmptyStringField(payload, "contentId") &&
        hasOptionalStringField(payload, "role");

    case "ReasoningMessageContent":
      return typeof payload.delta === "string" &&
        hasOptionalStringField(payload, "messageId") &&
        hasOptionalStringField(payload, "id") &&
        hasOptionalNonEmptyStringField(payload, "contentId");

    case "StateDelta":
      return "delta" in payload;

    case "RunFinished":
      return payload.metadata === undefined || isRecord(payload.metadata);

    case "RunError":
      return hasOptionalStringField(payload, "message") &&
        hasOptionalStringField(payload, "code") &&
        hasOptionalCreditLimitField(payload, "limit");
  }
}

function parseAgUiWireEventWithoutSchema(
  eventName: AgUiWireEventNameLiteral,
  payload: Record<string, unknown>,
  validationMode: AgUiDecoderValidationMode,
): AgUiWireEvent | null {
  if (isValidAgUiPayload(eventName, payload)) {
    return { eventName, payload } as AgUiWireEvent;
  }

  if (validationMode === "strict") {
    throw new Error(`Malformed AG-UI event payload for ${eventName}`);
  }

  return null;
}

function parseAgUiWireEvent(
  frame: ParsedSseEvent,
  input: {
    validationMode: AgUiDecoderValidationMode;
    onInvalidJson: ((details: { eventName: string | null; dataLength: number }) => void) | null;
  },
): AgUiWireEvent | null {
  if (frame.data === "[DONE]" || !frame.event || !frame.data) {
    return null;
  }

  if (!isAgUiWireEventName(frame.event)) {
    return null;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(frame.data);
  } catch {
    input.onInvalidJson?.({
      eventName: frame.event,
      dataLength: frame.data.length,
    });
    return null;
  }

  if (!isRecord(payload)) {
    return null;
  }

  if (tryResolve<SchemaValidator>("SchemaValidator")) {
    const parsed = getAgUiWireEventSchema().safeParse({
      eventName: frame.event,
      payload,
    });

    if (!parsed.success && input.validationMode === "strict") {
      throw new Error(`Malformed AG-UI event payload for ${frame.event}`);
    }

    return parsed.success ? parsed.data : null;
  }

  return parseAgUiWireEventWithoutSchema(frame.event, payload, input.validationMode);
}

// `stampAgUiEventTiming` (encoder.ts) stamps `elapsedMs`/`emittedAt` onto
// every event's own flat payload once the encoder has a real clock. A
// `Custom` frame's payload is `{ name, value }`, so the stamp lands beside
// `value` and never leaks into it -- the same fix already applied to the
// durable-record reader (legacy-run-read-adapter.ts). A native frame's
// payload carries its semantic fields at that same top level, so reusing it
// wholesale as legacy `data` would leak these two transport fields into a
// chunk the twin never put them in. Strip them before reuse.
function stripAgUiTimingStamps(payload: Record<string, unknown>): Record<string, unknown> {
  const { elapsedMs: _elapsedMs, emittedAt: _emittedAt, ...rest } = payload;
  return rest;
}

/** The lifecycle data, then the typed approval event it stands for, whichever frame carried it. */
function inputRequestLifecycleEvents(data: unknown): ChatStreamEvent[] {
  const approval = toolApprovalStreamEvent(data);
  return [
    { type: "data-veryfront.input_request.lifecycle", data },
    ...(approval ? [approval] : []),
  ];
}

function mapWireEventToChatEvents(
  state: AgUiChatEventDecoderState,
  wireEvent: AgUiWireEvent,
): ChatStreamEvent[] {
  const textContentId =
    "contentId" in wireEvent.payload && typeof wireEvent.payload.contentId === "string"
      ? wireEvent.payload.contentId
      : undefined;

  switch (wireEvent.eventName) {
    case "RunStarted":
      state.toolCalls.clear();
      state.activeFallbackReasoningPartId = null;
      activeReasoningPartsByDecoder.delete(state);
      return [{
        type: "start",
        messageMetadata: wireEvent.payload,
      }];

    case "TextMessageStart":
      return [{
        type: "text-start",
        id: wireEvent.payload.messageId,
        ...(textContentId ? { contentId: textContentId } : {}),
      }];

    case "TextMessageContent":
      return [{
        type: "text-delta",
        id: wireEvent.payload.messageId,
        ...(textContentId ? { contentId: textContentId } : {}),
        delta: wireEvent.payload.delta,
      }];

    case "TextMessageEnd":
      return [{
        type: "text-end",
        id: wireEvent.payload.messageId,
        ...(textContentId ? { contentId: textContentId } : {}),
      }];

    case "ReasoningMessageStart": {
      const id = getReasoningPartId(state, wireEvent.payload, "start");
      return id === null ? [] : [{ type: "reasoning-start", id }];
    }

    case "ReasoningMessageContent": {
      const id = getReasoningPartId(state, wireEvent.payload, "content");
      return id === null ? [] : [{ type: "reasoning-delta", id, delta: wireEvent.payload.delta }];
    }

    case "ReasoningMessageEnd": {
      const id = getReasoningPartId(state, wireEvent.payload, "end");
      return id === null ? [] : [{ type: "reasoning-end", id }];
    }

    case "ToolCallStart": {
      const display = normalizeToolDisplay(wireEvent.payload.display);
      state.toolCalls.set(wireEvent.payload.toolCallId, {
        toolName: wireEvent.payload.toolCallName,
        argsText: "",
      });
      return [{
        type: "tool-input-start",
        toolCallId: wireEvent.payload.toolCallId,
        toolName: wireEvent.payload.toolCallName,
        ...(display ? { display } : {}),
        providerExecuted: true,
      }];
    }

    case "ToolCallArgs":
    case "ToolCallChunk": {
      const toolCall = state.toolCalls.get(wireEvent.payload.toolCallId);
      if (!toolCall) {
        return [];
      }

      toolCall.argsText = mergeToolInputDelta(toolCall.argsText, wireEvent.payload.delta);
      return [{
        type: "tool-input-delta",
        toolCallId: wireEvent.payload.toolCallId,
        inputTextDelta: wireEvent.payload.delta,
      }];
    }

    case "ToolCallEnd": {
      const toolCall = state.toolCalls.get(wireEvent.payload.toolCallId);
      if (!toolCall) {
        return [];
      }

      return [{
        type: "tool-input-available",
        toolCallId: wireEvent.payload.toolCallId,
        toolName: toolCall.toolName,
        input: parseToolInputObject(toolCall.argsText),
        providerExecuted: true,
      }];
    }

    case "ToolCallResult": {
      const toolCall = state.toolCalls.get(wireEvent.payload.toolCallId);
      state.toolCalls.delete(wireEvent.payload.toolCallId);
      // The canonical `content` field wins whenever it is present, even when a
      // tool returned null; only a frame without it falls back to `result`.
      const parsedResult = parseSerializedToolResult(
        Object.hasOwn(wireEvent.payload, "content")
          ? wireEvent.payload.content
          : wireEvent.payload.result,
      );

      if (wireEvent.payload.isError) {
        return [{
          type: "tool-output-error",
          toolCallId: wireEvent.payload.toolCallId,
          errorText: formatToolErrorText(parsedResult),
          providerExecuted: true,
        }];
      }

      const events: ChatStreamEvent[] = [];
      if (!toolCall) {
        events.push({
          type: "tool-input-available",
          toolCallId: wireEvent.payload.toolCallId,
          toolName: "tool",
          input: wireEvent.payload.input ?? {},
          dynamic: true,
          providerExecuted: true,
        });
      }

      events.push({
        type: "tool-output-available",
        toolCallId: wireEvent.payload.toolCallId,
        output: parsedResult,
        providerExecuted: true,
      });
      return events;
    }

    case "StateSnapshot":
      return [{ type: "data-state-snapshot", data: wireEvent.payload.snapshot }];

    case "StateDelta":
      return [{
        type: "data-state-delta",
        data: wireEvent.payload.delta as Record<string, unknown> | JsonPatchOperation[],
      }];

    case "MessagesSnapshot":
      return [{ type: "data-messages-snapshot", data: wireEvent.payload.messages }];

    case "Custom": {
      const renderableChunk = toRenderableCustomChunk(wireEvent.payload.value);
      if (renderableChunk) {
        return [renderableChunk];
      }

      if (wireEvent.payload.name === "veryfront.input_request.lifecycle") {
        return inputRequestLifecycleEvents(wireEvent.payload.value);
      }

      return [{
        type: `data-${wireEvent.payload.name}`,
        data: wireEvent.payload.value,
      }];
    }

    case "ToolCallStatusChanged":
      return [{
        type: "data-tool-call-status",
        data: stripAgUiTimingStamps(wireEvent.payload),
      }];

    case "InputRequestCreated":
    case "InputRequestUpdated":
      return inputRequestLifecycleEvents({
        action: wireEvent.eventName === "InputRequestCreated" ? "created" : "updated",
        inputRequest: wireEvent.payload.inputRequest,
      });

    case "ChildRunStatusChanged":
      return [{
        type: "data-veryfront.invoke_agent.lifecycle",
        data: stripAgUiTimingStamps(wireEvent.payload),
      }];

    case "UrlCited": {
      // title is never type-checked by either validator (like its
      // DocumentCited and FileAttached siblings), so guard it here the way
      // toRenderableCustomChunk does rather than spreading it straight into
      // the chat event. sourceId mirrors that same twin: fall back to url
      // when it is absent or empty instead of requiring it. A wrong-typed
      // title (present, but not a string) is still dropped rather than
      // rendered or defaulted, matching toRenderableCustomChunk's own
      // `typeof value.title === "string"` guard. Only a genuinely absent
      // title -- the encoder drops an empty one before either shape ever
      // carries it (I1) -- falls back to the resolved source id, for
      // consistency with this event's DocumentCited sibling, which needs
      // the same fallback because its own title is not optional.
      const { sourceId, url, title } = wireEvent.payload;
      const resolvedSourceId = typeof sourceId === "string" && sourceId.length > 0 ? sourceId : url;
      const resolvedTitle = title === undefined
        ? resolvedSourceId
        : typeof title === "string"
        ? title
        : undefined;
      return [{
        type: "source-url",
        sourceId: resolvedSourceId,
        url,
        ...(resolvedTitle !== undefined ? { title: resolvedTitle } : {}),
      }];
    }

    case "DocumentCited": {
      // ChatSourceDocumentUiPart.title is a required chat UI field, unlike
      // UrlCited's title or this event's own filename, so an absent title
      // (the encoder drops an empty one before either shape carries it, I1)
      // falls back to the citation's source id rather than making the whole
      // citation unrenderable: sourceId and mediaType are already validated
      // strings by the time a payload reaches this arm (isValidAgUiPayload's
      // DocumentCited case requires both), so this citation always renders.
      const { sourceId, mediaType, title, filename, page, passage } = wireEvent.payload;
      return [{
        type: "source-document",
        sourceId,
        mediaType,
        title: typeof title === "string" ? title : sourceId,
        ...(typeof filename === "string" ? { filename } : {}),
        ...(typeof page === "number" && Number.isInteger(page) && page >= 1 ? { page } : {}),
        ...(typeof passage === "string" ? { passage } : {}),
      }];
    }

    case "FileAttached": {
      const { mediaType, url, filename } = wireEvent.payload;
      if (typeof url !== "string") {
        // Unlike DocumentCited's title, url has no safe non-empty fallback
        // here -- a placeholder would be an actively misleading, possibly
        // broken link -- so a missing one still falls back to a raw data
        // chunk instead of rendering, matching what the legacy `Custom`
        // wrapper's `toRenderableCustomChunk` (ag-ui-helpers.ts) always did
        // for a `file` value with no url. The encoder's `toFrame` strips the
        // chunk's own `type` before it goes on the wire (native frames carry
        // it as the AG-UI event name instead), but the legacy `Custom`
        // twin's `value` never had it stripped, so its fallback `data` still
        // carried `type: "file"`. Restore it so this fallback is
        // byte-identical to what the twin produced.
        return [{
          type: "data-file",
          data: { ...stripAgUiTimingStamps(wireEvent.payload), type: "file" },
        }];
      }
      return [{
        type: "file",
        url,
        mediaType,
        ...(typeof filename === "string" ? { filename } : {}),
      }];
    }

    case "RuntimeEventRecorded": {
      const { runtime, kind, value } = wireEvent.payload;
      if (runtime === "veryfront" && kind === "runtime_context") {
        // The Custom twin's data chunk carried the bare runtime context value,
        // not the API's { runtime, kind, value } wrapper -- veryfront-code's
        // one producer today (runtime/index.ts's #streamWithinTurn) always
        // sent the whole snapshot object as `data`, so unwrap the same way
        // legacy-run-read-adapter.ts's durable twin does.
        return [{
          type: "data-veryfront.runtime_context",
          data: value,
        }];
      }

      // RUNTIME_EVENT_RECORDED is the API catalog's generic diagnostics
      // shape and accepts any non-empty runtime/kind pair (the catalog's own
      // description mentions codex thread/session events as a future
      // producer), so any pair other than veryfront/runtime_context is not
      // this repo's legacy twin. Expose it as its own generic chat chunk the
      // same way the "Custom" case above falls back to `data-${name}` for an
      // unrecognized custom name, instead of mislabeling it as Veryfront's
      // runtime context.
      return [{
        type: `data-${runtime}.${kind}`,
        data: value,
      }];
    }

    case "RunFinished":
      state.toolCalls.clear();
      state.activeFallbackReasoningPartId = null;
      activeReasoningPartsByDecoder.delete(state);
      return [{
        type: "finish",
        ...(mapFinishReason(wireEvent.payload.metadata?.finishReason)
          ? { finishReason: mapFinishReason(wireEvent.payload.metadata?.finishReason) }
          : {}),
      }];

    case "RunError":
      state.toolCalls.clear();
      state.activeFallbackReasoningPartId = null;
      activeReasoningPartsByDecoder.delete(state);
      if (wireEvent.payload.code === "CANCELLED") {
        return [{ type: "abort" }];
      }

      return [{
        type: "error",
        errorText: wireEvent.payload.message?.length
          ? wireEvent.payload.message
          : "Conversation agent run failed",
        ...(wireEvent.payload.code?.length ? { code: wireEvent.payload.code } : {}),
      }];
  }
}

/** Event emitted for parse sse. */
export function parseSseEvent(raw: string): ParsedSseEvent {
  let id: number | null = null;
  let event: string | null = null;
  const dataLines: string[] = [];

  for (const line of raw.split("\n")) {
    if (!line || line.startsWith(":")) {
      continue;
    }

    if (line.startsWith("id:")) {
      const rawId = line.slice(3).trim();
      const parsed = Number(rawId);
      if (/^(?:0|[1-9]\d*)$/.test(rawId) && Number.isSafeInteger(parsed)) {
        id = parsed;
      }
      continue;
    }

    if (line.startsWith("event:")) {
      const value = line.slice(6).trim();
      event = value.length > 0 ? value : null;
      continue;
    }

    if (line.startsWith("data:")) {
      const value = line.slice(5);
      dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
    }
  }

  return { id, event, data: dataLines.join("\n") };
}

/** State for create AG-UI chat event decoder. */
export function createAgUiChatEventDecoderState(
  input: {
    lastEventId?: number;
    maxFrameChars?: number;
    validationMode?: AgUiDecoderValidationMode;
    onInvalidJson?: (details: { eventName: string | null; dataLength: number }) => void;
  } = {},
): AgUiChatEventDecoderState {
  const lastEventId = input.lastEventId ?? -1;
  if (!Number.isSafeInteger(lastEventId) || lastEventId < -1) {
    throw new RangeError("AG-UI decoder lastEventId must be a safe integer no less than -1");
  }
  const maxFrameChars = input.maxFrameChars ?? DEFAULT_AG_UI_MAX_FRAME_CHARS;
  if (!Number.isSafeInteger(maxFrameChars) || maxFrameChars <= 0) {
    throw new RangeError("AG-UI decoder maxFrameChars must be a positive safe integer");
  }

  return {
    remainder: "",
    lastEventId,
    maxFrameChars,
    toolCalls: new Map<string, ToolCallState>(),
    reasoningFallbackIndex: 0,
    activeFallbackReasoningPartId: null,
    validationMode: input.validationMode ?? "permissive",
    onInvalidJson: input.onInvalidJson ?? null,
  };
}

/** Decode AG-UI SSE chunk. */
export function decodeAgUiSseChunk(
  state: AgUiChatEventDecoderState,
  chunk: string,
): AgUiDecodedChunk {
  // A transport chunk may end between the CR and LF of an SSE line ending.
  // Keep that final CR raw until the next chunk so it cannot become a false
  // blank-line frame delimiter when the following LF arrives.
  const combined = `${state.remainder}${chunk}`;
  const hasTrailingCarriageReturn = combined.endsWith("\r");
  const completeInput = hasTrailingCarriageReturn ? combined.slice(0, -1) : combined;
  const normalized = normalizeNewlines(completeInput);
  const { frames, remainder } = splitSseFrames(normalized);
  const nextRemainder = `${remainder}${hasTrailingCarriageReturn ? "\r" : ""}`;
  if (remainder.length - pendingSseSeparatorLength(remainder) > state.maxFrameChars) {
    state.remainder = "";
    throw new RangeError(
      `AG-UI SSE maximum frame size of ${state.maxFrameChars} characters exceeded`,
    );
  }
  state.remainder = nextRemainder;

  const events: AgUiDecodedEvent[] = [];

  for (const rawFrame of frames) {
    if (rawFrame.length > state.maxFrameChars) {
      state.remainder = "";
      throw new RangeError(
        `AG-UI SSE maximum frame size of ${state.maxFrameChars} characters exceeded`,
      );
    }
    if (isCommentOnlySseFrame(rawFrame)) {
      continue;
    }

    const frame = parseSseEvent(rawFrame);
    if (frame.id !== null) {
      if (frame.id <= state.lastEventId) {
        continue;
      }
      state.lastEventId = frame.id;
    }

    const wireEvent = parseAgUiWireEvent(frame, {
      validationMode: state.validationMode,
      onInvalidJson: state.onInvalidJson,
    });
    if (!wireEvent) {
      continue;
    }

    events.push({
      eventId: frame.id,
      wireEvent,
      chatEvents: mapWireEventToChatEvents(state, wireEvent),
    });
  }

  return {
    events,
    remainder: state.remainder,
  };
}

/** Flush AG-UI SSE chunk. */
export function flushAgUiSseChunk(state: AgUiChatEventDecoderState): AgUiDecodedChunk {
  if (state.remainder.length === 0) {
    return { events: [], remainder: "" };
  }

  const flushed = decodeAgUiSseChunk(state, "\n\n");
  state.remainder = "";
  return {
    events: flushed.events,
    remainder: "",
  };
}
