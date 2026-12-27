import { utf8ByteLength } from "#veryfront/utils/utf8-byte-length.ts";
import { privateJsonParse, privateJsonStringify } from "#veryfront/security/private-json.ts";
import type { InferSchema, Schema } from "#veryfront/extensions/schema/index.ts";
import { defineSchema, getJsonValueSchema, type JsonValue } from "#veryfront/schemas/index.ts";
import { snapshotBoundedJsonValue } from "#veryfront/schemas/json-value.ts";
import {
  AGENT_PROVIDER_AUTH_ERROR,
  PROVIDER_STREAM_PROTOCOL_ERROR,
  registeredProviderFailure,
} from "#veryfront/chat/provider-error-registry.ts";
import { parseProviderError } from "#veryfront/chat/provider-errors.ts";
import { defineError, snapshotVeryfrontError, VeryfrontError } from "#veryfront/errors/types.ts";
import { AGENT_CONTEXT_WINDOW_EXCEEDED } from "#veryfront/errors";
import { EXECUTOR_MAX_FRAME_BYTES } from "../executor/protocol.ts";

const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;

// Reserve the complete worst-case protocol envelope: two 128-character binding
// strings can each require six JSON bytes per character, plus numeric identities,
// request metadata, and the four-byte frame prefix. This is a current wire limit,
// not a claim that every 1 MiB application request fits after runtime preparation.
export const EXECUTOR_AGENT_MAX_PAYLOAD_BYTES = EXECUTOR_MAX_FRAME_BYTES - 2048;

const failureStatus = {
  "agent-provider-auth-error": 401,
  EXECUTOR_AGENT_INVALID_INPUT: 400,
  EXECUTOR_AGENT_INPUT_TOO_LARGE: 413,
  EXECUTOR_AGENT_ALREADY_STARTED: 409,
  EXECUTOR_AGENT_SETUP_FAILED: 500,
  EXECUTOR_AGENT_STREAM_FAILED: 502,
  EXECUTOR_AGENT_INVALID_STREAM: 502,
  EMPTY_RESPONSE: 500,
  OVERLOADED_ERROR: 503,
  CONTEXT_LENGTH_EXCEEDED: 413,
  REQUEST_TOO_LARGE: 413,
  AGENT_CONTEXT_WINDOW_EXCEEDED: 413,
  INSUFFICIENT_CREDITS: 402,
  RESOURCE_LIMIT_EXCEEDED: 402,
  RATE_LIMITED: 429,
  PROJECT_SCHEMA_ERROR: 400,
  MODEL_UNSUPPORTED_ASSISTANT_PREFILL: 400,
  OUTPUT_SCHEMA_NOT_CLOSED: 400,
  OUTPUT_SCHEMA_INVALID: 400,
  AI_PROVIDER_SPEND_LIMIT_EXCEEDED: 402,
  ai_provider_spend_check_unavailable: 503,
  AI_PROVIDER_WORKSPACE_LIMIT_EXCEEDED: 502,
  AI_PROVIDER_BILLING_ERROR: 502,
  GATEWAY_PROJECT_REQUIRED: 400,
  PROVIDER_OUTPUT_TRUNCATED: 502,
  PROVIDER_STREAM_PROTOCOL_ERROR: 502,
  MODEL_NOT_PERMITTED: 403,
  ACCOUNT_MODEL_DENIED: 403,
  KEY_MODEL_DENIED: 403,
  INFERENCE_POLICY_DENIED: 403,
  EXTERNAL_SERVICE_ERROR: 502,
  PERMISSION_DENIED: 403,
  APPROVED_TOOL_START_UNCONFIRMED: 403,
  DURABLE_RUN_EVENT_PERSISTENCE_FAILED: 500,
  ABORTED: 499,
} as const;

