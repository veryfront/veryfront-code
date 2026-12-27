import { snapshotVeryfrontError } from "#veryfront/errors/types.ts";

export const AGENT_PROVIDER_AUTH_ERROR = {
  code: "agent-provider-auth-error",
  message: "Agent provider authentication failed",
} as const;

export const PROJECT_SCHEMA_ERROR = {
  code: "PROJECT_SCHEMA_ERROR",
  message:
    "Project code has an invalid Veryfront schema. Update the schema to use defineSchema(), then run the agent again.",
} as const;

export const MODEL_UNSUPPORTED_ASSISTANT_PREFILL_ERROR = {
  code: "MODEL_UNSUPPORTED_ASSISTANT_PREFILL",
  message:
    "The selected model does not support assistant-message prefill. Start a new user message or choose a compatible model.",
} as const;

export const OUTPUT_SCHEMA_NOT_CLOSED_ERROR = {
  code: "OUTPUT_SCHEMA_NOT_CLOSED",
  message:
    "The provider rejected the output schema because an object in it allows additional properties. " +
    "Set additionalProperties: false on that object -- add .strict() if the outputSchema was " +
    "built with defineSchema(), or set the property directly on a raw JSON Schema.",
} as const;

export const OUTPUT_SCHEMA_INVALID_ERROR = {
  code: "OUTPUT_SCHEMA_INVALID",
  message:
    "The model provider rejected the outputSchema. Use a root object with supported JSON Schema keywords. " +
    "For strict output, set additionalProperties: false on every object and include every property in required.",
} as const;

export const AI_PROVIDER_SPEND_LIMIT_ERROR = {
  code: "AI_PROVIDER_SPEND_LIMIT_EXCEEDED",
  message:
    "The AI provider spend limit has been reached. Try again later or ask an administrator to raise the AI provider spend limit.",
  status: 402,
} as const;

export const AI_PROVIDER_SPEND_CHECK_UNAVAILABLE_ERROR = {
  code: "ai_provider_spend_check_unavailable",
  message: "Veryfront cannot verify provider spend. Contact your administrator.",
  status: 503,
} as const;

export const AI_PROVIDER_WORKSPACE_LIMIT_ERROR = {
  code: "AI_PROVIDER_WORKSPACE_LIMIT_EXCEEDED",
  message:
    "The AI provider workspace API usage limit has been reached. Wait for the limit to reset, or ask an administrator to raise the workspace limit.",
  status: 502,
} as const;

export const AI_PROVIDER_BILLING_ERROR = {
  code: "AI_PROVIDER_BILLING_ERROR",
  message:
    "The configured AI provider account cannot process this request. Try a different model, or ask an administrator to check provider billing.",
  status: 502,
} as const;

export const PROVIDER_OUTPUT_TRUNCATED_ERROR = {
  code: "PROVIDER_OUTPUT_TRUNCATED",
  message:
    "The model stopped at its output token limit before it finished the response. Raise the model output token limit, or ask for a shorter response.",
  status: 502,
} as const;

/**
 * The provider refused one request as larger than its per-minute token limit.
 * A large attachment is the usual cause, and the same request is refused again
 * however long the user waits, so the message names the attachment instead of
 * asking the user to wait as a rate limit does.
 */
export const REQUEST_TOO_LARGE_ERROR = {
  code: "REQUEST_TOO_LARGE",
  message: "The request is too large for the model, most likely because of an attached file. " +
    "Attach a smaller file, or upload the file and ask the agent to read it.",
  status: 413,
} as const;

/**
 * The provider returned a successful status, but its response stream broke the
 * provider's event protocol. Non-retryable for the same attempt.
 */
export const PROVIDER_STREAM_PROTOCOL_ERROR = {
  code: "PROVIDER_STREAM_PROTOCOL_ERROR",
  message:
    "The model provider returned a response stream that does not follow its protocol. Run the agent again, or choose a different model.",
  status: 502,
} as const;

/**
 * The gateway refused the request's project. It accepts a request that names
 * no project and bills the credential's account, so this code means the
 * request named none where one is required, or named one that does not exist
 * or that the credential cannot use.
 */
export const GATEWAY_PROJECT_REQUIRED_ERROR = {
  code: "GATEWAY_PROJECT_REQUIRED",
  message:
    "Veryfront-managed AI inference refused the project: the request named none, or one that does not exist or that this credential cannot use",
  status: 400,
} as const;

/**
 * The gateway named a model its EU-only inference policy cannot route. Across
 * a runtime boundary only the code travels, so this fixed wording replaces the
 * model-named message there.
 */
export const MODEL_NOT_PERMITTED_ERROR = {
  code: "MODEL_NOT_PERMITTED",
  message: "The selected model is not available under this project's inference policy.",
  status: 403,
} as const;

