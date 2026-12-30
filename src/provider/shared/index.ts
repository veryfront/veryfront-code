/**
 * Shared plumbing consumed by the `@veryfront/ext-*` provider extensions.
 *
 * This barrel is the stable extension-facing surface. Implementations remain
 * internal to `runtime-loader.ts` and `runtime-loader/`; their physical
 * location may change without changing extension imports.
 *
 * @module provider/shared
 */

// URL builders
export {
  getAnthropicMessagesUrl,
  getGoogleEmbeddingUrl,
  getGoogleGenerateContentUrl,
  getGoogleStreamGenerateContentUrl,
  getOpenAIChatCompletionsUrl,
  getOpenAIDecisionsUrl,
  getOpenAIEmbeddingUrl,
  getOpenAIResponsesUrl,
} from "../runtime-loader/provider-endpoints.ts";

// Request init builders
export { createOriginBoundOutboundFetch } from "../../security/http/outbound-fetch.ts";
export {
  createAnthropicRequestInit,
  createGoogleRequestInit,
  createOpenAIRequestInit,
} from "../runtime-loader/provider-request-init.ts";

// Tool-input status transitions
export {
  TOOL_INPUT_PENDING_THRESHOLD_MS,
  withToolInputStatusTransitions,
} from "../runtime-loader/tool-input-status.ts";

// SSE chunk parser
export {
  MAX_PROVIDER_SSE_BUFFER_CODE_UNITS,
  parseFinalSseChunk,
  parseSseChunk,
} from "../runtime-loader/provider-sse.ts";

// Byte-bounded retention for streamed fragments (tool arguments, replay text).
export {
  createStreamRetentionBudget,
  reserveStreamRetention,
  STREAM_FRAGMENT_COMPACTION_SIZE,
  StreamFragmentBuffer,
  type StreamRetentionBudget,
  type StreamRetentionLimits,
  type StreamRetentionOverflow,
} from "../runtime-loader/stream-retention.ts";

// Active skill history that request compaction must keep.
export { type ActiveSkillCall, findActiveSkillPromptCall } from "../../skill/active-skill.ts";

export { isGeminiFileUri } from "../file-uri.ts";

// Inline file parts: data URL payloads and actionable unsupported-input errors.
export {
  assertProviderFetchableFileUrl,
  assertProviderFetchablePayloadFileUrls,
  fileInputBaseName,
  isImageFileInput,
  isOpenAIBaseURL,
  type PayloadFileUrlReader,
  type PayloadRecord,
  promptHasDocumentInput,
  readInlineFileData,
  readRemoteFileUrl,
  readRemoteFileUrlPolicy,
  type RemoteFileUrlPolicy,
  routesOpenAIDocumentInputToResponses,
  unsupportedFileInputError,
} from "../runtime-loader/inline-file.ts";

// Retry, error, HTTP, usage, and JSON boundary plumbing.
export { recordProviderErrorDiagnostic } from "../runtime-loader/provider-error-diagnostic.ts";
export {
  buildProviderError,
  createWarningCollector,
  DEFAULT_PROVIDER_STREAM_HEADERS_TIMEOUT_MS,
  DEFAULT_PROVIDER_STREAM_IDLE_TIMEOUT_MS,
  DEFAULT_PROVIDER_STREAM_TOTAL_HEADERS_BUDGET_MS,
  isNumberArray,
  jsonValuesEqual,
  mergeUsage,
  notifyProviderRequestRetry,
  parseRetryAfterMs,
  ProviderError,
  ProviderOutputTruncatedError,
  ProviderOverloadedError,
  ProviderQuotaError,
  ProviderRateLimitError,
  ProviderRequestError,
  ProviderRequestTooLargeError,
  ProviderStreamProtocolError,
  readGatewayBillingMode,
  readGatewayUsageCosts,
  readProviderOptions,
  readRecord,
  readTextParts,
  requestJson,
  requestStream,
  snapshotJsonValue,
  snapshotProviderJsonValue,
  stringifyJsonValue,
  stringifyToolArguments,
  stringifyToolResultValue,
  toOpenAICompatibleMessages,
  toOpenAICompatibleTools,
  unwrapToolInputSchema,
  VERYFRONT_PROVIDER_STREAM_IDLE_TIMEOUT_ENV,
  waitForProviderStreamRetry,
} from "../runtime-loader.ts";

export type {
  JsonSnapshotOptions,
  JsonSnapshotValue,
  OpenAICompatibleChatMessage,
  OpenAICompatibleChatRequest,
  ProviderWarning,
  RuntimeUsage,
} from "../runtime-loader.ts";
export type {
  ModelRuntimeCallOptions,
  ModelRuntimePromptMessage,
  ModelRuntimeToolDefinition,
  RuntimeAssistantContentPart,
  RuntimePromptMessage,
  RuntimeReasoningOption,
  RuntimeResponseFormat,
} from "../types.ts";

// No-hook runtime inspection used by provider extensions at JSON boundaries.
export {
  canIdentifyProxyWithoutHooks,
  isProxyWithoutHooks,
} from "#veryfront/platform/compat/error-introspection.ts";

// Trusted stream protocol classification factories for provider parsers.
// The raw WeakMap writer stays in stream-protocol-classification.ts (internal);
// only these factories, which create their own errors and record classification
// internally, are part of the public surface.
export {
  createClassifiedProviderStreamProtocolError,
  createClassifiedStreamRangeError,
} from "../runtime-loader/stream-protocol-classification-factories.ts";

// Anthropic output_config schema closing, shared with durable model-call capture.
export { closeSchemaForOutputConfig } from "./anthropic-output-schema.ts";

export { resolveGoogleThinkingConfig } from "./google-reasoning.ts";