/** @internal Fixed executor failure codes accepted by hosted response boundaries. */
export const EXECUTOR_AGENT_FAILURE_CODES = Object.freeze(
  [
    "agent-provider-auth-error",
    "EXECUTOR_AGENT_INVALID_INPUT",
    "EXECUTOR_AGENT_INPUT_TOO_LARGE",
    "EXECUTOR_AGENT_ALREADY_STARTED",
    "EXECUTOR_AGENT_SETUP_FAILED",
    "EXECUTOR_AGENT_STREAM_FAILED",
    "EXECUTOR_AGENT_INVALID_STREAM",
    "EMPTY_RESPONSE",
    "OVERLOADED_ERROR",
    "CONTEXT_LENGTH_EXCEEDED",
    "REQUEST_TOO_LARGE",
    "AGENT_CONTEXT_WINDOW_EXCEEDED",
    "INSUFFICIENT_CREDITS",
    "RESOURCE_LIMIT_EXCEEDED",
    "RATE_LIMITED",
    "PROJECT_SCHEMA_ERROR",
    "MODEL_UNSUPPORTED_ASSISTANT_PREFILL",
    "OUTPUT_SCHEMA_NOT_CLOSED",
    "OUTPUT_SCHEMA_INVALID",
    "AI_PROVIDER_SPEND_LIMIT_EXCEEDED",
    "ai_provider_spend_check_unavailable",
    "AI_PROVIDER_WORKSPACE_LIMIT_EXCEEDED",
    "AI_PROVIDER_BILLING_ERROR",
    "GATEWAY_PROJECT_REQUIRED",
    "PROVIDER_OUTPUT_TRUNCATED",
    "PROVIDER_STREAM_PROTOCOL_ERROR",
    "MODEL_NOT_PERMITTED",
    "ACCOUNT_MODEL_DENIED",
    "KEY_MODEL_DENIED",
    "INFERENCE_POLICY_DENIED",
    "EXTERNAL_SERVICE_ERROR",
    "PERMISSION_DENIED",
    "APPROVED_TOOL_START_UNCONFIRMED",
    "DURABLE_RUN_EVENT_PERSISTENCE_FAILED",
    "ABORTED",
  ] as const,
);

export const getExecutorAgentFailureCodeSchema = defineSchema((v) =>
  v.enum(EXECUTOR_AGENT_FAILURE_CODES)
);
type FailureCode = InferSchema<ReturnType<typeof getExecutorAgentFailureCodeSchema>>;

function executorAgentFailureMessage(code: FailureCode): string {
  switch (code) {
    case AGENT_PROVIDER_AUTH_ERROR.code:
      return AGENT_PROVIDER_AUTH_ERROR.message;
    case PROVIDER_STREAM_PROTOCOL_ERROR.code:
      return PROVIDER_STREAM_PROTOCOL_ERROR.message;
    case "AGENT_CONTEXT_WINDOW_EXCEEDED":
      return AGENT_CONTEXT_WINDOW_EXCEEDED.title;
    case "APPROVED_TOOL_START_UNCONFIRMED":
      return "The approved tool call was not started, because its start was not confirmed. It may already have run.";
    default:
      return code;
  }
}

/** @internal Fixed diagnostics contain neither rejected inputs nor upstream error bodies. */
export class ExecutorAgentError extends VeryfrontError {
  constructor(readonly code: FailureCode) {
    const message = executorAgentFailureMessage(code);
    const definition = defineError({
      slug: code.toLowerCase().replaceAll("_", "-"),
      category: "AGENT",
      status: failureStatus[code],
      title: message,
    });
    super(message, definition);
    this.name = "ExecutorAgentError";
  }
}