/** Fixed diagnostics preserve the refusing scope across hosted and streamed boundaries. */
export const ACCOUNT_MODEL_DENIED_ERROR = {
  code: "ACCOUNT_MODEL_DENIED",
  message: "The selected model is not allowed by the account's model policy.",
  status: 403,
} as const;
export const KEY_MODEL_DENIED_ERROR = {
  code: "KEY_MODEL_DENIED",
  message: "This API key is not allowed to call the selected model.",
  status: 403,
} as const;

/** An EU-only inference policy refusal that names no model, such as provider-executed tools. */
export const INFERENCE_POLICY_DENIED_ERROR = {
  code: "INFERENCE_POLICY_DENIED",
  message:
    "This request is not permitted under this project's inference policy (EU-only inference).",
  status: 403,
} as const;

/** Codes transported across model boundaries; diagnostics are reconstructed locally. */
export const CURATED_PROVIDER_FAILURE_CODES = [
  "agent-provider-auth-error",
  "OVERLOADED_ERROR",
  "CONTEXT_LENGTH_EXCEEDED",
  "REQUEST_TOO_LARGE",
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
] as const;
export type CuratedProviderFailureCode = typeof CURATED_PROVIDER_FAILURE_CODES[number];

const failures = {
  // Hosted transport carries only the stable public code; 401 is its canonical status.
  "agent-provider-auth-error": { ...AGENT_PROVIDER_AUTH_ERROR, status: 401 },
  OVERLOADED_ERROR: {
    code: "OVERLOADED_ERROR",
    message: "The LLM provider is currently overloaded",
    status: 503,
  },
  CONTEXT_LENGTH_EXCEEDED: {
    code: "CONTEXT_LENGTH_EXCEEDED",
    message: "Conversation is too long",
    status: 413,
  },
  REQUEST_TOO_LARGE: REQUEST_TOO_LARGE_ERROR,
  INSUFFICIENT_CREDITS: {
    code: "INSUFFICIENT_CREDITS",
    message: "Insufficient AI credits",
    status: 402,
  },
  RESOURCE_LIMIT_EXCEEDED: {
    code: "RESOURCE_LIMIT_EXCEEDED",
    message: "Resource limit exceeded",
    status: 402,
  },
  RATE_LIMITED: {
    code: "RATE_LIMITED",
    message: "Too many requests. Please wait a moment and try again.",
    status: 429,
  },
  PROJECT_SCHEMA_ERROR: { ...PROJECT_SCHEMA_ERROR, status: 400 },
  MODEL_UNSUPPORTED_ASSISTANT_PREFILL: {
    ...MODEL_UNSUPPORTED_ASSISTANT_PREFILL_ERROR,
    status: 400,
  },
  OUTPUT_SCHEMA_NOT_CLOSED: { ...OUTPUT_SCHEMA_NOT_CLOSED_ERROR, status: 400 },
  OUTPUT_SCHEMA_INVALID: { ...OUTPUT_SCHEMA_INVALID_ERROR, status: 400 },
  AI_PROVIDER_SPEND_LIMIT_EXCEEDED: AI_PROVIDER_SPEND_LIMIT_ERROR,
  ai_provider_spend_check_unavailable: AI_PROVIDER_SPEND_CHECK_UNAVAILABLE_ERROR,
  AI_PROVIDER_WORKSPACE_LIMIT_EXCEEDED: AI_PROVIDER_WORKSPACE_LIMIT_ERROR,
  AI_PROVIDER_BILLING_ERROR: AI_PROVIDER_BILLING_ERROR,
  GATEWAY_PROJECT_REQUIRED: GATEWAY_PROJECT_REQUIRED_ERROR,
  PROVIDER_OUTPUT_TRUNCATED: PROVIDER_OUTPUT_TRUNCATED_ERROR,
  PROVIDER_STREAM_PROTOCOL_ERROR: PROVIDER_STREAM_PROTOCOL_ERROR,
  MODEL_NOT_PERMITTED: MODEL_NOT_PERMITTED_ERROR,
  ACCOUNT_MODEL_DENIED: ACCOUNT_MODEL_DENIED_ERROR,
  KEY_MODEL_DENIED: KEY_MODEL_DENIED_ERROR,
  INFERENCE_POLICY_DENIED: INFERENCE_POLICY_DENIED_ERROR,
} as const;

/** Return fixed local diagnostics; provider payload/status values are never forwarded. */
export function curatedProviderFailure(code: CuratedProviderFailureCode) {
  return { ...failures[code] };
}

/** Recognize only registered curated slugs, ignoring arbitrary code/status properties. */
export function registeredProviderFailure(error: unknown) {
  const snapshot = snapshotVeryfrontError(error);
  if (!snapshot) return undefined;
  const code = CURATED_PROVIDER_FAILURE_CODES.find((value) =>
    value.toLowerCase().replaceAll("_", "-") === snapshot.slug
  );
  return code ? curatedProviderFailure(code) : undefined;
}