export function executorAgentFailureCode(error: unknown, fallback: FailureCode): FailureCode {
  if (error instanceof ExecutorAgentError) return error.code;
  if (error !== null && typeof error === "object") {
    const descriptor = objectGetOwnPropertyDescriptor(error, "code");
    const explicit = getExecutorAgentFailureCodeSchema().safeParse(descriptor?.value);
    if (explicit.success) return explicit.data;
  }
  const snapshot = snapshotVeryfrontError(error);
  const exactSlug = getExecutorAgentFailureCodeSchema().safeParse(snapshot?.slug);
  if (exactSlug.success) return exactSlug.data;
  const code = registeredProviderFailure(error)?.code ??
    snapshot?.slug.toUpperCase().replaceAll("-", "_") ?? parseProviderError(error).code;
  const result = getExecutorAgentFailureCodeSchema().safeParse(code);
  return result.success ? result.data : fallback;
}

export const getExecutorPreparedRuntimeHandleSchema = defineSchema((v) =>
  v.string().min(1).max(128).regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/)
);

export const getExecutorAgentStreamInputSchema = defineSchema((v) => {
  const json = getJsonValueSchema();
  const attachment = {
    url: v.string(),
    mediaType: v.string(),
    filename: v.string().optional(),
    uploadId: v.string().optional(),
    estimatedTokens: v.number().int().nonnegative().optional(),
    uploadPath: v.string().optional(),
  };
  const parts = v.union([
    v.object({ type: v.literal("text"), text: v.string() }).strict(),
    v.object({
      type: v.literal("reasoning"),
      text: v.string().optional(),
      signature: v.string().optional(),
      redactedData: v.string().optional(),
    }).strict(),
    v.object({
      type: v.string(),
      toolCallId: v.string(),
      toolName: v.string(),
      args: v.record(v.string(), json),
    }).strict(),
    v.object({
      type: v.literal("tool-result"),
      toolCallId: v.string(),
      toolName: v.string(),
      result: json,
    }).strict(),
    v.object({ type: v.literal("image"), ...attachment }).strict(),
    v.object({ type: v.literal("file"), ...attachment }).strict(),
    v.object({
      type: v.literal("source-url"),
      sourceId: v.string(),
      url: v.string(),
      title: v.string().optional(),
    }).strict(),
    v.object({
      type: v.literal("source-document"),
      sourceId: v.string(),
      title: v.string(),
      mediaType: v.string().optional(),
      filename: v.string().optional(),
      page: v.number().int().min(1).optional(),
      passage: v.string().max(2_000).optional(),
    }).strict(),
  ]);
  return v.object({
    preparedRuntimeHandle: getExecutorPreparedRuntimeHandleSchema(),
    toolCallAdmissions: v.literal(true).optional(),
    runtimeObservations: v.literal(true).optional(),
    privateToolResultSessionId: v.string().uuid().optional(),
    canonicalRunId: v.string().uuid().optional(),
    messages: v.array(
      v.object({
        id: v.string(),
        role: v.enum(["system", "user", "assistant", "tool"] as const),
        parts: v.array(parts).max(10_000),
        timestamp: v.number(),
      }).strict(),
    ).max(10_000),
  }).strict().refine(
    (input) => !input.privateToolResultSessionId || input.runtimeObservations === true,
    "Managed result sessions require runtime observations",
  );
});

export function parseExecutorAgentData<T>(schema: Schema<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new ExecutorAgentError("EXECUTOR_AGENT_INVALID_INPUT");
  return result.data;
}

/** Serialize schema-validated values; optional undefined properties are omitted. */
export function executorAgentJson(input: unknown, oversized: FailureCode): JsonValue {
  const encoded = privateJsonStringify(input);
  if (
    encoded === undefined ||
    utf8ByteLength(encoded, EXECUTOR_AGENT_MAX_PAYLOAD_BYTES) > EXECUTOR_AGENT_MAX_PAYLOAD_BYTES
  ) {
    throw new ExecutorAgentError(oversized);
  }
  const snapshot = snapshotBoundedJsonValue(privateJsonParse(encoded));
  if (!snapshot.success) throw new ExecutorAgentError("EXECUTOR_AGENT_INVALID_INPUT");
  return snapshot.value;
}
