import { isCallableContractSchema } from "#veryfront/schemas/schema-input.ts";
import {
  schemaToInputJsonSchema,
  tryCompileJsonSchemaValidator,
} from "#veryfront/schemas/json-schema.ts";
import { withPristineIntrinsics } from "#veryfront/schemas/pristine-intrinsics.ts";
import { proxyInputGuidance, proxyUnknownToolGuidance } from "./tool-proxy-guidance.ts";
import { eitherSignal, readSignal, signalFields } from "#veryfront/utils/legacy-signal.ts";
import { getModelOverrideError } from "./execution-config.ts";
import type { RuntimeAgentConfig } from "#veryfront/agent/runtime-agent-config.ts";
import {
  type SnapshotAgentToolApprovalRule,
  snapshotAgentToolApprovalRules,
} from "../tool-approval-rules.ts";
import {
  MAX_RUNTIME_PROVIDER_STREAM_RETRIES,
  resolveRuntimeProviderStreamRetryDelayMs,
} from "./provider-stream-retry-policy.ts";
import { performanceMonotonicClock } from "../streaming/lifecycle/clock.ts";
import { sleep } from "#veryfront/utils/sleep.ts";
import {
  MAX_STEPS_REACHED_METADATA_KEY,
  normalizeRunStepCount,
  planRunStepBudget,
  RUN_STEP_BUDGET_FINISH_REASON,
  stepEndFrame,
} from "./run-step-budget.ts";
import {
  introduceToolCallOccurrence,
  runWithResumedToolCallDispatch,
  runWithToolCallOccurrenceDispatch,
} from "#veryfront/runtime/tool-call-occurrence.ts";
import {
  bindRuntimeStreamForwardingController,
  withRuntimeStreamOwnership,
} from "#veryfront/runtime/runtime-stream-ownership.ts";
import { defineOwnDataProperty } from "#veryfront/security/own-data-property.ts";
import {
  observeAdmittedAgentToolCalls,
  observeGeneratedAgentMessage,
  observeGeneratedAgentTurn,
  observeGeneratedAgentTurnFinish,
  observeRuntimeStream,
  withLocalChildRuntime,
} from "../composition/local-child-execution.ts";
import { forEachSequential } from "./sequential.ts";
import {
  type AgentManualPause,
  agentManualPauseBoundary,
  type AgentPauseCheckpoint,
  isAgentManualPauseBoundary,
  MAX_AGENT_PAUSE_CHECKPOINT_BYTES,
  measureAgentPauseContinuationBytes,
  parseAgentPauseCheckpoint,
} from "./manual-pause.ts";
import { getAgentRuntimeToolCallPart } from "./message-adapter.ts";
import {
  admitTerminalDispatch,
  createTerminalRunControl,
  inheritTerminalRunControl,
  isTerminalRunControlError,
  terminalCompletionResponse,
  terminalDispatchRecord,
  terminalReceiptPersistenceFailure,
} from "./terminal-run-control.ts";
import {
  appendPrivateArray,
  concatPrivateArrays,
  filterPrivateArray,
  flatMapPrivateArray,
  forEachPrivateArray,
  joinPrivateArray,
  mapPrivateArray,
  pushPrivateArray,
  slicePrivateArray,
  somePrivateArray,
} from "#veryfront/security/private-array.ts";
import { utf8ByteLength } from "#veryfront/utils/utf8-byte-length.ts";
import {
  createPrivateTextDecoder,
  encodePrivateText,
  PrivateTextEncoder,
  privateTextSlice,
  privateTextStartsWith,
  privateTextTrim,
} from "#veryfront/security/private-text.ts";
/**
 * Agent Runtime - Core execution engine
 *
 * Handles agent execution with:
 * - Multi-step reasoning (agent loop)
 * - Tool calling and execution
 * - Streaming responses
 * - Memory management
 * - Middleware execution
 *
 * @module ai/agent/runtime
 */

import { privateJsonParse, privateJsonStringify } from "#veryfront/security/private-json.ts";
import {
  createPrivateReadableStream,
  enqueuePrivateStream,
  getPrivateStreamReader,
} from "#veryfront/security/private-stream.ts";

import { chainPrivatePromise, createPrivateDeferred } from "#veryfront/security/private-promise.ts";
import { createPrivateSet } from "#veryfront/security/private-set.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";
import {
  enterSerializedTurn,
  withRuntimeTurnLineage,
} from "#veryfront/agent/runtime/stateful-turn-lineage.ts";
import {
  type AgentConfig,
  type AgentContext,
  type AgentGenerateToolReplacements,
  type AgentResponse,
  type AgentStatus,
  type AgentSystem,
  getTextFromParts,
  type Message,
  type MessagePart,
  type ModelStreamTimeouts,
  type ResolvedRuntimeState,
  type RuntimeReasoningOption,
  type ToolCall,
  type ToolExecutionResultRequest,
  type ToolResultPart,
} from "../types.ts";
import { ensureModelReady, type ModelRuntime, resolveModel } from "#veryfront/provider";
import {
  CONFIG_INVALID,
  DURABLE_RUN_EVENT_PERSISTENCE_FAILED,
  INVALID_ARGUMENT,
  isVeryfrontError,
} from "#veryfront/errors";
import {
  readRuntimeProviderStreamFailureCause,
  readStreamFailureDiagnosticCause,
} from "#veryfront/runtime/provider-stream-error-provenance.ts";
import { generateId } from "#veryfront/utils/id.ts";
import { detectPlatform, getPlatformCapabilities } from "#veryfront/platform/core-platform.ts";
import {
  canIdentifyProxyWithoutHooks,
  isProxyWithoutHooks,
} from "#veryfront/platform/compat/error-introspection.ts";
import { createAgentMemory, type Memory, NoMemory } from "#veryfront/agent/memory/index.ts";
import { normalizeEagerLoadingConfig } from "#veryfront/agent/eager-loading-config.ts";
import {
  normalizeAgentSecurityConfig,
  readStreamMasking,
} from "#veryfront/agent/agent-security-config.ts";
import { isStreamMasked, withStreamMasking } from "./stream-masking-scope.ts";
import { beginMemoryTransaction } from "#veryfront/agent/memory/memory.ts";
import { awaitAbortable } from "#veryfront/utils/abort.ts";
import { serverLogger } from "#veryfront/utils";
import {
  addSpanEvent,
  setActiveSpanErrorStatus as setOtelActiveSpanErrorStatus,
  setSpanAttributes,
  withSpan,
} from "#veryfront/observability/tracing/otlp-setup.ts";
import { setActiveSpanAttributes as setOtelActiveSpanAttributes } from "#veryfront/observability/tracing/otlp-setup.ts";
import {
  buildAttachmentContextFromParts,
  convertToTextGenerationRuntimeRequestMessages,
} from "./text-generation-runtime-message-converter.ts";
import {
  isOversizedAttachment,
  recordOversizedAttachmentsOnRefusal,
} from "./oversized-attachments.ts";
import {
  attachProviderMetadata,
  isProviderReplayDelivered,
  markProviderReplayDelivered,
  readAttachedProviderMetadata,
} from "./provider-metadata.ts";
import { isRuntimeProviderSchemaHiddenTool } from "./local-tool.ts";
import { convertToolsToRuntimeTools } from "./model-tool-converter.ts";
import {
  bindRuntimeRemoteToolSourcesToCredentialOwner,
  constrainRuntimeRemoteToolSources,
  createRuntimeMcpSourceCleanup,
  getRuntimeRemoteToolSources,
  getRuntimeUnavailableOptionalRemoteTools,
  isInlineMcpServersBlocked,
  reportBlockedInlineMcpServers,
} from "./mcp-server-tool-sources.ts";
import {
  runWithInlineMcpServersBlocked,
  runWithRuntimeRemoteToolSources,
} from "./remote-tool-source-context.ts";
import {
  hasRuntimeObservationCapability,
  type RuntimeObservationCapability,
} from "#veryfront/runtime/runtime-observation-carrier.ts";

import {
  announceStreamedToolCallInput,
  type ChatStreamState,
  createRuntimeStreamSource,
  createStreamState,
  processStream,
  resolveRelayableExecutionFailure,
  resolveRuntimeExecutionErrorEvent,
  type StreamingToolCall,
  type StreamingToolResult,
  withRuntimeProviderStreamErrorProvenance,
} from "./chat-stream-handler.ts";
import { StreamLifecycleFailure } from "#veryfront/agent/streaming/lifecycle/index.ts";
import { createRepeatedToolDiscoveryGuard, rediscoveredTool } from "./repeated-tool-discovery.ts";
import { repairToolCall } from "./repair-tool-call.ts";
import { createSensitiveToolInputs, type SensitiveToolInputs } from "./sensitive-tool-inputs.ts";
import { platformMcpLegacyName } from "../platform-mcp-tool-source.ts";
import { readSensitiveArguments } from "#veryfront/tool/sensitive-arguments.ts";
import {
  filterOutputPII,
  filterStructuredPII,
  securityMiddleware,
} from "../middleware/security/validator.ts";
import { MiddlewareChain } from "../middleware/chain.ts";
import {
  getTurnInputValidator,
  getTurnMessageProjectionValidator,
  getTurnMessageValidator,
  getTurnProviderRequestValidator,
  markStatefulTurn,
} from "#veryfront/agent/middleware/turn-validation.ts";
import { tryGetCacheKeyContext } from "#veryfront/cache/cache-key-builder.ts";
import type { Tool, ToolDefinition, ToolExecutionContext } from "#veryfront/tool";
import {
  isLocalModelRuntime,
  supportsModelRuntimeToolCalling,
} from "#veryfront/provider/runtime-inspection.ts";
import {
  generateText,
  streamTextForObservedAgentRuntime,
} from "#veryfront/runtime/runtime-bridge.ts";
import { resolveAgentSystem } from "./effective-agent-system.ts";
import {
  resolveActiveProviderReplayProvider,
  resolveRuntimeGenAiProviderName,
} from "./provider-replay-protocol.ts";
import {
  attachOutputSchemaParser,
  copyOutputSchemaParser,
  readStructuredAgentOutput,
  resolveAgentOutputSchema,
  type ResolvedAgentOutputSchema,
} from "../output-schema.ts";
import {
  captureStreamedToolCallInput,
  collectFinalStreamToolResults,
  collectGeneratedToolResults,
  createToolErrorMessage,
  createToolResultMessage,
  getProviderExecutedToolNames,
  getToolResultError,
  hasSubstantiveAssistantText,
  isInterruptedClientToolCall,
  isRecoverablePlaceholderToolCall,
  isStreamedToolCallIncomplete,
  isToolResultPart,
  materializeStreamedToolCall,
  shouldContinueAfterStreamStep,
} from "./tool-result-continuation.ts";

import {
  enforceSkillPolicy,
  getProviderObservedSkillBodies,
  getTrustedSkillLoadResultIds,
  getTrustedSkillLoadResultRefs,
  hasAmbiguousTrustedSkillLoadResultIds,
  hasTrustedPlatformPolicyToolDefinition,
  hasTrustedPlatformPolicyToolResultPart,
  inheritTrustedPlatformPolicyToolResultPart,
  isFormInputToolName,
  isLoadSkillToolName,
  markTrustedPlatformPolicyToolResultPart,
  prepareTrustedPlatformPolicyMessageForPersistence,
  restoreTrustedPlatformPolicyResultsFromPersistedHistory,
  restoreTrustedSkillLoadResultsFromPauseCheckpoint,
  SUBMITTED_FORM_INPUT_CONTEXT_KEY,
} from "./skill-policy-enforcement.ts";
import {
  type ProviderObservedSkillBody,
  setProviderObservedSkillBodies,
} from "#veryfront/tool/provider-observed-skill-bodies.ts";
import { AgentLoopSkillState } from "./agent-loop-skill-state.ts";
import {
  resolveRuntimeSkillBootstrapId,
  validateRuntimeSkillBootstrapResult,
} from "./skill-bootstrap.ts";
import { hasTrustedHostToolProvenance } from "#veryfront/tool/host-tool-provenance.ts";
import { collectToolDisplays } from "#veryfront/tool/display.ts";
import {
  prepareFrameworkSkillBootstrap,
  runWithFrameworkSkillBootstrap,
} from "#veryfront/skill/loader-provenance.ts";
import {
  isRuntimeGeneratedUserMessage,
  markRuntimeGeneratedUserMessage,
} from "./runtime-message-origin.ts";
import {
  EMPTY_RESPONSE_RECOVERY_PROMPT,
  RuntimeEmptyResponseError,
} from "./empty-response-recovery.ts";
import {
  closeAgentConfigToolSelector,
  getChildToolBoundary,
  getProviderReplayInvokeAgentToolCallsSchema,
  getRuntimeAllowedRemoteTools,
  getRuntimeForwardedIntegrationToolDefs,
  getRuntimeProviderReplayCheckpointMessageId,
  getRuntimeProviderReplayCheckpointPersister,
  getRuntimeProviderReplayCheckpoints,
  getRuntimeProviderReplayCheckpointTurnComplete,
  getRuntimeProviderReplayCheckpointTurnFailed,
  getRuntimeProviderReplayInvokeAgentToolNames,
  getRuntimeProviderTools,
  getRuntimeSourceIntegrationPolicy,
  getRuntimeToolExposureCheckpoint,
  getRuntimeToolExposureCheckpointPersister,
  getRuntimeToolSchemaTarget,
  isRuntimeProviderReplayCheckpointPersistenceRequired,
  isRuntimeToolExposureCheckpointPersistenceRequired,
  type ProviderReplayInvokeAgentToolCall,
  type ProviderReplayInvokeAgentToolName,
  type ProviderReplayTurnFailure,
  resolveRuntimeToolLoading,
  type RuntimeToolFilterConfig,
} from "./runtime-tool-config.ts";

const IntrinsicArrayFilter = Array.prototype.filter;
const IntrinsicArraySome = Array.prototype.some;
const IntrinsicSet = Set;
const IntrinsicSetAdd = Set.prototype.add;
const IntrinsicSetHas = Set.prototype.has;

function intrinsicArraySome<T>(values: readonly T[], predicate: (value: T) => unknown): boolean {
  return IntrinsicReflectApply(IntrinsicArraySome, values, [predicate]) as boolean;
}

function collectVisibleToolNames(tools: readonly { name: string }[]): Set<string> {
  const names = new IntrinsicSet<string>();
  for (let index = 0; index < tools.length; index++) {
    const tool = tools[index];
    if (tool !== undefined) IntrinsicReflectApply(IntrinsicSetAdd, names, [tool.name]);
  }
  return names;
}

function filterVisibleProviderTools(
  providerTools: readonly string[],
  visibleToolNames: ReadonlySet<string>,
): string[] {
  return IntrinsicReflectApply(IntrinsicArrayFilter, providerTools, [
    (toolName: string) =>
      IntrinsicReflectApply(IntrinsicSetHas, visibleToolNames, [toolName]) as boolean,
  ]) as string[];
}
import {
  applyProviderReplayCheckpointsToMessages,
  captureProviderReplayCheckpoint,
  createProviderReplayCheckpointEmissionState,
  type ProviderReplayCheckpoint,
  type ProviderReplayCheckpointEmissionState,
} from "./provider-replay.ts";
import {
  applySourceIntegrationPolicy,
  type SourceIntegrationPolicyManifest,
} from "#veryfront/integrations/source-policy.ts";
import { runWithRemoteIntegrationToolDiscoveryScope } from "#veryfront/integrations/remote-tools.ts";
import {
  isFinalAnswerStep,
  prepareTracedAgentRuntimeStep,
  resolveStepToolChoice,
  startsUserTurn,
  withIntegrationToolDiscoveryStatus,
} from "./agent-runtime-step.ts";
import {
  buildStreamedAssistantMessage,
  isPersistedReasoningPart,
} from "./streamed-assistant-message.ts";
import {
  type DeferredToolSummary,
  flattenSystemInstructions,
  hasRuntimeToolInventory,
  withDeferredToolGroups,
  withRuntimeToolInventory,
} from "./tool-inventory.ts";
import {
  type AgentRunRuntimeContext,
  captureAgentRunRuntimeContext,
  withAgentRunRuntimeContext,
  withAgentRunRuntimeContextMetadata,
} from "./run-runtime-context.ts";

// Re-export from submodules
export { closeSSEStream, generateMessageId, sendSSE } from "./sse-utils.ts";
export {
  RunAlreadyExistsError,
  RunCancelledError,
  RunNotActiveError,
  RunResumeSessionManager,
  WaitConflictError,
  WaitNotPendingError,
} from "./resume-session.ts";
export type {
  RunResumeSessionManagerOptions,
  RunSessionStatus,
  SubmitResumeValueOutcome,
} from "./resume-session.ts";
export {
  executeConfiguredTool,
  getAvailableTools,
  isDynamicTool,
  parseToolArgs,
  resolveConfiguredTool,
} from "./tool-helpers.ts";
export type { ParsedToolArgs, ToolConfigEntry } from "./tool-helpers.ts";
export {
  getProviderToolProfile,
  type ProviderToolCompatOptions,
  type ProviderToolCompatProvider,
  type ProviderToolProfile,
  sanitizeProviderToolSchema,
  selectProviderCompatibleToolNames,
  selectProviderCompatibleTools,
} from "./provider-tool-compat.ts";
export { accumulateUsage, getMaxSteps, normalizeInput } from "./input-utils.ts";
export { createStreamState, processStream } from "./chat-stream-handler.ts";
import {
  resolveStreamLifecycleModeFromEnv,
  type StreamLifecycleMode,
} from "./stream-lifecycle-mode.ts";
export type {
  ChatStreamCallbacks,
  ChatStreamState,
  StreamingToolCall,
} from "./chat-stream-handler.ts";
export {
  DEFAULT_MAX_STEPS,
  DEFAULT_MAX_TOKENS,
  DEFAULT_TEMPERATURE,
  MAX_STREAM_BUFFER_SIZE,
} from "./constants.ts";
export {
  captureStreamedToolCallInput,
  collectFinalStreamToolResults,
  collectGeneratedToolResults,
  collectPersistedToolResults,
  isRecoverablePlaceholderToolCall,
  isStreamedToolCallIncomplete,
  isToolResultPart,
  materializeStreamedToolCall,
  shouldContinueAfterStreamStep,
  type StreamedToolCallMaterialization,
} from "./tool-result-continuation.ts";

const NativeError = Error;

export { enforceSkillPolicy, type SkillPolicyResult } from "./skill-policy-enforcement.ts";

import { DEFAULT_MAX_TOKENS, DEFAULT_TEMPERATURE, getModelMaxOutputTokens } from "./constants.ts";
import { closeSSEStream, generateMessageId, sendSSE } from "./sse-utils.ts";
import {
  executeConfiguredTool,
  getAvailableTools,
  getToolDisplay,
  getToolSensitiveArguments,
  isDynamicTool,
  resolveConfiguredTool,
  type ToolConfigEntry,
} from "./tool-helpers.ts";
import {
  accumulateUsage,
  getMaxSteps,
  normalizeInput,
  propagateSyntheticMessageMarks,
  resolveValidatedTurnInput,
} from "./input-utils.ts";
import { resolveModelProviderOptionKey, resolveRuntimeModel } from "./model-resolution.ts";
import type { RuntimeGenerateTextResult, RuntimeGenerateToolResult } from "./runtime-tool-types.ts";
import { stringifyToolError, throwIfAborted } from "./error-utils.ts";
import { isAbortSignalAborted } from "#veryfront/platform/compat/abort-signal.ts";
import {
  summarizeErrorCausesForLog,
  telemetryErrorType,
} from "#veryfront/observability/telemetry-error.ts";
import { resolveTemperatureParameter } from "./model-capabilities.ts";
import {
  applySkillDelegationOverridesToToolInput,
  isInvokeAgentToolName,
  type SkillDelegationOverrides,
} from "./skill-delegation-overrides.ts";
import {
  type AgentModelRuntimeResolver,
  createModelRuntimeResolverAbortGuard,
  createModelRuntimeResolverAbortScope,
  resolveAgentModelTransport,
  type ResolvedModelTransport,
  revokeModelRuntimeResolver,
  routeModelRuntimeResolver,
} from "./model-transport.ts";
import { readReceivedCatalogScopeForModel } from "#veryfront/provider/veryfront-cloud/catalog-client.ts";
import { createProjectRunInferenceModelResolver } from "./project-run-inference-credential.ts";
import { resolveHostManagedModel } from "./host-model-resolver.ts";
import { buildRuntimeUsageTraceAttributes, type RuntimeUsageTraceInput } from "./trace-usage.ts";
import {
  pickDefinedUsageFields,
  RUNTIME_USAGE_OPTIONAL_TAIL_FIELDS,
} from "#veryfront/provider/runtime-usage.ts";
import {
  createToolExposureCheckpoint,
  createToolExposureState,
  createToolSearchDefinition,
  isProxyDirectToolDefinition,
  listToolExposure,
  loadToolExposureNames,
  parseToolSearchNames,
  readListedToolExposureContract,
  readStepToolExposure,
  reserveStepToolNames,
  searchToolExposure,
  searchToolExposureMetadata,
  TOOL_CALL_TOOL_NAME,
  TOOL_SEARCH_TOOL_NAME,
  type ToolExposureCheckpoint,
  type ToolExposureContract,
  type ToolExposurePlan,
  type ToolExposureState,
  type ToolInventoryPage,
  type ToolMetadataSearchResult,
  type ToolNamesLoadResult,
  type ToolSearchMatch,
  type ToolSearchResult,
} from "./tool-exposure.ts";
import { startupModelTools } from "./startup-model-tools.ts";
import { withToolSignatures } from "./tool-signature.ts";
import { compareStrings } from "#veryfront/utils/compare.ts";
import { createToolResultContext, type ToolResultContext } from "./tool-result-context.ts";
import {
  type PermanentToolFailureRecord,
  permanentToolFailureRecordFor,
  type RunHasTool,
} from "./permanent-tool-failures.ts";
import { createModelToolResultContextMessages } from "./tool-result-context-messages.ts";
import {
  enforceProviderRequestBudget,
  inspectProviderRequestBudget,
  memoizeRequestBudgetInspection,
  type ProviderRequestBudgetInput,
  type ServedRequestLimit,
} from "./final-request-budget.ts";
import { projectHistoricalToolResultsForBudget } from "./aggregate-tool-result-projection.ts";
import { fitDeferredToolSchemasToBudget } from "./deferred-schema-budget.ts";
import { resolveAdditiveReasoningOutputTokens } from "#veryfront/runtime/model-call-context-request.ts";
import {
  currentVeryfrontCloudCatalogScopeKey,
  isVeryfrontCloudCatalogLoadedForScope,
  readServedVeryfrontCloudCatalogModel,
  readVeryfrontCloudModelFacts,
  type VeryfrontCloudSurfaceId,
} from "#veryfront/provider/veryfront-cloud/model-catalog.ts";
import { createAgentKnowledgeTool } from "#veryfront/agent/runtime/knowledge-tools.ts";
import {
  createToolResultReadDefinition,
  GET_TOOL_RESULT_TOOL_NAME,
  readToolResultContext,
} from "./tool-result-context-tools.ts";

const ArrayIsArray = Array.isArray;
const NumberIsFinite = Number.isFinite;
const IntrinsicWeakMap = WeakMap;
const IntrinsicReflectApply = Reflect.apply;
const IntrinsicStructuredClone = globalThis.structuredClone;
const PromiseThen = Promise.prototype.then;
const ObjectCreate = Object.create;
const ObjectDefineProperty = Object.defineProperty;
const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ObjectGetOwnPropertyDescriptors = Object.getOwnPropertyDescriptors;
const ObjectGetPrototypeOf = Object.getPrototypeOf;
const ObjectSetPrototypeOf = Object.setPrototypeOf;
const ObjectHasOwn = Object.hasOwn;
const ObjectIs = Object.is;
const ObjectKeys = Object.keys;
const MathMin = Math.min;
const ObjectValues = Object.values;
const ObjectPrototype = Object.prototype;
const ReflectOwnKeys = Reflect.ownKeys;
const WeakMapGet = IntrinsicWeakMap.prototype.get;
const WeakMapSet = IntrinsicWeakMap.prototype.set;
const IntrinsicURL = URL;
const URLHrefGetter = ObjectGetOwnPropertyDescriptor(URL.prototype, "href")?.get;
const logger = serverLogger.component("agent");
/** Replacement sets that carried the configured skill loader, so startup can still use it. */
const replacementsRetainingSkillLoader = createPrivateWeakStore<object, true>();

const EVAL_RETAINED_SKILL_LOADER_TOOL_IDS = [
  "veryfront__load_skill",
  "veryfront__load_skill_reference",
] as const;

function readSnapshotDescriptorValue(descriptor: PropertyDescriptor, receiver: unknown): unknown {
  if ("value" in descriptor) return descriptor.value;
  if (descriptor.get) return IntrinsicReflectApply(descriptor.get, receiver, []);
  return undefined;
}

function cloneStructuredValuePreservingOpaque<T>(value: T, allowOpaqueObjects = false): T {
  class UnsafeInputCopyError extends TypeError {}
  const seen = new IntrinsicWeakMap<object, unknown>();
  const clone = (candidate: unknown): unknown => {
    if (candidate === null || typeof candidate !== "object") {
      try {
        return IntrinsicStructuredClone(candidate);
      } catch {
        return candidate;
      }
    }
    if (URLHrefGetter) {
      try {
        return new IntrinsicURL(IntrinsicReflectApply(URLHrefGetter, candidate, []));
      } catch {
        // The native URL getter rejects every non-URL object without invoking
        // caller hooks, so ordinary values continue through recursive clone.
      }
    }
    const existing = IntrinsicReflectApply(WeakMapGet, seen, [candidate]);
    if (existing !== undefined) return existing;
    let isArray: boolean;
    try {
      isArray = ArrayIsArray(candidate);
    } catch {
      if (allowOpaqueObjects) return candidate;
      throw new UnsafeInputCopyError("Object input cannot be safely copied");
    }
    if (isArray) return cloneArray(candidate);
    return cloneObject(candidate);
  };
  const cloneArrayFromDescriptors = (candidate: unknown, array: unknown[]): unknown => {
    try {
      // Read array descriptors without invoking a Proxy's indexed get
      // traps. Provider-visible values must not retain the caller's array.
      const descriptors = ObjectGetOwnPropertyDescriptors(candidate);
      const length = descriptors.length?.value;
      if (typeof length !== "number") throw new TypeError("Invalid array length");
      array.length = 0;
      array.length = length;
      for (let index = 0; index < length; index++) {
        const descriptor = ObjectHasOwn(descriptors, index) ? descriptors[index] : undefined;
        array[index] = descriptor
          ? clone(readSnapshotDescriptorValue(descriptor, candidate))
          : undefined;
      }
    } catch (error) {
      if (error instanceof UnsafeInputCopyError) throw error;
      if (!allowOpaqueObjects) {
        throw new UnsafeInputCopyError("Array input cannot be safely copied");
      }
      IntrinsicReflectApply(WeakMapSet, seen, [candidate, candidate]);
      return candidate;
    }
    return array;
  };
  const cloneArray = (candidate: unknown): unknown => {
    const candidateArray = candidate as unknown[];
    const array: unknown[] = [];
    IntrinsicReflectApply(WeakMapSet, seen, [candidate, array]);
    try {
      const length = candidateArray.length;
      for (let index = 0; index < length; index++) {
        array[index] = clone(candidateArray[index]);
      }
    } catch (error) {
      if (error instanceof UnsafeInputCopyError) throw error;
      return cloneArrayFromDescriptors(candidate, array);
    }
    return array;
  };
  const cloneObjectDescriptorValue = (
    descriptor: PropertyDescriptor,
    candidate: unknown,
  ): unknown => {
    if ("value" in descriptor) return clone(descriptor.value);
    if (descriptor.get) return clone(IntrinsicReflectApply(descriptor.get, candidate, []));
    return undefined;
  };
  const cloneObjectDescriptors = (
    candidate: unknown,
    descriptors: PropertyDescriptorMap,
    object: Record<PropertyKey, unknown>,
  ): unknown => {
    IntrinsicReflectApply(WeakMapSet, seen, [candidate, object]);
    for (const key of ReflectOwnKeys(descriptors)) {
      const descriptor = descriptors[key as keyof typeof descriptors];
      if (!descriptor?.enumerable) continue;
      let detachedValue: unknown;
      try {
        detachedValue = cloneObjectDescriptorValue(descriptor, candidate);
        ObjectDefineProperty(object, key, {
          value: detachedValue,
          enumerable: descriptor.enumerable,
          configurable: true,
          writable: true,
        });
      } catch (error) {
        if (error instanceof UnsafeInputCopyError) throw error;
        continue;
      }
    }
    return object;
  };
  const readSnapshotPrototype = (candidate: unknown): object | null => {
    try {
      return ObjectGetPrototypeOf(candidate);
    } catch {
      return ObjectPrototype;
    }
  };
  const cloneSpecialObject = (candidate: unknown): unknown => {
    const serialize = (candidate as { toJSON?: unknown }).toJSON;
    if (typeof serialize === "function") {
      IntrinsicReflectApply(WeakMapSet, seen, [candidate, candidate]);
      const serialized = IntrinsicReflectApply(serialize, candidate, []);
      if (serialized !== candidate) {
        const detached = clone(serialized);
        IntrinsicReflectApply(WeakMapSet, seen, [candidate, detached]);
        return detached;
      }
    }
    const detached = IntrinsicStructuredClone(candidate);
    IntrinsicReflectApply(WeakMapSet, seen, [candidate, detached]);
    return detached;
  };
  const cloneObject = (candidate: unknown): unknown => {
    let prototype: object | null;
    let descriptors: PropertyDescriptorMap;
    try {
      prototype = readSnapshotPrototype(candidate);
      if (prototype !== ObjectPrototype && prototype !== null) {
        try {
          return cloneSpecialObject(candidate);
        } catch (error) {
          if (error instanceof UnsafeInputCopyError) throw error;
          // A nested Proxy can report a native prototype while exposing an
          // ordinary record. Detach its readable fields instead of keeping a
          // caller-owned reference after native cloning rejects it.
          prototype = ObjectPrototype;
        }
      }
      descriptors = ObjectGetOwnPropertyDescriptors(candidate);
    } catch (error) {
      if (error instanceof UnsafeInputCopyError) throw error;
      if (!allowOpaqueObjects) {
        throw new UnsafeInputCopyError("Object input cannot be safely copied");
      }
      return candidate;
    }
    return cloneObjectDescriptors(
      candidate,
      descriptors,
      ObjectCreate(prototype) as Record<PropertyKey, unknown>,
    );
  };
  return clone(value) as T;
}

const PROVIDER_VISIBLE_MESSAGE_PART_FIELDS = [
  "type",
  "text",
  "signature",
  "redactedData",
  "toolCallId",
  "tool_call_id",
  "id",
  "toolName",
  "tool_name",
  "name",
  "args",
  "input",
  "inputText",
  "providerExecuted",
  "supportsDeferredResults",
  "result",
  "output",
  "sourceId",
  "url",
  "title",
  "mediaType",
  "filename",
  "estimatedTokens",
  "uploadId",
  "upload_id",
  "uploadPath",
  "upload_path",
] as const;

function avoidsAmbientMessagePartField(part: MessagePart, key: string): boolean {
  // Keep structural proxy fields and custom prototype fields compatible while
  // excluding accessors installed on the shared Object prototype.
  if (!ObjectHasOwn(ObjectPrototype, key)) return true;
  let current: object | null = part;
  while (current !== null && current !== ObjectPrototype) {
    if (ObjectHasOwn(current, key)) return true;
    current = ObjectGetPrototypeOf(current);
  }
  return false;
}

function cloneKnownMessagePartFields(part: MessagePart): MessagePart {
  const detached = ObjectCreate(ObjectPrototype) as Record<string, unknown>;
  const source = part as Record<string, unknown>;
  for (const key of PROVIDER_VISIBLE_MESSAGE_PART_FIELDS) {
    let value: unknown;
    try {
      if (!avoidsAmbientMessagePartField(part, key)) continue;
      value = source[key];
    } catch {
      continue;
    }
    if (value === undefined) continue;
    ObjectDefineProperty(detached, key, {
      value: cloneStructuredValuePreservingOpaque(value),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  const cloned = detached as MessagePart;
  return isToolResultPart(part) && isToolResultPart(cloned)
    ? inheritTrustedPlatformPolicyToolResultPart(part, cloned)
    : cloned;
}

function cloneOwnMessagePartFields(
  part: MessagePart,
  descriptors: PropertyDescriptorMap,
  detached: Record<string, unknown>,
): void {
  for (const key of ObjectKeys(descriptors)) {
    const descriptor = descriptors[key];
    if (!descriptor) continue;
    let value: unknown;
    try {
      value = readSnapshotDescriptorValue(descriptor, part);
    } catch {
      // Provider conversion ignores unrelated extension accessors. Preserve
      // valid structural fields when one of those accessors cannot be read.
      continue;
    }
    ObjectDefineProperty(detached, key, {
      value: cloneStructuredValuePreservingOpaque(
        value,
        !(PROVIDER_VISIBLE_MESSAGE_PART_FIELDS as readonly string[]).includes(key),
      ),
      enumerable: descriptor.enumerable,
      configurable: true,
      writable: true,
    });
  }
}

function cloneInheritedMessagePartFields(
  part: MessagePart,
  descriptors: PropertyDescriptorMap,
  detached: Record<string, unknown>,
): void {
  const source = part as Record<string, unknown>;
  for (const key of PROVIDER_VISIBLE_MESSAGE_PART_FIELDS) {
    if (ObjectHasOwn(descriptors, key)) continue;
    let value: unknown;
    try {
      if (!avoidsAmbientMessagePartField(part, key)) continue;
      value = source[key];
    } catch {
      continue;
    }
    if (value === undefined) continue;
    ObjectDefineProperty(detached, key, {
      value: cloneStructuredValuePreservingOpaque(value),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
}

function cloneMessagePartForCommit(part: MessagePart): MessagePart {
  let descriptors: PropertyDescriptorMap;
  try {
    descriptors = ObjectGetOwnPropertyDescriptors(part);
  } catch {
    // A structurally valid Proxy can expose the fields consumed by provider
    // conversion while refusing descriptor enumeration. Detach those known
    // fields individually so persistence does not introduce a new failure.
    return cloneKnownMessagePartFields(part);
  }
  const detached = ObjectCreate(ObjectPrototype) as Record<string, unknown>;
  cloneOwnMessagePartFields(part, descriptors, detached);
  cloneInheritedMessagePartFields(part, descriptors, detached);
  const cloned = detached as MessagePart;
  return isToolResultPart(part) && isToolResultPart(cloned)
    ? inheritTrustedPlatformPolicyToolResultPart(part, cloned)
    : cloned;
}

function cloneMessageForCommit(message: Message): Message {
  const parts: MessagePart[] = [];
  for (let index = 0; index < message.parts.length; index++) {
    const part = message.parts[index];
    if (part !== undefined) parts[parts.length] = cloneMessagePartForCommit(part);
  }
  const timestamp = ObjectHasOwn(message, "timestamp") ? message.timestamp : undefined;
  const metadata = ObjectHasOwn(message, "metadata") ? message.metadata : undefined;
  const snapshot = {
    __proto__: null,
    id: message.id,
    role: message.role,
    parts,
    ...(timestamp === undefined ? {} : { timestamp }),
    ...(metadata === undefined
      ? {}
      : { metadata: cloneStructuredValuePreservingOpaque(metadata, true) }),
  };
  return snapshot;
}

function providerArraysEqual(
  left: unknown[],
  right: unknown[],
  seen: WeakMap<object, object>,
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    if (!providerValuesEqual(left[index], right[index], seen)) return false;
  }
  return true;
}

function providerValuesEqual(
  left: unknown,
  right: unknown,
  seen: WeakMap<object, object>,
): boolean {
  if (ObjectIs(left, right)) return true;
  if (
    left === null || right === null ||
    typeof left !== "object" || typeof right !== "object"
  ) return false;

  const knownRight = IntrinsicReflectApply(WeakMapGet, seen, [left]);
  if (knownRight !== undefined) return knownRight === right;
  IntrinsicReflectApply(WeakMapSet, seen, [left, right]);

  const leftIsArray = ArrayIsArray(left);
  if (leftIsArray !== ArrayIsArray(right)) return false;
  if (leftIsArray) {
    return providerArraysEqual(left as unknown[], right as unknown[], seen);
  }

  const leftPrototype = ObjectGetPrototypeOf(left);
  const rightPrototype = ObjectGetPrototypeOf(right);
  if (
    leftPrototype !== rightPrototype ||
    leftPrototype !== ObjectPrototype && leftPrototype !== null
  ) return false;
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = ObjectKeys(leftRecord);
  const rightKeys = ObjectKeys(rightRecord);
  if (leftKeys.length !== rightKeys.length) return false;
  for (let index = 0; index < leftKeys.length; index++) {
    const key = leftKeys[index]!;
    if (
      !ObjectHasOwn(rightRecord, key) ||
      !providerValuesEqual(leftRecord[key], rightRecord[key], seen)
    ) return false;
  }
  return true;
}

function providerMessagesEqual(left: Message, right: Message): boolean {
  return left.role === right.role &&
    providerValuesEqual(left.parts, right.parts, new IntrinsicWeakMap()) &&
    providerValuesEqual(
      readAttachedProviderMetadata(left),
      readAttachedProviderMetadata(right),
      new IntrinsicWeakMap(),
    ) && isProviderReplayDelivered(left) === isProviderReplayDelivered(right);
}

function providerTranscriptsEqual(left: readonly Message[], right: readonly Message[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    const leftMessage = left[index]!;
    const rightMessage = right[index]!;
    if (!providerMessagesEqual(leftMessage, rightMessage)) return false;
  }
  return true;
}

function providerTranscriptIsOrderedSubset(
  subset: readonly Message[],
  full: readonly Message[],
): boolean {
  let fullIndex = 0;
  for (let subsetIndex = 0; subsetIndex < subset.length; subsetIndex++) {
    const candidate = subset[subsetIndex]!;
    let matched = false;
    while (fullIndex < full.length) {
      const current = full[fullIndex++]!;
      if (providerMessagesEqual(candidate, current)) {
        matched = true;
        break;
      }
    }
    if (!matched) return false;
  }
  return true;
}

/** Clone inside an owned wrapper so host brand probes never inspect the candidate. */
function cloneStructuredValue<T>(value: T): T {
  return (IntrinsicReflectApply(IntrinsicStructuredClone, globalThis, [[value]]) as [T])[0];
}

function getStructuredCloneFailureFingerprint(error: unknown): string | undefined {
  if (!(error instanceof DOMException) || error.name !== "DataCloneError") {
    return undefined;
  }
  return `${error.name}\u0000${error.message}`;
}

function captureOpaqueProxyCloneFailureFingerprints(): readonly string[] {
  const revokedArrayProxy = Proxy.revocable([], {});
  revokedArrayProxy.revoke();
  const probes = [
    new Proxy({}, {}),
    new Proxy([], {}),
    new Proxy(ObjectCreate(null), {}),
    revokedArrayProxy.proxy,
  ];
  const fingerprints: string[] = [];
  for (const probe of probes) {
    try {
      cloneStructuredValue(probe);
    } catch (error) {
      const fingerprint = getStructuredCloneFailureFingerprint(error);
      if (fingerprint !== undefined && !fingerprints.includes(fingerprint)) {
        pushPrivateArray(fingerprints, fingerprint);
      }
    }
  }
  return fingerprints;
}

const OPAQUE_PROXY_CLONE_FAILURE_FINGERPRINTS = captureOpaqueProxyCloneFailureFingerprints();

function isOpaqueProxyCloneFailure(error: unknown): boolean {
  const fingerprint = getStructuredCloneFailureFingerprint(error);
  return fingerprint !== undefined &&
    OPAQUE_PROXY_CLONE_FAILURE_FINGERPRINTS.includes(fingerprint);
}

type RuntimeStateCloneFallback =
  | "root"
  | "message"
  | "provider-options"
  | "provider-bucket"
  | "cache-control"
  | "provider-metadata"
  | "opaque";

function isArrayWithoutThrowing(value: object): boolean {
  try {
    return ArrayIsArray(value);
  } catch {
    return false;
  }
}

function shouldRecoverOpaqueProxyContainer(
  value: object,
  fallback: RuntimeStateCloneFallback,
): boolean {
  return fallback === "root"
    ? isArrayWithoutThrowing(value)
    : fallback !== "opaque" && fallback !== "provider-metadata";
}

function getChildRuntimeStateCloneFallback(
  fallback: RuntimeStateCloneFallback,
  parentIsArray: boolean,
  key: PropertyKey,
  providerOptionKey: string | undefined,
): RuntimeStateCloneFallback {
  if (fallback === "root" && parentIsArray) {
    return "message";
  }
  if (fallback === "message" && key === "providerOptions") {
    return "provider-options";
  }
  if (
    fallback === "provider-options" &&
    (key === "anthropic" || key === "veryfront-cloud" || key === providerOptionKey)
  ) {
    return "provider-bucket";
  }
  if (fallback === "provider-bucket") {
    return key === "cacheControl" ? "cache-control" : "provider-metadata";
  }
  if (fallback === "cache-control") {
    return "provider-metadata";
  }
  return "opaque";
}

function isOrdinaryRecordPrototype(prototype: object | null): boolean {
  if (prototype === null || prototype === ObjectPrototype) {
    return true;
  }
  if (isProxyWithoutHooks(prototype)) {
    return false;
  }
  try {
    return ObjectGetPrototypeOf(prototype) === null;
  } catch {
    return false;
  }
}

function copyRuntimeStateDescriptors(
  clone: unknown[] | Record<PropertyKey, unknown>,
  descriptors: PropertyDescriptorMap,
  isArray: boolean,
  clones: WeakMap<object, unknown>,
  proxyDetectionAvailable: boolean,
  fallback: RuntimeStateCloneFallback,
  providerOptionKey: string | undefined,
): void {
  const lengthDescriptor = isArray ? descriptors.length : undefined;
  for (const key of ReflectOwnKeys(descriptors)) {
    if (isArray && key === "length") {
      continue;
    }
    const descriptor = descriptors[key as keyof PropertyDescriptorMap];
    if (!descriptor) {
      continue;
    }
    if ("value" in descriptor) {
      descriptor.value = cloneRuntimeStateMutableValue(
        descriptor.value,
        clones,
        proxyDetectionAvailable,
        getChildRuntimeStateCloneFallback(fallback, isArray, key, providerOptionKey),
        providerOptionKey,
      );
    }
    ObjectDefineProperty(clone, key, descriptor);
  }
  if (lengthDescriptor) {
    ObjectDefineProperty(clone, "length", lengthDescriptor);
  }
}

interface RuntimeStateContainerInput {
  value: object;
  isArray: boolean;
}

function cloneRuntimeStateContainer(
  input: RuntimeStateContainerInput,
  clones: WeakMap<object, unknown>,
  proxyDetectionAvailable: boolean,
  fallback: RuntimeStateCloneFallback,
  providerOptionKey: string | undefined,
): unknown {
  const { value, isArray } = input;
  let prototype: object | null;
  try {
    prototype = ObjectGetPrototypeOf(value);
  } catch {
    return value;
  }
  if (!isArray && !isOrdinaryRecordPrototype(prototype)) {
    return value;
  }

  let descriptors: PropertyDescriptorMap;
  try {
    descriptors = ObjectGetOwnPropertyDescriptors(value);
  } catch {
    return value;
  }

  let clone: unknown[] | Record<PropertyKey, unknown>;
  if (isArray) clone = [];
  else clone = ObjectCreate(prototype === null ? null : ObjectPrototype);
  clones.set(value, clone);
  copyRuntimeStateDescriptors(
    clone,
    descriptors,
    isArray,
    clones,
    proxyDetectionAvailable,
    fallback,
    providerOptionKey,
  );
  return clone;
}

function cloneRuntimeStateMutableValue(
  value: unknown,
  clones: WeakMap<object, unknown>,
  proxyDetectionAvailable: boolean,
  fallback: RuntimeStateCloneFallback,
  providerOptionKey: string | undefined,
): unknown {
  if (typeof value !== "object" || value === null) {
    return value;
  }
  if (proxyDetectionAvailable && isProxyWithoutHooks(value)) {
    return value;
  }

  const existing = clones.get(value);
  if (existing !== undefined) {
    return existing;
  }

  const inspectFrameworkContainer = shouldRecoverOpaqueProxyContainer(value, fallback);
  if (!proxyDetectionAvailable && fallback === "provider-metadata") {
    // Without host-level Proxy branding, unknown provider metadata cannot be
    // reflected over safely. Keep it opaque instead of structured-cloning it,
    // which would evaluate enumerable accessors. Known cacheControl metadata
    // still follows the descriptor-first framework-container path.
    return value;
  }
  if (!proxyDetectionAvailable && !inspectFrameworkContainer) {
    try {
      const clone = cloneStructuredValue(value);
      clones.set(value, clone);
      return clone;
    } catch (error) {
      // Proxy branding is unavailable on browser and edge hosts. Compare the
      // failure with trusted, host-local Proxy failures before reflecting over
      // the value. Unlike matching engine-specific text, this remains valid
      // across engines and localized exception messages. Framework-owned
      // structured-system containers are copied from descriptors before this
      // branch so metadata accessors stay inert. Unknown values still fail
      // closed without reflective Proxy probes.
      if (
        isOpaqueProxyCloneFailure(error) ||
        getStructuredCloneFailureFingerprint(error) === undefined
      ) {
        return value;
      }
    }
  }

  const isArray = isArrayWithoutThrowing(value);
  return cloneRuntimeStateContainer(
    { value, isArray },
    clones,
    proxyDetectionAvailable,
    fallback,
    providerOptionKey,
  );
}

export function cloneRuntimeStateMutableData<T>(
  value: T,
  proxyDetectionAvailable = canIdentifyProxyWithoutHooks,
  providerOptionKey?: string,
): T {
  return cloneRuntimeStateMutableValue(
    value,
    new IntrinsicWeakMap<object, unknown>(),
    proxyDetectionAvailable,
    "root",
    providerOptionKey,
  ) as T;
}

type DeferredRecoveryOutput =
  | { kind: "sse"; chunk: Uint8Array; isTextEvent: boolean }
  | { kind: "callback"; chunk: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function hasRetryableProviderCause(error: unknown): boolean {
  const providerFailure = readRuntimeProviderStreamFailureCause(error);
  if (providerFailure.found) {
    return isRecord(providerFailure.cause) && providerFailure.cause.retryable === true;
  }

  if (error instanceof StreamLifecycleFailure) {
    return error.lifecycleError.source === "provider" && error.lifecycleError.retryable === true;
  }

  return false;
}

function readProviderStreamRetryAfterMs(error: unknown): unknown {
  // Active lifecycle mode keeps the provider error beside its failure, not on it.
  const providerFailure =
    error instanceof StreamLifecycleFailure && error.lifecycleError.source === "provider"
      ? readStreamFailureDiagnosticCause(error)
      : readRuntimeProviderStreamFailureCause(error);
  if (!providerFailure.found || !isRecord(providerFailure.cause)) return undefined;
  return ObjectGetOwnPropertyDescriptor(providerFailure.cause, "retryAfterMs")?.value;
}

/**
 * Progress a failed attempt made that a replay cannot take back. Reasoning is
 * excluded: the client has seen it only as closed reasoning blocks, and a replay
 * opens its own block instead of rewriting them.
 */
function hasRuntimeCommittedStreamProgress(state: ChatStreamState): boolean {
  return state.accumulatedText.length > 0 ||
    state.toolCalls.size > 0 || state.toolResults.length > 0 ||
    state.suppressedToolCalls.length > 0 || state.finishReason !== null ||
    intrinsicArraySome(ObjectValues(state.usage), (value) => value !== undefined && value !== 0);
}

/**
 * What one model call's provider attempts have sent to the client. Only
 * reasoning blocks can precede a replay; every other event commits the call.
 */
interface ProviderStreamAttemptOutput {
  sawNonReasoningEvent: boolean;
  /** Open reasoning blocks by id, with the observation their start carried. */
  openReasoningBlocks: Map<string, unknown>;
  /**
   * When the last non-empty reasoning delta was sent, or when the call started.
   * Strict stream watchdogs ignore delimiters and empty deltas, so those do not
   * count as progress here either.
   */
  lastProgressAtMs: number;
}

function createProviderStreamAttemptOutput(): ProviderStreamAttemptOutput {
  return {
    sawNonReasoningEvent: false,
    openReasoningBlocks: createPrivateMap(),
    lastProgressAtMs: performanceMonotonicClock.nowMs(),
  };
}

function noteProviderStreamAttemptChunk(
  output: ProviderStreamAttemptOutput,
  chunk: Uint8Array,
): void {
  const payload = createPrivateTextDecoder().decode(chunk);
  let event:
    | { type?: unknown; id?: unknown; delta?: unknown; privateRuntimeObservation?: unknown }
    | undefined;
  if (privateTextStartsWith(payload, "data: ")) {
    try {
      const parsed = privateJsonParse(privateTextSlice(payload, "data: ".length));
      if (isRecord(parsed)) event = parsed;
    } catch {
      event = undefined;
    }
  }
  if (event === undefined || typeof event.id !== "string") {
    output.sawNonReasoningEvent = true;
    return;
  }
  switch (event.type) {
    case "reasoning-start":
      output.openReasoningBlocks.set(event.id, event.privateRuntimeObservation);
      return;
    case "reasoning-delta":
      if (typeof event.delta === "string" && event.delta.length > 0) {
        output.lastProgressAtMs = performanceMonotonicClock.nowMs();
      }
      return;
    case "reasoning-end":
      output.openReasoningBlocks.delete(event.id);
      return;
    default:
      output.sawNonReasoningEvent = true;
  }
}

/**
 * Close the reasoning blocks a failed attempt left open. A provider that rejects
 * its stream mid-reasoning ends the attempt without a `reasoning-end`, and the
 * replay must not open its own block inside an unterminated one.
 */
function closeProviderStreamAttemptReasoning(
  output: ProviderStreamAttemptOutput,
  controller: ReadableStreamDefaultController,
  encoder: TextEncoder,
): void {
  for (const [id, observation] of output.openReasoningBlocks) {
    sendSSE(controller, encoder, {
      type: "reasoning-end",
      id,
      ...(observation === undefined ? {} : { privateRuntimeObservation: observation }),
    });
  }
}

/**
 * Give a replay's reasoning blocks their own ids. Providers restart block ids on
 * every request, and stream consumers treat a repeated id as a replay of the
 * closed block: they drop its content and the signature on its end event.
 */
function rewriteReplayReasoningSseChunkId(
  chunk: Uint8Array,
  retryAttempt: number,
  encoder: TextEncoder,
): Uint8Array {
  if (retryAttempt === 0) return chunk;
  const payload = createPrivateTextDecoder().decode(chunk);
  if (!privateTextStartsWith(payload, "data: ")) return chunk;
  let event: unknown;
  try {
    event = privateJsonParse(privateTextSlice(payload, "data: ".length));
  } catch {
    return chunk;
  }
  if (
    !isRecord(event) || typeof event.id !== "string" ||
    (event.type !== "reasoning-start" && event.type !== "reasoning-delta" &&
      event.type !== "reasoning-end")
  ) {
    return chunk;
  }
  const id = `${event.id}:retry:${retryAttempt}`;
  return encodePrivateText(`data: ${privateJsonStringify({ ...event, id })}\n\n`, encoder);
}

function canReplayProviderStream(input: {
  state: ChatStreamState;
  attempts: number;
  abortSignal: AbortSignal | undefined;
  hasUsageProgress: boolean;
  attemptOutput: ProviderStreamAttemptOutput;
}): boolean {
  return input.attempts < MAX_RUNTIME_PROVIDER_STREAM_RETRIES &&
    (input.abortSignal === undefined || !isAbortSignalAborted(input.abortSignal)) &&
    !input.hasUsageProgress &&
    !input.attemptOutput.sawNonReasoningEvent &&
    !hasRuntimeCommittedStreamProgress(input.state);
}

function isTextSseChunk(chunk: Uint8Array): boolean {
  const payload = createPrivateTextDecoder().decode(chunk);
  if (!privateTextStartsWith(payload, "data: ")) {
    return false;
  }

  try {
    const event = privateJsonParse(privateTextSlice(payload, "data: ".length)) as {
      type?: unknown;
    };
    return event.type === "text-start" || event.type === "text-delta" ||
      event.type === "text-end";
  } catch {
    return false;
  }
}

function isTextEndSseChunk(chunk: Uint8Array): boolean {
  const payload = createPrivateTextDecoder().decode(chunk);
  if (!privateTextStartsWith(payload, "data: ")) {
    return false;
  }

  try {
    const event = privateJsonParse(privateTextSlice(payload, "data: ".length)) as {
      type?: unknown;
    };
    return event.type === "text-end";
  } catch {
    return false;
  }
}

function textDeltaFromSseChunk(chunk: Uint8Array): string | undefined {
  const payload = createPrivateTextDecoder().decode(chunk);
  if (!privateTextStartsWith(payload, "data: ")) {
    return undefined;
  }

  try {
    const event = privateJsonParse(privateTextSlice(payload, "data: ".length)) as Record<
      string,
      unknown
    >;
    return event.type === "text-delta" && typeof event.delta === "string" ? event.delta : undefined;
  } catch {
    return undefined;
  }
}

function stripLeadingText(
  text: string,
  remainingPrefixLength: number,
): { text: string; remainingPrefixLength: number } {
  const consumedLength = Math.min(text.length, remainingPrefixLength);
  return {
    text: privateTextSlice(text, consumedLength),
    remainingPrefixLength: remainingPrefixLength - consumedLength,
  };
}

function stripTextDeltaPrefixFromSseChunk(
  chunk: Uint8Array,
  remainingPrefixLength: number,
  encoder: TextEncoder,
): { chunk: Uint8Array | undefined; remainingPrefixLength: number } {
  const payload = createPrivateTextDecoder().decode(chunk);
  if (!privateTextStartsWith(payload, "data: ")) {
    return { chunk, remainingPrefixLength };
  }

  try {
    const event = privateJsonParse(privateTextSlice(payload, "data: ".length)) as Record<
      string,
      unknown
    >;
    if (event.type !== "text-delta" || typeof event.delta !== "string") {
      return { chunk, remainingPrefixLength };
    }
    const stripped = stripLeadingText(event.delta, remainingPrefixLength);
    if (stripped.text.length === 0) {
      return { chunk: undefined, remainingPrefixLength: stripped.remainingPrefixLength };
    }
    return {
      chunk: encodePrivateText(
        `data: ${privateJsonStringify({ ...event, delta: stripped.text })}\n\n`,
        encoder,
      ),
      remainingPrefixLength: stripped.remainingPrefixLength,
    };
  } catch {
    return { chunk, remainingPrefixLength };
  }
}

function rewriteRecoveryTextSseChunkId(
  chunk: Uint8Array,
  fallbackId: string,
  encoder: TextEncoder,
): Uint8Array {
  const payload = createPrivateTextDecoder().decode(chunk);
  if (!privateTextStartsWith(payload, "data: ")) {
    return chunk;
  }

  try {
    const event = privateJsonParse(privateTextSlice(payload, "data: ".length)) as Record<
      string,
      unknown
    >;
    if (
      event.type !== "text-start" && event.type !== "text-delta" &&
      event.type !== "text-end"
    ) {
      return chunk;
    }
    const id = typeof event.id === "string" && event.id.length > 0
      ? `${event.id}:recovery`
      : fallbackId;
    return encodePrivateText(`data: ${privateJsonStringify({ ...event, id })}\n\n`, encoder);
  } catch {
    return chunk;
  }
}

const OUTPUT_SCHEMA_REJECTION_ERROR_EVENT = {
  type: "error",
  error: "Agent output failed outputSchema validation",
  code: "AGENT_OUTPUT_SCHEMA_VALIDATION_FAILED",
} as const;

async function observeGeneratedAgentOutputSchemaFailure(): Promise<void> {
  const encoder = new PrivateTextEncoder();
  const stream = observeRuntimeStream(createPrivateReadableStream<Uint8Array>({
    start(controller) {
      sendSSE(controller, encoder, OUTPUT_SCHEMA_REJECTION_ERROR_EVENT);
      closeSSEStream(controller);
    },
  }));
  const reader = getPrivateStreamReader(stream);
  try {
    while (!(await reader.read()).done) {
      // Drain the synthetic stream so observeRuntimeStream mirrors the error event.
    }
  } finally {
    reader.releaseLock();
  }
}

async function observeGeneratedAgentOutputSchemaRejection(
  messageId: string,
  response: RuntimeGenerateTextResult,
): Promise<void> {
  await observeGeneratedAgentTurn(messageId, response);
  await observeGeneratedAgentOutputSchemaFailure();
}

type OutputSchemaObservationSnapshotStatus = "complete" | "partial" | "unsupported";

interface OutputSchemaObservationSnapshot {
  value: unknown;
  status: OutputSchemaObservationSnapshotStatus;
  reasons: string[];
}

interface OutputSchemaObservationSnapshotContext {
  seen: WeakMap<object, true>;
  remainingNodes: number;
}

const OUTPUT_SCHEMA_OBSERVATION_UNSUPPORTED_OBJECT = "[unsupported object]";
const OUTPUT_SCHEMA_OBSERVATION_UNSUPPORTED_ACCESSOR = "[unsupported accessor]";
const OUTPUT_SCHEMA_OBSERVATION_MAX_DEPTH = 32;
const OUTPUT_SCHEMA_OBSERVATION_MAX_ARRAY_ITEMS = 100;
const OUTPUT_SCHEMA_OBSERVATION_MAX_OBJECT_KEYS = 100;
const OUTPUT_SCHEMA_OBSERVATION_MAX_NODES = 1_000;

function addOutputSchemaObservationReason(reasons: string[], reason: string): void {
  for (let index = 0; index < reasons.length; index++) {
    if (ObjectHasOwn(reasons, index) && reasons[index] === reason) return;
  }
  pushPrivateArray(reasons, reason);
}

function createOutputSchemaSnapshotContext(): OutputSchemaObservationSnapshotContext {
  return {
    seen: new IntrinsicWeakMap<object, true>(),
    remainingNodes: OUTPUT_SCHEMA_OBSERVATION_MAX_NODES,
  };
}

function snapshotOutputSchemaArrayItem(
  property: PropertyDescriptor | undefined,
  context: OutputSchemaObservationSnapshotContext,
  depth: number,
): OutputSchemaObservationSnapshot {
  if (property && ObjectHasOwn(property, "value")) {
    return snapshotOutputSchemaObservationValue(property.value, context, depth + 1);
  }
  if (property) {
    return {
      value: OUTPUT_SCHEMA_OBSERVATION_UNSUPPORTED_ACCESSOR,
      status: "partial",
      reasons: ["accessor_property"],
    };
  }
  return { value: null, status: "complete", reasons: [] };
}

function snapshotOutputSchemaArray(
  value: unknown,
  context: OutputSchemaObservationSnapshotContext,
  depth: number,
  reasons: string[],
): OutputSchemaObservationSnapshot {
  const output: unknown[] = [];
  const arrayValue = value as unknown[];
  let length: number;
  try {
    length = arrayValue.length;
  } catch {
    return {
      value: OUTPUT_SCHEMA_OBSERVATION_UNSUPPORTED_OBJECT,
      status: "unsupported",
      reasons: ["unsupported_object"],
    };
  }
  const limit = MathMin(length, OUTPUT_SCHEMA_OBSERVATION_MAX_ARRAY_ITEMS);
  for (let index = 0; index < limit; index++) {
    let property: PropertyDescriptor | undefined;
    try {
      property = ObjectGetOwnPropertyDescriptor(arrayValue, index);
    } catch {
      return {
        value: OUTPUT_SCHEMA_OBSERVATION_UNSUPPORTED_OBJECT,
        status: "unsupported",
        reasons: ["unsupported_object"],
      };
    }
    const item = snapshotOutputSchemaArrayItem(property, context, depth);
    defineOwnDataProperty(output, index, item.value, {
      enumerable: true,
      configurable: true,
      writable: true,
    });
    forEachPrivateArray(
      item.reasons,
      (reason) => addOutputSchemaObservationReason(reasons, reason),
    );
    if (item.status === "unsupported") {
      addOutputSchemaObservationReason(reasons, "unsupported_array_item");
    }
  }
  if (length > limit) {
    defineOwnDataProperty(output, limit, `[truncated ${length - limit} items]`, {
      enumerable: true,
      configurable: true,
      writable: true,
    });
    addOutputSchemaObservationReason(reasons, "array_truncated");
  }
  return { value: output, status: reasons.length > 0 ? "partial" : "complete", reasons };
}

interface OutputSchemaObjectSnapshotState {
  output: Record<string, unknown>;
  reasons: string[];
  copiedKeys: number;
}

function snapshotOutputSchemaObjectProperty(
  key: PropertyKey | undefined,
  descriptors: PropertyDescriptorMap,
  context: OutputSchemaObservationSnapshotContext,
  depth: number,
  state: OutputSchemaObjectSnapshotState,
): boolean {
  if (typeof key !== "string") {
    addOutputSchemaObservationReason(state.reasons, "unsupported_property_key");
    return false;
  }
  const descriptor = descriptors[key];
  if (!descriptor?.enumerable) return false;
  if (state.copiedKeys >= OUTPUT_SCHEMA_OBSERVATION_MAX_OBJECT_KEYS) {
    addOutputSchemaObservationReason(state.reasons, "object_keys_truncated");
    return true;
  }
  if (context.remainingNodes <= 0) {
    addOutputSchemaObservationReason(state.reasons, "aggregate_budget_exhausted");
    return true;
  }
  if (!ObjectHasOwn(descriptor, "value")) {
    defineOwnDataProperty(state.output, key, OUTPUT_SCHEMA_OBSERVATION_UNSUPPORTED_ACCESSOR, {
      enumerable: true,
      configurable: true,
      writable: true,
    });
    state.copiedKeys += 1;
    addOutputSchemaObservationReason(state.reasons, "accessor_property");
    return false;
  }
  const item = snapshotOutputSchemaObservationValue(descriptor.value, context, depth + 1);
  defineOwnDataProperty(state.output, key, item.value, {
    enumerable: true,
    configurable: true,
    writable: true,
  });
  state.copiedKeys += 1;
  forEachPrivateArray(
    item.reasons,
    (reason) => addOutputSchemaObservationReason(state.reasons, reason),
  );
  if (item.status === "unsupported") {
    addOutputSchemaObservationReason(state.reasons, "unsupported_property");
  }
  return false;
}

function snapshotOutputSchemaObject(
  value: unknown,
  context: OutputSchemaObservationSnapshotContext,
  depth: number,
  reasons: string[],
): OutputSchemaObservationSnapshot {
  const output = ObjectCreate(null) as Record<string, unknown>;
  let descriptors: PropertyDescriptorMap;
  try {
    descriptors = ObjectGetOwnPropertyDescriptors(value);
  } catch {
    return {
      value: OUTPUT_SCHEMA_OBSERVATION_UNSUPPORTED_OBJECT,
      status: "unsupported",
      reasons: ["unsupported_object"],
    };
  }
  const state: OutputSchemaObjectSnapshotState = { output, reasons, copiedKeys: 0 };
  const descriptorKeys = ReflectOwnKeys(descriptors);
  for (let keyIndex = 0; keyIndex < descriptorKeys.length; keyIndex++) {
    if (!ObjectHasOwn(descriptorKeys, keyIndex)) continue;
    const key = descriptorKeys[keyIndex];
    if (snapshotOutputSchemaObjectProperty(key, descriptors, context, depth, state)) break;
  }
  return { value: output, status: reasons.length > 0 ? "partial" : "complete", reasons };
}

function snapshotOutputSchemaObservationValue(
  value: unknown,
  context: OutputSchemaObservationSnapshotContext = createOutputSchemaSnapshotContext(),
  depth = 0,
): OutputSchemaObservationSnapshot {
  const reasons: string[] = [];
  context.remainingNodes -= 1;
  if (context.remainingNodes < 0) {
    return {
      value: "[truncated nested data]",
      status: "partial",
      reasons: ["aggregate_budget_exhausted"],
    };
  }
  if (typeof value === "number" && !NumberIsFinite(value)) {
    // JSON has no NaN or Infinity; serializing them would silently store null.
    return {
      value: "[unsupported number]",
      status: "unsupported",
      reasons: ["unsupported_number"],
    };
  }
  if (
    value === null || typeof value === "string" || typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return { value, status: "complete", reasons };
  }
  if (typeof value !== "object") {
    return {
      value: `[unsupported ${typeof value}]`,
      status: "unsupported",
      reasons: [`unsupported_${typeof value}`],
    };
  }

  if (!canIdentifyProxyWithoutHooks || isProxyWithoutHooks(value)) {
    return {
      value: OUTPUT_SCHEMA_OBSERVATION_UNSUPPORTED_OBJECT,
      status: "unsupported",
      reasons: ["unsupported_object"],
    };
  }
  if (IntrinsicReflectApply(WeakMapGet, context.seen, [value]) === true) {
    return { value: "[circular]", status: "partial", reasons: ["circular"] };
  }
  if (depth >= OUTPUT_SCHEMA_OBSERVATION_MAX_DEPTH) {
    return {
      value: "[truncated nested data]",
      status: "partial",
      reasons: ["max_depth"],
    };
  }

  let isArray: boolean;
  try {
    isArray = ArrayIsArray(value);
  } catch {
    return {
      value: OUTPUT_SCHEMA_OBSERVATION_UNSUPPORTED_OBJECT,
      status: "unsupported",
      reasons: ["unsupported_object"],
    };
  }

  if (!isArray) {
    let prototype: object | null;
    try {
      prototype = ObjectGetPrototypeOf(value);
    } catch {
      return {
        value: OUTPUT_SCHEMA_OBSERVATION_UNSUPPORTED_OBJECT,
        status: "unsupported",
        reasons: ["unsupported_object"],
      };
    }
    if (!isOrdinaryRecordPrototype(prototype)) {
      return {
        value: OUTPUT_SCHEMA_OBSERVATION_UNSUPPORTED_OBJECT,
        status: "unsupported",
        reasons: ["unsupported_object"],
      };
    }
  }

  IntrinsicReflectApply(WeakMapSet, context.seen, [value, true]);
  if (isArray) return snapshotOutputSchemaArray(value, context, depth, reasons);
  return snapshotOutputSchemaObject(value, context, depth, reasons);
}

function createOutputSchemaObservationFields(
  object: unknown,
): { data: unknown; object: unknown; objectEncoding: "snapshot" | undefined } {
  let snapshot: OutputSchemaObservationSnapshot;
  try {
    snapshot = snapshotOutputSchemaObservationValue(object);
  } catch {
    snapshot = {
      value: OUTPUT_SCHEMA_OBSERVATION_UNSUPPORTED_OBJECT,
      status: "unsupported",
      reasons: ["unsupported_object"],
    };
  }
  if (snapshot.status === "complete") {
    return { data: snapshot.value, object: snapshot.value, objectEncoding: undefined };
  }
  const value = {
    captureStatus: snapshot.status,
    reasons: snapshot.reasons,
    value: snapshot.value,
  };
  return {
    data: value,
    object: value,
    objectEncoding: "snapshot",
  };
}

function withOutputSchemaObservationObject<
  TTurn extends RuntimeGenerateTextResult & { object?: unknown },
>(
  turn: TTurn,
): TTurn & { objectEncoding?: "snapshot" } {
  const structured = readStructuredAgentOutput(turn);
  if (!structured) return turn;
  return { ...turn, ...createOutputSchemaObservationFields(structured.data) };
}

function buildGeneratedAssistantMessage(
  response: RuntimeGenerateTextResult,
  metadata: { id: string; timestamp: number },
): Message {
  const parts: MessagePart[] = [];
  if (response.text) pushPrivateArray(parts, { type: "text", text: response.text });
  const responseToolCalls = response.toolCalls ?? [];
  for (let index = 0; index < responseToolCalls.length; index++) {
    if (!ObjectHasOwn(responseToolCalls, index)) continue;
    const toolCall = responseToolCalls[index]!;
    pushPrivateArray(parts, {
      type: `tool-${toolCall.toolName}`,
      toolCallId: toolCall.toolCallId,
      toolName: toolCall.toolName,
      args: toolCall.input as Record<string, unknown>,
    });
  }
  return attachProviderMetadata({
    ...metadata,
    role: "assistant",
    parts,
  }, response.providerMetadata);
}

const TOOL_SEARCH_NEXT_STEP_NAME_LIMIT = 5;

function toolSearchMissNextStep(
  result: ToolSearchResult | ToolMetadataSearchResult,
  fallback: string,
): string {
  return ObjectHasOwn(result, "suggestedGroup")
    ? `No executable tool matched. Try veryfront__tool_search with query: "${result.suggestedGroup}".`
    : fallback;
}

function toolSearchLoadedNextStep(matches: readonly ToolSearchMatch[]): string {
  let names = "";
  let listed = 0;
  for (let index = 0; index < matches.length; index++) {
    if (!ObjectHasOwn(matches, index)) continue;
    const match = matches[index]!;
    if (match.status !== "loaded") continue;
    if (listed === TOOL_SEARCH_NEXT_STEP_NAME_LIMIT) {
      names += ", and more";
      break;
    }
    names += `${listed === 0 ? "" : ", "}"${match.name}"`;
    listed += 1;
  }
  return `Loaded tools: ${names}. Use the tool definitions supplied on the next model call. Call the matching loaded tool directly; no separate schema lookup is needed.`;
}

function quotedToolNames(names: readonly string[], conjunction: "and" | "or"): string {
  let quoted = "";
  for (let index = 0; index < names.length; index++) {
    if (!ObjectHasOwn(names, index)) continue;
    const separator = index === 0 ? "" : index === names.length - 1 ? ` ${conjunction} ` : ", ";
    quoted += `${separator}"${names[index]}"`;
  }
  return quoted;
}

function toolSearchNamesNextStep(result: ToolNamesLoadResult): string {
  const steps: string[] = [];
  if (result.loadedCount > 0) pushPrivateArray(steps, toolSearchLoadedNextStep(result.matches));
  const available: string[] = [];
  for (let index = 0; index < result.matches.length; index++) {
    if (!ObjectHasOwn(result.matches, index)) continue;
    const match = result.matches[index]!;
    if (match.status === "available") pushPrivateArray(available, match.name);
  }
  if (available.length > 0) {
    pushPrivateArray(
      steps,
      `Already available: ${quotedToolNames(available, "and")}. Call them directly.`,
    );
  }
  if (result.notLoaded.length > 0) {
    pushPrivateArray(
      steps,
      `Not loaded within the current tool limit: ${
        quotedToolNames(result.notLoaded, "and")
      }. Load them in a later call once a loaded tool is no longer needed.`,
    );
  }
  if (result.notFound.length > 0) {
    pushPrivateArray(
      steps,
      `No authorized executable tool is named ${
        quotedToolNames(result.notFound, "or")
      }. Use search with a short capability phrase, or inventory: 'all', to find the exact name.`,
    );
  }
  return joinPrivateArray(steps, " ");
}

type FrameworkToolSearchResult =
  | ToolSearchResult
  | ToolInventoryPage
  | ToolMetadataSearchResult
  | ToolNamesLoadResult
  | (ToolSearchResult & { contract: ToolExposureContract });

const TOOL_SEARCH_MODES = ["schema", "search", "inventory", "names", "query"] as const;
const TOOL_SEARCH_INVENTORY_OPTIONS = ["domain", "resource", "cursor", "limit"] as const;

function readToolSearchArg(args: Record<string, unknown>, key: string): unknown {
  const property = ObjectGetOwnPropertyDescriptor(args, key);
  if (!property) return undefined;
  if (!ObjectHasOwn(property, "value")) {
    throw new Error("veryfront__tool_search requires data properties");
  }
  return property.value;
}

function hasToolSearchArg(args: Record<string, unknown>, key: string): boolean {
  return readToolSearchArg(args, key) !== undefined;
}

function executeFrameworkToolSearch(input: {
  args: Record<string, unknown>;
  plan: ToolExposurePlan;
  state: ToolExposureState;
}): {
  result: FrameworkToolSearchResult & { nextStep: string };
  checkpoint: ReturnType<typeof createToolExposureCheckpoint>;
} {
  if (isProxyWithoutHooks(input.args)) {
    throw new Error("veryfront__tool_search requires data properties");
  }
  // The provider schema has no root combinator, so enforce exactly one mode here.
  const modes = filterPrivateArray(
    TOOL_SEARCH_MODES,
    (mode) => hasToolSearchArg(input.args, mode),
  );
  if (modes.length !== 1) {
    throw new Error(
      `veryfront__tool_search requires exactly one of schema, search, inventory, names, or query; received ${
        modes.length === 0 ? "none" : joinPrivateArray(modes, ", ")
      }`,
    );
  }
  const inventoryOptions = filterPrivateArray(
    TOOL_SEARCH_INVENTORY_OPTIONS,
    (option) => hasToolSearchArg(input.args, option),
  );
  if (modes[0] !== "inventory" && inventoryOptions.length > 0) {
    throw new Error(
      `veryfront__tool_search ${
        joinPrivateArray(inventoryOptions, ", ")
      } applies only with inventory`,
    );
  }
  // Every call of one assistant turn runs against the same step plan, so read
  // it as the earlier calls of the turn have left it.
  const { available, deferred } = readStepToolExposure({ plan: input.plan, state: input.state });
  const reserveAvailable = (matches: readonly { name: string; status: string }[]) =>
    reserveStepToolNames({
      plan: input.plan,
      state: input.state,
      names: mapPrivateArray(
        filterPrivateArray(matches, (match) => match.status === "available"),
        (match) => match.name,
      ),
    });
  const checkpoint = () => createToolExposureCheckpoint(input.plan.authorized, input.state);
  const proxyCallGuidance =
    "Call provider-native tools, agent invocation tools and framework form_input/load_skill controls directly when exposed. Call discovered server tools with veryfront__tool_call using their exact name and input; validation runs on the server.";
  if (modes[0] === "search") {
    const phrase = readToolSearchArg(input.args, "search");
    const query = typeof phrase === "string" ? privateTextTrim(phrase) : "";
    if (!query) {
      throw new Error(
        "veryfront__tool_search search requires a non-empty capability phrase string",
      );
    }
    const result = searchToolExposureMetadata({
      query,
      authorized: deferred,
      available,
    });
    reserveAvailable(result.matches);
    let nextStep = result.miss
      ? toolSearchMissNextStep(
        result,
        "No executable tool matched. Use inventory to browse authorized tool names. A project resource title is not a tool name.",
      )
      : "Signatures summarize inputs. Call available tools directly. To load a deferred tool for the next step, pass its exact name as query.";
    if (input.plan.proxy && !result.miss) {
      nextStep =
        "Preview only: this does not discover or load tools. Use names or query to discover a target first. " +
        proxyCallGuidance;
    }
    if (result.remaining !== undefined && result.remaining > 0) {
      nextStep +=
        " More matches remain. Try a narrower search or browse inventory: 'all' with nextCursor. For groups, use query to load successive batches.";
    }
    return {
      result: {
        ...result,
        matches: withToolSignatures(result.matches, available, deferred),
        nextStep,
      },
      checkpoint: checkpoint(),
    };
  }
  if (input.plan.proxy && modes[0] === "schema") {
    throw new Error("Proxy tools use signatures, not schema loading");
  }
  if (modes[0] === "schema") {
    const name = readToolSearchArg(input.args, "schema");
    if (typeof name !== "string" || !name) {
      throw new Error("veryfront__tool_search schema requires one exact tool name string");
    }
    const contract = readListedToolExposureContract({ name, authorized: input.plan.authorized });
    if (contract === undefined) {
      return {
        result: {
          matches: [],
          resultCount: 0,
          loadedCount: 0,
          miss: true,
          nextStep:
            "No authorized executable tool has that exact name. Use search or inventory to find one, then use schema with an exact returned name.",
        },
        checkpoint: checkpoint(),
      };
    }
    const result = searchToolExposure({
      query: contract.name,
      authorized: filterPrivateArray(deferred, (tool) => tool.name === contract.name),
      available: filterPrivateArray(available, (tool) => tool.name === contract.name),
      state: input.state,
      maxLoadedTools: input.plan.maxLoadedTools,
      step: input.plan,
    });
    // Read from the result, not the step plan: an earlier call in this step can
    // have evicted a tool the plan still lists as visible.
    const isAvailable = somePrivateArray(
      result.matches,
      (match) => match.name === contract.name && match.status === "available",
    );
    return {
      result: {
        ...result,
        contract,
        nextStep: isAvailable
          ? "This tool is already available. Call it with this input schema. The output schema is the declared result contract, or null when absent."
          : result.loadedCount > 0
          ? "This tool is loaded for the next step. Call it with this input schema. The output schema is the declared result contract, or null when absent."
          : "These are the exact declared schemas, but the tool could not be loaded within the current tool limit.",
      },
      checkpoint: checkpoint(),
    };
  }
  if (modes[0] === "inventory") {
    const scope = readToolSearchArg(input.args, "inventory");
    const cursor = readToolSearchArg(input.args, "cursor");
    const limit = readToolSearchArg(input.args, "limit");
    const domain = readToolSearchArg(input.args, "domain");
    const resource = readToolSearchArg(input.args, "resource");
    if (scope !== "all" && scope !== "platform") {
      throw new Error(
        'veryfront__tool_search inventory must be "all" or "platform"; pass domain, resource, cursor, and limit as top-level fields',
      );
    }
    if (domain !== undefined && typeof domain !== "string") {
      throw new Error("Invalid tool inventory domain");
    }
    if (resource !== undefined && typeof resource !== "string") {
      throw new Error("Invalid tool inventory resource");
    }
    if (cursor !== undefined && typeof cursor !== "string") {
      throw new Error("Invalid tool inventory cursor");
    }
    if (limit !== undefined && typeof limit !== "number") {
      throw new Error("Invalid tool inventory limit");
    }
    const result = listToolExposure({
      authorized: deferred,
      available,
      cursor,
      limit,
      scope,
      domain,
      resource,
    });
    const inventoryNextStep = input.plan.proxy
      ? "Inventory does not discover or load tools. Use names or query with a returned exact name first. " +
        proxyCallGuidance + " Pass nextPageInput unchanged to browse the next page."
      : "These are executable tool names, not project definitions. Call available tools directly; use schema with one exact deferred name to load its input schema for the next step. Pass nextPageInput unchanged to browse the next page. A null nextPageInput means the inventory is complete.";
    reserveAvailable(result.matches);
    return {
      result: {
        ...result,
        nextStep: result.invalidFilter
          ? "No authorized tool has that filter value. Use one of allowedValues, or pass restartInput unchanged to browse without domain and resource filters."
          : inventoryNextStep,
      },
      checkpoint: checkpoint(),
    };
  }
  if (modes[0] === "names") {
    const result = loadToolExposureNames({
      names: parseToolSearchNames(readToolSearchArg(input.args, "names")),
      authorized: deferred,
      available,
      state: input.state,
      maxLoadedTools: input.plan.maxLoadedTools,
      // Every call of one assistant turn runs against the same step plan.
      step: input.plan,
    });
    return {
      result: {
        ...result,
        matches: withToolSignatures(result.matches, available, deferred),
        nextStep: input.plan.proxy ? proxyCallGuidance : toolSearchNamesNextStep(result),
      },
      checkpoint: checkpoint(),
    };
  }
  const phrase = readToolSearchArg(input.args, "query");
  const query = typeof phrase === "string" ? privateTextTrim(phrase) : "";
  if (!query) {
    throw new Error('veryfront__tool_search requires a non-empty "query" string');
  }
  const result: ToolSearchResult = searchToolExposure({
    query,
    authorized: deferred,
    available,
    state: input.state,
    maxLoadedTools: input.plan.maxLoadedTools,
    step: input.plan,
  });
  let nextStep: string;
  if (input.plan.proxy && result.matches.length > 0) {
    nextStep = proxyCallGuidance;
  } else if (result.loadedCount > 0) {
    nextStep = toolSearchLoadedNextStep(result.matches);
  } else if (somePrivateArray(result.matches, (match) => match.status === "available")) {
    nextStep =
      "Matching candidates are already available. A search match does not establish that a tool can perform the request; check its contract before calling it.";
  } else if (result.notLoaded !== undefined) {
    nextStep =
      "A matching tool could not be loaded within the current tool limit. Continue with the available tools, or load it by exact name in a later step.";
  } else if (
    somePrivateArray(
      deferred,
      (tool) => !IntrinsicReflectApply(IntrinsicSetHas, input.state.loadedToolNames, [tool.name]),
    )
  ) {
    nextStep = toolSearchMissNextStep(
      result,
      "No executable tool matched this query. Use veryfront__tool_search with inventory: 'all' to browse authorized tool names, then use schema with one exact name. A project resource title is not a tool name.",
    );
  } else {
    nextStep = "Continue with the available tools or answer without a tool.";
  }
  if (input.plan.proxy && result.matches.length === 0) {
    nextStep = toolSearchMissNextStep(
      result,
      "No executable tool matched. Browse inventory or search an exact authorized name before calling a tool.",
    );
  }
  if (result.remaining !== undefined && result.remaining > 0) {
    nextStep += result.notLoaded?.length
      ? " More group members remain, but the current tool limit prevents loading them. Browse inventory: 'all' for their names."
      : " More group members remain. Repeat this query on the next model step to load the next batch.";
  }
  return {
    result: {
      ...result,
      matches: withToolSignatures(result.matches, available, deferred),
      nextStep,
    },
    checkpoint: checkpoint(),
  };
}

async function persistToolExposureCheckpointBeforeContinuation(input: {
  checkpoint: ToolExposureCheckpoint;
  persist: ((checkpoint: ToolExposureCheckpoint) => void | Promise<void>) | undefined;
  required: boolean;
}): Promise<void> {
  if (!input.persist) {
    if (input.required) {
      throw new Error("Tool exposure checkpoint persistence is required before continuation");
    }
    return;
  }
  await input.persist(input.checkpoint);
}

type RuntimeProviderReplayCheckpointEmission = {
  state: ProviderReplayCheckpointEmissionState | undefined;
  persist: ((checkpoint: ProviderReplayCheckpoint) => void | Promise<void>) | undefined;
  complete:
    | ((invokeAgentToolCalls?: ProviderReplayInvokeAgentToolCall[]) => void | Promise<void>)
    | undefined;
  invokeAgentToolNames: ReadonlySet<ProviderReplayInvokeAgentToolName>;
  fail: ((failure?: ProviderReplayTurnFailure) => void | Promise<void>) | undefined;
  failed: boolean;
  required: boolean;
};

function resolveRuntimeProviderReplayCheckpointEmission(
  config: AgentConfig,
): RuntimeProviderReplayCheckpointEmission {
  const messageId = getRuntimeProviderReplayCheckpointMessageId(config);
  const checkpoints = getRuntimeProviderReplayCheckpoints(config);
  let existingCheckpoint: ProviderReplayCheckpoint | undefined;
  if (messageId && checkpoints) {
    for (let index = 0; index < checkpoints.length; index++) {
      if (!ObjectHasOwn(checkpoints, index)) continue;
      const checkpoint = checkpoints[index];
      if (checkpoint?.messageId === messageId) {
        existingCheckpoint = checkpoint;
        break;
      }
    }
  }
  return {
    state: messageId
      ? createProviderReplayCheckpointEmissionState({ messageId, existingCheckpoint })
      : undefined,
    persist: getRuntimeProviderReplayCheckpointPersister(config),
    complete: getRuntimeProviderReplayCheckpointTurnComplete(config),
    invokeAgentToolNames: createPrivateSet(getRuntimeProviderReplayInvokeAgentToolNames(config)),
    fail: getRuntimeProviderReplayCheckpointTurnFailed(config),
    failed: false,
    required: isRuntimeProviderReplayCheckpointPersistenceRequired(config),
  };
}

async function failProviderReplayCheckpointTurn(
  emission: RuntimeProviderReplayCheckpointEmission,
  failure?: ProviderReplayTurnFailure,
): Promise<void> {
  if (emission.failed) return;
  emission.failed = true;
  await emission.fail?.(failure);
}

async function persistProviderReplayCheckpointAfterTurn(input: {
  emission: RuntimeProviderReplayCheckpointEmission;
  providerMetadata: Record<string, unknown> | undefined;
  invokeAgentToolCalls?: ProviderReplayInvokeAgentToolCall[];
  deferCompletion?: boolean;
}): Promise<void> {
  try {
    await persistProviderReplayCheckpointAfterTurnUnsafe(input);
  } catch (error) {
    await failProviderReplayCheckpointTurn(
      input.emission,
      resolveProviderReplayPersistenceFailure(error),
    );
    throw error;
  }
}

/**
 * Attribute a checkpoint persistence failure to Veryfront, not to the provider.
 *
 * Only the curated title and code of our own durable-run-event error cross the
 * boundary; anything else falls back to the relay's neutral default.
 */
function resolveProviderReplayPersistenceFailure(
  error: unknown,
): ProviderReplayTurnFailure | undefined {
  if (
    !isVeryfrontError(error) ||
    error.slug !== DURABLE_RUN_EVENT_PERSISTENCE_FAILED.slug
  ) {
    return undefined;
  }
  return {
    message: error.title,
    code: "DURABLE_RUN_EVENT_PERSISTENCE_FAILED",
  };
}

async function persistProviderReplayCheckpointAfterTurnUnsafe(input: {
  emission: RuntimeProviderReplayCheckpointEmission;
  providerMetadata: Record<string, unknown> | undefined;
  invokeAgentToolCalls?: ProviderReplayInvokeAgentToolCall[];
  deferCompletion?: boolean;
}): Promise<void> {
  if (!input.emission.state) {
    if (input.emission.required) {
      throw DURABLE_RUN_EVENT_PERSISTENCE_FAILED.create({
        detail: "provider replay checkpoint message identity is required",
      });
    }
    if (input.deferCompletion !== true) {
      await input.emission.complete?.(input.invokeAgentToolCalls);
    }
    return;
  }
  const checkpoint = captureProviderReplayCheckpoint(
    input.emission.state,
    input.providerMetadata,
  );
  if (!checkpoint) {
    if (input.deferCompletion !== true) {
      await input.emission.complete?.(input.invokeAgentToolCalls);
    }
    return;
  }
  if (!input.emission.persist) {
    if (input.emission.required) {
      throw DURABLE_RUN_EVENT_PERSISTENCE_FAILED.create({
        detail: "provider replay checkpoint persistence is required before continuation",
      });
    }
    return;
  }
  await input.emission.persist(checkpoint);
  if (input.deferCompletion !== true) {
    await input.emission.complete?.(input.invokeAgentToolCalls);
  }
}

async function completeDeferredProviderReplayCheckpointTurn(
  emission: RuntimeProviderReplayCheckpointEmission,
  invokeAgentToolCalls: ProviderReplayInvokeAgentToolCall[] | undefined,
): Promise<void> {
  try {
    await emission.complete?.(invokeAgentToolCalls);
  } catch (error) {
    await failProviderReplayCheckpointTurn(
      emission,
      resolveProviderReplayPersistenceFailure(error),
    );
    throw error;
  }
}

type ProviderReplayDelegationArgsContext = {
  activeSkillDelegationOverrides: SkillDelegationOverrides | undefined;
  toolsConfig: AgentConfig["tools"];
  agentId: string;
  hasToolReplacements: boolean;
};

function applyProviderReplayDelegationOverrides(
  toolName: string,
  args: Record<string, unknown>,
  context: ProviderReplayDelegationArgsContext,
): Record<string, unknown> {
  if (!isInvokeAgentToolName(toolName)) return args;
  return applySkillDelegationOverridesToToolInput(
    toolName,
    args,
    context.hasToolReplacements ? undefined : context.activeSkillDelegationOverrides,
    context.hasToolReplacements
      ? undefined
      : resolveConfiguredTool(context.toolsConfig, toolName, { agentId: context.agentId }) ??
        undefined,
  );
}

function collectGeneratedParallelInvokeAgentToolCalls(
  toolCalls: RuntimeGenerateTextResult["toolCalls"],
  toolResults: ReadonlyMap<string, RuntimeGenerateToolResult>,
  allowedToolNames: ReadonlySet<ProviderReplayInvokeAgentToolName>,
  plan: ToolExposurePlan,
  delegationArgsContext: ProviderReplayDelegationArgsContext,
): ProviderReplayInvokeAgentToolCall[] | undefined {
  const calls: ProviderReplayInvokeAgentToolCall[] = [];
  if (!toolCalls) return undefined;
  for (let index = 0; index < toolCalls.length; index++) {
    if (!ObjectHasOwn(toolCalls, index)) continue;
    const toolCall = toolCalls[index];
    if (
      !toolCall ||
      !IntrinsicReflectApply(IntrinsicSetHas, allowedToolNames, [
        toolCall.toolName as ProviderReplayInvokeAgentToolName,
      ]) ||
      !isToolVisibleForStep(toolCall.toolName, plan) ||
      (!delegationArgsContext.hasToolReplacements && toolResults.has(toolCall.toolCallId)) ||
      !toolCall.input || typeof toolCall.input !== "object" || ArrayIsArray(toolCall.input)
    ) {
      continue;
    }
    const effectiveArgs = applyProviderReplayDelegationOverrides(
      toolCall.toolName,
      toolCall.input as Record<string, unknown>,
      delegationArgsContext,
    );
    pushPrivateArray(calls, {
      toolCallId: toolCall.toolCallId,
      toolName: toolCall.toolName as ProviderReplayInvokeAgentToolName,
      toolArgsJson: privateJsonStringify(effectiveArgs),
    });
  }
  return calls.length >= 2 ? getProviderReplayInvokeAgentToolCallsSchema().parse(calls) : undefined;
}

function collectStreamedParallelInvokeAgentToolCalls(
  toolCalls: readonly StreamingToolCall[],
  toolResults: ReadonlyMap<string, StreamingToolResult>,
  allowedToolNames: ReadonlySet<ProviderReplayInvokeAgentToolName>,
  shouldContinue: boolean,
  plan: ToolExposurePlan,
  delegationArgsContext: ProviderReplayDelegationArgsContext,
): ProviderReplayInvokeAgentToolCall[] | undefined {
  if (!shouldContinue) return undefined;
  const calls: ProviderReplayInvokeAgentToolCall[] = [];
  for (let index = 0; index < toolCalls.length; index++) {
    if (!ObjectHasOwn(toolCalls, index)) continue;
    const toolCall = toolCalls[index];
    if (
      !toolCall || toolCall.inputAvailable !== true || toolCall.providerExecuted === true ||
      !isToolVisibleForStep(toolCall.name, plan) ||
      toolResults.has(toolCall.id) ||
      !IntrinsicReflectApply(IntrinsicSetHas, allowedToolNames, [
        toolCall.name as ProviderReplayInvokeAgentToolName,
      ])
    ) {
      continue;
    }
    const materialized = materializeStreamedToolCall(toolCall);
    if (materialized.kind !== "complete") continue;
    const args = "args" in materialized.part ? materialized.part.args : {};
    const effectiveArgs = applyProviderReplayDelegationOverrides(
      toolCall.name,
      args,
      delegationArgsContext,
    );
    pushPrivateArray(calls, {
      toolCallId: toolCall.id,
      toolName: toolCall.name as ProviderReplayInvokeAgentToolName,
      toolArgsJson: privateJsonStringify(effectiveArgs),
    });
  }
  return calls.length >= 2 ? getProviderReplayInvokeAgentToolCallsSchema().parse(calls) : undefined;
}

type SameTurnSkillDelegationOrder = "prefix" | "interleaved" | undefined;

function generatedSameTurnSkillDelegationOrder(
  toolCalls: RuntimeGenerateTextResult["toolCalls"],
  toolResults: ReadonlyMap<string, RuntimeGenerateToolResult>,
  allowedToolNames: ReadonlySet<ProviderReplayInvokeAgentToolName>,
): SameTurnSkillDelegationOrder {
  let sawDelegation = false;
  let sawSkillAfterDelegation = false;
  let sawSkillBeforeDelegation = false;
  let sawOtherToolBeforeDelegation = false;
  for (let index = 0; index < (toolCalls?.length ?? 0); index++) {
    if (!ObjectHasOwn(toolCalls!, index)) continue;
    const toolCall = toolCalls![index]!;
    if (toolResults.has(toolCall.toolCallId)) continue;
    if (isLoadSkillToolName(toolCall.toolName)) {
      if (sawDelegation) sawSkillAfterDelegation = true;
      else sawSkillBeforeDelegation = true;
      continue;
    }
    if (
      IntrinsicReflectApply(IntrinsicSetHas, allowedToolNames, [
        toolCall.toolName as ProviderReplayInvokeAgentToolName,
      ])
    ) {
      if (sawSkillAfterDelegation) return "interleaved";
      sawDelegation = true;
    } else if (!sawDelegation) {
      sawOtherToolBeforeDelegation = true;
    }
  }
  if (!sawSkillBeforeDelegation || !sawDelegation) return undefined;
  // A deferred boundary holds every forwarded tool end, so another tool that
  // runs before the delegations (for example one that waits on the host)
  // could never complete. Keep that turn on the sequential path.
  return sawOtherToolBeforeDelegation ? "interleaved" : "prefix";
}

function streamedSameTurnSkillDelegationOrder(
  toolCalls: readonly StreamingToolCall[],
  toolResults: ReadonlyMap<string, StreamingToolResult>,
  allowedToolNames: ReadonlySet<ProviderReplayInvokeAgentToolName>,
): SameTurnSkillDelegationOrder {
  let sawDelegation = false;
  let sawSkillAfterDelegation = false;
  let sawSkillBeforeDelegation = false;
  let sawOtherToolBeforeDelegation = false;
  for (let index = 0; index < toolCalls.length; index++) {
    if (!ObjectHasOwn(toolCalls, index)) continue;
    const toolCall = toolCalls[index]!;
    if (toolCall.inputAvailable !== true) continue;
    // Execution folds a streamed load_skill result in call order, so a completed
    // skill call still orders its overrides relative to the delegations.
    if (isLoadSkillToolName(toolCall.name)) {
      if (sawDelegation) sawSkillAfterDelegation = true;
      else sawSkillBeforeDelegation = true;
      continue;
    }
    if (toolCall.providerExecuted === true || toolResults.has(toolCall.id)) continue;
    if (
      IntrinsicReflectApply(IntrinsicSetHas, allowedToolNames, [
        toolCall.name as ProviderReplayInvokeAgentToolName,
      ])
    ) {
      if (sawSkillAfterDelegation) return "interleaved";
      sawDelegation = true;
    } else if (!sawDelegation) {
      sawOtherToolBeforeDelegation = true;
    }
  }
  if (!sawSkillBeforeDelegation || !sawDelegation) return undefined;
  // A deferred boundary holds every forwarded tool end, so another tool that
  // runs before the delegations (for example one that waits on the host)
  // could never complete. Keep that turn on the sequential path.
  return sawOtherToolBeforeDelegation ? "interleaved" : "prefix";
}

function isToolVisibleForStep(toolName: string, plan: ToolExposurePlan): boolean {
  return intrinsicArraySome(plan.visible, (tool) => tool.name === toolName);
}

function isFrameworkToolSearch(toolName: string, plan: ToolExposurePlan): boolean {
  return toolName === TOOL_SEARCH_TOOL_NAME &&
    isToolVisibleForStep(toolName, plan) &&
    !intrinsicArraySome(plan.authorized, (tool) => tool.name === toolName);
}

/**
 * The model and wire surface whose provider tool rules apply this step. A
 * built Veryfront Cloud model's own facts win; a model runtime without them
 * (an executor proxy) uses the target trusted preparation resolved only for
 * the same effective model. Per-request overrides keep their own provider rules.
 */
function resolveStepToolSchemaOptions(
  config: AgentConfig,
  languageModel: ModelRuntime,
  effectiveModel: string,
): { toolSchemaModel?: string; wireSurface?: VeryfrontCloudSurfaceId } {
  const surface = readVeryfrontCloudModelFacts(languageModel)?.surface;
  if (surface !== undefined) return { wireSurface: surface };
  const target = getRuntimeToolSchemaTarget(config);
  if (target?.model === undefined || target.model !== effectiveModel) return {};
  return target.wireSurface === undefined
    ? { toolSchemaModel: target.model }
    : { toolSchemaModel: target.model, wireSurface: target.wireSurface };
}

function hasToolResultContextEnabled(
  config: Pick<AgentConfig, "toolResultContext">,
): boolean {
  return config.toolResultContext === true ||
    (typeof config.toolResultContext === "object" && config.toolResultContext !== null);
}

function createActiveToolResultContext(input: {
  config: Pick<AgentConfig, "tools" | "toolResultContext">;
  hasToolReplacements?: boolean;
  supportsToolCalling?: boolean;
}): ToolResultContext | undefined {
  if (
    input.config.tools === false || input.supportsToolCalling === false ||
    input.hasToolReplacements ||
    !hasToolResultContextEnabled(input.config)
  ) {
    return undefined;
  }
  return createToolResultContext({
    limits: typeof input.config.toolResultContext === "object" &&
        input.config.toolResultContext !== null
      ? input.config.toolResultContext
      : undefined,
  });
}

function toolResultReaderHasNameConflict(plan: ToolExposurePlan): boolean {
  return intrinsicArraySome(plan.authorized, (tool) => tool.name === GET_TOOL_RESULT_TOOL_NAME) ||
    intrinsicArraySome(plan.visible, (tool) => tool.name === GET_TOOL_RESULT_TOOL_NAME) ||
    intrinsicArraySome(plan.deferred, (tool) => tool.name === GET_TOOL_RESULT_TOOL_NAME);
}

function canExposeToolResultReader(input: {
  plan: ToolExposurePlan;
  context: ToolResultContext | undefined;
}): boolean {
  return input.context !== undefined &&
    (input.context.size > 0 || input.plan.proxy === true) &&
    !toolResultReaderHasNameConflict(input.plan);
}

function assertToolResultReaderNameAvailable(input: {
  plan: ToolExposurePlan;
  context: ToolResultContext | undefined;
}): void {
  if (input.context === undefined || !toolResultReaderHasNameConflict(input.plan)) {
    return;
  }
  throw new Error(toolResultReaderUnavailableError());
}

function withToolResultReaderTool(
  tools: readonly ToolDefinition[],
  exposeReader: boolean,
): ToolDefinition[] {
  const visible = mapPrivateArray(tools, (tool) => tool);
  if (exposeReader) pushPrivateArray(visible, createToolResultReadDefinition());
  return visible;
}

// Reserve the reader's slot whenever references can be created: a result
// produced later in the step still makes the reader required at conversion.
function getToolResultReaderReservedSlots(context: ToolResultContext | undefined): number {
  return context === undefined ? 0 : 1;
}

function getRequiredToolResultReaderNames(exposeReader: boolean): readonly string[] | undefined {
  return exposeReader ? [GET_TOOL_RESULT_TOOL_NAME] : undefined;
}

/** Names provider schema capping must keep: the result reader and authored startup tools. */
function getRequiredRuntimeToolNames(
  exposeReader: boolean,
  bootstrapToolNames: readonly string[],
): readonly string[] | undefined {
  const reader = getRequiredToolResultReaderNames(exposeReader);
  if (bootstrapToolNames.length === 0) return reader;
  return reader === undefined ? bootstrapToolNames : [...reader, ...bootstrapToolNames];
}

/** Internal admission boundary: external validators never receive preparation callbacks. */
type TurnProviderRequestAdmission = (
  system: AgentSystem,
  messages: Message[],
  preparation?: {
    /** Prepare durable state; false means no dispatch or pause was accepted. */
    beforeAcceptance?: () => Promise<void | boolean>;
    /** Validate a pause preview without accepting a provider request. */
    deferAcceptance?: boolean;
  },
) => Promise<void>;

type RuntimeStepRequestInput = {
  messages: Message[];
  plan: ToolExposurePlan;
  toolResultContext: ToolResultContext | undefined;
  supportsToolCalling: boolean;
  agentWriteFinalResponseToolGuardEnabled: boolean;
  providerTools: Parameters<typeof filterVisibleProviderTools>[0];
  model: string;
  languageModel: ModelRuntime;
  /** Provider tool-schema rules for this step's model and wire surface. */
  toolSchemaOptions: ReturnType<typeof resolveStepToolSchemaOptions>;
  broadCatalog: boolean;
  baseSystemPrompt: Parameters<typeof synchronizeRuntimeToolInventory>[0];
  integrationToolDiscovery: Parameters<typeof withIntegrationToolDiscoveryStatus>[1];
  runRuntimeContext: Parameters<typeof withAgentRunRuntimeContext>[1];
  /** Authored startup tools provider schema capping must keep. */
  bootstrapToolNames: readonly string[];
};

/** Assemble the exact provider request one model step would send for a plan and messages. */
function assembleRuntimeStepRequest(input: RuntimeStepRequestInput) {
  const exposeToolResultReader = canExposeToolResultReader({
    plan: input.plan,
    context: input.toolResultContext,
  });
  const tools = withToolResultReaderTool(input.plan.visible, exposeToolResultReader);
  const visibleToolNames = collectVisibleToolNames(tools);
  const stepProviderTools = input.supportsToolCalling &&
      !input.agentWriteFinalResponseToolGuardEnabled
    ? filterVisibleProviderTools(input.providerTools, visibleToolNames)
    : [];
  const modelTools = startupModelTools(tools, input.plan.bootstrapToolNames);
  const runtimeTools = convertToolsToRuntimeTools(modelTools, {
    model: input.model,
    ...input.toolSchemaOptions,
    providerTools: stepProviderTools,
    requiredToolNames: getRequiredRuntimeToolNames(
      exposeToolResultReader,
      input.bootstrapToolNames,
    ),
  });
  const deferred = input.agentWriteFinalResponseToolGuardEnabled
    ? filterPrivateArray(
      input.plan.deferred,
      (tool) => shouldHideProjectToolAfterAgentWriteSuccess(tool.name),
    )
    : input.plan.deferred;
  const systemPrompt = withIntegrationToolDiscoveryStatus(
    synchronizeRuntimeToolInventory(input.baseSystemPrompt, runtimeTools, deferred, {
      proxy: input.plan.proxy,
    }),
    input.integrationToolDiscovery,
  );
  // A standalone agent has no hosted inventory. Add its map to this request only
  // so the next step rebuilds it from the tools that are still deferred.
  const providerPrompt = input.broadCatalog && runtimeTools &&
      ObjectHasOwn(runtimeTools, TOOL_SEARCH_TOOL_NAME) &&
      !hasRuntimeToolInventory(input.baseSystemPrompt)
    ? withDeferredToolGroups(systemPrompt, deferred, ObjectKeys(runtimeTools), {
      proxy: input.plan.proxy,
    })
    : systemPrompt;
  return {
    tools,
    runtimeTools,
    systemPrompt,
    providerSystemPrompt: withAgentRunRuntimeContext(providerPrompt, input.runRuntimeContext),
    // A server-local runtime fetches attachments from this machine, where a
    // loopback or private-network URL resolves; only a remote provider needs
    // the URL to be reachable from the internet.
    providerMessages: convertToTextGenerationRuntimeRequestMessages(input.messages, {
      requireInternetReachableAttachments: !isLocalModelRuntime(input.languageModel),
    }),
  };
}

/**
 * Served token limits for a Veryfront Cloud model, when its served catalog
 * declares them. A model built here names its own catalog; a managed hosted
 * proxy registers no facts, so it reads the catalog its run scope carries.
 */
/** Catalog scope of a model this process did not build: one it received, else the ambient one. */
function readUnbuiltModelCatalogScopeKey(languageModel: ModelRuntime) {
  const received = readReceivedCatalogScopeForModel(languageModel);
  if (received !== undefined) return received;
  return languageModel.provider === "veryfront-cloud"
    ? currentVeryfrontCloudCatalogScopeKey()
    : undefined;
}

function readServedModelLimit(
  languageModel: ModelRuntime,
  model: string,
): ServedRequestLimit | undefined {
  const facts = readVeryfrontCloudModelFacts(languageModel);
  const catalogScopeKey = facts
    ? facts.catalogScopeKey
    : readUnbuiltModelCatalogScopeKey(languageModel);
  if (catalogScopeKey === undefined) return facts?.servedLimit;
  // A settled model keeps the limit it was built with, so a bounded catalog
  // cache evicting its scope cannot turn the budget check off.
  return isVeryfrontCloudCatalogLoadedForScope(catalogScopeKey)
    ? readServedVeryfrontCloudCatalogModel(catalogScopeKey, model)?.limit
    : facts?.servedLimit;
}

/**
 * Whether a turn on this model needs transactional admission for the served
 * request budget. It does when the served catalog declares any limit, since
 * either an output or a context ceiling can reject the request before
 * dispatch, and, conservatively, while that catalog has not loaded yet, since
 * a limit may still arrive. A loaded catalog without a limit can never reject
 * a request on size, so the turn keeps the cheaper, concurrent
 * non-transactional path.
 */
function requiresServedModelAdmission(languageModel: ModelRuntime, model: string): boolean {
  const facts = readVeryfrontCloudModelFacts(languageModel);
  if (!facts && languageModel.provider !== "veryfront-cloud") return false;
  if (readServedModelLimit(languageModel, model) !== undefined) return true;
  const catalogScopeKey = facts
    ? facts.catalogScopeKey
    : readUnbuiltModelCatalogScopeKey(languageModel);
  return catalogScopeKey !== undefined && !isVeryfrontCloudCatalogLoadedForScope(catalogScopeKey);
}

/**
 * Turns admitted on the non-transactional path because their served catalog
 * declared no limit when the turn started. Such a turn has already committed
 * its input, so a limit that a concurrent catalog refresh adds mid-turn must
 * not reject it: that rejection could not roll the input back. The admission
 * snapshot (no limit) holds for the whole turn; the next turn reads the
 * refreshed catalog and is admitted transactionally.
 */
const unlimitedServedAdmissions = new WeakSet<TurnProviderRequestAdmission>();

function admitWithoutServedLimit(admission: TurnProviderRequestAdmission): void {
  unlimitedServedAdmissions.add(admission);
}

/** Project the same upload references for budget inspection, validation and dispatch. */
function projectOversizedAttachments(messages: Message[], context?: number): Message[] {
  return mapPrivateArray(messages, (message) => {
    if (
      message.role !== "user" ||
      !somePrivateArray(message.parts, (part) => isOversizedAttachment(part, context))
    ) {
      return message;
    }
    const parts = filterPrivateArray(
      message.parts,
      (part) => !isOversizedAttachment(part, context),
    );
    const annotation = buildAttachmentContextFromParts(message.parts, context);
    if (annotation) pushPrivateArray(parts, { type: "text", text: annotation });
    const projected = { ...message, parts };
    propagateSyntheticMessageMarks(message, projected);
    if (isRuntimeGeneratedUserMessage(message)) markRuntimeGeneratedUserMessage(projected);
    return projected;
  });
}

/**
 * Fit one step's request to the served context window before dispatch: first
 * project old tool results to retrievable references, then unload previously
 * loaded deferred schemas. Source history and authorization stay unchanged.
 */
async function fitRuntimeStepRequestToServedBudget(input: {
  sourceMessages: Message[];
  modelMessages: Message[];
  plan: ToolExposurePlan;
  assembleRequest: (
    messages: Message[],
    plan?: ToolExposurePlan,
  ) => ReturnType<typeof assembleRuntimeStepRequest>;
  toolResultContext: ToolResultContext | undefined;
  supportsToolCalling: boolean;
  deferredToolLoading: boolean;
  languageModel: ModelRuntime;
  model: string;
  reasoning: unknown;
  providerOptions: unknown;
  responseFormat: unknown;
  requestedOutputTokens: number;
  explicitOutputTokens: boolean;
  additionalOutputTokens: number;
  toolExposureState: ToolExposureState;
  persistToolExposureCheckpoint: Parameters<
    typeof persistToolExposureCheckpointBeforeContinuation
  >[0]["persist"];
  requireToolExposureCheckpointPersistence: boolean;
  /** The turn's provider admission, whose served-limit snapshot applies. */
  turnAdmission: TurnProviderRequestAdmission;
}): Promise<{
  modelMessages: Message[];
  plan: ToolExposurePlan;
  budgetFor: (request: ReturnType<typeof assembleRuntimeStepRequest>) => ProviderRequestBudgetInput;
  /**
   * Apply and checkpoint schema evictions. Call only once the request has
   * passed final enforcement and provider-request validation, so a rejected
   * turn keeps its previously loaded tools for a corrected retry.
   */
  commitToolExposure: () => Promise<void>;
}> {
  const servedLimit = unlimitedServedAdmissions.has(input.turnAdmission)
    ? undefined
    : readServedModelLimit(input.languageModel, input.model);
  let modelMessages = projectOversizedAttachments(input.modelMessages, servedLimit?.context);
  let plan = input.plan;
  let commitToolExposure = async () => {};
  // Inspection, initial dispatch and upload recovery must use the same served limits.
  const budgetFor = (
    request: ReturnType<typeof assembleRuntimeStepRequest>,
  ): ProviderRequestBudgetInput => ({
    model: input.languageModel,
    ...(input.reasoning === undefined ? {} : { reasoning: input.reasoning }),
    ...(input.providerOptions === undefined ? {} : { providerOptions: input.providerOptions }),
    system: request.providerSystemPrompt,
    messages: request.providerMessages,
    tools: request.runtimeTools,
    responseFormat: input.responseFormat,
    limit: servedLimit,
    requestedOutputTokens: input.requestedOutputTokens,
    explicitOutputTokens: input.explicitOutputTokens,
    additionalOutputTokens: input.additionalOutputTokens,
  });
  if (servedLimit?.context === undefined) {
    return { modelMessages, plan, budgetFor, commitToolExposure };
  }
  const inspect = memoizeRequestBudgetInspection(
    (
      messages: Message[],
      candidatePlan: ToolExposurePlan,
    ) => inspectProviderRequestBudget(budgetFor(input.assembleRequest(messages, candidatePlan))),
    () => (input.toolResultContext?.size ?? 0) > 0,
  );
  if (input.supportsToolCalling && input.toolResultContext) {
    modelMessages = projectHistoricalToolResultsForBudget({
      sourceMessages: input.sourceMessages,
      modelMessages,
      context: input.toolResultContext,
      inspect: (messages) => inspect(messages, plan),
    });
  }
  if (input.deferredToolLoading) {
    const fitted = fitDeferredToolSchemasToBudget({
      plan,
      sourceMessages: input.sourceMessages,
      inspect: (candidatePlan) => inspect(modelMessages, candidatePlan),
    });
    plan = fitted.plan;
    // Keep loaded schemas when the request still cannot fit: final enforcement
    // rejects it, and a smaller retry must not lose previously loaded tools.
    if (fitted.evictedNames.length > 0 && inspect(modelMessages, plan).fits) {
      commitToolExposure = async () => {
        await persistToolExposureCheckpointBeforeContinuation({
          checkpoint: createToolExposureCheckpoint(fitted.plan.authorized, {
            loadedToolNames: fitted.plan.loadedToolNames,
          }),
          persist: input.persistToolExposureCheckpoint,
          required: input.requireToolExposureCheckpointPersistence,
        });
        // Publish the in-memory exposure only after its durable checkpoint exists.
        input.toolExposureState.loadedToolNames.clear();
        for (const name of fitted.plan.loadedToolNames) {
          input.toolExposureState.loadedToolNames.add(name);
        }
      };
    }
  }
  return { modelMessages, plan, budgetFor, commitToolExposure };
}

function shouldHandleToolResultRead(input: {
  toolName: string;
  plan: ToolExposurePlan;
  context: ToolResultContext | undefined;
}): boolean {
  return input.toolName === GET_TOOL_RESULT_TOOL_NAME &&
    input.context !== undefined &&
    input.context.size > 0 &&
    !toolResultReaderHasNameConflict(input.plan);
}

function shouldBlockToolResultReadName(input: {
  toolName: string;
  context: ToolResultContext | undefined;
}): boolean {
  return input.toolName === GET_TOOL_RESULT_TOOL_NAME &&
    input.context !== undefined &&
    input.context.size > 0;
}

function toolResultReaderUnavailableError(): string {
  return `Tool "${GET_TOOL_RESULT_TOOL_NAME}" is reserved for framework tool-result references but cannot be used because another tool with that name is in scope`;
}

function toolNotVisibleError(toolName: string): string {
  return `Tool "${toolName}" is not available in the current model step`;
}

function unavailableToolCallError(
  name: string,
  args: Record<string, unknown>,
  plan: ToolExposurePlan,
): string {
  const message = toolNotVisibleError(name);
  if (!plan.proxy || name !== TOOL_CALL_TOOL_NAME) return message;
  const target = readToolSearchArg(args, "name");
  const targetName = typeof target === "string" ? target : "";
  return message + " " + proxyUnknownToolGuidance(targetName, plan.authorized);
}

function isHiddenTrustedToolDefinition(
  toolName: string,
  toolDefinition: ToolDefinition | undefined,
): toolDefinition is ToolDefinition {
  return toolDefinition !== undefined &&
    toolDefinition.name === toolName &&
    isRuntimeProviderSchemaHiddenTool(toolDefinition) &&
    hasTrustedPlatformPolicyToolDefinition(toolDefinition);
}

function collectAcceptedRuntimeToolNames(
  runtimeTools: ReturnType<typeof convertToolsToRuntimeTools>,
  plan: ToolExposurePlan,
): string[] {
  const names = createPrivateSet(Object.keys(runtimeTools ?? {}));
  for (let index = 0; index < plan.authorized.length; index++) {
    if (!ObjectHasOwn(plan.authorized, index)) continue;
    const toolDefinition = plan.authorized[index];
    if (isHiddenTrustedToolDefinition(toolDefinition?.name ?? "", toolDefinition)) {
      names.add(toolDefinition.name);
    }
  }
  return [...names].sort(compareStrings);
}

function resolveToolExecutionAuthority(input: {
  toolName: string;
  plan: ToolExposurePlan;
}): { kind: "visible"; toolDefinition: ToolDefinition } | undefined {
  for (let index = 0; index < input.plan.visible.length; index++) {
    if (!ObjectHasOwn(input.plan.visible, index)) continue;
    const toolDefinition = input.plan.visible[index];
    if (toolDefinition !== undefined && toolDefinition.name === input.toolName) {
      return { kind: "visible", toolDefinition };
    }
  }
  for (let index = 0; index < input.plan.authorized.length; index++) {
    if (!ObjectHasOwn(input.plan.authorized, index)) continue;
    const toolDefinition = input.plan.authorized[index];
    if (isHiddenTrustedToolDefinition(input.toolName, toolDefinition)) {
      return { kind: "visible", toolDefinition };
    }
  }
  return undefined;
}

function discoveryExecutionCall(call: ToolCall | undefined): ToolCall | undefined {
  if (call?.name !== TOOL_CALL_TOOL_NAME) return call;
  const target = readToolSearchArg(call.args, "name");
  return typeof target === "string" ? { ...call, name: target } : call;
}

function proxyInputRecoveryError(
  name: string,
  args: Record<string, unknown>,
  plan: ToolExposurePlan,
  sensitive: SensitiveToolInputs,
  id: string,
): string | undefined {
  if (!plan.proxy || name !== TOOL_CALL_TOOL_NAME) return undefined;
  try {
    sensitive.exactInput(id, name, args);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return undefined;
}

function resolveProxyTarget(
  name: string,
  args: Record<string, unknown>,
  plan: ToolExposurePlan,
  sensitive: SensitiveToolInputs,
  id: string,
) {
  if (!plan.proxy || name !== TOOL_CALL_TOOL_NAME) return undefined;
  try {
    return proxyToolTarget(name, sensitive.exactInput(id, name, args), plan);
  } catch {
    return undefined;
  }
}

/** Resolve only discovered server tools, retaining the provider envelope separately. */
function proxyToolTarget(name: string, args: Record<string, unknown>, plan: ToolExposurePlan) {
  if (!plan.proxy || name !== TOOL_CALL_TOOL_NAME || isProxyWithoutHooks(args)) return undefined;
  const target = readToolSearchArg(args, "name");
  const input = readToolSearchArg(args, "input");
  if (
    typeof target !== "string" || !input || typeof input !== "object" || ArrayIsArray(input) ||
    isProxyWithoutHooks(input)
  ) return undefined;
  if (
    target === TOOL_CALL_TOOL_NAME || target === TOOL_SEARCH_TOOL_NAME ||
    target === GET_TOOL_RESULT_TOOL_NAME
  ) return undefined;
  let definition: ToolDefinition | undefined;
  forEachPrivateArray(plan.authorized, (tool) => {
    if (tool.name === target) definition = tool;
  });
  if (
    !definition || isRuntimeProviderSchemaHiddenTool(definition) ||
    isProxyDirectToolDefinition(definition)
  ) return undefined;
  if (
    !(plan.bootstrapToolNames &&
      IntrinsicReflectApply(IntrinsicSetHas, plan.bootstrapToolNames, [target])) &&
    !IntrinsicReflectApply(IntrinsicSetHas, plan.loadedToolNames, [target])
  ) return undefined;
  return { name: target, input: input as Record<string, unknown>, definition };
}

function buildStreamFinishUsage(
  usage: AgentResponse["usage"],
): Record<string, unknown> | undefined {
  if (!usage) {
    return undefined;
  }

  return {
    inputTokens: usage.promptTokens,
    outputTokens: usage.completionTokens,
    totalTokens: usage.totalTokens,
    ...pickDefinedUsageFields(usage, RUNTIME_USAGE_OPTIONAL_TAIL_FIELDS),
  };
}

function getResponseFinishReason(response: AgentResponse): string | undefined {
  const finishReason = response.metadata?.finishReason;
  return typeof finishReason === "string" && finishReason.length > 0 ? finishReason : undefined;
}

const agentWriteArraySort = Array.prototype.sort;
const agentWriteApply = Reflect.apply;

const AGENT_WRITE_FINAL_RESPONSE_EXCLUDED_TOOL_NAMES = createPrivateSet([
  "create_agent",
  "update_agent",
]);

function shouldHideProjectToolAfterAgentWriteSuccess(toolName: string): boolean {
  return AGENT_WRITE_FINAL_RESPONSE_EXCLUDED_TOOL_NAMES.has(toolName);
}

function didReloadProjectAgentWriteTool(result: FrameworkToolSearchResult): boolean {
  if (result.loadedCount === 0) return false;
  return somePrivateArray(
    result.matches as readonly { name: string; status: string }[],
    (match) => match.status === "loaded" && shouldHideProjectToolAfterAgentWriteSuccess(match.name),
  );
}

function compareToolNames(left: { name: string }, right: { name: string }): number {
  return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
}

function applyAgentWriteFinalResponseGuard(
  plan: ToolExposurePlan,
  options: { reloadable: boolean },
): ToolExposurePlan {
  const keep = (tool: { name: string }) => !shouldHideProjectToolAfterAgentWriteSuccess(tool.name);
  for (const toolName of plan.loadedToolNames) {
    if (shouldHideProjectToolAfterAgentWriteSuccess(toolName)) {
      plan.loadedToolNames.delete(toolName);
    }
  }
  if (options.reloadable) {
    const guardedTools = filterPrivateArray(plan.authorized, (tool) => !keep(tool));
    const visible = filterPrivateArray(plan.visible, keep);
    const deferredByName = createPrivateMap<string, ToolExposurePlan["deferred"][number]>();
    const deferredTools = concatPrivateArrays(plan.deferred, guardedTools);
    for (let index = 0; index < deferredTools.length; index++) {
      const tool = deferredTools[index]!;
      deferredByName.set(tool.name, tool);
    }
    if (
      guardedTools.length > 0 &&
      !somePrivateArray(visible, (tool) => tool.name === TOOL_SEARCH_TOOL_NAME)
    ) {
      pushPrivateArray(visible, createToolSearchDefinition());
    }
    return {
      ...plan,
      bootstrapToolNames: createPrivateSet(
        [...(plan.bootstrapToolNames ?? [])].filter((name) =>
          !shouldHideProjectToolAfterAgentWriteSuccess(name)
        ),
      ),
      visible: agentWriteApply(agentWriteArraySort, visible, [compareToolNames]),
      deferred: agentWriteApply(agentWriteArraySort, [...deferredByName.values()], [
        compareToolNames,
      ]),
    };
  }
  return {
    ...plan,
    authorized: filterPrivateArray(plan.authorized, keep),
    visible: filterPrivateArray(plan.visible, keep),
    deferred: filterPrivateArray(plan.deferred, keep),
  };
}

function synchronizeRuntimeToolInventory(
  systemPrompt: AgentSystem,
  runtimeTools: Record<string, unknown> | undefined,
  deferredTools: readonly DeferredToolSummary[] = [],
  options: { proxy?: boolean } = {},
): AgentSystem {
  if (!hasRuntimeToolInventory(systemPrompt)) {
    return systemPrompt;
  }
  const instructions = withRuntimeToolInventory(
    systemPrompt,
    Object.keys(runtimeTools ?? {}).sort(compareStrings),
    deferredTools,
    options,
  );
  return typeof systemPrompt === "string" ? flattenSystemInstructions(instructions) : instructions;
}

function parseToolResultJson(result: string): unknown {
  try {
    return privateJsonParse(result);
  } catch {
    return null;
  }
}

function createPolicyAwareToolResultMessage(
  toolCallId: string,
  toolName: string,
  result: unknown,
  toolDefinition?: ToolDefinition,
  providerExecuted = false,
  trustedPlatformPolicyResult = false,
): Message {
  const message = createToolResultMessage(toolCallId, toolName, result, providerExecuted);
  const part = message.parts[0];
  if (
    trustedPlatformPolicyResult &&
    part !== undefined && isToolResultPart(part) &&
    hasTrustedPlatformPolicyToolDefinition(toolDefinition)
  ) {
    markTrustedPlatformPolicyToolResultPart(part);
  }
  return message;
}

function containsSubmittedFormInputExecutionResult(result: unknown, depth = 0): boolean {
  const normalized = typeof result === "string" ? parseToolResultJson(result) : result;
  if (!normalized || typeof normalized !== "object" || depth > 3) {
    return false;
  }
  if ((normalized as { submitted?: unknown }).submitted === true) {
    return true;
  }
  return somePrivateArray(
    ObjectValues(normalized),
    (value) => containsSubmittedFormInputExecutionResult(value, depth + 1),
  );
}

function isSubmittedFormInputExecutionResult(
  toolName: string,
  result: unknown,
  toolDefinition?: ToolDefinition,
): boolean {
  return isFormInputToolName(toolName) &&
    hasTrustedPlatformPolicyToolDefinition(toolDefinition) &&
    containsSubmittedFormInputExecutionResult(result);
}

type RuntimeTraceAttributes = Record<string, string | number | boolean | undefined | null>;

function estimateSerializedSizeBytes(value: unknown): number | undefined {
  try {
    const serialized = typeof value === "string" ? value : privateJsonStringify(value);
    if (serialized === undefined) return undefined;
    return utf8ByteLength(serialized);
  } catch {
    return undefined;
  }
}

function compactRuntimeTraceAttributes(
  attributes: RuntimeTraceAttributes,
): Record<string, string | number | boolean> {
  return Object.fromEntries(
    Object.entries(attributes).filter(([, value]) =>
      typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ),
  ) as Record<string, string | number | boolean>;
}

function buildRuntimeToolTraceAttributes(input: {
  mode: "generate" | "stream";
  agentId: string;
  toolName: string;
  toolCallId: string;
  context?: ToolExecutionContext;
  status?: "executing" | "completed" | "failed" | "blocked";
  providerExecuted?: boolean;
  inputSizeBytes?: number;
  outputSizeBytes?: number;
  errorType?: string;
}): Record<string, string | number | boolean> {
  return compactRuntimeTraceAttributes({
    "agent.id": input.agentId,
    "run.id": input.context?.runId,
    "project.id": input.context?.projectId,
    "project.slug": input.context?.projectSlug,
    "tool.name": input.toolName,
    "tool.call.id": input.toolCallId,
    "tool.id": input.toolCallId,
    "tool.status": input.status,
    "tool.provider_executed": input.providerExecuted,
    "tool.input.size_bytes": input.inputSizeBytes,
    "tool.output.size_bytes": input.outputSizeBytes,
    "agent.tool.execution_mode": input.mode,
    "agent.tool.status": input.status,
    "agent.tool.provider_executed": input.providerExecuted,
    "agent.tool.input.size_bytes": input.inputSizeBytes,
    "agent.tool.output.size_bytes": input.outputSizeBytes,
    "gen_ai.operation.name": "execute_tool",
    "gen_ai.agent.id": input.agentId,
    "gen_ai.tool.name": input.toolName,
    "gen_ai.tool.type": "function",
    "gen_ai.tool.call.id": input.toolCallId,
    // Deliberately no "error.message". Tool and provider error text is
    // caller-supplied and telemetry leaves the process; "error.type" is the
    // bounded classification, the same trade the workflow retry events make.
    "error.type": input.errorType,
  });
}

const freezeAdmitted = Object.freeze;
const ownContextKeys = Reflect.ownKeys;
const contextDescriptor = Object.getOwnPropertyDescriptor;
const defineContextProperty = Object.defineProperty;
const readContextProperty = Reflect.get;

function applicationExecutionContext(
  context: ToolExecutionContext | undefined,
  providerObservedSkillBodies?: readonly ProviderObservedSkillBody[],
): ToolExecutionContext {
  const projected: ToolExecutionContext = inheritTerminalRunControl(context, {});
  if (providerObservedSkillBodies !== undefined) {
    setProviderObservedSkillBodies(projected, providerObservedSkillBodies);
  }
  if (!context) return projected;
  forEachPrivateArray(ownContextKeys(context), (key) => {
    if (key === "toolCallId" || key === "agentId") return;
    if (!contextDescriptor(context, key)?.enumerable) return;
    defineContextProperty(projected, key, {
      value: readContextProperty(context, key),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  });
  return projected;
}

interface AdmittedToolTurn {
  readonly start: number;
  readonly calls: readonly {
    toolCallId: string;
    toolName: string;
    input: Record<string, unknown>;
  }[];
}

function snapshotAdmittedToolTurn(message: Message, start: number): AdmittedToolTurn {
  const calls = flatMapPrivateArray(message.parts, (part) => {
    const call = getAgentRuntimeToolCallPart(part);
    return call
      ? [freezeAdmitted({
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        input: cloneStructuredValuePreservingOpaque(call.input),
      })]
      : [];
  });
  return freezeAdmitted({ start, calls: freezeAdmitted(calls) });
}

function findAdmittedToolResult(
  messages: Message[],
  turn: AdmittedToolTurn,
  callId: string,
): ToolResultPart | undefined {
  for (let index = turn.start; index < messages.length; index++) {
    let result: ToolResultPart | undefined;
    const found = somePrivateArray(messages[index]!.parts, (part) => {
      if (part.type !== "tool-result" || part.toolCallId !== callId) return false;
      result = part as ToolResultPart;
      return true;
    });
    if (found) return result;
  }
  return undefined;
}

function createRuntimeFrameworkLocalTools(config: AgentConfig): Record<string, Tool> | undefined {
  const knowledgeTool = config.tools === true ? createAgentKnowledgeTool(config) : undefined;
  return knowledgeTool === undefined ? undefined : { veryfront__search_knowledge: knowledgeTool };
}

/**
 * Load the authored startup skill through the trusted framework loader before
 * the first model call. The call and its result are recorded like a normal
 * load so the active skill policy and history stay consistent.
 */
async function executeStartupSkill(input: {
  agentId: string;
  skillId: string;
  authorized: readonly ToolDefinition[];
  messages: Message[];
  persistMessage: (message: Message) => Promise<void>;
  skillState: AgentLoopSkillState;
  toolCalls: ToolCall[];
  onToolCall?: (toolCall: ToolCall) => void;
  resolveLoader: (toolName: string) => unknown;
  recoveryStart?: (call: ToolCall) => Promise<void>;
  recoveryResult?: (call: ToolCall) => Promise<void>;
  execute: (
    toolName: string,
    toolCallId: string,
    args: Record<string, unknown>,
    admittedTurn: AdmittedToolTurn,
  ) => Promise<unknown>;
}): Promise<void> {
  const definition = filterPrivateArray(
    input.authorized,
    (entry) => isLoadSkillToolName(entry.name) && hasTrustedPlatformPolicyToolDefinition(entry),
  )[0];
  const loader = definition ? input.resolveLoader(definition.name) : undefined;
  // Both loader shapes accept the canonical ID, while the runtime loader only
  // authorizes canonical IDs, so execution and validation use the same one.
  const skillId = resolveRuntimeSkillBootstrapId(input.skillId, input.agentId);
  const args = definition ? prepareFrameworkSkillBootstrap(loader, skillId) : undefined;
  if (!definition || !args) {
    throw CONFIG_INVALID.create({
      detail: "bootstrapSkill requires an authorized framework skill loader",
    });
  }
  const toolCallId = `bootstrap_skill_${crypto.randomUUID()}`;
  const message: Message = {
    id: generateMessageId(),
    role: "assistant",
    parts: [{
      type: `tool-${definition.name}`,
      toolCallId,
      toolName: definition.name,
      args,
    }],
  };
  const admittedTurn = snapshotAdmittedToolTurn(message, input.messages.length);
  pushPrivateArray(input.messages, message);
  await input.persistMessage(message);
  const toolCall: ToolCall = { id: toolCallId, name: definition.name, args, status: "executing" };
  pushPrivateArray(input.toolCalls, toolCall);
  const startTime = Date.now();
  let result: unknown;
  try {
    // An observer failure settles the persisted call like an execution failure.
    input.onToolCall?.(toolCall);
    if (input.recoveryStart) await input.recoveryStart(toolCall);
    result = await runWithToolCallOccurrenceDispatch(toolCall, () =>
      runWithFrameworkSkillBootstrap(
        loader,
        () => input.execute(definition.name, toolCallId, args, admittedTurn),
      ));
    validateRuntimeSkillBootstrapResult(result, skillId);
  } catch (error) {
    toolCall.status = "error";
    toolCall.error = "Startup skill preparation failed";
    toolCall.executionTime = Date.now() - startTime;
    const failed = createToolErrorMessage(toolCallId, definition.name, toolCall.error);
    pushPrivateArray(input.messages, failed);
    await input.persistMessage(failed);
    if (input.recoveryResult) await input.recoveryResult(toolCall);
    throw error;
  }
  toolCall.status = "completed";
  toolCall.result = result;
  toolCall.executionTime = Date.now() - startTime;
  const resultMessage = createPolicyAwareToolResultMessage(
    toolCallId,
    definition.name,
    result,
    definition,
    false,
    true,
  );
  pushPrivateArray(input.messages, resultMessage);
  await input.persistMessage(resultMessage);
  input.skillState.applySuccessfulResult(result);
  if (input.recoveryResult) await input.recoveryResult(toolCall);
}

/** Whether the run's tool catalog has its own tool of this exact name. */
function configuredCatalogHasTool(input: {
  toolsConfig: boolean | Record<string, ToolConfigEntry> | undefined;
  frameworkLocalTools?: Record<string, Tool>;
  context: ToolExecutionContext;
}): RunHasTool {
  return (name) => {
    const config = input.toolsConfig;
    if (typeof config === "object" && Object.hasOwn(config, name)) return config[name] !== false;
    if (input.frameworkLocalTools && Object.hasOwn(input.frameworkLocalTools, name)) return true;
    return config === true && resolveConfiguredTool(config, name, input.context) !== null;
  };
}

/** The arguments a tool marks as sensitive, from the step's own definitions, its config and the registry. */
function namedSensitiveArguments(
  toolName: string,
  plan: ToolExposurePlan,
  toolsConfig: boolean | Record<string, ToolConfigEntry> | undefined,
): readonly string[] {
  let names = getToolSensitiveArguments(toolName, toolsConfig);
  for (let index = 0; index < plan.authorized.length; index++) {
    const definition = plan.authorized[index]!;
    if (definition.name !== toolName) continue;
    names = concatPrivateArrays(names, readSensitiveArguments(definition, toolName) ?? []);
  }
  return names;
}

/**
 * The arguments to hide in a call, by the name the model gave it. A platform tool also answers to
 * its previous short name when no other tool has it, and provider history keeps the name as given.
 */
function stepSensitiveArguments(
  toolName: string,
  plan: ToolExposurePlan,
  toolsConfig: boolean | Record<string, ToolConfigEntry> | undefined,
): readonly string[] {
  if (plan.proxy && toolName === TOOL_CALL_TOOL_NAME) return ["input"];
  let platformName: string | undefined;
  for (let index = 0; index < plan.authorized.length; index++) {
    const name = plan.authorized[index]!.name;
    if (name === toolName) return namedSensitiveArguments(toolName, plan, toolsConfig);
    if (platformMcpLegacyName(name) === toolName) platformName = name;
  }
  const names = namedSensitiveArguments(toolName, plan, toolsConfig);
  return platformName === undefined
    ? names
    : concatPrivateArrays(names, namedSensitiveArguments(platformName, plan, toolsConfig));
}

/** Validate the full server contract without applying its defaults or transforms twice. */
class ProxyInputValidationError extends NativeError {}

// Input contracts annotate coercion; that annotation is informational, not a validation keyword.
function stripInputContractAnnotations<T>(value: T): T {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const schemaMaps = [
    "properties",
    "patternProperties",
    "$defs",
    "definitions",
    "dependentSchemas",
  ];
  const schemaArrays = ["allOf", "anyOf", "oneOf", "prefixItems"];
  const schemaNodes = [
    "items",
    "additionalItems",
    "additionalProperties",
    "unevaluatedProperties",
    "unevaluatedItems",
    "contains",
    "not",
    "if",
    "then",
    "else",
    "propertyNames",
  ];
  return Object.fromEntries(
    Object.entries(value).filter(([key]) => key !== "x-veryfront-coerce").map(([key, child]) => {
      if (schemaMaps.includes(key) && child && typeof child === "object" && !Array.isArray(child)) {
        return [
          key,
          Object.fromEntries(
            Object.entries(child).map((
              [name, schema],
            ) => [name, stripInputContractAnnotations(schema)]),
          ),
        ];
      }
      if ((schemaArrays.includes(key) || key === "items") && Array.isArray(child)) {
        return [key, child.map(stripInputContractAnnotations)];
      }
      return [key, schemaNodes.includes(key) ? stripInputContractAnnotations(child) : child];
    }),
  ) as T;
}

async function validateProxyToolInput(
  definition: ToolDefinition,
  args: Record<string, unknown>,
  localTool?: Tool | null,
): Promise<void> {
  let accepted = false;
  try {
    const validator = withPristineIntrinsics(() => {
      let parameters = definition.parameters;
      if (localTool) {
        parameters = localTool.inputSchemaJson ?? definition.parameters;
        if (isCallableContractSchema(localTool.inputSchema)) {
          const inputContract = schemaToInputJsonSchema(localTool.inputSchema);
          if (!inputContract) throw new NativeError("Unavailable input contract");
          parameters = stripInputContractAnnotations(inputContract);
        }
      }
      return tryCompileJsonSchemaValidator(parameters);
    });
    if (!validator) throw new NativeError("Unavailable validator");
    const result = await withPristineIntrinsics(() => validator(args));
    accepted = result.success;
  } catch {
    throw new ProxyInputValidationError(
      "Proxy input schema cannot be validated; the tool did not run.",
    );
  }
  if (!accepted) {
    throw new ProxyInputValidationError("Proxy input validation failed; the tool did not run.");
  }
}

async function traceConfiguredToolExecution(input: {
  mode: "generate" | "stream";
  agentId: string;
  toolName: string;
  envelopeName?: string;
  proxyDefinition?: ToolDefinition;
  toolCallId: string;
  args: Record<string, unknown>;
  admittedTurn: AdmittedToolTurn;
  owner: Message[];
  /** The run's permanent tool failure record. */
  failures: PermanentToolFailureRecord;
  prepareTerminalDispatch: () => Promise<void>;
  toolsConfig: boolean | Record<string, ToolConfigEntry> | undefined;
  context: ToolExecutionContext;
  allowedRemoteToolNames: string[] | undefined;
  remoteToolSources: ReturnType<typeof getRuntimeRemoteToolSources>;
  /** The run blocks inline MCP servers; agents this tool invokes inherit the block. */
  inlineMcpServersBlocked: boolean;
  sourceIntegrationPolicy: SourceIntegrationPolicyManifest | undefined;
  strictConfiguredToolsOnly?: boolean;
  frameworkLocalTools?: Record<string, Tool>;
  /** The agent's tool approval rules, applied to this call. */
  toolApprovalRules?: readonly SnapshotAgentToolApprovalRule[];
  forwardedRemoteToolDefinitions?: ToolDefinition[];
  /** Holds the values `args` has masked; the tool runs with the exact ones. */
  sensitiveInputs?: SensitiveToolInputs;
}): Promise<unknown> {
  admitTerminalDispatch(input.context, {
    callId: input.toolCallId,
    callName: input.envelopeName ?? input.toolName,
    agentId: input.agentId,
    turn: input.admittedTurn,
    owner: input.owner,
  }, input.prepareTerminalDispatch);
  const inputSizeBytes = estimateSerializedSizeBytes(input.args);
  return await withSpan(
    "agent.tool_execute",
    async () => {
      setOtelActiveSpanAttributes(
        buildRuntimeToolTraceAttributes({
          mode: input.mode,
          agentId: input.agentId,
          toolName: input.toolName,
          toolCallId: input.toolCallId,
          context: input.context,
          status: "executing",
          providerExecuted: false,
          inputSizeBytes,
        }),
      );
      // A tool that already failed for good in this run is not called again.
      const hasTool = configuredCatalogHasTool(input);
      const refusal = input.failures.refuse(input.toolName, input.args, hasTool);
      try {
        if (refusal !== undefined) throw refusal;
        const exactArgs = input.sensitiveInputs?.exactInput(
          input.toolCallId,
          input.toolName,
          input.args,
        ) ?? input.args;
        if (input.proxyDefinition) {
          const localTool = input.frameworkLocalTools?.[input.toolName] ??
            resolveConfiguredTool(input.toolsConfig, input.toolName, input.context, {
              allowIntegrationStyleConcreteTools: true,
            });
          await validateProxyToolInput(input.proxyDefinition, exactArgs, localTool);
        }
        const inheritedRemoteToolSources = bindRuntimeRemoteToolSourcesToCredentialOwner(
          constrainRuntimeRemoteToolSources(
            input.remoteToolSources,
            input.allowedRemoteToolNames,
            getChildToolBoundary(input.allowedRemoteToolNames, input.toolName),
          ),
          input.context,
        );
        const executeTool = () =>
          runWithRuntimeRemoteToolSources(
            inheritedRemoteToolSources,
            () =>
              executeConfiguredTool(
                input.toolName,
                exactArgs,
                input.toolsConfig,
                input.context,
                input.allowedRemoteToolNames,
                input.remoteToolSources,
                input.sourceIntegrationPolicy,
                {
                  strictConfiguredToolsOnly: input.strictConfiguredToolsOnly,
                  frameworkLocalTools: input.frameworkLocalTools,
                  toolApprovalRules: input.toolApprovalRules,
                  forwardedRemoteToolDefinitions: input.forwardedRemoteToolDefinitions,
                },
              ),
          );
        // Agents this tool invokes inherit the run's inline MCP servers block.
        const result = await (input.inlineMcpServersBlocked
          ? runWithInlineMcpServersBlocked(executeTool)
          : executeTool());
        const resultError = getToolResultError(result);
        if (resultError !== undefined) {
          // Identify the tool, not the failure text: `resultError` is a raw
          // string, which reaches the wire unchanged through both the span
          // status and the recorded exception.
          setOtelActiveSpanErrorStatus(new NativeError(`Tool "${input.toolName}" failed`));
        }
        setOtelActiveSpanAttributes(
          buildRuntimeToolTraceAttributes({
            mode: input.mode,
            agentId: input.agentId,
            toolName: input.toolName,
            toolCallId: input.toolCallId,
            context: input.context,
            status: resultError === undefined ? "completed" : "failed",
            providerExecuted: false,
            inputSizeBytes,
            outputSizeBytes: estimateSerializedSizeBytes(result),
            errorType: resultError === undefined ? undefined : "ToolResultError",
          }),
        );
        return result;
      } catch (thrown) {
        const error = input.sensitiveInputs?.scrubError(input.toolCallId, thrown) ?? thrown;
        setOtelActiveSpanAttributes({
          ...buildRuntimeToolTraceAttributes({
            mode: input.mode,
            agentId: input.agentId,
            toolName: input.toolName,
            toolCallId: input.toolCallId,
            context: input.context,
            status: "failed",
            providerExecuted: false,
            inputSizeBytes,
            errorType: telemetryErrorType(error),
          }),
        });
        throw error === refusal ? error : input.failures.record(input.toolName, error, hasTool);
      }
    },
    buildRuntimeToolTraceAttributes({
      mode: input.mode,
      agentId: input.agentId,
      toolName: input.toolName,
      toolCallId: input.toolCallId,
      context: input.context,
      status: "executing",
      providerExecuted: false,
      inputSizeBytes,
    }),
  );
}

async function traceProviderExecutedTool(input: {
  mode: "generate" | "stream";
  agentId: string;
  toolName: string;
  toolCallId: string;
  context?: ToolExecutionContext;
  args?: unknown;
  result?: unknown;
  isError?: boolean;
}): Promise<void> {
  const status = input.isError === true ? "failed" : "completed";
  const hasError = input.isError === true;
  await withSpan(
    "agent.tool_execute",
    async () => {
      if (hasError) {
        setOtelActiveSpanErrorStatus(new NativeError(`Tool "${input.toolName}" failed`));
      }
      setOtelActiveSpanAttributes(
        buildRuntimeToolTraceAttributes({
          ...input,
          status,
          providerExecuted: true,
          inputSizeBytes: estimateSerializedSizeBytes(input.args),
          outputSizeBytes: estimateSerializedSizeBytes(input.result),
          errorType: hasError ? "ProviderExecutedToolError" : undefined,
        }),
      );
    },
    buildRuntimeToolTraceAttributes({
      ...input,
      status,
      providerExecuted: true,
      inputSizeBytes: estimateSerializedSizeBytes(input.args),
      outputSizeBytes: estimateSerializedSizeBytes(input.result),
      errorType: hasError ? "ProviderExecutedToolError" : undefined,
    }),
  );
}

function markSubmittedFormInputRuntimeContext(
  runtimeContext?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...(runtimeContext ?? {}),
    [SUBMITTED_FORM_INPUT_CONTEXT_KEY]: true,
  };
}

function isAbortError(error: unknown, abortSignal?: AbortSignal): boolean {
  if (isTerminalRunControlError(error)) return false;
  if (abortSignal?.aborted && error === abortSignal.reason) {
    return true;
  }

  return abortSignal?.aborted === true &&
    error instanceof DOMException && error.name === "AbortError";
}

function warnUnsupportedToolCalling(agentId: string, modelId: string): void {
  logger.warn(
    `Agent "${agentId}" has tools configured, but model "${modelId}" does not support ` +
      "tool calling. Tools will be skipped.",
  );
}

function debugRuntimeModelRemap(requestedModel: string, resolvedModelString: string): void {
  if (resolvedModelString === requestedModel) return;

  logger.debug(
    `⚡ Using runtime model "${resolvedModelString}" instead of "${requestedModel}".`,
  );
}

type RuntimeStepState = {
  systemPrompt: AgentSystem;
  context?: Record<string, unknown>;
};

/** Preserve per-assistant replay identity rather than the external response aggregate ID. */
function createRecoveryBoundary(
  messages: Message[],
  toolExposureCheckpoint: ToolExposureCheckpoint,
): AgentRuntimeRecoveryBoundary {
  const replay: ProviderReplayCheckpoint[] = [];
  const canonicalMessages = mapPrivateArray(messages, (message) => {
    if (message.role === "assistant") {
      const state = createProviderReplayCheckpointEmissionState({ messageId: message.id });
      // Recovery retains native metadata even when the provider emitted only text.
      state.replayRequired = true;
      const checkpoint = captureProviderReplayCheckpoint(
        state,
        readAttachedProviderMetadata(message),
      );
      if (checkpoint) pushPrivateArray(replay, checkpoint);
    }
    return message;
  });
  return { messages: canonicalMessages, toolExposureCheckpoint, providerReplayCheckpoints: replay };
}

/** Private host observation of the exact canonical continuation boundary. */
export type AgentRuntimeRecoveryBoundary = {
  messages: Message[];
  toolExposureCheckpoint: ToolExposureCheckpoint;
  providerReplayCheckpoints: ProviderReplayCheckpoint[];
  runtimeContinuation?: AgentPauseCheckpoint;
};

/** @internal Framework-only AgentRuntime construction options. */
export type AgentRuntimeInternalOptions = {
  /** Accept bounded creation aliases only on server-prepared runtime definitions. */
  allowServerResolvedApprovalAliases?: boolean;
  /** Original host callback only; never read from authored agent config or context. */
  persistRecoveryBoundary?: (boundary: AgentRuntimeRecoveryBoundary) => Promise<void>;
  /** Host stream consumer acknowledges all preceding events before a checkpoint. */
  drainRecoveryStream?: (controller: ReadableStreamDefaultController<Uint8Array>) => Promise<void>;
  recoveryContinuation?: unknown;
  /** Native host already persisted the response of a completed continuation. */
  recoveryTextAlreadyAcknowledged?: boolean;
  /** Framework-owned continuation and pause capability for this exact dispatch. */
  manualPause?: AgentManualPause;
  resolveModelRuntime?: AgentModelRuntimeResolver;
  /** Preserve the factory caller's prevalidated catalog without implicit tools or delegates. */
  preserveToolCatalog?: boolean;
  /** Call controls for private models, independent of source transport hooks. */
  modelCallThinking?: RuntimeReasoningOption & { enabled: boolean };
  /** Host-owned per-model stream deadlines. Omitted fields keep framework defaults. */
  modelStreamTimeouts?: ModelStreamTimeouts;
  /**
   * Idle timeout of the host watchdog that observes this runtime's stream. The
   * wait before a provider stream replay stays inside it.
   */
  streamIdleTimeoutMs?: number;
  /** Stream lifecycle mode to use instead of the one the host environment selects. */
  streamLifecycleMode?: StreamLifecycleMode;
  /** Observe original producer settlement before it starts, including its full cleanup. */
  onStreamCompletion?: (completion: Promise<void>) => void;
  /** Exact pending tool invocation trusted by the hosted control plane. */
  resumeToolCall?: { id: string; name: string; input: Record<string, unknown> };
  /**
   * Model steps the hosted run already used in earlier executions. `maxSteps`
   * limits the whole run, so this execution gets only what is left; with none
   * left it runs an owed `resumeToolCall` and finishes with `max_steps`.
   */
  runStepsUsed?: number;
  /**
   * For a recovered execution: the model steps the hosted run finished in all.
   * The steps its recovery continuation took are among them, so the run's
   * earlier steps are this minus the continuation's `nextStep`.
   */
  runStepsFinished?: number;
  /** Host-owned authority required before context can request private runtime observations. */
  runtimeObservationCapability?: RuntimeObservationCapability;
  /**
   * Host-owned request to end the streamed turn. It is read once after each
   * step's tool results are recorded; when it answers true, the turn completes
   * there and the model is not called again. Never read from agent or project
   * configuration.
   */
  shouldEndTurn?: () => boolean;
  /**
   * The permanent tool failure record of the run this runtime executes part
   * of, such as the steps of one fork. Absent: a new record for the run.
   */
  permanentToolFailures?: PermanentToolFailureRecord;
  /**
   * Host-owned: this runtime runs the last step of a larger run's step budget,
   * such as the last step of a fork that runs each step in its own runtime.
   * Its last model step then lets the model call no tool, so the run ends with
   * an answer. Never read from agent or project configuration.
   */
  finalAnswerStep?: boolean;
};

type AgentRuntimeGenerateArgs = [
  input: string | Message[],
  context?: Record<string, unknown>,
  modelOverride?: string,
  maxOutputTokensOverride?: number,
  abortSignal?: AbortSignal,
  options?: {
    toolReplacements?: AgentGenerateToolReplacements;
    retainSkillLoaderTools?: boolean;
    outputSchema?: unknown;
  },
];

type AgentRuntimeStreamCallbacks = {
  onToolCall?: (toolCall: ToolCall) => void;
  onChunk?: (chunk: string) => void;
  onFinish?: (response: AgentResponse) => void;
  /**
   * Fires after every model call with the run's usage accumulated so far.
   *
   * A run that dies mid-stream never reaches {@link onFinish}, so callers that
   * report spend (billing, tracing) need the running total instead of waiting
   * for a final response that may never arrive.
   */
  onUsage?: (usage: RuntimeUsageTraceInput) => void;
};

/** Run a turn with the agent's streaming setting, lineage and child scope. */
function runAgentTurn<T>(
  runtime: AgentRuntime,
  streamMasking: boolean | undefined,
  turn: () => Promise<T>,
): Promise<T> {
  return withStreamMasking(
    streamMasking,
    () => withRuntimeTurnLineage(runtime, () => withLocalChildRuntime(runtime, turn)),
  );
}

type AgentRuntimeStreamArgs = [
  messages: Message[],
  context?: Record<string, unknown>,
  callbacks?: AgentRuntimeStreamCallbacks,
  modelOverride?: string,
  maxOutputTokensOverride?: number,
  abortSignal?: AbortSignal,
  options?: { outputSchema?: unknown },
];

type AgentRuntimeGenerateDispatch = (
  ...args: AgentRuntimeGenerateArgs
) => Promise<AgentResponse>;

type AgentRuntimeStreamDispatch = (
  ...args: AgentRuntimeStreamArgs
) => Promise<ReadableStream<Uint8Array>>;

type AgentRuntimeDispatch = {
  generate: AgentRuntimeGenerateDispatch;
  stream: AgentRuntimeStreamDispatch;
};

type AgentRuntimeModelResolverState =
  | { status: "absent" }
  | { status: "available"; resolver: AgentModelRuntimeResolver }
  | { status: "consumed" };

const agentRuntimeDispatches = new IntrinsicWeakMap<AgentRuntime, AgentRuntimeDispatch>();

function getAgentRuntimeDispatch(runtime: AgentRuntime): AgentRuntimeDispatch {
  const dispatch = IntrinsicReflectApply(WeakMapGet, agentRuntimeDispatches, [
    runtime,
  ]) as AgentRuntimeDispatch | undefined;
  if (!dispatch) {
    throw new TypeError("AgentRuntime framework dispatch is unavailable");
  }
  return dispatch;
}

/** @internal Dispatch through framework-owned runtime capabilities, not mutable prototype methods. */
export function generateWithAgentRuntimeDispatch(
  runtime: AgentRuntime,
  ...args: AgentRuntimeGenerateArgs
): Promise<AgentResponse> {
  return getAgentRuntimeDispatch(runtime).generate(...args);
}

/** @internal Dispatch through framework-owned runtime capabilities, not mutable prototype methods. */
export function streamWithAgentRuntimeDispatch(
  runtime: AgentRuntime,
  ...args: AgentRuntimeStreamArgs
): Promise<ReadableStream<Uint8Array>> {
  return getAgentRuntimeDispatch(runtime).stream(...args);
}

/**
 * Whether a caller's output-token override is honored. The override is floored
 * to whole tokens, so invalid overrides (below one after flooring, NaN,
 * infinite) fall back to the configured default and are therefore not an
 * explicit output request.
 */
function isMaxOutputTokensOverride(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 1;
}

/** Implement agent runtime. */
export class AgentRuntime {
  #manualPause: AgentManualPause | undefined;
  #modelResolverState: AgentRuntimeModelResolverState;
  #modelCallThinking: AgentRuntimeInternalOptions["modelCallThinking"];
  #modelStreamTimeouts: AgentRuntimeInternalOptions["modelStreamTimeouts"];
  readonly #streamIdleTimeoutMs: AgentRuntimeInternalOptions["streamIdleTimeoutMs"];
  readonly #streamLifecycleMode: AgentRuntimeInternalOptions["streamLifecycleMode"];
  #onStreamCompletion: AgentRuntimeInternalOptions["onStreamCompletion"];
  #persistRecoveryBoundary: AgentRuntimeInternalOptions["persistRecoveryBoundary"];
  readonly #drainRecoveryStream: AgentRuntimeInternalOptions["drainRecoveryStream"];
  #recoveryContinuation: AgentPauseCheckpoint | undefined;
  readonly #recoveryTextAlreadyAcknowledged: boolean;
  #resumeToolCall: AgentRuntimeInternalOptions["resumeToolCall"];
  #runStepsUsed: number;
  #runStepsFinished: number;
  #runtimeObservationCapability: AgentRuntimeInternalOptions["runtimeObservationCapability"];
  #shouldEndTurn: AgentRuntimeInternalOptions["shouldEndTurn"];
  readonly #permanentToolFailures: AgentRuntimeInternalOptions["permanentToolFailures"];
  readonly #toolApprovalRules: readonly SnapshotAgentToolApprovalRule[] | undefined;
  readonly #finalAnswerStep: boolean;
  /** The agent's own setting. {@link isStreamMasked} gives the one in effect. */
  readonly #streamMasking: boolean | undefined;
  private id: string;
  private readonly config: RuntimeAgentConfig;
  private memory: Memory<Message>;
  private status: AgentStatus = "idle";

  constructor(
    id: string,
    config: AgentConfig,
    internalOptions: AgentRuntimeInternalOptions = {},
  ) {
    // TypeScript private methods remain writable prototype properties at runtime.
    // Own captured operations keep project prototype hooks out of private turns,
    // while preserving public dispatch and existing custom memory behavior.
    for (let index = 0; index < agentRuntimePrivateMethodNames.length; index++) {
      const name = agentRuntimePrivateMethodNames[index]!;
      const descriptor = {
        __proto__: null,
        value: agentRuntimePrivateMethods[name]!.value,
      };
      ObjectDefineProperty(this, name, descriptor);
    }
    this.#modelCallThinking = internalOptions.modelCallThinking;
    this.#modelStreamTimeouts = internalOptions.modelStreamTimeouts;
    this.#streamIdleTimeoutMs = internalOptions.streamIdleTimeoutMs;
    this.#streamLifecycleMode = internalOptions.streamLifecycleMode;
    this.#manualPause = internalOptions.manualPause;
    this.#onStreamCompletion = internalOptions.onStreamCompletion;
    this.#persistRecoveryBoundary = internalOptions.persistRecoveryBoundary;
    this.#drainRecoveryStream = internalOptions.drainRecoveryStream;
    this.#recoveryContinuation = internalOptions.recoveryContinuation === undefined
      ? undefined
      : parseAgentPauseCheckpoint(internalOptions.recoveryContinuation);
    this.#recoveryTextAlreadyAcknowledged =
      internalOptions.recoveryTextAlreadyAcknowledged === true;
    this.#resumeToolCall = internalOptions.resumeToolCall;
    this.#runStepsUsed = normalizeRunStepCount(internalOptions.runStepsUsed);
    this.#runStepsFinished = normalizeRunStepCount(internalOptions.runStepsFinished);
    this.#runtimeObservationCapability = internalOptions.runtimeObservationCapability;
    this.#shouldEndTurn = internalOptions.shouldEndTurn;
    this.#permanentToolFailures = internalOptions.permanentToolFailures;
    this.#toolApprovalRules = snapshotAgentToolApprovalRules(
      config.toolApproval,
      id,
      internalOptions.allowServerResolvedApprovalAliases === true,
    );
    this.#finalAnswerStep = internalOptions.finalAnswerStep === true;
    this.#modelResolverState = internalOptions.resolveModelRuntime
      ? { status: "available", resolver: internalOptions.resolveModelRuntime }
      : { status: "absent" };
    this.id = id;
    // Direct construction skips agent(), so resolve the eager fields here too.
    this.config = { ...normalizeEagerLoadingConfig(config) };
    const security = normalizeAgentSecurityConfig(this.config.security, id);
    if (this.config.security !== undefined) this.config.security = security;
    this.#streamMasking = readStreamMasking(security);
    if (ObjectGetPrototypeOf(config) === null) ObjectSetPrototypeOf(this.config, null);
    // Direct construction (ag-ui, forks, internal run streams, public callers)
    // must close `tools: false` exactly as agent() does: startup tools/skill,
    // skills, knowledge, delegates, MCP servers and the tool-result reader all
    // run through or expose callable tools.
    if (this.config.tools === false) closeAgentConfigToolSelector(this.config);

    // Agents are stateless by default (see docs/guides/memory-and-streaming.md):
    // with no `memory` config, calls never share conversation history, so
    // concurrent stream()/generate() on a shared instance stay isolated.
    // Providing `memory` opts in to cross-call persistence.
    this.memory = createAgentMemory<Message>(config.memory);
    IntrinsicReflectApply(WeakMapSet, agentRuntimeDispatches, [
      this,
      {
        generate: (...args: AgentRuntimeGenerateArgs) => this.#generate(...args),
        stream: (...args: AgentRuntimeStreamArgs) => this.#stream(...args),
      },
    ]);
  }

  /**
   * Persist this turn's input, then resolve the messages to run on. Configured
   * memory returns the full persisted conversation (this turn + history); the
   * stateless default persists nothing and returns empty, so we fall back to
   * this turn's input. That fallback is what keeps concurrent stream()/
   * generate() calls on a shared instance isolated instead of interleaving into
   * one conversation.
   *
   * Before anything is committed, a cross-turn validator registered on the
   * middleware context checks the assembled conversation (history + this
   * turn's input). Per-turn validation cannot see memory, so a blocked phrase
   * split between an earlier turn's trailing system message (left behind when
   * that turn failed or was cancelled before its assistant reply persisted)
   * and this turn's leading system message would otherwise reassemble at the
   * provider unvalidated. Validating before the write keeps a rejected turn
   * out of memory.
   */
  private async restoreInputReplayMetadata(inputMessages: Message[]): Promise<void> {
    const checkpoints = getRuntimeProviderReplayCheckpoints(this.config);
    if (!checkpoints?.length) return;
    const history = mapPrivateArray(await this.memory.getMessages(), cloneMessageForCommit);
    restoreTrustedPlatformPolicyResultsFromPersistedHistory(history);
    applyProviderReplayCheckpointsToMessages(
      concatPrivateArrays(history, inputMessages),
      checkpoints,
    );
  }

  private prepareTurnMessages(
    inputMessages: Message[],
    context?: AgentContext,
    abortSignal?: AbortSignal,
    transactionalAdmission = false,
  ): Promise<{
    messages: Message[];
    addMessage: (message: Message) => Promise<void>;
    prepareTerminalDispatch: () => Promise<void>;
    commit: () => Promise<void>;
    rollback: () => Promise<void>;
    finalized: Promise<void>;
  }> {
    // Serialize validate-then-write per runtime: two concurrent turns that
    // both read the same history before either writes could each validate an
    // individually harmless fragment whose interleaved writes become adjacent
    // in the persisted transcript. The queue makes the second turn's
    // validation see the first turn's write. A rejected or failed commit must
    // not poison the queue for later turns, hence the swallowed catch on the
    // stored chain; callers still observe the rejection through the returned
    // promise.
    //
    // Stateful validation and provider admission both stage writes until the
    // request can be accepted. Keep these transactions ordered. Stateless agents
    // and direct-provider turns without transactional admission retain their
    // existing concurrency.
    //
    // Keep the queue until the entire turn finalizes: every provider step can
    // reject the caller input, and overlapping rollback snapshots can restore
    // another turn's rejected messages. This serializes validated stateful
    // turns on one runtime instance, including time spent awaiting tools.
    if (
      this.memory instanceof NoMemory || !context ||
      !transactionalAdmission && !getTurnMessageValidator(context) &&
        !getTurnProviderRequestValidator(context) && !getTurnMessageProjectionValidator(context)
    ) {
      return this.#commitTurnMessages(inputMessages, context, transactionalAdmission);
    }

    const leaveLineage = enterSerializedTurn(this);
    const predecessor = this.#turnCommitQueue;
    const task = chainPrivatePromise(awaitAbortable(predecessor, abortSignal), async () => {
      try {
        throwIfAborted(abortSignal);
        const prepared = await this.#commitTurnMessages(
          inputMessages,
          context,
          transactionalAdmission,
        );
        return {
          ...prepared,
          commit: async () => {
            try {
              await prepared.commit();
            } finally {
              leaveLineage();
            }
          },
          rollback: async () => {
            try {
              await prepared.rollback();
            } finally {
              leaveLineage();
            }
          },
        };
      } catch (error) {
        leaveLineage();
        throw error;
      }
    }, (error: unknown) => {
      leaveLineage();
      throw error;
    });
    const finalized = chainPrivatePromise(task, ({ finalized }) => finalized, () => undefined);
    // Cancellation releases this caller, not the preceding turn's queue slot.
    // Later turns must still wait until that predecessor has finalized.
    this.#turnCommitQueue = chainPrivatePromise(predecessor, () => finalized);
    return task;
  }

  #turnCommitQueue: Promise<void> = Promise.resolve();

  private createTurnPersistence(
    inputMessages: Message[],
    context: AgentContext,
    abortSignal?: AbortSignal,
    servedModelAdmission = false,
  ): {
    persisted: boolean;
    persist: () => Promise<Message[]>;
    addMessage: (message: Message) => Promise<void>;
    prepareTerminalDispatch: () => Promise<void>;
    commit: () => Promise<void>;
    finalize: () => Promise<void>;
    validationState: () => "pending" | "accepted" | "rejected";
    validateProviderRequest: TurnProviderRequestAdmission;
  } {
    if (!(this.memory instanceof NoMemory)) markStatefulTurn(context);
    const transactionalAdmission = servedModelAdmission || this.#manualPause !== undefined ||
      getRuntimeToolExposureCheckpointPersister(this.config) !== undefined ||
      isRuntimeToolExposureCheckpointPersistenceRequired(this.config);
    // Memoized on the first call: persistence now runs inside the middleware
    // continuation, so a middleware that invokes `next()` more than once (a
    // retry or fallback wrapper) would otherwise write this turn's input to
    // memory once per attempt. Every attempt shares the first commit, including
    // its rejection, so a turn that failed validation stays rejected.
    let transaction: ReturnType<AgentRuntime["prepareTurnMessages"]> | undefined;
    let finalization: Promise<void> | undefined;
    let rejection: { error: unknown } | undefined;
    let validationState: "pending" | "accepted" | "rejected" = "pending";
    const commit = async (): Promise<void> => {
      if (rejection) throw rejection.error;
      if (transaction === undefined) return;
      finalization ??= chainPrivatePromise(transaction, async (prepared) => {
        try {
          await prepared.commit();
        } catch (error) {
          rejection = { error: terminalReceiptPersistenceFailure(error, abortSignal) };
          validationState = "rejected";
          throw rejection.error;
        }
      });
      await finalization;
    };
    const rollback = async (): Promise<void> => {
      if (transaction === undefined) return;
      if (finalization !== undefined) {
        // The original caller observes commit or rollback errors. Cleanup must
        // still finish so streaming can report that error and close replay state.
        await chainPrivatePromise(finalization, () => undefined, () => undefined);
        return;
      }
      finalization = chainPrivatePromise(
        transaction,
        (prepared) => prepared.rollback(),
        () => undefined,
      );
      await finalization;
    };
    const persistence = {
      persisted: false,
      persist: (): Promise<Message[]> => {
        if (rejection) return Promise.reject(rejection.error);
        persistence.persisted = true;
        transaction ??= this.prepareTurnMessages(
          resolveValidatedTurnInput(context.input, inputMessages),
          context,
          abortSignal,
          transactionalAdmission,
        );
        return chainPrivatePromise(transaction, ({ messages }) => messages);
      },
      commit,
      prepareTerminalDispatch: async () => {
        if (rejection) throw rejection.error;
        if (validationState !== "accepted") {
          throw new Error("Terminal dispatch requires an accepted turn");
        }
        try {
          await persistence.persist();
          await (await transaction!).prepareTerminalDispatch();
        } catch (error) {
          rejection = { error: terminalReceiptPersistenceFailure(error, abortSignal) };
          validationState = "rejected";
          await rollback();
          throw rejection.error;
        }
      },
      addMessage: async (message: Message) => {
        if (rejection) throw rejection.error;
        try {
          await persistence.persist();
          await (await transaction!).addMessage(message);
        } catch (error) {
          rejection = { error: terminalReceiptPersistenceFailure(error, abortSignal) };
          validationState = "rejected";
          await rollback();
          throw rejection.error;
        }
      },
      finalize: () => validationState === "accepted" ? commit() : rollback(),
      validationState: () => validationState,
      validateProviderRequest: async (
        providerSystem: AgentSystem,
        messages: Message[],
        preparation?: Parameters<TurnProviderRequestAdmission>[2],
      ) => {
        if (rejection) throw rejection.error;
        try {
          await getTurnProviderRequestValidator(context)?.(providerSystem, messages);
        } catch (error) {
          rejection = { error: terminalReceiptPersistenceFailure(error, abortSignal) };
          validationState = "rejected";
          await rollback();
          throw rejection.error;
        }
        let accept: void | boolean;
        try {
          accept = await preparation?.beforeAcceptance?.();
        } catch (error) {
          // A later step can fail after an earlier request was dispatched. Keep
          // that accepted history, but roll back an undispatched first request.
          if (validationState === "accepted") throw error;
          rejection = { error: terminalReceiptPersistenceFailure(error, abortSignal) };
          validationState = "rejected";
          await rollback();
          throw rejection.error;
        }
        if (!preparation?.deferAcceptance && accept !== false) validationState = "accepted";
        // Keep validated stateful turns serialized until finalization. An
        // overlapping rollback could otherwise restore another rejected turn.
      },
    };
    return persistence;
  }

  async #commitTurnMessages(
    inputMessages: Message[],
    context?: AgentContext,
    transactionalAdmission = false,
  ): Promise<{
    messages: Message[];
    addMessage: (message: Message) => Promise<void>;
    prepareTerminalDispatch: () => Promise<void>;
    commit: () => Promise<void>;
    rollback: () => Promise<void>;
    finalized: Promise<void>;
  }> {
    const committedInputMessages = mapPrivateArray(inputMessages, (message) => {
      const cloned = cloneMessageForCommit(message);
      propagateSyntheticMessageMarks(message, cloned);
      return isRuntimeGeneratedUserMessage(message)
        ? markRuntimeGeneratedUserMessage(cloned)
        : cloned;
    });
    // The security middleware validated `context.input` when it ran, but a
    // later middleware can replace the array or mutate a message in place, and
    // the resolved value is exactly what gets persisted and dispatched below.
    // The registered hook re-validates the resolved input (skipping texts the
    // middleware already approved), including on a first turn where the
    // cross-turn validator has no history to check.
    const validateTurnInput = context && getTurnInputValidator(context);
    await this.restoreInputReplayMetadata(committedInputMessages);
    if (validateTurnInput) await validateTurnInput(committedInputMessages);

    const validateTurnMessages = context && getTurnMessageValidator(context);
    const validateProjectedMessages = context && getTurnMessageProjectionValidator(context);
    const validateProviderRequest = context && getTurnProviderRequestValidator(context);
    let memoryTransaction =
      transactionalAdmission || validateTurnMessages || validateProjectedMessages ||
        validateProviderRequest
        ? await beginMemoryTransaction(this.memory)
        : undefined;
    let turnMemory = memoryTransaction ?? this.memory;
    let validated = committedInputMessages;
    let history: Message[] = [];
    let persisted: Message[];
    try {
      if (
        transactionalAdmission || validateTurnMessages || validateProjectedMessages ||
        validateProviderRequest
      ) {
        history = await turnMemory.getMessages();
        restoreTrustedPlatformPolicyResultsFromPersistedHistory(history);
        if (history.length > 0) validated = concatPrivateArrays(history, committedInputMessages);
        // Durable provider replay metadata can keep a reasoning-only assistant
        // turn in the actual provider request. Attach it before validation so
        // the validator does not incorrectly merge the user turns around it.
        applyProviderReplayCheckpointsToMessages(
          validated,
          getRuntimeProviderReplayCheckpoints(this.config),
        );
        // With no history the assembled conversation is exactly this turn's
        // input, which the middleware already validated.
        if (validateTurnMessages && history.length > 0) {
          await validateTurnMessages(history, committedInputMessages);
        }
      }
      // Memory adapters may normalize staged objects in place. Keep validation
      // provenance detached from every object the transaction receives, while
      // preserving replay metadata that determines provider message boundaries.
      if (validateTurnMessages || validateProjectedMessages) {
        validated = mapPrivateArray(validated, (message) => {
          const snapshot = cloneMessageForCommit(message);
          propagateSyntheticMessageMarks(message, snapshot);
          if (isRuntimeGeneratedUserMessage(message)) markRuntimeGeneratedUserMessage(snapshot);
          attachProviderMetadata(
            snapshot,
            cloneStructuredValuePreservingOpaque(readAttachedProviderMetadata(message)),
          );
          if (isProviderReplayDelivered(message)) markProviderReplayDelivered(snapshot);
          return snapshot;
        });
      }
      for (let index = 0; index < committedInputMessages.length; index++) {
        await turnMemory.add(
          prepareTrustedPlatformPolicyMessageForPersistence(committedInputMessages[index]!),
        );
      }
      persisted = await turnMemory.getMessages();
      // Newly admitted messages carry only sidecars rebuilt from live runtime
      // ownership. Restore those marks after serializing adapters clone parts.
      restoreTrustedPlatformPolicyResultsFromPersistedHistory(persisted);
      if (persisted.length > 0 && !providerTranscriptsEqual(persisted, validated)) {
        if (validateProjectedMessages) {
          await validateProjectedMessages(persisted, validated);
        } else if (!providerTranscriptIsOrderedSubset(persisted, validated)) {
          // A turn-only validator has no projection provenance contract. Keep
          // its historical fail-closed behavior for replacement projections.
          await validateTurnMessages?.([], persisted);
        }
      }
    } catch (error) {
      await memoryTransaction?.rollback();
      throw error;
    }
    let isFinalized = false;
    const finalization = createPrivateDeferred<void>();
    return {
      messages: persisted.length > 0 ? persisted : committedInputMessages,
      addMessage: (message) =>
        turnMemory.add(prepareTrustedPlatformPolicyMessageForPersistence(message)),
      prepareTerminalDispatch: async () => {
        // Preserve validated admission before a terminal transport can commit.
        // Keep the turn queue held while receipts use a fresh transaction.
        if (
          this.memory instanceof NoMemory ||
          typeof this.memory.beginTransaction !== "function"
        ) return;
        if (isFinalized) throw new Error("Cannot dispatch a finalized turn");
        if (memoryTransaction) {
          await memoryTransaction.commit();
          memoryTransaction = undefined;
        }
        memoryTransaction = await beginMemoryTransaction(this.memory);
        turnMemory = memoryTransaction;
      },
      commit: async () => {
        if (isFinalized) return;
        isFinalized = true;
        try {
          await memoryTransaction?.commit();
        } catch (error) {
          await memoryTransaction?.rollback();
          throw error;
        } finally {
          finalization.resolve();
        }
      },
      rollback: async () => {
        if (isFinalized) return;
        isFinalized = true;
        try {
          await memoryTransaction?.rollback();
        } finally {
          finalization.resolve();
        }
      },
      finalized: finalization.promise,
    };
  }

  async #resolveModelTransport(
    context: Record<string, unknown> | undefined,
    modelOverride: string | undefined,
    mode: "generate" | "stream",
  ): Promise<{
    transport: ResolvedModelTransport;
    resolveModelRuntime?: AgentModelRuntimeResolver;
  }> {
    const error = getModelOverrideError(this.config, modelOverride);
    if (error) throw INVALID_ARGUMENT.create({ detail: error });

    const resolverState = this.#modelResolverState;
    if (resolverState.status === "consumed") {
      throw new TypeError("AgentRuntime model resolver has already been consumed");
    }
    // A project-run execution scopes a signed inference credential to its
    // calls; an agent built without its own resolver draws one fresh resolver
    // from that scope per call, consumed and revoked like any private resolver.
    const projectRunResolver = resolverState.status === "absent"
      ? createProjectRunInferenceModelResolver()
      : undefined;
    // Inside a project worker the host routes the model and makes its calls.
    // The resolver it returns is drawn per call and revoked like the others.
    const hostModel = resolverState.status === "absent" && !projectRunResolver
      ? await resolveHostManagedModel(this.config, modelOverride)
      : undefined;
    const resolveModelRuntime = resolverState.status === "available"
      ? resolverState.resolver
      : projectRunResolver ?? hostModel?.resolver;
    if (resolverState.status === "available") {
      this.#modelResolverState = { status: "consumed" };
    }
    try {
      // A resolver whose models another process builds names the runtime model.
      const routedModel = await routeModelRuntimeResolver(
        resolveModelRuntime,
        modelOverride === undefined || modelOverride === "" ? this.config.model : modelOverride,
      );
      return {
        transport: await resolveAgentModelTransport({
          agentId: this.id,
          config: this.config,
          context,
          modelOverride: routedModel ?? hostModel?.modelId ?? modelOverride,
          mode,
          resolveModelRuntime,
          modelCallThinking: this.#modelCallThinking,
        }),
        ...(resolveModelRuntime ? { resolveModelRuntime } : {}),
      };
    } catch (error) {
      revokeModelRuntimeResolver(resolveModelRuntime);
      throw error;
    }
  }

  private async resolveRuntimeState(
    messages: Message[],
    context: Record<string, unknown> | undefined,
    mode: "generate" | "stream",
    step: number,
    systemPrompt: AgentSystem,
    providerOptionKey: string | undefined,
  ): Promise<RuntimeStepState> {
    const structuredSystem = ArrayIsArray(systemPrompt) ? systemPrompt : undefined;
    const refreshed: ResolvedRuntimeState | undefined = await this.config.resolveRuntimeState?.({
      agentId: this.id,
      mode,
      step,
      system: typeof systemPrompt === "string"
        ? systemPrompt
        : flattenSystemInstructions(systemPrompt),
      ...(structuredSystem === undefined ? {} : {
        structuredSystem: cloneRuntimeStateMutableData(
          structuredSystem,
          canIdentifyProxyWithoutHooks,
          providerOptionKey,
        ),
      }),
      messages: mapPrivateArray(messages, (message) => message),
      context,
    });

    return {
      systemPrompt: refreshed?.structuredSystem ?? refreshed?.system ?? systemPrompt,
      context: refreshed?.context ?? context,
    };
  }

  private async notifyToolResult(
    request: Omit<ToolExecutionResultRequest, "agentId">,
  ): Promise<void> {
    await this.config.onToolResult?.({
      agentId: this.id,
      ...request,
    });
  }

  private createGenerateReplacementTools(
    toolReplacements: AgentGenerateToolReplacements | undefined,
    retainSkillLoaderTools: boolean | undefined,
  ): AgentGenerateToolReplacements | undefined {
    if (this.config.tools === false) return undefined;
    if (toolReplacements === undefined) {
      return undefined;
    }
    if (!retainSkillLoaderTools || this.config.skills === false) {
      return toolReplacements;
    }

    const tools: AgentGenerateToolReplacements = { ...toolReplacements };
    let retainedLoader = false;
    for (const toolName of EVAL_RETAINED_SKILL_LOADER_TOOL_IDS) {
      if (tools[toolName]) {
        // A replacement that already carries a trusted framework loader keeps
        // startup available, exactly like one this helper inserts.
        if (
          isLoadSkillToolName(toolName) && hasTrustedHostToolProvenance(tools[toolName]) &&
          prepareFrameworkSkillBootstrap(tools[toolName], toolName) !== undefined
        ) retainedLoader = true;
        continue;
      }
      const configuredTool = resolveConfiguredTool(this.config.tools, toolName, {
        agentId: this.id,
      });
      if (configuredTool) {
        tools[toolName] = configuredTool;
        if (isLoadSkillToolName(toolName)) retainedLoader = true;
      }
    }
    if (retainedLoader) replacementsRetainingSkillLoader.set(tools, true);
    return tools;
  }

  /**
   * Resolve the schema that constrains this request.
   *
   * A per-call schema replaces the configured one; without either, the agent
   * is unconstrained.
   */
  private resolveOutputSchema(override: unknown): ResolvedAgentOutputSchema | undefined {
    return resolveAgentOutputSchema(override ?? this.config.outputSchema, this.id);
  }

  /**
   * Generate a response (non-streaming)
   */
  async generate(
    input: string | Message[],
    context?: Record<string, unknown>,
    modelOverride?: string,
    maxOutputTokensOverride?: number,
    abortSignal?: AbortSignal,
    options?: {
      toolReplacements?: AgentGenerateToolReplacements;
      retainSkillLoaderTools?: boolean;
      outputSchema?: unknown;
    },
  ): Promise<AgentResponse> {
    return this.#generate(
      input,
      context,
      modelOverride,
      maxOutputTokensOverride,
      abortSignal,
      options,
    );
  }

  /** The permanent tool failure record of the run whose history is `run`. */
  #permanentToolFailuresFor(run: Message[]): PermanentToolFailureRecord {
    return permanentToolFailureRecordFor(run, this.#permanentToolFailures);
  }

  #generate(...args: AgentRuntimeGenerateArgs): Promise<AgentResponse> {
    return runAgentTurn(this, this.#streamMasking, () => this.#generateWithinTurn(...args));
  }

  async #generateWithinTurn(
    input: string | Message[],
    context?: Record<string, unknown>,
    modelOverride?: string,
    maxOutputTokensOverride?: number,
    abortSignal?: AbortSignal,
    options?: {
      toolReplacements?: AgentGenerateToolReplacements;
      retainSkillLoaderTools?: boolean;
      outputSchema?: unknown;
    },
  ): Promise<AgentResponse> {
    const outputSchema = this.resolveOutputSchema(options?.outputSchema);
    const terminalControl = createTerminalRunControl(
      context,
      abortSignal,
      outputSchema ? (output) => outputSchema.parseOutput(privateJsonStringify(output)) : undefined,
    );
    abortSignal = terminalControl.signal;
    const runRuntimeContext = captureAgentRunRuntimeContext();
    if (this.#modelResolverState.status === "absent") throwIfAborted(abortSignal);
    const { transport, resolveModelRuntime } = await this.#resolveModelTransport(
      context,
      modelOverride,
      "generate",
    );
    const abortGuard = createModelRuntimeResolverAbortGuard(resolveModelRuntime, abortSignal);
    try {
      throwIfAborted(abortSignal);
      const requestedModel = transport.requestedModel;
      const resolvedModelString = transport.resolvedModelString;
      const supportsToolCalling = supportsModelRuntimeToolCalling(transport.languageModel);
      const providerReplayCheckpointEmission = resolveRuntimeProviderReplayCheckpointEmission(
        this.config,
      );
      debugRuntimeModelRemap(requestedModel, resolvedModelString);

      return await withSpan("agent.generate", async (span) => {
        setSpanAttributes(span, {
          "agent.id": this.id,
          "agent.model": resolvedModelString,
          "run.started_at_utc": runRuntimeContext.runStartedAtUtc,
          "run.current_date_utc": runRuntimeContext.currentDateUtc,
        });

        const inputMessages = normalizeInput(input);
        await this.restoreInputReplayMetadata(inputMessages);

        const systemPrompt = await this.resolveSystemPrompt(transport.providerOptionKey);

        const agentContext: AgentContext = {
          agentId: this.id,
          model: resolvedModelString,
          input: inputMessages,
          data: context,
          platform: detectPlatform(),
        };

        // Persist only after the middleware chain accepted this turn. Committing
        // to memory first would store a rejected (hostile) message, and the next
        // benign turn would replay it to the provider without ever being
        // validated again. A middleware that answers without calling `next()`
        // (a cache hit) still accepted the turn, so persistence runs after the
        // chain resolves when the continuation never reached it.
        // Decide served-limit admission once, from one catalog snapshot, and
        // keep that decision for the whole turn (see admitWithoutServedLimit).
        const servedAdmission = requiresServedModelAdmission(
          transport.languageModel,
          resolveRuntimeModel(resolvedModelString),
        );
        const turnPersistence = this.createTurnPersistence(
          inputMessages,
          agentContext,
          abortSignal,
          servedAdmission,
        );
        if (!servedAdmission) admitWithoutServedLimit(turnPersistence.validateProviderRequest);

        const chain = new MiddlewareChain(this.config.middleware);
        let response: AgentResponse;
        try {
          response = await chain.execute(
            agentContext,
            async () => {
              const messages = await turnPersistence.persist();
              try {
                return await runWithRemoteIntegrationToolDiscoveryScope(() =>
                  this.#executeAgentLoop(
                    systemPrompt,
                    messages,
                    turnPersistence.validateProviderRequest,
                    async (message) => {
                      await turnPersistence.addMessage(message);
                      await observeGeneratedAgentMessage(message);
                    },
                    turnPersistence.prepareTerminalDispatch,
                    terminalControl.bind({
                      agentId: this.id,
                      projectId: tryGetCacheKeyContext()?.projectId,
                    }),
                    context,
                    runRuntimeContext,
                    supportsToolCalling,
                    providerReplayCheckpointEmission,
                    resolvedModelString,
                    transport.languageModel,
                    transport.headers,
                    transport.providerOptions,
                    transport.reasoning,
                    maxOutputTokensOverride,
                    requestedModel,
                    this.createGenerateReplacementTools(
                      options?.toolReplacements,
                      options?.retainSkillLoaderTools,
                    ),
                    abortSignal,
                    outputSchema,
                  )
                );
              } catch (error) {
                const terminalResponse = terminalCompletionResponse(
                  error,
                  outputSchema !== undefined,
                );
                if (!terminalResponse) throw error;
                this.status = "completed";
                return attachOutputSchemaParser(terminalResponse, outputSchema);
              } finally {
                abortGuard.revoke();
              }
            },
          );
        } catch (error) {
          try {
            await turnPersistence.finalize();
            if (isAgentManualPauseBoundary(error)) this.#manualPause?.persisted?.(true);
          } catch (finalizationError) {
            if (isAgentManualPauseBoundary(error)) this.#manualPause?.persisted?.(false);
            throw finalizationError;
          }
          throw error;
        }

        const messages = await turnPersistence.persist();
        if (turnPersistence.validationState() === "pending") {
          await turnPersistence.validateProviderRequest(
            withAgentRunRuntimeContext(systemPrompt, runRuntimeContext),
            messages,
          );
        }
        await turnPersistence.commit();
        return response;
      }).catch(async (error) => {
        // A cancellation keeps the relay's neutral default: only a real
        // failure hands the relay the sanitized provider cause.
        // Same rule as the stream path: the relay writes a public RunError, so
        // only curated diagnostics cross it. A persistence failure keeps the
        // neutral boundary message rather than exposing its own text.
        const relayFailure = isAbortError(error, abortSignal)
          ? undefined
          : resolveRelayableExecutionFailure(error);
        await failProviderReplayCheckpointTurn(providerReplayCheckpointEmission, relayFailure);
        throw error;
      });
    } finally {
      abortGuard.dispose();
    }
  }

  /**
   * Stream a response
   * Returns a ReadableStream in the veryfront stream event format.
   */
  async stream(
    messages: Message[],
    context?: Record<string, unknown>,
    callbacks?: AgentRuntimeStreamCallbacks,
    modelOverride?: string,
    maxOutputTokensOverride?: number,
    abortSignal?: AbortSignal,
    options?: { outputSchema?: unknown },
  ): Promise<ReadableStream<Uint8Array>> {
    return this.#stream(
      messages,
      context,
      callbacks,
      modelOverride,
      maxOutputTokensOverride,
      abortSignal,
      options,
    );
  }

  async #stream(...args: AgentRuntimeStreamArgs): Promise<ReadableStream<Uint8Array>> {
    const completion = createPrivateDeferred<void>();
    const lifetime = { completion, producerStarted: false };
    // Reserve the lifetime before transport, model readiness or memory preflight can fail.
    void chainPrivatePromise(completion.promise, () => {}, () => {});
    try {
      this.#onStreamCompletion?.(completion.promise);
      return await withRuntimeStreamOwnership(() =>
        runAgentTurn(this, this.#streamMasking, () => this.#streamWithinTurn(lifetime, ...args))
      );
    } catch (error) {
      // Once start runs, only its actual finalizer can report producer settlement.
      if (!lifetime.producerStarted) completion.resolve();
      throw error;
    }
  }

  async #streamWithinTurn(
    lifetime: {
      completion: ReturnType<typeof createPrivateDeferred<void>>;
      producerStarted: boolean;
    },
    messages: Message[],
    context?: Record<string, unknown>,
    callbacks?: AgentRuntimeStreamCallbacks,
    modelOverride?: string,
    maxOutputTokensOverride?: number,
    abortSignal?: AbortSignal,
    options?: { outputSchema?: unknown },
  ): Promise<ReadableStream<Uint8Array>> {
    const callerAbortSignal = abortSignal;
    const outputSchema = this.resolveOutputSchema(options?.outputSchema);
    const terminalControl = createTerminalRunControl(
      context,
      abortSignal,
      outputSchema ? (output) => outputSchema.parseOutput(privateJsonStringify(output)) : undefined,
    );
    abortSignal = terminalControl.signal;
    const runRuntimeContext = captureAgentRunRuntimeContext();
    const runtimeObservationsEnabled = context?.runtimeObservations === true &&
      hasRuntimeObservationCapability(this.#runtimeObservationCapability);
    setOtelActiveSpanAttributes({
      "run.started_at_utc": runRuntimeContext.runStartedAtUtc,
      "run.current_date_utc": runRuntimeContext.currentDateUtc,
    });
    if (this.#modelResolverState.status === "absent") throwIfAborted(abortSignal);
    const { transport, resolveModelRuntime } = await withSpan(
      "chat.resolveModelTransport",
      () => this.#resolveModelTransport(context, modelOverride, "stream"),
    );
    const abortScope = createModelRuntimeResolverAbortScope(resolveModelRuntime, abortSignal);
    try {
      const requestedModel = transport.requestedModel;
      const resolvedModelString = transport.resolvedModelString;
      debugRuntimeModelRemap(requestedModel, resolvedModelString);

      const inputMessages = normalizeInput(messages);

      const systemPrompt = await withSpan(
        "chat.resolveSystemPrompt",
        () => this.resolveSystemPrompt(transport.providerOptionKey),
      );

      const encoder = new PrivateTextEncoder();
      const streamAbortSignal = abortScope.signal;
      const contextSignal = readSignal(context);
      const streamCacheCtx = tryGetCacheKeyContext();
      // The caller's own terminal associations, when it has any, win over
      // this invocation's, as its other fields do.
      const toolContext = inheritTerminalRunControl(
        context,
        terminalControl.bind({
          agentId: this.id,
          projectId: streamCacheCtx?.projectId,
          ...context,
          // A context copied from another call can carry that call's signal: either one cancels.
          ...signalFields(eitherSignal(contextSignal, streamAbortSignal)),
        }),
      );
      const textPartId = generateId("text");

      // Resolve model BEFORE creating the ReadableStream. If this throws
      // (e.g., no_ai_available), the error propagates to the caller who can
      // return a proper error response (503) instead of a 200 with an error event.
      const languageModel = transport.languageModel;

      // Determine inference mode from the resolved model object, not the string.
      const isLocal = isLocalModelRuntime(languageModel);
      const supportsToolCalling = supportsModelRuntimeToolCalling(languageModel);
      const providerReplayCheckpointEmission = resolveRuntimeProviderReplayCheckpointEmission(
        this.config,
      );

      // Eagerly verify the model runtime is available. For local models this
      // checks that @huggingface/transformers can be imported. Must happen
      // BEFORE creating the ReadableStream so no_ai_available errors propagate
      // to the route handler, which returns a 503 instead of swallowing it as an
      // in-band SSE error in a 200 response.
      try {
        await withSpan(
          "chat.ensureModelReady",
          () => ensureModelReady(languageModel, streamAbortSignal),
        );
      } catch (error) {
        revokeModelRuntimeResolver(resolveModelRuntime);
        throw error;
      }

      // The context carries the normalized clones, not the caller's raw array:
      // a middleware that mutates a message in place must be mutating the same
      // objects that are later persisted and dispatched to the provider.
      await withSpan(
        "chat.restoreInputReplayMetadata",
        () => this.restoreInputReplayMetadata(inputMessages),
      );
      const agentContext: AgentContext = {
        agentId: this.id,
        model: resolvedModelString,
        input: inputMessages,
        data: context,
        platform: detectPlatform(),
      };
      const chain = new MiddlewareChain(this.config.middleware);

      // Persist only after the middleware chain accepted this turn, so a
      // rejected message never lands in memory to be replayed to the provider on
      // a later, benign turn. A middleware that answers without calling `next()`
      // (a cache hit) still accepted the turn, so persistence runs after the
      // chain resolves when the continuation never reached it.
      // Decide served-limit admission once, from one catalog snapshot, and
      // keep that decision for the whole turn (see admitWithoutServedLimit).
      const servedAdmission = requiresServedModelAdmission(
        transport.languageModel,
        resolveRuntimeModel(transport.resolvedModelString),
      );
      const turnPersistence = this.createTurnPersistence(
        inputMessages,
        agentContext,
        streamAbortSignal,
        servedAdmission,
      );
      if (!servedAdmission) admitWithoutServedLimit(turnPersistence.validateProviderRequest);

      // Deferring persistence into the stream body moved the memory calls past
      // the point where the route can still return a 5xx, so probe the memory
      // backend BEFORE creating the ReadableStream: an unreachable store (e.g.
      // a Redis outage) rejects this call instead of surfacing as an in-band
      // SSE error inside a committed 200 response. The write itself still
      // happens only after the middleware chain accepts the turn.
      const history = await withSpan("chat.probeMemory", () => this.memory.getMessages());
      const existingMessageIds = createPrivateSet(mapPrivateArray(
        concatPrivateArrays(history, inputMessages),
        (message) => message.id,
      ));

      // Hold the in-flight agent-loop promise so stream cancellation can detach a
      // no-op rejection handler. When the client cancels, we abort the shared
      // signal; the loop (model fetch / tool execution) then rejects with an
      // AbortError. The `start` body awaits it, but cancellation can land after
      // that await settles, leaving the rejection without a consumer, fatal as
      // an unhandled rejection under Deno (#2334).
      let inFlight: Promise<AgentResponse> | undefined;

      const { completion } = lifetime;
      const runtimeStream = createPrivateReadableStream<Uint8Array>({
        start: async (controller) => {
          lifetime.producerStarted = true;
          let streamedResponseText = "";
          let terminalCompleted = false;
          try {
            throwIfAborted(streamAbortSignal);
            this.status = "streaming";

            const messageId = generateMessageId();
            sendSSE(controller, encoder, { type: "message-start", messageId });
            // Report the effective model after resolution so the client can show
            // whether inference is cloud or explicit server-local.
            sendSSE(controller, encoder, {
              type: "data",
              data: {
                inferenceMode: isLocal ? "server-local" : "cloud",
                model: resolvedModelString,
              },
            });
            sendSSE(controller, encoder, {
              type: "data-veryfront.runtime_context",
              data: runRuntimeContext,
              ...(runtimeObservationsEnabled
                ? {
                  privateRuntimeObservation: {
                    version: 1,
                    kind: "execution_entry",
                    occurrenceId: crypto.randomUUID(),
                  },
                }
                : {}),
            });
            const streamingCallbacks: AgentRuntimeStreamCallbacks = {
              ...callbacks,
              onChunk: (chunk) => {
                streamedResponseText += chunk;
                callbacks?.onChunk?.(chunk);
              },
            };
            inFlight = chain.execute(
              agentContext,
              async () => {
                try {
                  const memoryMessages = await turnPersistence.persist();
                  return await runWithRemoteIntegrationToolDiscoveryScope(() =>
                    this.#executeAgentLoopStreaming(
                      systemPrompt,
                      memoryMessages,
                      turnPersistence.validateProviderRequest,
                      async (message) => {
                        await turnPersistence.addMessage(message);
                        await observeAdmittedAgentToolCalls(message);
                      },
                      turnPersistence.prepareTerminalDispatch,
                      controller,
                      encoder,
                      streamingCallbacks,
                      textPartId,
                      toolContext,
                      context,
                      runRuntimeContext,
                      runtimeObservationsEnabled,
                      supportsToolCalling,
                      providerReplayCheckpointEmission,
                      resolvedModelString,
                      languageModel,
                      transport.headers,
                      transport.providerOptions,
                      transport.reasoning,
                      maxOutputTokensOverride,
                      streamAbortSignal,
                      requestedModel,
                      outputSchema,
                    )
                  );
                } catch (error) {
                  const terminalResponse = terminalCompletionResponse(
                    error,
                    outputSchema !== undefined,
                  );
                  if (!terminalResponse) throw error;
                  terminalCompleted = true;
                  this.status = "completed";
                  return attachOutputSchemaParser(terminalResponse, outputSchema);
                } finally {
                  abortScope.revoke();
                }
              },
            );
            const result = await inFlight;
            // Direct runtimes (including hosted runs) can complete without
            // factory middleware or provider deltas, e.g. a terminal tool.
            let response = isStreamMasked() && (terminalCompleted || !streamedResponseText)
              ? await securityMiddleware({ output: { filterPII: true } })(
                agentContext,
                async () => result,
              )
              : result;
            if (isStreamMasked() && (terminalCompleted || !streamedResponseText)) {
              const structured = readStructuredAgentOutput(response);
              const data = structured?.data === undefined
                ? undefined
                : filterStructuredPII(structured.data);
              response = copyOutputSchemaParser(response, {
                ...response,
                ...(data === undefined ? {} : { data, object: data }),
                messages: mapPrivateArray(response.messages, (message) => {
                  if (message.role !== "assistant" || existingMessageIds.has(message.id)) {
                    return message;
                  }
                  const parts: MessagePart[] = [];
                  let text: Extract<MessagePart, { type: "text" }> | undefined;
                  const flush = () => {
                    if (text) {
                      pushPrivateArray(parts, {
                        ...text,
                        text: filterOutputPII(text.text, outputSchema !== undefined),
                      });
                    }
                    text = undefined;
                  };
                  for (const part of message.parts) {
                    if (part.type === "text" && "text" in part && typeof part.text === "string") {
                      text = { type: "text", text: (text?.text ?? "") + part.text };
                    } else {
                      flush();
                      pushPrivateArray(parts, part);
                    }
                  }
                  flush();
                  return { ...message, parts };
                }),
              });
            }
            // Reject conflicting structured aliases before any of the answer is delivered.
            readStructuredAgentOutput(response);
            const messages = await turnPersistence.persist();
            if (turnPersistence.validationState() === "pending") {
              await turnPersistence.validateProviderRequest(
                withAgentRunRuntimeContext(systemPrompt, runRuntimeContext),
                messages,
              );
            }
            await turnPersistence.commit();
            throwIfAborted(terminalCompleted ? callerAbortSignal : streamAbortSignal);
            if (
              response.text.length > 0 &&
              (terminalCompleted || streamedResponseText.length === 0) &&
              !(this.#recoveryTextAlreadyAcknowledged && this.#recoveryContinuation?.completed)
            ) {
              const responseTextId = terminalCompleted ? generateId("text") : textPartId;
              sendSSE(controller, encoder, { type: "text-start", id: responseTextId });
              sendSSE(controller, encoder, {
                type: "text-delta",
                id: responseTextId,
                delta: response.text,
              });
              callbacks?.onChunk?.(response.text);
              sendSSE(controller, encoder, { type: "text-end", id: responseTextId });
            }
            callbacks?.onFinish?.(response);
            throwIfAborted(terminalCompleted ? callerAbortSignal : streamAbortSignal);

            const finishUsage = buildStreamFinishUsage(response.usage);
            const finishReason = getResponseFinishReason(response);
            const structured = readStructuredAgentOutput(response);
            sendSSE(controller, encoder, {
              type: "message-finish",
              ...(finishReason ? { finishReason } : {}),
              ...(finishUsage ? { totalUsage: finishUsage } : {}),
              ...(structured ? createOutputSchemaObservationFields(structured.data) : {}),
            });
            closeSSEStream(controller);
          } catch (streamError) {
            if (isAgentManualPauseBoundary(streamError)) {
              logger.info("Agent stopped at a pause boundary", { agentId: this.id });
              try {
                await turnPersistence.finalize();
                this.#manualPause?.persisted?.(true);
              } catch (finalizationError) {
                this.#manualPause?.persisted?.(false);
                logger.debug("Manual pause memory finalization failed", {
                  errorCauses: summarizeErrorCausesForLog(finalizationError),
                });
              }
              sendSSE(controller, encoder, { type: "data-veryfront.manual_pause", data: {} });
              closeSSEStream(controller);
              return;
            }
            let error = streamError;
            try {
              await turnPersistence.finalize();
            } catch (finalizationError) {
              error = finalizationError;
            }
            // Resolve the sanitized event first so the replay relay fails with
            // the same cause the stream reports, instead of a manufactured one.
            // A cancellation is not a provider failure: it keeps the relay's
            // neutral default rather than surfacing the raw abort reason.
            const aborted = isAbortError(
              error,
              terminalCompleted ? callerAbortSignal : streamAbortSignal,
            );
            const errorEvent = aborted ? undefined : resolveRuntimeExecutionErrorEvent(error);
            // The relay writes a PUBLIC RunError, so it takes only curated
            // diagnostics -- a persistence failure's raw message can carry
            // internal detail the SSE fallback path is allowed to show but a
            // durable client-visible error is not.
            const relayFailure = aborted ? undefined : resolveRelayableExecutionFailure(error);
            try {
              await failProviderReplayCheckpointTurn(
                providerReplayCheckpointEmission,
                relayFailure,
              );
            } catch (failureHookError) {
              logger.debug("Provider replay failure hook rejected", {
                error: failureHookError,
              });
            }
            if (!errorEvent) {
              closeSSEStream(controller);
              return;
            }

            this.status = "error";
            // A provider stream failure keeps its cause private, so the log
            // names the wrapped failures explicitly (bounded and redacted).
            const errorCauses = summarizeErrorCausesForLog(error);
            logger.error("Agent stream error", {
              error,
              ...(errorCauses ? { errorCauses } : {}),
            });
            sendSSE(controller, encoder, errorEvent);
            closeSSEStream(controller);
          } finally {
            let disposed = false;
            try {
              abortScope.dispose();
              disposed = true;
            } catch (cleanupError) {
              this.#manualPause?.persisted?.(false);
              completion.reject(cleanupError);
            } finally {
              if (disposed) completion.resolve();
            }
          }
        },
        cancel(reason) {
          // The client disconnected (e.g. the Chat Stop button). Treat this as a
          // clean stop: revoke authority before project-controlled abort listeners
          // run, then attach a no-op rejection handler through the captured Promise
          // intrinsic so the aborted loop cannot surface an unhandled rejection.
          try {
            abortScope.abort(reason);
          } catch {
            // Aborting an already-aborted controller, or a synchronous reject
            // from a signal consumer, is a no-op for cancellation purposes.
          }
          if (inFlight) {
            void IntrinsicReflectApply(PromiseThen, inFlight, [undefined, () => {}]);
          }
        },
      });
      return observeRuntimeStream(runtimeStream);
    } catch (error) {
      abortScope.dispose();
      throw error;
    }
  }

  /**
   * Execute agent loop (with tool calling)
   */
  async #executeAgentLoop( // NOSONAR: Existing loop shape; this patch only adds authority cleanup.
    systemPrompt: AgentSystem,
    messages: Message[],
    validateProviderRequest: TurnProviderRequestAdmission,
    persistMessage: (message: Message) => Promise<void>,
    prepareTerminalDispatch: () => Promise<void>,
    toolContextBase: ToolExecutionContext | undefined,
    runtimeContext: Record<string, unknown> | undefined,
    runRuntimeContext: AgentRunRuntimeContext,
    supportsToolCalling: boolean,
    providerReplayCheckpointEmission: RuntimeProviderReplayCheckpointEmission,
    modelString?: string,
    resolvedModel?: ModelRuntime,
    headers?: HeadersInit,
    providerOptions?: Record<string, unknown>,
    reasoning?: RuntimeReasoningOption,
    maxOutputTokensOverride?: number,
    temperatureModelString?: string,
    toolReplacements?: AgentGenerateToolReplacements,
    abortSignal?: AbortSignal,
    outputSchema?: ResolvedAgentOutputSchema,
  ): Promise<AgentResponse> {
    // As in a streamed run: a signal in the caller's context cancels its tools, too.
    const toolSignal = eitherSignal(readSignal(runtimeContext), abortSignal);
    return withSpan("agent.execution_loop", async (loopSpan) => {
      const { maxAgentSteps } = getPlatformCapabilities();
      const runMaxSteps = this.computeMaxSteps(maxAgentSteps);
      const { maxSteps } = planRunStepBudget({
        runMaxSteps,
        runStepsUsed: this.#runStepsUsed,
        runStepsFinished: this.#runStepsFinished,
        startStep: 0,
        completed: false,
        hasContinuation: false,
        owesResumeToolCall: false,
      });
      const effectiveModel = resolveRuntimeModel(modelString || this.config.model);
      const languageModel = resolvedModel ?? resolveModel(effectiveModel);

      const toolCalls: ToolCall[] = [];
      const currentMessages = mapPrivateArray(messages, (message) => message);
      applyProviderReplayCheckpointsToMessages(
        currentMessages,
        getRuntimeProviderReplayCheckpoints(this.config),
        { activeProvider: resolveActiveProviderReplayProvider(languageModel) },
      );
      const totalUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };

      if (!supportsToolCalling && this.config.tools) {
        warnUnsupportedToolCalling(this.id, effectiveModel);
      }

      // Request-scoped skill policy (not class-level mutable state)
      const skillState = AgentLoopSkillState.hydrate(currentMessages, runtimeContext);
      const hasToolReplacements = toolReplacements !== undefined;
      const initialToolExposureCheckpoint = hasToolReplacements
        ? undefined
        : getRuntimeToolExposureCheckpoint(this.config);
      const toolExposureState = createToolExposureState();
      const persistToolExposureCheckpoint = hasToolReplacements
        ? undefined
        : getRuntimeToolExposureCheckpointPersister(this.config);
      const requireToolExposureCheckpointPersistence = hasToolReplacements
        ? false
        : isRuntimeToolExposureCheckpointPersistenceRequired(this.config);
      const runtimeToolsConfig = hasToolReplacements ? toolReplacements : this.config.tools;
      const frameworkLocalTools = hasToolReplacements
        ? undefined
        : createRuntimeFrameworkLocalTools(this.config);
      const toolLoadingResolution = resolveRuntimeToolLoading(this.config);
      const runConfig: RuntimeToolFilterConfig = {
        ...this.config,
        __vfToolLoadingMode: hasToolReplacements ? "eager" : toolLoadingResolution.mode,
      };
      if (ObjectGetPrototypeOf(this.config) === null) ObjectSetPrototypeOf(runConfig, null);
      const runtimeStepConfig: RuntimeAgentConfig = hasToolReplacements
        ? {
          ...runConfig,
          tools: runtimeToolsConfig,
          skills: undefined,
          bootstrapTools: undefined,
          optionalBootstrapTools: undefined,
          providerTools: undefined,
          mcpServers: undefined,
          sandbox: undefined,
        }
        : runConfig;
      if (ObjectGetPrototypeOf(this.config) === null) ObjectSetPrototypeOf(runtimeStepConfig, null);
      const runtimeStepToolLoading = resolveRuntimeToolLoading(runtimeStepConfig);
      const allowedRemoteToolNames = hasToolReplacements
        ? undefined
        : getRuntimeAllowedRemoteTools(this.config);
      const forwardedRemoteToolDefinitions = hasToolReplacements
        ? undefined
        : getRuntimeForwardedIntegrationToolDefs(this.config);
      if (!hasToolReplacements) await reportBlockedInlineMcpServers(this.config);
      const remoteToolSources = hasToolReplacements
        ? undefined
        : getRuntimeRemoteToolSources(this.config, undefined, this.id);
      await using _remoteMcpCleanup = createRuntimeMcpSourceCleanup(remoteToolSources);
      const unavailableOptionalRemoteTools = hasToolReplacements
        ? { names: [], prefixes: [] }
        : getRuntimeUnavailableOptionalRemoteTools(this.config, remoteToolSources);
      const sourceIntegrationPolicy = hasToolReplacements
        ? undefined
        : getRuntimeSourceIntegrationPolicy(this.config);
      const configuredProviderTools = hasToolReplacements
        ? []
        : getRuntimeProviderTools(this.config);
      const toolResultContext = createActiveToolResultContext({
        config: this.config,
        hasToolReplacements,
        supportsToolCalling,
      });
      const providerTools = sourceIntegrationPolicy
        ? applySourceIntegrationPolicy(configuredProviderTools, sourceIntegrationPolicy)
        : configuredProviderTools;
      let currentSystemPrompt = systemPrompt;
      let currentRuntimeContext = runtimeContext;
      let agentWriteFinalResponseToolGuardEnabled = false;
      let recoveredEmptyResponse = false;
      let maxStepsParsedOutput: MaxStepsOutputParse | undefined;
      // A submitted form continues a turn whose startup already ran, and the
      // post-form skill policy forbids loading or switching skill bodies.
      // Replacements suppress startup unless they retain the configured loader.
      let startupSkillLoaded =
        (hasToolReplacements && replacementsRetainingSkillLoader.get(toolReplacements) !== true) ||
        this.config.bootstrapSkill === undefined || skillState.hasSubmittedFormInput;

      const searchFirstTurn = startsUserTurn(currentMessages);
      const discoveryGuard = createRepeatedToolDiscoveryGuard();
      for (let step = 0; step < maxSteps; step++) {
        throwIfAborted(abortSignal);
        this.status = "thinking";
        addSpanEvent(loopSpan, "step_start", { step });
        const stepRuntimeContext = skillState.hasSubmittedFormInput
          ? markSubmittedFormInputRuntimeContext(currentRuntimeContext)
          : currentRuntimeContext;

        const preparedStep = await prepareTracedAgentRuntimeStep({
          agentId: this.id,
          activeSkillId: hasToolReplacements ? undefined : skillState.activeSkillId,
          activeSkillToolAvailability: hasToolReplacements
            ? undefined
            : skillState.activeSkillToolAvailability,
          allowedRemoteToolNames,
          config: runtimeStepConfig,
          effectiveModel,
          ...resolveStepToolSchemaOptions(this.config, languageModel, effectiveModel),
          reservedToolSlots: getToolResultReaderReservedSlots(toolResultContext),
          excludedToolNames: agentWriteFinalResponseToolGuardEnabled &&
              runtimeStepToolLoading.mode === "eager"
            ? AGENT_WRITE_FINAL_RESPONSE_EXCLUDED_TOOL_NAMES
            : undefined,
          forwardedRemoteToolDefinitions,
          getAvailableTools,
          unavailableOptionalRemoteToolNames: unavailableOptionalRemoteTools.names,
          unavailableOptionalRemoteToolPrefixes: unavailableOptionalRemoteTools.prefixes,
          supportsToolCalling,
          includeStartupAuthorizedTools: !startupSkillLoaded,
          messages: currentMessages,
          mode: "generate",
          modelRuntime: languageModel,
          providerOptionKey: resolveModelProviderOptionKey(effectiveModel, languageModel),
          // The authorization catalog is independent of whether the model can
          // call tools; only the model-visible provider tools are withheld.
          authorizedProviderToolNames: providerTools,
          providerToolNames: supportsToolCalling && !agentWriteFinalResponseToolGuardEnabled
            ? providerTools
            : [],
          remoteToolSources,
          sourceIntegrationPolicy,
          resolveRuntimeState: this.resolveRuntimeState.bind(this),
          runtimeContext: stepRuntimeContext,
          step,
          systemPrompt: currentSystemPrompt,
          toolContextBase: inheritTerminalRunControl(toolContextBase, {
            ...toolContextBase,
            ...signalFields(toolSignal),
          }),
          strictConfiguredToolsOnly: hasToolReplacements,
          frameworkLocalTools,
          toolExposureState,
          toolExposureCheckpoint: step === 0 ? initialToolExposureCheckpoint : undefined,
        });
        throwIfAborted(abortSignal);
        currentSystemPrompt = preparedStep.systemPrompt;
        currentRuntimeContext = preparedStep.runtimeContext;
        const toolContext = preparedStep.toolContext;
        // Keep this snapshot fixed while calls from the same provider response execute.
        const providerObservedSkillBodies = getProviderObservedSkillBodies(currentMessages);
        let effectiveToolExposurePlan = agentWriteFinalResponseToolGuardEnabled
          ? applyAgentWriteFinalResponseGuard(preparedStep.toolExposurePlan, {
            reloadable: runtimeStepToolLoading.mode !== "eager",
          })
          : preparedStep.toolExposurePlan;
        const sensitiveInputs = createSensitiveToolInputs(
          (name) => stepSensitiveArguments(name, preparedStep.toolExposurePlan, runtimeToolsConfig),
          (name) =>
            somePrivateArray(preparedStep.toolExposurePlan.authorized, (tool) => tool.name === name)
              ? namedSensitiveArguments(name, preparedStep.toolExposurePlan, runtimeToolsConfig)
              : undefined,
        );
        if (!startupSkillLoaded) {
          await executeStartupSkill({
            agentId: this.id,
            skillId: this.config.bootstrapSkill!,
            authorized: preparedStep.startupAuthorizedTools,
            messages: currentMessages,
            persistMessage,
            skillState,
            toolCalls,
            resolveLoader: (name) =>
              resolveConfiguredTool(runtimeToolsConfig, name, { agentId: this.id }),
            execute: async (toolName, toolCallId, args, admittedTurn) => {
              const context = applicationExecutionContext(toolContext);
              const result = await traceConfiguredToolExecution({
                mode: "generate",
                agentId: this.id,
                toolName,
                toolCallId,
                args,
                admittedTurn,
                owner: currentMessages,
                failures: this.#permanentToolFailuresFor(currentMessages),
                prepareTerminalDispatch,
                toolsConfig: runtimeToolsConfig,
                toolApprovalRules: this.#toolApprovalRules,
                forwardedRemoteToolDefinitions,
                context,
                allowedRemoteToolNames,
                remoteToolSources,
                inlineMcpServersBlocked: isInlineMcpServersBlocked(this.config),
                sourceIntegrationPolicy,
                frameworkLocalTools,
              });
              await this.notifyToolResult({
                mode: "generate",
                toolName,
                toolCallId,
                input: args,
                result,
                context,
              });
              return result;
            },
          });
          startupSkillLoaded = true;
          // Refresh the active skill policy without consuming a model step.
          step--;
          continue;
        }
        assertToolResultReaderNameAvailable({
          plan: effectiveToolExposurePlan,
          context: toolResultContext,
        });
        const baseSystemPrompt = currentSystemPrompt;
        const assembleRequest = (
          messages: Message[],
          plan: ToolExposurePlan = effectiveToolExposurePlan,
        ) =>
          assembleRuntimeStepRequest({
            messages,
            plan,
            toolResultContext,
            supportsToolCalling,
            agentWriteFinalResponseToolGuardEnabled,
            providerTools,
            model: effectiveModel,
            languageModel,
            toolSchemaOptions: resolveStepToolSchemaOptions(
              this.config,
              languageModel,
              effectiveModel,
            ),
            broadCatalog: this.config.tools === true,
            baseSystemPrompt,
            integrationToolDiscovery: preparedStep.integrationToolDiscovery,
            runRuntimeContext,
            bootstrapToolNames: preparedStep.configuredBootstrapToolNames,
          });
        const requestedOutputTokens = this.resolveMaxOutputTokens(
          effectiveModel,
          maxOutputTokensOverride,
          readServedModelLimit(languageModel, effectiveModel)?.output,
        );
        // An invalid thinking budget is left for the provider path to reject.
        const additionalOutputTokens = resolveAdditiveReasoningOutputTokens(languageModel, {
          reasoning,
          providerOptions,
        }) ?? 0;
        const fittedRequest = await fitRuntimeStepRequestToServedBudget({
          sourceMessages: currentMessages,
          modelMessages: toolResultContext
            ? createModelToolResultContextMessages(currentMessages, toolResultContext)
            : currentMessages,
          plan: effectiveToolExposurePlan,
          assembleRequest,
          toolResultContext,
          supportsToolCalling,
          deferredToolLoading: runtimeStepToolLoading.mode !== "eager",
          languageModel,
          model: effectiveModel,
          reasoning,
          providerOptions,
          responseFormat: outputSchema?.responseFormat,
          requestedOutputTokens,
          explicitOutputTokens: isMaxOutputTokensOverride(maxOutputTokensOverride),
          additionalOutputTokens,
          toolExposureState,
          persistToolExposureCheckpoint,
          requireToolExposureCheckpointPersistence,
          turnAdmission: validateProviderRequest,
        });
        const modelMessages = fittedRequest.modelMessages;
        effectiveToolExposurePlan = fittedRequest.plan;
        if (this.#persistRecoveryBoundary) {
          await this.#persistRecoveryBoundary(createRecoveryBoundary(
            currentMessages,
            createToolExposureCheckpoint(effectiveToolExposurePlan.authorized, toolExposureState),
          ));
          throwIfAborted(abortSignal);
        }
        const request = assembleRequest(modelMessages);
        currentSystemPrompt = request.systemPrompt;
        const { tools, runtimeTools, providerSystemPrompt } = request;
        let { providerMessages } = request;
        setSpanAttributes(loopSpan, {
          "tool.loading.mode": runtimeStepToolLoading.mode,
          "tool.loading.provenance": toolLoadingResolution.provenance,
          "tool.catalog.authorized_count": preparedStep.toolExposurePlan.authorized.length,
          "tool.catalog.visible_count": tools.length,
          "tool.catalog.deferred_count": effectiveToolExposurePlan.deferred.length,
          "tool.loading.path": "framework-fallback",
        });

        const temperature = this.resolveTemperature(
          temperatureModelString ?? effectiveModel,
          providerOptions,
        );
        const response = await withSpan("agent.generate_text", async (span) => {
          setSpanAttributes(span, {
            "model.id": effectiveModel,
            "messages.count": currentMessages.length,
          });
          // Reject an over-budget request before the turn is accepted, so a
          // rejected input is rolled back instead of committed to memory.
          let { maxOutputTokens } = enforceProviderRequestBudget(fittedRequest.budgetFor(request));
          await validateProviderRequest(
            providerSystemPrompt,
            modelMessages,
            { beforeAcceptance: fittedRequest.commitToolExposure },
          );
          const dispatch = () =>
            generateText({
              model: languageModel,
              system: providerSystemPrompt,
              messages: providerMessages,
              tools: runtimeTools,
              experimental_repairToolCall: repairToolCall,
              maxOutputTokens,
              ...(temperature === undefined ? {} : { temperature }),
              ...resolveStepToolChoice(preparedStep.requiredToolName, runtimeTools, {
                firstCallOfUserTurn: searchFirstTurn && step === 0,
                hasNextStep: step + 1 < maxSteps,
                finalAnswerStep: discoveryGuard.shouldAnswer(step) || isFinalAnswerStep({
                  runMaxSteps,
                  step,
                  maxSteps,
                  lastStepOfRun: this.#finalAnswerStep,
                }),
              }),
              ...(this.config.parallelToolCalls === undefined
                ? {}
                : { parallelToolCalls: this.config.parallelToolCalls }),
              ...(headers ? { headers } : {}),
              ...(providerOptions ? { providerOptions } : {}),
              ...(reasoning ? { reasoning } : {}),
              ...(outputSchema ? { responseFormat: outputSchema.responseFormat } : {}),
              ...(abortSignal ? { abortSignal } : {}),
            });
          let result: Awaited<ReturnType<typeof generateText>>;
          try {
            result = await dispatch();
          } catch (error) {
            if (!recordOversizedAttachmentsOnRefusal(error, modelMessages)) throw error;
            throwIfAborted(abortSignal);
            const references = projectOversizedAttachments(modelMessages);
            const retry = assembleRequest(references);
            providerMessages = retry.providerMessages;
            maxOutputTokens =
              enforceProviderRequestBudget(fittedRequest.budgetFor(retry)).maxOutputTokens;
            await validateProviderRequest(providerSystemPrompt, references);
            result = await dispatch();
          }
          setSpanAttributes(span, buildRuntimeUsageTraceAttributes(result.usage));
          return sensitiveInputs.maskResult(result);
        });
        throwIfAborted(abortSignal);

        // Accumulate usage
        if (response.usage) {
          const input = response.usage.inputTokens ?? 0;
          const output = response.usage.outputTokens ?? 0;
          accumulateUsage(totalUsage, {
            promptTokens: input,
            completionTokens: output,
            totalTokens: response.usage.totalTokens ?? input + output,
            cachedInputTokens: response.usage.cachedInputTokens ??
              response.usage.cacheReadInputTokens,
            cacheCreationInputTokens: response.usage.cacheCreationInputTokens,
            cacheCreation1hInputTokens: response.usage.cacheCreation1hInputTokens,
            cacheReadInputTokens: response.usage.cacheReadInputTokens,
            reasoningTokens: response.usage.reasoningTokens,
            billableInputTokens: response.usage.billableInputTokens,
            billableOutputTokens: response.usage.billableOutputTokens,
            // These four USD fields are internal provider costs, not customer charges.
            // Customer-facing usage uses costCredits.
            costUsd: response.usage.costUsd,
            providerInputCostUsd: response.usage.providerInputCostUsd,
            providerOutputCostUsd: response.usage.providerOutputCostUsd,
            providerCostUsd: response.usage.providerCostUsd,
            costCredits: response.usage.costCredits,
            costSource: response.usage.costSource,
            billingMode: response.usage.billingMode,
            usageCaptureStatus: response.usage.usageCaptureStatus,
          });
          setSpanAttributes(loopSpan, buildRuntimeUsageTraceAttributes(totalUsage));
        }

        const generatedToolResults = collectGeneratedToolResults(response.toolResults);
        const generatedInvokeAgentBatch = providerReplayCheckpointEmission.complete
          ? collectGeneratedParallelInvokeAgentToolCalls(
            response.toolCalls,
            generatedToolResults,
            providerReplayCheckpointEmission.invokeAgentToolNames,
            effectiveToolExposurePlan,
            {
              activeSkillDelegationOverrides: skillState.activeSkillDelegationOverrides,
              toolsConfig: runtimeToolsConfig,
              agentId: this.id,
              hasToolReplacements,
            },
          )
          : undefined;
        const generatedSkillDelegationOrder = generatedInvokeAgentBatch && !hasToolReplacements
          ? generatedSameTurnSkillDelegationOrder(
            response.toolCalls,
            generatedToolResults,
            providerReplayCheckpointEmission.invokeAgentToolNames,
          )
          : undefined;
        let generatedBatchCompletionDeferred = generatedSkillDelegationOrder === "prefix";
        const assistantMessage = buildGeneratedAssistantMessage(response, {
          id: `msg_${Date.now()}_${step}`,
          timestamp: Date.now(),
        });
        const admittedTurn = snapshotAdmittedToolTurn(assistantMessage, currentMessages.length);
        let generatedTurnAdmissionObserved = false;
        let generatedTurnFinishObserved = false;
        const observeGeneratedProviderTurnAdmissionOnce = async (): Promise<void> => {
          if (generatedTurnAdmissionObserved) return;
          await observeGeneratedAgentTurn(assistantMessage.id, {
            ...response,
            finishReason: undefined,
            usage: undefined,
          });
          generatedTurnAdmissionObserved = true;
        };
        const observeGeneratedProviderTurnFinishOnce = async (
          turn: RuntimeGenerateTextResult & { object?: unknown },
        ): Promise<void> => {
          if (generatedTurnFinishObserved) return;
          if (!generatedTurnAdmissionObserved) {
            await observeGeneratedAgentTurn(
              assistantMessage.id,
              withOutputSchemaObservationObject(turn),
            );
            generatedTurnAdmissionObserved = true;
          } else {
            const structured = readStructuredAgentOutput(turn);
            await observeGeneratedAgentTurnFinish({
              finishReason: turn.finishReason,
              usage: turn.usage,
              ...(structured ? createOutputSchemaObservationFields(structured.data) : {}),
            });
          }
          generatedTurnFinishObserved = true;
        };
        let generatedProviderReplayCheckpointPersisted = false;
        const persistGeneratedProviderReplayCheckpoint = async (): Promise<void> => {
          if (generatedProviderReplayCheckpointPersisted) return;
          await persistProviderReplayCheckpointAfterTurn({
            emission: providerReplayCheckpointEmission,
            providerMetadata: readAttachedProviderMetadata(assistantMessage),
            invokeAgentToolCalls: generatedSkillDelegationOrder === "interleaved"
              ? undefined
              : generatedInvokeAgentBatch,
            deferCompletion: generatedBatchCompletionDeferred,
          });
          generatedProviderReplayCheckpointPersisted = true;
        };
        pushPrivateArray(currentMessages, assistantMessage);
        try {
          await persistMessage(assistantMessage);
        } catch (error) {
          await observeGeneratedProviderTurnFinishOnce(response);
          throw error;
        }

        const persistGeneratedToolResult = async (
          generatedToolResult: RuntimeGenerateToolResult,
        ): Promise<void> => {
          const executionAuthority = resolveToolExecutionAuthority({
            toolName: generatedToolResult.toolName,
            plan: effectiveToolExposurePlan,
          });
          const toolResultMessage = createPolicyAwareToolResultMessage(
            generatedToolResult.toolCallId,
            generatedToolResult.toolName,
            generatedToolResult.isError === true
              ? { error: stringifyToolError(generatedToolResult.result) }
              : generatedToolResult.result,
            executionAuthority?.toolDefinition,
            generatedToolResult.providerExecuted === true,
          );
          pushPrivateArray(currentMessages, toolResultMessage);
          await persistMessage(toolResultMessage);
          throwIfAborted(abortSignal);
        };

        const rejectUnpairedRequestScopedGeneratedToolResult = async (
          generatedToolResult: RuntimeGenerateToolResult,
        ): Promise<boolean> => {
          if (!hasToolReplacements) {
            return false;
          }

          const error =
            `Tool "${generatedToolResult.toolName}" is not available in request-scoped replacement tools`;
          const toolCall: ToolCall = {
            id: generatedToolResult.toolCallId,
            name: generatedToolResult.toolName,
            args: {},
            status: "error",
            error,
          };
          pushPrivateArray(toolCalls, toolCall);
          const errorMessage = createToolErrorMessage(
            generatedToolResult.toolCallId,
            generatedToolResult.toolName,
            error,
          );
          pushPrivateArray(currentMessages, errorMessage);
          await persistMessage(errorMessage);
          return true;
        };

        if (!response.toolCalls?.length) {
          try {
            for (const generatedToolResult of generatedToolResults.values()) {
              if (await rejectUnpairedRequestScopedGeneratedToolResult(generatedToolResult)) {
                continue;
              }
              await persistGeneratedToolResult(generatedToolResult);
            }
          } catch (error) {
            await observeGeneratedProviderTurnFinishOnce(response);
            await persistGeneratedProviderReplayCheckpoint();
            throw error;
          }
          const stoppedEmptyAfterCompletedTool = response.finishReason === "stop" &&
            !hasSubstantiveAssistantText(response.text) &&
            generatedToolResults.size === 0 &&
            somePrivateArray(toolCalls, (toolCall) => toolCall.status === "completed");
          if (stoppedEmptyAfterCompletedTool) {
            await observeGeneratedProviderTurnFinishOnce(response);
            await persistGeneratedProviderReplayCheckpoint();
            throwIfAborted(abortSignal);
            if (recoveredEmptyResponse || step + 1 >= maxSteps) {
              throw new RuntimeEmptyResponseError();
            }
            recoveredEmptyResponse = true;
            pushPrivateArray(
              currentMessages,
              markRuntimeGeneratedUserMessage({
                id: `runtime_empty_response_${Date.now()}_${step}`,
                role: "user",
                parts: [{
                  type: "text",
                  text: EMPTY_RESPONSE_RECOVERY_PROMPT,
                }],
                timestamp: Date.now(),
              }),
            );
            continue;
          }
          this.status = "completed";
          addSpanEvent(loopSpan, "loop_complete");
          setSpanAttributes(loopSpan, buildRuntimeUsageTraceAttributes(totalUsage));
          let parsedObject: unknown;
          if (outputSchema) {
            try {
              parsedObject = await outputSchema.parseOutput(response.text);
            } catch (error) {
              await observeGeneratedAgentOutputSchemaRejection(assistantMessage.id, response);
              await persistGeneratedProviderReplayCheckpoint();
              throw error;
            }
          }
          await observeGeneratedProviderTurnFinishOnce({
            ...response,
            ...(outputSchema ? { data: parsedObject, object: parsedObject } : {}),
          });
          await persistGeneratedProviderReplayCheckpoint();
          throwIfAborted(abortSignal);
          return attachOutputSchemaParser({
            text: response.text,
            ...(outputSchema ? { data: parsedObject, object: parsedObject } : {}),
            messages: currentMessages,
            toolCalls,
            status: this.status,
            usage: totalUsage,
            metadata: withAgentRunRuntimeContextMetadata(
              runRuntimeContext,
              response.finishReason ? { finishReason: response.finishReason } : undefined,
            ),
          }, outputSchema);
        }

        const firstToolIndex = toolCalls.length;
        let searchMatch: string | undefined;
        const isFinalMaxStepsToolTurn = step + 1 >= maxSteps;

        try {
          if (isFinalMaxStepsToolTurn) {
            await observeGeneratedProviderTurnAdmissionOnce();
          } else {
            await observeGeneratedProviderTurnFinishOnce(response);
          }
          await persistGeneratedProviderReplayCheckpoint();
          throwIfAborted(abortSignal);
          this.status = "tool_execution";
          addSpanEvent(loopSpan, "tool_execution_start", { count: response.toolCalls.length });

          for (let toolCallIndex = 0; toolCallIndex < response.toolCalls.length; toolCallIndex++) {
            if (!ObjectHasOwn(response.toolCalls, toolCallIndex)) continue;
            const tc = response.toolCalls[toolCallIndex]!;
            throwIfAborted(abortSignal);
            const toolCall: ToolCall = {
              id: tc.toolCallId,
              name: tc.toolName,
              args: tc.input as Record<string, unknown>,
              status: "pending",
            };
            const generatedToolResult = generatedToolResults.get(tc.toolCallId);

            if (
              generatedBatchCompletionDeferred && generatedToolResult === undefined &&
              IntrinsicReflectApply(
                IntrinsicSetHas,
                providerReplayCheckpointEmission.invokeAgentToolNames,
                [tc.toolName as ProviderReplayInvokeAgentToolName],
              )
            ) {
              await completeDeferredProviderReplayCheckpointTurn(
                providerReplayCheckpointEmission,
                collectGeneratedParallelInvokeAgentToolCalls(
                  response.toolCalls,
                  generatedToolResults,
                  providerReplayCheckpointEmission.invokeAgentToolNames,
                  effectiveToolExposurePlan,
                  {
                    activeSkillDelegationOverrides: skillState.activeSkillDelegationOverrides,
                    toolsConfig: runtimeToolsConfig,
                    agentId: this.id,
                    hasToolReplacements,
                  },
                ),
              );
              generatedBatchCompletionDeferred = false;
            }

            await withSpan("agent.tool_execute", async (toolSpan) => {
              const inputSizeBytes = estimateSerializedSizeBytes(tc.input);
              setSpanAttributes(
                toolSpan,
                compactRuntimeTraceAttributes({
                  "tool.name": tc.toolName,
                  "tool.call.id": tc.toolCallId,
                  "tool.id": tc.toolCallId,
                  "tool.status": "executing",
                  "tool.input.size_bytes": inputSizeBytes,
                  "gen_ai.operation.name": "execute_tool",
                  "gen_ai.tool.name": tc.toolName,
                  "gen_ai.tool.type": "function",
                  "gen_ai.tool.call.id": tc.toolCallId,
                }),
              );

              const proxy = resolveProxyTarget(
                tc.toolName,
                toolCall.args,
                effectiveToolExposurePlan,
                sensitiveInputs,
                tc.toolCallId,
              );
              const executionName = proxy?.name ?? tc.toolName;
              const executionArgs = proxy
                ? sensitiveInputs.maskCall(tc.toolCallId, proxy.name, proxy.input)
                : toolCall.args;
              const executionAuthority =
                effectiveToolExposurePlan.proxy && tc.toolName === TOOL_CALL_TOOL_NAME
                  ? proxy && { kind: "visible" as const, toolDefinition: proxy.definition }
                  : resolveToolExecutionAuthority({
                    toolName: executionName,
                    plan: effectiveToolExposurePlan,
                  });
              if (
                generatedToolResult === undefined &&
                shouldHandleToolResultRead({
                  toolName: tc.toolName,
                  plan: effectiveToolExposurePlan,
                  context: toolResultContext,
                })
              ) {
                try {
                  if (toolResultContext === undefined) {
                    throw new ReferenceError("Tool result context is not available");
                  }
                  const result = readToolResultContext(toolResultContext, toolCall.args);
                  toolCall.status = "completed";
                  toolCall.result = result;
                  setSpanAttributes(toolSpan, {
                    "tool.status": "completed",
                    "tool.output.size_bytes": estimateSerializedSizeBytes(result),
                  });
                  const toolResultMessage = createToolResultMessage(
                    tc.toolCallId,
                    tc.toolName,
                    result,
                  );
                  pushPrivateArray(currentMessages, toolResultMessage);
                  await persistMessage(toolResultMessage);
                } catch (error) {
                  toolCall.status = "error";
                  toolCall.error = error instanceof Error ? error.message : String(error);
                  const errorMessage = createToolErrorMessage(
                    tc.toolCallId,
                    tc.toolName,
                    toolCall.error,
                  );
                  pushPrivateArray(currentMessages, errorMessage);
                  await persistMessage(errorMessage);
                }
                pushPrivateArray(toolCalls, toolCall);
                return;
              }
              if (
                generatedToolResult === undefined &&
                shouldBlockToolResultReadName({
                  toolName: tc.toolName,
                  context: toolResultContext,
                })
              ) {
                toolCall.status = "error";
                toolCall.error = toolResultReaderUnavailableError();
                const errorMessage = createToolErrorMessage(
                  tc.toolCallId,
                  tc.toolName,
                  toolCall.error,
                );
                pushPrivateArray(currentMessages, errorMessage);
                await persistMessage(errorMessage);
                pushPrivateArray(toolCalls, toolCall);
                return;
              }
              if (
                !hasToolReplacements &&
                generatedToolResult === undefined &&
                executionAuthority === undefined
              ) {
                toolCall.status = "error";
                toolCall.error = proxyInputRecoveryError(
                  tc.toolName,
                  toolCall.args,
                  effectiveToolExposurePlan,
                  sensitiveInputs,
                  tc.toolCallId,
                ) ?? unavailableToolCallError(
                  tc.toolName,
                  toolCall.args,
                  effectiveToolExposurePlan,
                );
                setSpanAttributes(toolSpan, {
                  "tool.status": "blocked",
                  error: true,
                  "error.type": "ToolExposureBlocked",
                });
                const errorMessage = createToolErrorMessage(
                  tc.toolCallId,
                  tc.toolName,
                  toolCall.error,
                );
                pushPrivateArray(currentMessages, errorMessage);
                await persistMessage(errorMessage);
                pushPrivateArray(toolCalls, toolCall);
                return;
              }
              if (
                generatedToolResult === undefined &&
                isFrameworkToolSearch(tc.toolName, effectiveToolExposurePlan)
              ) {
                let checkpoint: ToolExposureCheckpoint;
                try {
                  const search = executeFrameworkToolSearch({
                    args: toolCall.args,
                    plan: effectiveToolExposurePlan,
                    state: toolExposureState,
                  });
                  searchMatch = rediscoveredTool(search.result);
                  if (didReloadProjectAgentWriteTool(search.result)) {
                    agentWriteFinalResponseToolGuardEnabled = false;
                  }
                  toolCall.status = "completed";
                  toolCall.result = search.result;
                  setSpanAttributes(toolSpan, {
                    "tool.status": "completed",
                    "tool.search.result_count": search.result.resultCount,
                    "tool.search.loaded_count": search.result.loadedCount,
                    "tool.search.miss": search.result.miss,
                  });
                  const toolResultMessage = createToolResultMessage(
                    tc.toolCallId,
                    tc.toolName,
                    search.result,
                  );
                  pushPrivateArray(currentMessages, toolResultMessage);
                  await persistMessage(toolResultMessage);
                  checkpoint = search.checkpoint;
                } catch (error) {
                  toolCall.status = "error";
                  toolCall.error = error instanceof Error ? error.message : String(error);
                  const errorMessage = createToolErrorMessage(
                    tc.toolCallId,
                    tc.toolName,
                    toolCall.error,
                  );
                  pushPrivateArray(currentMessages, errorMessage);
                  await persistMessage(errorMessage);
                  pushPrivateArray(toolCalls, toolCall);
                  return;
                }
                await persistToolExposureCheckpointBeforeContinuation({
                  checkpoint,
                  persist: persistToolExposureCheckpoint,
                  required: requireToolExposureCheckpointPersistence,
                });
                pushPrivateArray(toolCalls, toolCall);
                return;
              }

              // Provider-executed tools (web_search/web_fetch) return results without skill-state
              // transitions. Unlike locally-executed paths, load_skill and form_input are client-side
              // function tools that the runtime executes itself, so they never appear in
              // response.toolResults. This branch mirrors the streaming loop's providerExecuted===true
              // path, not the locally-executed ones. If provider-executed tools expand beyond web_*,
              // the transitions (skillState.applySuccessfulResult, markFormInputSubmitted) would apply.
              if (generatedToolResult && !hasToolReplacements) {
                if (generatedToolResult.providerExecuted === true) {
                  await traceProviderExecutedTool({
                    mode: "generate",
                    agentId: this.id,
                    toolName: tc.toolName,
                    toolCallId: tc.toolCallId,
                    context: {
                      toolCallId: tc.toolCallId,
                      ...toolContext,
                      agentId: this.id,
                    },
                    args: tc.input,
                    result: generatedToolResult.result,
                    isError: generatedToolResult.isError === true,
                  });
                }
                await persistGeneratedToolResult(generatedToolResult);
                toolCall.status = generatedToolResult.isError === true ? "error" : "completed";
                toolCall.result = generatedToolResult.result;
                toolCall.error = generatedToolResult.isError === true
                  ? stringifyToolError(generatedToolResult.result)
                  : undefined;
                if (toolCall.error !== undefined) {
                  setOtelActiveSpanErrorStatus(new NativeError(`Tool "${tc.toolName}" failed`));
                }
                if (
                  generatedToolResult.isError !== true &&
                  shouldHideProjectToolAfterAgentWriteSuccess(tc.toolName)
                ) {
                  agentWriteFinalResponseToolGuardEnabled = true;
                }
                setSpanAttributes(
                  toolSpan,
                  compactRuntimeTraceAttributes({
                    "tool.status": generatedToolResult.isError === true ? "failed" : "completed",
                    "tool.provider_executed": generatedToolResult.providerExecuted === true,
                    "tool.output.size_bytes": estimateSerializedSizeBytes(
                      generatedToolResult.result,
                    ),
                    ...(toolCall.error
                      ? {
                        error: true,
                        "error.type": "ProviderExecutedToolError",
                      }
                      : {}),
                  }),
                );
                pushPrivateArray(toolCalls, toolCall);
                return;
              }

              const policyCheck = enforceSkillPolicy(
                executionName,
                {
                  activeSkillId: skillState.activeSkillId,
                  hasSubmittedFormInput: skillState.hasSubmittedFormInput,
                  skillToolAvailability: skillState.activeSkillToolAvailability,
                  toolInput: executionArgs,
                  toolDefinition: executionAuthority?.toolDefinition,
                },
              );
              if (!policyCheck.allowed) {
                toolCall.status = "error";
                toolCall.error = policyCheck.error;
                setSpanAttributes(toolSpan, {
                  "tool.status": "blocked",
                  error: true,
                  "error.type": "ToolPolicyBlocked",
                });

                const errorMessage: Message = {
                  id: `tool_error_${tc.toolCallId}`,
                  role: "tool",
                  parts: [{
                    type: "tool-result",
                    toolCallId: tc.toolCallId,
                    toolName: tc.toolName,
                    result: { error: policyCheck.error },
                  }],
                  timestamp: Date.now(),
                };
                pushPrivateArray(currentMessages, errorMessage);
                await persistMessage(errorMessage);
                pushPrivateArray(toolCalls, toolCall);
                return;
              }

              try {
                toolCall.status = "executing";
                const startTime = Date.now();

                const cacheCtx = tryGetCacheKeyContext();
                const dispatchArgs = applySkillDelegationOverridesToToolInput(
                  executionName,
                  executionArgs,
                  hasToolReplacements ? undefined : skillState.activeSkillDelegationOverrides,
                  hasToolReplacements
                    ? undefined
                    : resolveConfiguredTool(runtimeToolsConfig, executionName, {
                      agentId: this.id,
                    }) ??
                      undefined,
                );
                const executionContext = applicationExecutionContext(
                  toolContext,
                  providerObservedSkillBodies,
                );
                executionContext.projectId = cacheCtx?.projectId ?? toolContext?.projectId;
                throwIfAborted(abortSignal);
                const result = await runWithToolCallOccurrenceDispatch(
                  { id: tc.toolCallId },
                  () =>
                    traceConfiguredToolExecution({
                      mode: "generate",
                      agentId: this.id,
                      toolName: executionName,
                      envelopeName: tc.toolName,
                      proxyDefinition: proxy?.definition,
                      toolCallId: tc.toolCallId,
                      args: dispatchArgs,
                      sensitiveInputs,
                      admittedTurn,
                      owner: currentMessages,
                      failures: this.#permanentToolFailuresFor(currentMessages),
                      prepareTerminalDispatch,
                      toolsConfig: runtimeToolsConfig,
                      toolApprovalRules: this.#toolApprovalRules,
                      forwardedRemoteToolDefinitions,
                      context: executionContext,
                      allowedRemoteToolNames,
                      remoteToolSources,
                      inlineMcpServersBlocked: isInlineMcpServersBlocked(this.config),
                      sourceIntegrationPolicy,
                      strictConfiguredToolsOnly: hasToolReplacements,
                      frameworkLocalTools,
                    }),
                );
                if (!proxy) toolCall.args = dispatchArgs;
                await this.notifyToolResult({
                  mode: "generate",
                  toolName: executionName,
                  toolCallId: tc.toolCallId,
                  input: dispatchArgs,
                  result,
                  context: executionContext,
                });

                const resultError = getToolResultError(result);
                if (resultError !== undefined) {
                  setOtelActiveSpanErrorStatus(new NativeError(`Tool "${tc.toolName}" failed`));
                }
                toolCall.status = resultError === undefined ? "completed" : "error";
                toolCall.result = result;
                toolCall.error = resultError;
                toolCall.executionTime = Date.now() - startTime;
                setSpanAttributes(
                  toolSpan,
                  compactRuntimeTraceAttributes({
                    "tool.status": resultError === undefined ? "completed" : "failed",
                    "tool.provider_executed": false,
                    "tool.output.size_bytes": estimateSerializedSizeBytes(result),
                    ...(resultError === undefined ? {} : {
                      error: true,
                      "error.type": "ToolResultError",
                    }),
                  }),
                );

                if (resultError === undefined) {
                  if (shouldHideProjectToolAfterAgentWriteSuccess(executionName)) {
                    agentWriteFinalResponseToolGuardEnabled = true;
                  }
                  // Track skill policy only from successful framework-owned load_skill results.
                  if (
                    isLoadSkillToolName(executionName) &&
                    hasTrustedPlatformPolicyToolDefinition(executionAuthority?.toolDefinition)
                  ) {
                    skillState.applySuccessfulResult(result);
                  }
                  const submittedFormInput = isSubmittedFormInputExecutionResult(
                    executionName,
                    result,
                    executionAuthority?.toolDefinition,
                  );
                  skillState.markFormInputSubmitted(submittedFormInput);
                  if (submittedFormInput) {
                    currentRuntimeContext = markSubmittedFormInputRuntimeContext(
                      currentRuntimeContext,
                    );
                  }
                }

                const toolResultMessage = createPolicyAwareToolResultMessage(
                  tc.toolCallId,
                  tc.toolName,
                  result,
                  executionAuthority?.toolDefinition,
                  false,
                  true,
                );
                pushPrivateArray(currentMessages, toolResultMessage);
                await persistMessage(toolResultMessage);
              } catch (error) {
                await this.recordTerminalToolResult(
                  error,
                  toolCall,
                  persistMessage,
                  currentMessages,
                  toolCalls,
                  totalUsage,
                );
                throwIfAborted(abortSignal);
                toolCall.status = "error";
                toolCall.error = (error instanceof Error ? error.message : String(error)) +
                  (proxy && error instanceof ProxyInputValidationError
                    ? " " + proxyInputGuidance(proxy.definition)
                    : "");
                setSpanAttributes(toolSpan, {
                  "tool.status": "failed",
                  error: true,
                  "error.type": telemetryErrorType(error),
                });

                const errorMessage = createToolErrorMessage(
                  tc.toolCallId,
                  tc.toolName,
                  toolCall.error,
                );
                pushPrivateArray(currentMessages, errorMessage);
                await persistMessage(errorMessage);
              }

              pushPrivateArray(toolCalls, toolCall);
            });
            throwIfAborted(abortSignal);
          }
        } catch (error) {
          if (generatedTurnAdmissionObserved) {
            await observeGeneratedProviderTurnFinishOnce(response);
          }
          throw error;
        }

        discoveryGuard.recordStep(
          step,
          response.toolCalls.length === 1 && toolCalls.length === firstToolIndex + 1
            ? discoveryExecutionCall(toolCalls[firstToolIndex])
            : undefined,
          searchMatch,
        );
        if (isFinalMaxStepsToolTurn) {
          maxStepsParsedOutput = await tryParseMaxStepsOutput(response.text, outputSchema);
          await observeGeneratedProviderTurnFinishOnce({
            ...response,
            ...(maxStepsParsedOutput.parsed
              ? { data: maxStepsParsedOutput.object, object: maxStepsParsedOutput.object }
              : {}),
          });
        }
      }

      throwIfAborted(abortSignal);
      this.status = "completed";
      addSpanEvent(loopSpan, "max_steps_reached", { maxSteps });
      setSpanAttributes(loopSpan, buildRuntimeUsageTraceAttributes(totalUsage));

      // The last message on this exit is a tool result, so the response text
      // and the structured-output candidate come from the final assistant turn.
      const finalText = getFinalAssistantText(currentMessages);
      const parsedOutput = maxStepsParsedOutput ??
        await tryParseMaxStepsOutput(finalText, outputSchema);
      return attachOutputSchemaParser({
        text: finalText,
        ...(parsedOutput.parsed ? { data: parsedOutput.object, object: parsedOutput.object } : {}),
        messages: currentMessages,
        toolCalls,
        status: this.status,
        usage: totalUsage,
        metadata: withAgentRunRuntimeContextMetadata(runRuntimeContext, {
          warning: `Max steps (${runMaxSteps}) reached`,
          ...(!parsedOutput.parsed && parsedOutput.outputSchemaError !== undefined
            ? { outputSchemaError: parsedOutput.outputSchemaError }
            : {}),
        }),
      }, withCachedMaxStepsOutputParse(outputSchema, parsedOutput, finalText));
    });
  }

  /**
   * Execute agent loop with streaming
   * Emits veryfront stream events (message-start/message-finish + step-start/step-end)
   * while consuming model-runtime `streamText()` parts internally.
   */
  async #executeAgentLoopStreaming( // NOSONAR: Existing loop shape; this patch only adds authority cleanup.
    systemPrompt: AgentSystem,
    messages: Message[],
    validateProviderRequest: TurnProviderRequestAdmission,
    persistMessage: (message: Message) => Promise<void>,
    prepareTerminalDispatch: () => Promise<void>,
    controller: ReadableStreamDefaultController,
    encoder: TextEncoder,
    callbacks: {
      onToolCall?: (toolCall: ToolCall) => void;
      onChunk?: (chunk: string) => void;
      onFinish?: (response: AgentResponse) => void;
      onUsage?: (usage: RuntimeUsageTraceInput) => void;
    } | undefined,
    textPartId: string | undefined,
    toolContextBase: Record<string, unknown> | undefined,
    runtimeContext: Record<string, unknown> | undefined,
    runRuntimeContext: AgentRunRuntimeContext,
    runtimeObservationsEnabled: boolean,
    supportsToolCalling: boolean,
    providerReplayCheckpointEmission: RuntimeProviderReplayCheckpointEmission,
    modelString?: string,
    resolvedModel?: ModelRuntime,
    headers?: HeadersInit,
    providerOptions?: Record<string, unknown>,
    reasoning?: RuntimeReasoningOption,
    maxOutputTokensOverride?: number,
    abortSignal?: AbortSignal,
    temperatureModelString?: string,
    outputSchema?: ResolvedAgentOutputSchema,
  ): Promise<AgentResponse> {
    const persistRecoveryBoundary = this.#persistRecoveryBoundary
      ? async (boundary: AgentRuntimeRecoveryBoundary) => {
        await this.#drainRecoveryStream?.(controller);
        await this.#persistRecoveryBoundary!(boundary);
      }
      : undefined;
    const { maxAgentSteps } = getPlatformCapabilities();
    const runMaxSteps = this.computeMaxSteps(maxAgentSteps);
    const effectiveModel = resolveRuntimeModel(modelString || this.config.model);
    const languageModel = resolvedModel ?? resolveModel(effectiveModel);

    const continuation = this.#recoveryContinuation ?? await this.#manualPause?.load();
    const checkpoint = continuation == null ? undefined : parseAgentPauseCheckpoint(continuation);
    if (checkpoint?.providerMetadata) {
      mapPrivateArray(checkpoint.messages, (message) => {
        const saved = filterPrivateArray(checkpoint.providerMetadata!, (entry) =>
          entry.messageId === message.id)[0];
        if (saved) {
          attachProviderMetadata(message, saved.metadata);
        }
      });
    }
    const toolCalls: ToolCall[] = checkpoint?.toolCalls ?? [];
    const currentMessages = mapPrivateArray(checkpoint?.messages ?? messages, (message) => message);
    const runtimeGeneratedMessageIds = createPrivateSet(
      checkpoint?.runtimeGeneratedMessageIds ?? [],
    );
    mapPrivateArray(currentMessages, (message) => {
      if (runtimeGeneratedMessageIds.has(message.id)) markRuntimeGeneratedUserMessage(message);
      return message;
    });
    // A tool that failed for good before the pause stays refused after it.
    this.#permanentToolFailuresFor(currentMessages).restore(checkpoint?.permanentToolFailures);
    // JSON checkpoints drop in-memory trust markers; restore only the runtime-recorded results.
    restoreTrustedSkillLoadResultsFromPauseCheckpoint(
      currentMessages,
      checkpoint?.trustedSkillLoadResultIds,
      checkpoint?.trustedSkillLoadResultRefs,
    );
    applyProviderReplayCheckpointsToMessages(
      currentMessages,
      getRuntimeProviderReplayCheckpoints(this.config),
      { activeProvider: resolveActiveProviderReplayProvider(languageModel) },
    );
    const totalUsage = checkpoint?.usage ??
      { promptTokens: 0, completionTokens: 0, totalTokens: 0 };

    if (!supportsToolCalling && this.config.tools) {
      warnUnsupportedToolCalling(this.id, effectiveModel);
    }

    // Request-scoped skill policy (not class-level mutable state)
    const skillState = AgentLoopSkillState.hydrate(currentMessages, runtimeContext);
    if (checkpoint) {
      skillState.activeSkillDelegationOverrides = checkpoint.activeSkillDelegationOverrides;
      skillState.markFormInputSubmitted(checkpoint.hasSubmittedFormInput === true);
    }
    let finalFinishReason: string | undefined = checkpoint?.finishReason;
    let latestAssistantText = checkpoint?.latestAssistantText ?? "";
    let completedWithinStepBudget = checkpoint?.completed ?? false;
    const initialToolExposureCheckpoint = checkpoint?.toolExposureCheckpoint ??
      getRuntimeToolExposureCheckpoint(this.config);
    let pauseToolExposureAuthorized: readonly ToolDefinition[] | undefined;
    const toolExposureState = createToolExposureState();
    const persistToolExposureCheckpoint = getRuntimeToolExposureCheckpointPersister(this.config);
    const requireToolExposureCheckpointPersistence =
      isRuntimeToolExposureCheckpointPersistenceRequired(this.config);
    const toolLoadingResolution = resolveRuntimeToolLoading(this.config);
    const runtimeStepConfig: RuntimeToolFilterConfig = {
      ...this.config,
      __vfToolLoadingMode: toolLoadingResolution.mode,
    };
    if (ObjectGetPrototypeOf(this.config) === null) ObjectSetPrototypeOf(runtimeStepConfig, null);
    const allowedRemoteToolNames = getRuntimeAllowedRemoteTools(this.config);
    const forwardedRemoteToolDefinitions = getRuntimeForwardedIntegrationToolDefs(this.config);
    if (!checkpoint) await reportBlockedInlineMcpServers(this.config);
    const remoteToolSources = getRuntimeRemoteToolSources(this.config, undefined, this.id);
    await using _remoteMcpCleanup = createRuntimeMcpSourceCleanup(remoteToolSources);
    const unavailableOptionalRemoteTools = getRuntimeUnavailableOptionalRemoteTools(
      this.config,
      remoteToolSources,
    );
    const sourceIntegrationPolicy = getRuntimeSourceIntegrationPolicy(this.config);
    const frameworkLocalTools = createRuntimeFrameworkLocalTools(this.config);
    const configuredProviderTools = getRuntimeProviderTools(this.config);
    const toolResultContext = createActiveToolResultContext({
      config: this.config,
      supportsToolCalling,
    });
    const providerTools = sourceIntegrationPolicy
      ? applySourceIntegrationPolicy(configuredProviderTools, sourceIntegrationPolicy)
      : configuredProviderTools;
    let currentSystemPrompt = systemPrompt;
    let currentRuntimeContext = runtimeContext;
    let agentWriteFinalResponseToolGuardEnabled =
      checkpoint?.agentWriteFinalResponseToolGuardEnabled ?? false;
    let recoveredEmptyResponse = checkpoint?.recoveredEmptyResponse ?? false;
    // One retry gives the model a chance to reconstruct a transport-truncated
    // batch without allowing a repeatedly broken provider stream to loop.
    let recoveredInterruptedLocalToolBatch = checkpoint?.recoveredInterruptedLocalToolBatch ??
      false;
    let interruptedLocalToolBatchRecoveryStep = checkpoint?.interruptedLocalToolBatchRecoveryStep;
    let interruptedLocalToolBatchRecoveryText = checkpoint?.interruptedLocalToolBatchRecoveryText;
    let resumeToolCallExecuted = checkpoint?.resumeToolCallExecuted ?? false;
    // A pause can precede startup preparation; checkpoint existence is not completion.
    let startupSkillLoaded = checkpoint?.startupSkillLoaded === true ||
      this.config.bootstrapSkill === undefined || skillState.hasSubmittedFormInput;
    // Whether the user turn's first model call is still to come. Startup skill
    // loading does not make it, so a pause after loading keeps it pending.
    let searchFirstPending = checkpoint === undefined
      ? startsUserTurn(currentMessages)
      : checkpoint.searchFirstPending === true;

    const buildRecoveryContinuation = (nextStep: number) => ({
      version: 1,
      nextStep,
      messages: currentMessages,
      toolCalls,
      usage: totalUsage,
      latestAssistantText,
      completed: completedWithinStepBudget,
      ...(finalFinishReason ? { finishReason: finalFinishReason } : {}),
      recoveredEmptyResponse,
      startupSkillLoaded,
      ...(searchFirstPending ? { searchFirstPending } : {}),
      recoveredInterruptedLocalToolBatch,
      hasSubmittedFormInput: skillState.hasSubmittedFormInput,
      activeSkillDelegationOverrides: skillState.activeSkillDelegationOverrides,
      // Omitted when empty so checkpoints without trusted loads keep the prior shape.
      ...(() => {
        const ids = getTrustedSkillLoadResultIds(currentMessages);
        if (hasAmbiguousTrustedSkillLoadResultIds(currentMessages)) {
          return { trustedSkillLoadResultRefs: getTrustedSkillLoadResultRefs(currentMessages) };
        }
        return ids.length > 0 ? { trustedSkillLoadResultIds: ids } : {};
      })(),
      resumeToolCallExecuted,
      agentWriteFinalResponseToolGuardEnabled,
      interruptedLocalToolBatchRecoveryStep,
      interruptedLocalToolBatchRecoveryText,
      providerMetadata: mapPrivateArray(
        filterPrivateArray(
          currentMessages,
          (message) => readAttachedProviderMetadata(message) !== undefined,
        ),
        (message) => ({
          messageId: message.id,
          metadata: readAttachedProviderMetadata(message)!,
        }),
      ),
      runtimeGeneratedMessageIds: mapPrivateArray(
        filterPrivateArray(currentMessages, isRuntimeGeneratedUserMessage),
        (message) => message.id,
      ),
      ...(() => {
        const permanentToolFailures = this.#permanentToolFailuresFor(currentMessages).export();
        return permanentToolFailures ? { permanentToolFailures } : {};
      })(),
      toolExposureCheckpoint: pauseToolExposureAuthorized
        ? createToolExposureCheckpoint(pauseToolExposureAuthorized, toolExposureState)
        : initialToolExposureCheckpoint,
    });
    const captureRecoveryContinuation = (nextStep: number): AgentPauseCheckpoint =>
      parseAgentPauseCheckpoint(buildRecoveryContinuation(nextStep));
    const pauseAtBoundary = async (nextStep: number) => {
      if (persistRecoveryBoundary) {
        const runtimeContinuation = captureRecoveryContinuation(nextStep);
        await persistRecoveryBoundary({
          ...createRecoveryBoundary(
            currentMessages,
            runtimeContinuation.toolExposureCheckpoint ?? { version: 2, loadedToolNames: [] },
          ),
          runtimeContinuation,
        });
      }
      if (!this.#manualPause) return;
      if (this.#manualPause.requested && !(await this.#manualPause.requested())) return;
      let saved: AgentPauseCheckpoint;
      try {
        saved = captureRecoveryContinuation(nextStep);
      } catch {
        // #2804: a continuation over the stored bound cannot pause here. Refuse the request with
        // its size so the run continues (and stays cancellable) instead of holding unconfirmed.
        let continuationBytes: number | undefined;
        try {
          continuationBytes = measureAgentPauseContinuationBytes(
            buildRecoveryContinuation(nextStep),
          );
        } catch {
          continuationBytes = undefined;
        }
        if (
          continuationBytes !== undefined &&
          continuationBytes > MAX_AGENT_PAUSE_CHECKPOINT_BYTES &&
          this.#manualPause.refuse &&
          (await this.#manualPause.refuse(continuationBytes))
        ) {
          logger.warn(
            "Agent pause was refused because its continuation is over the stored bound; continuing",
            { continuationBytes, maxBytes: MAX_AGENT_PAUSE_CHECKPOINT_BYTES },
          );
          return;
        }
        if (this.#manualPause.release && !(await this.#manualPause.release())) return;
        logger.warn(
          "Agent is held at a safe boundary because its pause continuation cannot be saved",
        );
        throw agentManualPauseBoundary();
      }
      let acknowledged = false;
      await validateProviderRequest(
        withAgentRunRuntimeContext(systemPrompt, runRuntimeContext),
        currentMessages,
        {
          beforeAcceptance: async () => {
            acknowledged = await this.#manualPause!.acknowledge(saved);
            return acknowledged;
          },
        },
      );
      if (acknowledged) throw agentManualPauseBoundary();
    };
    if (this.#manualPause) {
      await validateProviderRequest(
        withAgentRunRuntimeContext(systemPrompt, runRuntimeContext),
        currentMessages,
        { deferAcceptance: true },
      );
      if (checkpoint) {
        const persistedIds = createPrivateSet(mapPrivateArray(messages, (message) => message.id));
        for (let index = 0; index < currentMessages.length; index++) {
          const message = currentMessages[index]!;
          if (persistedIds.has(message.id)) continue;
          await persistMessage(message);
          persistedIds.add(message.id);
        }
      }
    }
    await pauseAtBoundary(checkpoint?.nextStep ?? 0);
    // The run's budget spans its executions: see `planRunStepBudget`.
    const startStep = checkpoint?.nextStep ?? 0;
    const {
      maxSteps,
      budgetUsed: runStepBudgetUsed,
      stepLimit,
    } = planRunStepBudget({
      runMaxSteps,
      runStepsUsed: this.#runStepsUsed,
      runStepsFinished: this.#runStepsFinished,
      startStep,
      completed: completedWithinStepBudget,
      hasContinuation: checkpoint !== undefined,
      owesResumeToolCall: !resumeToolCallExecuted && this.#resumeToolCall !== undefined,
    });
    if (runStepBudgetUsed) finalFinishReason = RUN_STEP_BUDGET_FINISH_REASON;
    const discoveryGuard = createRepeatedToolDiscoveryGuard();
    for (
      let step = startStep;
      !completedWithinStepBudget && step < stepLimit;
      step++
    ) {
      throwIfAborted(abortSignal);
      const currentStepToolResults = createPrivateMap<string, ToolResultPart>();
      const stepRuntimeContext = skillState.hasSubmittedFormInput
        ? markSubmittedFormInputRuntimeContext(currentRuntimeContext)
        : currentRuntimeContext;

      const preparedStep = await prepareTracedAgentRuntimeStep({
        agentId: this.id,
        activeSkillId: skillState.activeSkillId,
        activeSkillToolAvailability: skillState.activeSkillToolAvailability,
        allowedRemoteToolNames,
        config: runtimeStepConfig,
        effectiveModel,
        ...resolveStepToolSchemaOptions(this.config, languageModel, effectiveModel),
        reservedToolSlots: getToolResultReaderReservedSlots(toolResultContext),
        excludedToolNames: agentWriteFinalResponseToolGuardEnabled &&
            toolLoadingResolution.mode === "eager"
          ? AGENT_WRITE_FINAL_RESPONSE_EXCLUDED_TOOL_NAMES
          : undefined,
        forwardedRemoteToolDefinitions,
        getAvailableTools,
        unavailableOptionalRemoteToolNames: unavailableOptionalRemoteTools.names,
        unavailableOptionalRemoteToolPrefixes: unavailableOptionalRemoteTools.prefixes,
        supportsToolCalling,
        includeStartupAuthorizedTools: !startupSkillLoaded,
        messages: currentMessages,
        mode: "stream",
        modelRuntime: languageModel,
        providerOptionKey: resolveModelProviderOptionKey(effectiveModel, languageModel),
        authorizedProviderToolNames: providerTools,
        providerToolNames: supportsToolCalling && !agentWriteFinalResponseToolGuardEnabled
          ? providerTools
          : [],
        remoteToolSources,
        sourceIntegrationPolicy,
        resolveRuntimeState: this.resolveRuntimeState.bind(this),
        runtimeContext: stepRuntimeContext,
        step,
        systemPrompt: currentSystemPrompt,
        toolContextBase,
        frameworkLocalTools,
        toolExposureState,
        toolExposureCheckpoint: step === (checkpoint?.nextStep ?? 0)
          ? initialToolExposureCheckpoint
          : undefined,
      });
      pauseToolExposureAuthorized = preparedStep.toolExposurePlan.authorized;
      currentSystemPrompt = preparedStep.systemPrompt;
      currentRuntimeContext = preparedStep.runtimeContext;
      const toolContext = preparedStep.toolContext;
      let effectiveToolExposurePlan = agentWriteFinalResponseToolGuardEnabled
        ? applyAgentWriteFinalResponseGuard(preparedStep.toolExposurePlan, {
          reloadable: toolLoadingResolution.mode !== "eager",
        })
        : preparedStep.toolExposurePlan;
      const sensitiveInputs = createSensitiveToolInputs(
        (name) => stepSensitiveArguments(name, preparedStep.toolExposurePlan, this.config.tools),
        (name) =>
          somePrivateArray(preparedStep.toolExposurePlan.authorized, (tool) => tool.name === name)
            ? namedSensitiveArguments(name, preparedStep.toolExposurePlan, this.config.tools)
            : undefined,
      );
      if (!startupSkillLoaded) {
        await executeStartupSkill({
          agentId: this.id,
          skillId: this.config.bootstrapSkill!,
          authorized: preparedStep.startupAuthorizedTools,
          messages: currentMessages,
          persistMessage,
          skillState,
          toolCalls,
          onToolCall: callbacks?.onToolCall,
          ...(persistRecoveryBoundary
            ? {
              recoveryStart: async (call: ToolCall) => {
                const occurrenceId = introduceToolCallOccurrence(call);
                if (!occurrenceId) {
                  throw new Error("Managed startup skill lacks original occurrence scope");
                }
                sendSSE(controller, encoder, {
                  type: "tool-input-start",
                  toolCallId: call.id,
                  toolName: call.name,
                  privateToolCallOccurrenceId: occurrenceId,
                });
                sendSSE(controller, encoder, {
                  type: "tool-input-available",
                  toolCallId: call.id,
                  toolName: call.name,
                  input: call.args,
                });
                await persistRecoveryBoundary!(
                  createRecoveryBoundary(
                    currentMessages,
                    createToolExposureCheckpoint(
                      effectiveToolExposurePlan.authorized,
                      toolExposureState,
                    ),
                  ),
                );
              },
              recoveryResult: async (call: ToolCall) => {
                sendSSE(
                  controller,
                  encoder,
                  call.error === undefined
                    ? { type: "tool-output-available", toolCallId: call.id, output: call.result }
                    : { type: "tool-output-error", toolCallId: call.id, errorText: call.error },
                );
                if (call.status === "completed") startupSkillLoaded = true;
                const runtimeContinuation = captureRecoveryContinuation(step);
                await persistRecoveryBoundary!({
                  ...createRecoveryBoundary(
                    currentMessages,
                    createToolExposureCheckpoint(
                      effectiveToolExposurePlan.authorized,
                      toolExposureState,
                    ),
                  ),
                  runtimeContinuation,
                });
              },
            }
            : {}),
          resolveLoader: (name) =>
            resolveConfiguredTool(this.config.tools, name, { agentId: this.id }),
          execute: async (toolName, toolCallId, args, admittedTurn) => {
            const context = applicationExecutionContext(toolContext);
            const result = await traceConfiguredToolExecution({
              mode: "stream",
              agentId: this.id,
              toolName,
              toolCallId,
              args,
              admittedTurn,
              owner: currentMessages,
              failures: this.#permanentToolFailuresFor(currentMessages),
              prepareTerminalDispatch,
              toolsConfig: this.config.tools,
              toolApprovalRules: this.#toolApprovalRules,
              forwardedRemoteToolDefinitions,
              context,
              allowedRemoteToolNames,
              remoteToolSources,
              inlineMcpServersBlocked: isInlineMcpServersBlocked(this.config),
              sourceIntegrationPolicy,
              frameworkLocalTools,
            });
            await this.notifyToolResult({
              mode: "stream",
              toolName,
              toolCallId,
              input: args,
              result,
              context,
            });
            return result;
          },
        });
        startupSkillLoaded = true;
        // A pause requested while the loader ran must hold before the first
        // provider call; the checkpoint records the completed startup load.
        await pauseAtBoundary(step);
        // Refresh the active skill policy without consuming a model step.
        step--;
        continue;
      }
      const runtimeObservationStepId = runtimeObservationsEnabled ? crypto.randomUUID() : undefined;
      const runtimeObservationMessageSpanId = runtimeObservationStepId !== undefined
        ? crypto.randomUUID()
        : undefined;
      sendSSE(controller, encoder, {
        type: "step-start",
        ...(runtimeObservationStepId
          ? {
            privateRuntimeObservation: {
              version: 1,
              kind: "step_started",
              stepId: runtimeObservationStepId,
            },
          }
          : {}),
      });
      assertToolResultReaderNameAvailable({
        plan: effectiveToolExposurePlan,
        context: toolResultContext,
      });

      if (!resumeToolCallExecuted && this.#resumeToolCall) {
        const exactResumeToolCall = this.#resumeToolCall;
        // Everything recorded or streamed below has the mask; only the tool gets the exact call.
        const resumeToolCall = {
          ...exactResumeToolCall,
          input: sensitiveInputs.maskCall(
            exactResumeToolCall.id,
            exactResumeToolCall.name,
            exactResumeToolCall.input,
          ),
        };
        resumeToolCallExecuted = true;
        const inputText = privateJsonStringify(resumeToolCall.input);
        const streamedCall: StreamingToolCall = {
          id: resumeToolCall.id,
          name: resumeToolCall.name,
          arguments: inputText,
          inputDeltas: [inputText],
          inputAvailable: true,
        };
        announceStreamedToolCallInput(
          controller,
          encoder,
          streamedCall,
          (name) => isDynamicTool(name, this.config.tools),
          (name) => getToolDisplay(name, this.config.tools),
        );
        sendSSE(controller, encoder, {
          type: "tool-input-available",
          toolCallId: resumeToolCall.id,
          toolName: resumeToolCall.name,
          input: resumeToolCall.input,
          ...(isDynamicTool(resumeToolCall.name, this.config.tools) ? { dynamic: true } : {}),
        });

        const assistantToolCallMessage: Message = {
          id: generateMessageId(),
          role: "assistant",
          parts: [{
            type: `tool-${resumeToolCall.name}`,
            toolCallId: resumeToolCall.id,
            toolName: resumeToolCall.name,
            args: resumeToolCall.input,
          }],
        };
        let admittedTurn = snapshotAdmittedToolTurn(
          assistantToolCallMessage,
          currentMessages.length,
        );
        for (let index = currentMessages.length - 1; index >= 0; index--) {
          const message = currentMessages[index]!;
          if (message.role !== "assistant") continue;
          const candidate = snapshotAdmittedToolTurn(message, index);
          if (
            somePrivateArray(
              candidate.calls,
              (call) =>
                call.toolCallId === resumeToolCall.id && call.toolName === resumeToolCall.name &&
                (providerValuesEqual(call.input, resumeToolCall.input, new IntrinsicWeakMap()) ||
                  // A turn recorded before its tool marked the argument holds the exact call.
                  providerValuesEqual(
                    call.input,
                    exactResumeToolCall.input,
                    new IntrinsicWeakMap(),
                  )),
            )
          ) admittedTurn = candidate;
          // A newer assistant envelope is a turn boundary, never inferred replay provenance.
          break;
        }
        if (admittedTurn.start === currentMessages.length) {
          pushPrivateArray(currentMessages, assistantToolCallMessage);
          await persistMessage(assistantToolCallMessage);
        } else {
          // The restored turn is not persisted again, so a host delegation scope
          // has not seen it. Admit only the resumed call, not the turn's other calls.
          await observeAdmittedAgentToolCalls(assistantToolCallMessage);
        }

        if (persistRecoveryBoundary) {
          await persistRecoveryBoundary(createRecoveryBoundary(
            currentMessages,
            createToolExposureCheckpoint(effectiveToolExposurePlan.authorized, toolExposureState),
          ));
          throwIfAborted(abortSignal);
        }

        const toolCall: ToolCall = {
          id: resumeToolCall.id,
          name: resumeToolCall.name,
          args: resumeToolCall.input,
          status: "executing",
        };
        const executionContext = applicationExecutionContext(
          toolContext,
          // Partial results from the parked assistant turn were not yet provider-observed.
          getProviderObservedSkillBodies(
            slicePrivateArray(currentMessages, 0, admittedTurn.start),
          ),
        );
        let resumeAdmissionRejection: { error: unknown } | undefined;
        try {
          // The trusted parked call was already exposed in the prior segment.
          // Recheck current authorization without requiring its lost step visibility.
          const proxy = resolveProxyTarget(
            resumeToolCall.name,
            toolCall.args,
            effectiveToolExposurePlan,
            sensitiveInputs,
            resumeToolCall.id,
          );
          const executionName = proxy?.name ?? resumeToolCall.name;
          const executionArgs = proxy
            ? sensitiveInputs.maskCall(resumeToolCall.id, proxy.name, proxy.input)
            : toolCall.args;
          const resumeExecutionAuthority =
            effectiveToolExposurePlan.proxy && resumeToolCall.name === TOOL_CALL_TOOL_NAME
              ? proxy && { kind: "visible" as const, toolDefinition: proxy.definition }
              : resolveToolExecutionAuthority({
                toolName: resumeToolCall.name,
                plan: {
                  ...effectiveToolExposurePlan,
                  visible: effectiveToolExposurePlan.authorized,
                },
              });
          if (resumeExecutionAuthority === undefined) {
            throw new Error(toolNotVisibleError(resumeToolCall.name));
          }
          const policyCheck = enforceSkillPolicy(executionName, {
            activeSkillId: skillState.activeSkillId,
            hasSubmittedFormInput: skillState.hasSubmittedFormInput,
            skillToolAvailability: skillState.activeSkillToolAvailability,
            toolInput: executionArgs,
            toolDefinition: resumeExecutionAuthority.toolDefinition,
          });
          if (!policyCheck.allowed) throw new Error(policyCheck.error);

          const dispatchArgs = applySkillDelegationOverridesToToolInput(
            executionName,
            executionArgs,
            skillState.activeSkillDelegationOverrides,
            resolveConfiguredTool(this.config.tools, executionName, { agentId: this.id }) ??
              undefined,
          );
          if (!proxy) toolCall.args = dispatchArgs;
          // Resuming a trusted parked tool is a real dispatch even before the
          // next provider request. Validate before its effect, then retain that
          // accepted history if later provider preparation fails.
          try {
            await validateProviderRequest(
              withAgentRunRuntimeContext(currentSystemPrompt, runRuntimeContext),
              currentMessages,
            );
          } catch (error) {
            resumeAdmissionRejection = { error };
            throw error;
          }
          callbacks?.onToolCall?.(toolCall);
          const startTime = Date.now();
          // An explicit resume: an approval already decided for this call is adopted, not asked again.
          const result = await runWithResumedToolCallDispatch(
            streamedCall,
            () =>
              traceConfiguredToolExecution({
                mode: "stream",
                agentId: this.id,
                toolName: executionName,
                envelopeName: resumeToolCall.name,
                proxyDefinition: proxy?.definition,
                toolCallId: resumeToolCall.id,
                args: dispatchArgs,
                sensitiveInputs,
                admittedTurn,
                owner: currentMessages,
                failures: this.#permanentToolFailuresFor(currentMessages),
                prepareTerminalDispatch,
                toolsConfig: this.config.tools,
                toolApprovalRules: this.#toolApprovalRules,
                forwardedRemoteToolDefinitions,
                context: executionContext,
                allowedRemoteToolNames,
                remoteToolSources,
                inlineMcpServersBlocked: isInlineMcpServersBlocked(this.config),
                sourceIntegrationPolicy,
                frameworkLocalTools,
              }),
          );
          throwIfAborted(abortSignal);
          await this.notifyToolResult({
            mode: "stream",
            toolName: executionName,
            toolCallId: resumeToolCall.id,
            input: dispatchArgs,
            result,
            context: executionContext,
          });
          const resultError = getToolResultError(result);
          toolCall.status = resultError === undefined ? "completed" : "error";
          toolCall.result = result;
          toolCall.error = resultError;
          toolCall.executionTime = Date.now() - startTime;
          pushPrivateArray(toolCalls, toolCall);
          if (resultError === undefined) {
            sendSSE(controller, encoder, {
              type: "tool-output-available",
              toolCallId: resumeToolCall.id,
              output: result,
              ...(isDynamicTool(resumeToolCall.name, this.config.tools) ? { dynamic: true } : {}),
            });
          } else {
            sendSSE(controller, encoder, {
              type: "tool-output-error",
              toolCallId: resumeToolCall.id,
              errorText: resultError,
              ...(isDynamicTool(resumeToolCall.name, this.config.tools) ? { dynamic: true } : {}),
            });
          }
          const toolResultMessage = createPolicyAwareToolResultMessage(
            resumeToolCall.id,
            resumeToolCall.name,
            result,
            resumeExecutionAuthority.toolDefinition,
            false,
            true,
          );
          pushPrivateArray(currentMessages, toolResultMessage);
          await persistMessage(toolResultMessage);
        } catch (error) {
          // A turn admission rejection belongs to the request, not the tool:
          // surface it as the request error instead of a tool-output-error.
          if (resumeAdmissionRejection?.error === error) throw error;
          await this.recordTerminalToolResult(
            error,
            toolCall,
            persistMessage,
            currentMessages,
            toolCalls,
            totalUsage,
            { controller, encoder },
          );
          throwIfAborted(abortSignal);
          await this.recordToolError(
            persistMessage,
            toolCall,
            error instanceof Error ? error.message : String(error),
            { controller, encoder },
            currentMessages,
            toolCalls,
          );
        }
        if (persistRecoveryBoundary) await pauseAtBoundary(step);
      }

      if (runStepBudgetUsed) {
        // The owed call ran; the run has no step left for another model call.
        throwIfAborted(abortSignal);
        sendSSE(controller, encoder, stepEndFrame(runtimeObservationStepId));
        break;
      }

      // Include the parked result delivered to this request, but exclude new same-step results.
      const providerObservedSkillBodies = getProviderObservedSkillBodies(currentMessages);
      const baseSystemPrompt = currentSystemPrompt;
      const assembleRequest = (
        messages: Message[],
        plan: ToolExposurePlan = effectiveToolExposurePlan,
      ) =>
        assembleRuntimeStepRequest({
          messages,
          plan,
          toolResultContext,
          supportsToolCalling,
          agentWriteFinalResponseToolGuardEnabled,
          providerTools,
          model: effectiveModel,
          languageModel,
          toolSchemaOptions: resolveStepToolSchemaOptions(
            this.config,
            languageModel,
            effectiveModel,
          ),
          broadCatalog: this.config.tools === true,
          baseSystemPrompt,
          integrationToolDiscovery: preparedStep.integrationToolDiscovery,
          runRuntimeContext,
          bootstrapToolNames: preparedStep.configuredBootstrapToolNames,
        });
      const requestedOutputTokens = this.resolveMaxOutputTokens(
        effectiveModel,
        maxOutputTokensOverride,
        readServedModelLimit(languageModel, effectiveModel)?.output,
      );
      // An invalid thinking budget is left for the provider path to reject.
      const additionalOutputTokens = resolveAdditiveReasoningOutputTokens(languageModel, {
        reasoning,
        providerOptions,
      }) ?? 0;
      const fittedRequest = await fitRuntimeStepRequestToServedBudget({
        sourceMessages: currentMessages,
        modelMessages: toolResultContext
          ? createModelToolResultContextMessages(currentMessages, toolResultContext)
          : currentMessages,
        plan: effectiveToolExposurePlan,
        assembleRequest,
        toolResultContext,
        supportsToolCalling,
        deferredToolLoading: toolLoadingResolution.mode !== "eager",
        languageModel,
        model: effectiveModel,
        reasoning,
        providerOptions,
        responseFormat: outputSchema?.responseFormat,
        requestedOutputTokens,
        explicitOutputTokens: isMaxOutputTokensOverride(maxOutputTokensOverride),
        additionalOutputTokens,
        toolExposureState,
        persistToolExposureCheckpoint,
        requireToolExposureCheckpointPersistence,
        turnAdmission: validateProviderRequest,
      });
      const modelMessages = fittedRequest.modelMessages;
      effectiveToolExposurePlan = fittedRequest.plan;
      if (persistRecoveryBoundary) {
        await persistRecoveryBoundary(createRecoveryBoundary(
          currentMessages,
          createToolExposureCheckpoint(effectiveToolExposurePlan.authorized, toolExposureState),
        ));
        throwIfAborted(abortSignal);
      }
      const request = assembleRequest(modelMessages);
      currentSystemPrompt = request.systemPrompt;
      const { tools, runtimeTools, providerSystemPrompt } = request;
      let { providerMessages } = request;
      setOtelActiveSpanAttributes({
        "tool.loading.mode": resolveRuntimeToolLoading(runtimeStepConfig).mode,
        "tool.loading.provenance": toolLoadingResolution.provenance,
        "tool.catalog.authorized_count": preparedStep.toolExposurePlan.authorized.length,
        "tool.catalog.visible_count": tools.length,
        "tool.catalog.deferred_count": effectiveToolExposurePlan.deferred.length,
        "tool.loading.path": "framework-fallback",
      });
      const runtimeToolNames = Object.keys(runtimeTools ?? {}).sort(compareStrings);
      const acceptedRuntimeToolNames = collectAcceptedRuntimeToolNames(
        runtimeTools,
        effectiveToolExposurePlan,
      );

      const temperature = this.resolveTemperature(
        temperatureModelString ?? effectiveModel,
        providerOptions,
      );
      const genAiProviderName = resolveRuntimeGenAiProviderName(effectiveModel);
      // Reject an over-budget request before the turn is accepted, so a
      // rejected input is rolled back instead of committed to memory.
      let { maxOutputTokens } = enforceProviderRequestBudget(fittedRequest.budgetFor(request));
      await validateProviderRequest(
        providerSystemPrompt,
        modelMessages,
        { beforeAcceptance: fittedRequest.commitToolExposure },
      );
      const streamLifecycleMode = this.#streamLifecycleMode ??
        resolveStreamLifecycleModeFromEnv();
      const streamModel = withRuntimeProviderStreamErrorProvenance(languageModel);
      const firstCallOfUserTurn = searchFirstPending;
      searchFirstPending = false;
      // Outside the source's renames, so the marks are found by the name the call runs under.
      const streamSource = sensitiveInputs.maskStream(createRuntimeStreamSource(
        (streamSignal) =>
          streamTextForObservedAgentRuntime({
            model: streamModel,
            system: providerSystemPrompt,
            messages: providerMessages,
            tools: runtimeTools,
            experimental_repairToolCall: repairToolCall,
            maxOutputTokens,
            ...(temperature === undefined ? {} : { temperature }),
            ...resolveStepToolChoice(preparedStep.requiredToolName, runtimeTools, {
              firstCallOfUserTurn,
              hasNextStep: step + 1 < maxSteps,
              finalAnswerStep: discoveryGuard.shouldAnswer(step) || isFinalAnswerStep({
                runMaxSteps,
                step,
                maxSteps,
                lastStepOfRun: this.#finalAnswerStep,
              }),
            }),
            ...(this.config.parallelToolCalls === undefined
              ? {}
              : { parallelToolCalls: this.config.parallelToolCalls }),
            ...(headers ? { headers } : {}),
            ...(providerOptions ? { providerOptions } : {}),
            ...(reasoning ? { reasoning } : {}),
            ...(outputSchema ? { responseFormat: outputSchema.responseFormat } : {}),
            abortSignal: streamSignal,
          }),
        runtimeToolNames,
        mapPrivateArray(effectiveToolExposurePlan.authorized, (tool) => tool.name),
      ));

      let state = createStreamState();
      // Hold a possible replay only while it remains a prefix of the text the
      // client already received. Once it diverges, resume live delivery.
      const deferInterruptedRecoveryOutput = step === interruptedLocalToolBatchRecoveryStep &&
        interruptedLocalToolBatchRecoveryText !== undefined;
      const deferredRecoveryOutput: DeferredRecoveryOutput[] | undefined =
        deferInterruptedRecoveryOutput ? [] : undefined;
      const previousRecoveryText = interruptedLocalToolBatchRecoveryText ?? "";
      let deferredRecoverySseText = "";
      let deferredRecoveryCallbackText = "";
      let releasedDeferredRecoveryOutput = false;
      let releasedRecoveryReplacementTextPartId: string | undefined;
      let suppressedRecoveryReplayTextLength = 0;
      const stepTextPartId = textPartId === undefined || step === 0
        ? textPartId
        : `${textPartId}:step:${step}`;
      const replacementRecoveryTextPartId = stepTextPartId === undefined
        ? `recovery:step:${step}`
        : `${stepTextPartId}:recovery`;
      const remainingRecoveryReplayText = () =>
        privateTextSlice(previousRecoveryText, suppressedRecoveryReplayTextLength);
      const flushDeferredRecoveryOutput = (
        interruptedRecoveryPrefixLength: number,
        repeatsInterruptedRecoveryText: boolean,
        useReplacementTextPartId: boolean,
      ): void => {
        if (deferredRecoveryOutput === undefined) return;

        let remainingSsePrefixLength = interruptedRecoveryPrefixLength;
        let remainingCallbackPrefixLength = interruptedRecoveryPrefixLength;
        for (let outputIndex = 0; outputIndex < deferredRecoveryOutput.length; outputIndex++) {
          if (!ObjectHasOwn(deferredRecoveryOutput, outputIndex)) continue;
          const output = deferredRecoveryOutput[outputIndex]!;
          if (
            repeatsInterruptedRecoveryText &&
            (output.kind === "callback" || output.isTextEvent)
          ) {
            continue;
          }
          if (output.kind === "callback") {
            const stripped = stripLeadingText(output.chunk, remainingCallbackPrefixLength);
            remainingCallbackPrefixLength = stripped.remainingPrefixLength;
            if (stripped.text.length > 0) {
              callbacks?.onChunk?.(stripped.text);
            }
          } else {
            const textChunk = useReplacementTextPartId && output.isTextEvent
              ? rewriteRecoveryTextSseChunkId(
                output.chunk,
                replacementRecoveryTextPartId,
                encoder,
              )
              : output.chunk;
            const stripped = output.isTextEvent
              ? stripTextDeltaPrefixFromSseChunk(
                textChunk,
                remainingSsePrefixLength,
                encoder,
              )
              : { chunk: textChunk, remainingPrefixLength: remainingSsePrefixLength };
            remainingSsePrefixLength = stripped.remainingPrefixLength;
            if (stripped.chunk !== undefined) {
              enqueuePrivateStream(controller, stripped.chunk);
            }
          }
        }
        deferredRecoveryOutput.length = 0;
      };
      const releaseDeferredRecoveryOutputAfterDivergence = (): void => {
        if (deferredRecoveryOutput === undefined || releasedDeferredRecoveryOutput) return;

        const expectedReplayText = remainingRecoveryReplayText();
        const sseDiverged = !privateTextStartsWith(expectedReplayText, deferredRecoverySseText);
        const callbackDiverged = callbacks?.onChunk === undefined ||
          !privateTextStartsWith(expectedReplayText, deferredRecoveryCallbackText);
        if (!sseDiverged || !callbackDiverged) return;

        const observedRecoveryText = callbacks?.onChunk === undefined
          ? deferredRecoverySseText
          : deferredRecoveryCallbackText;
        const extendsPreviousRecoveryText = privateTextStartsWith(
          observedRecoveryText,
          expectedReplayText,
        );
        flushDeferredRecoveryOutput(
          extendsPreviousRecoveryText ? expectedReplayText.length : 0,
          false,
          !extendsPreviousRecoveryText && suppressedRecoveryReplayTextLength === 0,
        );
        if (extendsPreviousRecoveryText && suppressedRecoveryReplayTextLength > 0) {
          suppressedRecoveryReplayTextLength += expectedReplayText.length;
        }
        if (!extendsPreviousRecoveryText && suppressedRecoveryReplayTextLength === 0) {
          releasedRecoveryReplacementTextPartId = replacementRecoveryTextPartId;
        }
        releasedDeferredRecoveryOutput = true;
      };
      const releaseDeferredRecoveryOutputAfterExactReplay = (
        isTextEvent: boolean,
      ): void => {
        if (
          isTextEvent || deferredRecoveryOutput === undefined || releasedDeferredRecoveryOutput ||
          deferredRecoverySseText !== remainingRecoveryReplayText() ||
          (callbacks?.onChunk !== undefined &&
            deferredRecoveryCallbackText !== remainingRecoveryReplayText())
        ) {
          return;
        }

        flushDeferredRecoveryOutput(remainingRecoveryReplayText().length, false, false);
        releasedDeferredRecoveryOutput = true;
      };
      const releaseDeferredRecoveryNonTextOutput = (
        isTextEvent: boolean,
      ): void => {
        if (
          isTextEvent || deferredRecoveryOutput === undefined || releasedDeferredRecoveryOutput
        ) {
          return;
        }

        const retainedOutput = filterPrivateArray(
          deferredRecoveryOutput,
          (output) => output.kind === "callback" || output.isTextEvent,
        );
        for (let outputIndex = 0; outputIndex < deferredRecoveryOutput.length; outputIndex++) {
          if (!ObjectHasOwn(deferredRecoveryOutput, outputIndex)) continue;
          const output = deferredRecoveryOutput[outputIndex]!;
          if (output.kind === "sse" && !output.isTextEvent) {
            enqueuePrivateStream(controller, output.chunk);
          }
        }
        deferredRecoveryOutput.length = 0;
        appendPrivateArray(deferredRecoveryOutput, retainedOutput);
      };
      const reconcileDeferredRecoveryTextSegment = (
        isTextEndEvent: boolean,
      ): void => {
        if (
          !isTextEndEvent || deferredRecoveryOutput === undefined ||
          releasedDeferredRecoveryOutput ||
          !privateTextStartsWith(remainingRecoveryReplayText(), deferredRecoverySseText) ||
          (callbacks?.onChunk !== undefined &&
            !privateTextStartsWith(remainingRecoveryReplayText(), deferredRecoveryCallbackText))
        ) {
          return;
        }

        // A tool or reasoning event closes the current text segment. If that
        // segment only replayed a prefix the client already received, discard
        // it now and treat later text as a distinct segment. Otherwise retained
        // prefix events could be released after the boundary when later text
        // diverges, duplicating and reordering the replay.
        suppressedRecoveryReplayTextLength += deferredRecoverySseText.length;
        deferredRecoveryOutput.length = 0;
        deferredRecoverySseText = "";
        deferredRecoveryCallbackText = "";
      };
      const providerStreamAttemptOutput = createProviderStreamAttemptOutput();
      let providerStreamRetryAttempts = 0;
      const enqueueStepChunk = (attemptChunk: Uint8Array): void => {
        const chunk = rewriteReplayReasoningSseChunkId(
          attemptChunk,
          providerStreamRetryAttempts,
          encoder,
        );
        noteProviderStreamAttemptChunk(providerStreamAttemptOutput, chunk);
        enqueuePrivateStream(controller, chunk);
      };
      const stepController = deferredRecoveryOutput === undefined
        ? {
          enqueue: enqueueStepChunk,
        } as ReadableStreamDefaultController
        : {
          enqueue(attemptChunk: Uint8Array) {
            const chunk = rewriteReplayReasoningSseChunkId(
              attemptChunk,
              providerStreamRetryAttempts,
              encoder,
            );
            noteProviderStreamAttemptChunk(providerStreamAttemptOutput, chunk);
            if (releasedDeferredRecoveryOutput) {
              enqueuePrivateStream(
                controller,
                releasedRecoveryReplacementTextPartId !== undefined
                  ? rewriteRecoveryTextSseChunkId(
                    chunk,
                    releasedRecoveryReplacementTextPartId,
                    encoder,
                  )
                  : chunk,
              );
              return;
            }
            deferredRecoverySseText += textDeltaFromSseChunk(chunk) ?? "";
            const isTextEvent = isTextSseChunk(chunk);
            pushPrivateArray(deferredRecoveryOutput, {
              kind: "sse",
              chunk,
              isTextEvent,
            });
            releaseDeferredRecoveryOutputAfterDivergence();
            releaseDeferredRecoveryOutputAfterExactReplay(isTextEvent);
            releaseDeferredRecoveryNonTextOutput(isTextEvent);
            reconcileDeferredRecoveryTextSegment(isTextEndSseChunk(chunk));
          },
        } as ReadableStreamDefaultController;
      bindRuntimeStreamForwardingController(stepController, controller);
      let sawProviderStreamUsage = false;
      while (true) {
        try {
          await processStream(streamSource, state, stepController, encoder, stepTextPartId, {
            filterPII: isStreamMasked(),
            structuredOutput: outputSchema !== undefined,
            onChunk: deferredRecoveryOutput === undefined ? callbacks?.onChunk : (chunk) => {
              if (releasedDeferredRecoveryOutput) {
                callbacks?.onChunk?.(chunk);
                return;
              }
              deferredRecoveryCallbackText += chunk;
              if (callbacks?.onChunk !== undefined) {
                pushPrivateArray(deferredRecoveryOutput, { kind: "callback", chunk });
              }
              releaseDeferredRecoveryOutputAfterDivergence();
            },
            ...(runtimeObservationStepId !== undefined &&
                runtimeObservationMessageSpanId !== undefined
              ? {
                runtimeObservationStepId,
                runtimeObservationMessageSpanId,
              }
              : {}),
            onUsage: (usage) => {
              sawProviderStreamUsage = true;
              accumulateUsage(totalUsage, usage);
              // Snapshot, not the live object: a later step must not mutate a total
              // a caller has already recorded on a span.
              callbacks?.onUsage?.({ ...totalUsage });
            },
            streamRequiresFinish: languageModel.runtimeCapabilities?.streamRequiresFinish === true,
            requireProviderFinish:
              languageModel.runtimeCapabilities?.toolCallStreamRequiresFinish === true,
            providerExecutedToolNames: getProviderExecutedToolNames(runtimeTools),
            // From this step's own definitions, so a config-only or replaced
            // tool is described by the labels it actually runs with.
            toolDisplays: collectToolDisplays(tools),
            availableToolNames: acceptedRuntimeToolNames,
            dynamicToolNames: runtimeToolNames.filter((name) =>
              isDynamicTool(name, this.config.tools)
            ),
            streamLifecycleMode,
            ...(this.#modelStreamTimeouts
              ? { streamLifecyclePolicy: { ...this.#modelStreamTimeouts } }
              : {}),
            traceSpanName: `chat ${effectiveModel}`,
            traceAttributes: {
              ...(genAiProviderName ? { "gen_ai.provider.name": genAiProviderName } : {}),
              "gen_ai.request.model": effectiveModel,
              "gen_ai.response.model": effectiveModel,
              "gen_ai.request.max_tokens": maxOutputTokens,
              "gen_ai.output.type": "text",
              ...(temperature === undefined ? {} : { "gen_ai.request.temperature": temperature }),
            },
          }, abortSignal);
          break;
        } catch (error) {
          const refusal =
            error instanceof StreamLifecycleFailure && error.lifecycleError.source === "provider"
              ? readStreamFailureDiagnosticCause(error)
              : undefined;
          const replaceUploads = recordOversizedAttachmentsOnRefusal(
            refusal?.found ? refusal.cause : error,
            modelMessages,
          );
          if (
            !canReplayProviderStream({
              state,
              attempts: providerStreamRetryAttempts,
              abortSignal,
              hasUsageProgress: sawProviderStreamUsage,
              attemptOutput: providerStreamAttemptOutput,
            })
          ) throw error;

          if (replaceUploads) {
            // Reopen the stream once with a smaller, separately validated request.
            const references = projectOversizedAttachments(modelMessages);
            const retry = assembleRequest(references);
            providerMessages = retry.providerMessages;
            maxOutputTokens =
              enforceProviderRequestBudget(fittedRequest.budgetFor(retry)).maxOutputTokens;
            await validateProviderRequest(providerSystemPrompt, references);
          } else if (!hasRetryableProviderCause(error)) {
            throw error;
          }

          const silentMs = performanceMonotonicClock.nowMs() -
            providerStreamAttemptOutput.lastProgressAtMs;
          closeProviderStreamAttemptReasoning(providerStreamAttemptOutput, stepController, encoder);
          const retryDelayMs = replaceUploads ? 0 : resolveRuntimeProviderStreamRetryDelayMs(
            readProviderStreamRetryAfterMs(error),
            this.#streamIdleTimeoutMs === undefined
              ? undefined
              : this.#streamIdleTimeoutMs - silentMs,
          );
          if (retryDelayMs > 0) await sleep(retryDelayMs, abortSignal);
          providerStreamRetryAttempts += 1;
          state = createStreamState();
        }
      }
      throwIfAborted(abortSignal);
      const interruptedRecoveryPrefixLength = deferredRecoveryOutput === undefined
        ? 0
        : privateTextStartsWith(state.accumulatedText, previousRecoveryText)
        ? previousRecoveryText.length
        : privateTextStartsWith(previousRecoveryText, state.accumulatedText)
        ? state.accumulatedText.length
        : 0;
      const recoveryPresentationPrefixLength = suppressedRecoveryReplayTextLength > 0
        ? suppressedRecoveryReplayTextLength
        : interruptedRecoveryPrefixLength;
      const recoveryPresentationText = privateTextSlice(
        state.accumulatedText,
        recoveryPresentationPrefixLength,
      );
      const repeatsInterruptedRecoveryText = interruptedRecoveryPrefixLength > 0 &&
        recoveryPresentationText.length === 0;
      if (deferredRecoveryOutput !== undefined && !releasedDeferredRecoveryOutput) {
        flushDeferredRecoveryOutput(
          interruptedRecoveryPrefixLength,
          repeatsInterruptedRecoveryText,
          previousRecoveryText.length > 0 && interruptedRecoveryPrefixLength === 0 &&
            !repeatsInterruptedRecoveryText && state.accumulatedText.length > 0,
        );
      }
      finalFinishReason = state.finishReason ?? finalFinishReason;

      const firstToolIndex = toolCalls.length;
      let searchMatch: string | undefined;
      const streamedToolCalls: StreamingToolCall[] = [];
      for (const toolCall of state.toolCalls.values()) {
        pushPrivateArray(streamedToolCalls, toolCall);
      }
      const finalToolResults = collectFinalStreamToolResults(state);
      // Recovery replays the whole step, so it also re-emits this step's
      // reasoning — duplicating it in the live stream and in history, with a
      // signature that no longer matches the replayed content. Reasoning that
      // was persisted is reasoning the client already saw, so fail closed.
      // This is a stopgap: reasoning is default-on across the hosted catalog,
      // which makes recovery inert on most hosted paths. See #3736 for the
      // reconciliation protocol that would let it run again.
      const persistedReasoningParts = filterPrivateArray(
        state.reasoningParts,
        isPersistedReasoningPart,
      );
      const hasExposedReasoning = persistedReasoningParts.length > 0;
      const canRecoverInterruptedLocalToolBatch = !recoveredInterruptedLocalToolBatch &&
        step + 1 < maxSteps &&
        !hasExposedReasoning;
      const shouldContinue = shouldContinueAfterStreamStep(state, {
        recoverInterruptedToolCalls: canRecoverInterruptedLocalToolBatch,
      });
      const stoppedEmptyAfterCompletedTool = state.finishReason === "stop" &&
        !hasSubstantiveAssistantText(state.accumulatedText) &&
        state.toolCalls.size === 0 &&
        finalToolResults.size === 0 &&
        (state.suppressedToolCalls?.length ?? 0) === 0 &&
        somePrivateArray(toolCalls, (toolCall) => toolCall.status === "completed");
      const shouldRecoverInterruptedLocalToolBatch = canRecoverInterruptedLocalToolBatch &&
        shouldContinue &&
        somePrivateArray(streamedToolCalls, isInterruptedClientToolCall);
      const exhaustedStepBudgetDuringInterruptedLocalToolRecovery =
        !recoveredInterruptedLocalToolBatch &&
        step + 1 >= maxSteps &&
        !hasExposedReasoning &&
        somePrivateArray(streamedToolCalls, isInterruptedClientToolCall) &&
        shouldContinueAfterStreamStep(state, { recoverInterruptedToolCalls: true });
      // Exactly `shouldRecoverInterruptedLocalToolBatch` with the reasoning
      // gate lifted: the batch this step would have replayed had it not
      // already exposed reasoning. Re-asking is what separates "recovery was
      // declined" from "this step merely carried reasoning";
      // `shouldContinueAfterStreamStep` only reads state, so asking twice has
      // no side effects, and the cheap conditions short-circuit ahead of it.
      const declinedRecoveryForExposedReasoning = hasExposedReasoning &&
        !recoveredInterruptedLocalToolBatch &&
        step + 1 < maxSteps &&
        somePrivateArray(streamedToolCalls, isInterruptedClientToolCall) &&
        shouldContinueAfterStreamStep(state, { recoverInterruptedToolCalls: true });
      if (declinedRecoveryForExposedReasoning) {
        logger.warn("Declined interrupted local tool batch recovery after exposed reasoning", {
          step,
          toolName: filterPrivateArray(streamedToolCalls, isInterruptedClientToolCall)[0]?.name,
          reasoningPartCount: persistedReasoningParts.length,
        });
      }
      const assistantMessage = buildStreamedAssistantMessage({
        ...state,
        accumulatedText: recoveryPresentationText,
      }, {
        id: `msg_${Date.now()}_${step}`,
        timestamp: Date.now(),
      }, {
        preserveRecoverablePlaceholderToolCalls: shouldRecoverInterruptedLocalToolBatch ||
          !shouldContinue,
      });
      attachProviderMetadata(
        assistantMessage,
        await reconcileSuppressedProviderMetadata(
          languageModel,
          state.providerMetadata,
          state.suppressedToolCalls,
          state.toolCalls.size > 0,
          abortSignal,
        ),
      );

      for (const tc of state.toolCalls.values()) {
        const materialized = materializeStreamedToolCall(tc);

        if (materialized.kind === "incomplete" && isRecoverablePlaceholderToolCall(tc)) {
          // Provisional empty-object placeholder that never finalized. The
          // model never committed arguments. Preserve it when recovery or
          // terminalization records a matching tool result; otherwise the
          // assistant message builder can omit it beside final text. Surface no
          // input warning or error for the provisional fragment.
          continue;
        }

        if (materialized.kind === "incomplete") {
          // Stream terminated before the provider emitted the finalizing
          // `tool-call` event for this block. The model never committed this
          // tool use. Surface the failure via SSE so the live client can
          // react, and leave the partial fragment under `inputText` in the
          // persisted part above so the history is replayable and transparent.
          logger.warn("Streamed tool call terminated before tool-call event", {
            toolCallId: tc.id,
            toolName: tc.name,
            partialArgumentsLength: materialized.partialArgumentsLength,
            partialArgumentsPreview: materialized.partialArgumentsPreview,
          });
          if (tc.inputAnnounced === true) {
            const dynamicIncomplete = isDynamicTool(tc.name, this.config.tools);
            sendSSE(controller, encoder, {
              type: "tool-input-error",
              toolCallId: tc.id,
              errorText: `Stream terminated before tool-call event fired for "${tc.name}". ` +
                `Received ${materialized.partialArgumentsLength} chars of partial tool-input deltas.`,
              ...(dynamicIncomplete ? { dynamic: true } : {}),
            });
          }
        } else if (materialized.kind === "parse-error") {
          logger.warn("Failed to parse streamed tool arguments", {
            toolCallId: tc.id,
            error: materialized.parseError,
          });
        }
      }

      const stepAssistantText = getTextFromParts(assistantMessage.parts);
      if (
        step === interruptedLocalToolBatchRecoveryStep &&
        suppressedRecoveryReplayTextLength > 0
      ) {
        latestAssistantText = `${previousRecoveryText}${recoveryPresentationText}`;
      } else if (
        step === interruptedLocalToolBatchRecoveryStep && interruptedRecoveryPrefixLength > 0
      ) {
        latestAssistantText = privateTextStartsWith(previousRecoveryText, state.accumulatedText)
          ? previousRecoveryText
          : state.accumulatedText;
      } else if (
        hasSubstantiveAssistantText(stepAssistantText) ||
        step !== interruptedLocalToolBatchRecoveryStep
      ) {
        latestAssistantText = stepAssistantText;
      }
      const streamedInvokeAgentBatch = providerReplayCheckpointEmission.complete
        ? collectStreamedParallelInvokeAgentToolCalls(
          streamedToolCalls,
          finalToolResults,
          providerReplayCheckpointEmission.invokeAgentToolNames,
          shouldContinue,
          effectiveToolExposurePlan,
          {
            activeSkillDelegationOverrides: skillState.activeSkillDelegationOverrides,
            toolsConfig: this.config.tools,
            agentId: this.id,
            hasToolReplacements: false,
          },
        )
        : undefined;
      const streamedSkillDelegationOrder = streamedInvokeAgentBatch
        ? streamedSameTurnSkillDelegationOrder(
          streamedToolCalls,
          finalToolResults,
          providerReplayCheckpointEmission.invokeAgentToolNames,
        )
        : undefined;
      let streamedBatchCompletionDeferred = streamedSkillDelegationOrder === "prefix";
      const admittedTurn = snapshotAdmittedToolTurn(assistantMessage, currentMessages.length);
      pushPrivateArray(currentMessages, assistantMessage);
      await persistMessage(assistantMessage);
      await persistProviderReplayCheckpointAfterTurn({
        emission: providerReplayCheckpointEmission,
        providerMetadata: readAttachedProviderMetadata(assistantMessage),
        invokeAgentToolCalls: streamedSkillDelegationOrder === "interleaved"
          ? undefined
          : streamedInvokeAgentBatch,
        deferCompletion: streamedBatchCompletionDeferred,
      });
      if (persistRecoveryBoundary) {
        // Recovery snapshots require an authenticated admission for every local
        // call in this turn, including calls interrupted before input finalized.
        // Announce them before waiting for persistence so both retry and terminal
        // paths can acknowledge the matching error without an admission cycle.
        for (const toolCall of streamedToolCalls) {
          if (
            toolCall.providerExecuted !== true && isStreamedToolCallIncomplete(toolCall) &&
            !finalToolResults.has(toolCall.id)
          ) {
            announceStreamedToolCallInput(
              controller,
              encoder,
              toolCall,
              (name) => isDynamicTool(name, this.config.tools),
              (name) => getToolDisplay(name, this.config.tools),
            );
          }
        }
        await persistRecoveryBoundary(
          createRecoveryBoundary(
            currentMessages,
            createToolExposureCheckpoint(effectiveToolExposurePlan.authorized, toolExposureState),
          ),
        );
      }

      if (stoppedEmptyAfterCompletedTool) {
        sendSSE(controller, encoder, {
          type: "step-end",
          ...(runtimeObservationStepId
            ? {
              privateRuntimeObservation: {
                version: 1,
                kind: "step_ended",
                stepId: runtimeObservationStepId,
              },
            }
            : {}),
        });
        if (recoveredEmptyResponse || step + 1 >= maxSteps) {
          throw new RuntimeEmptyResponseError();
        }
        recoveredEmptyResponse = true;
        pushPrivateArray(
          currentMessages,
          markRuntimeGeneratedUserMessage({
            id: `runtime_empty_response_${Date.now()}_${step}`,
            role: "user",
            parts: [{
              type: "text",
              text: EMPTY_RESPONSE_RECOVERY_PROMPT,
            }],
            timestamp: Date.now(),
          }),
        );
        await pauseAtBoundary(step + 1);
        this.status = "thinking";
        continue;
      }

      const persistToolResult = async (toolResult: StreamingToolResult): Promise<void> => {
        if (currentStepToolResults.has(toolResult.toolCallId)) {
          return;
        }

        const executionAuthority = resolveToolExecutionAuthority({
          toolName: toolResult.toolName,
          plan: effectiveToolExposurePlan,
        });
        const toolResultMessage = createPolicyAwareToolResultMessage(
          toolResult.toolCallId,
          toolResult.toolName,
          toolResult.error === undefined
            ? toolResult.output
            : { error: stringifyToolError(toolResult.error) },
          executionAuthority?.toolDefinition,
          toolResult.providerExecuted === true,
        );
        pushPrivateArray(currentMessages, toolResultMessage);
        await persistMessage(toolResultMessage);
        currentStepToolResults.set(
          toolResult.toolCallId,
          toolResultMessage.parts[0] as ToolResultPart,
        );
      };

      const recordIncompleteLocalToolError = async (
        toolCall: StreamingToolCall,
        options: { includeInResponse?: boolean; announceInput?: boolean } = {},
      ): Promise<boolean> => {
        if (
          toolCall.providerExecuted === true ||
          !isStreamedToolCallIncomplete(toolCall) ||
          finalToolResults.has(toolCall.id)
        ) {
          return false;
        }
        if (options.announceInput === true) {
          // An interrupted call never reached `tool-input-end`, so its
          // `tool-input-start` is still buffered and `inputAnnounced` is false
          // — which would suppress the `tool-output-error` below. Every
          // terminal path passes `announceInput`, because on all of them the
          // run stops here and the client would otherwise be left with
          // whatever preceded the truncation and then nothing at all. Which
          // path declined recovery — exposed reasoning, a spent step budget, a
          // second interruption, an exposed sibling — is invisible to the
          // user, so it must not decide whether the failure renders (#3737).
          //
          // The name is safe to publish here. `tool-call` is what can supersede
          // a name, and it also sets `inputAvailable`, which fails the guard
          // above — so reaching this line means no such event arrived and the
          // buffered name is the only one this call will ever have. It is the
          // same name recorded below and in the persisted assistant message,
          // so the card matches a reload. Announcing is idempotent, so a call
          // surfaced upstream is not reported twice.
          announceStreamedToolCallInput(
            controller,
            encoder,
            toolCall,
            (name) => isDynamicTool(name, this.config.tools),
            (name) => getToolDisplay(name, this.config.tools),
          );
        }
        const incompleteToolCall: ToolCall = {
          id: toolCall.id,
          name: toolCall.name,
          args: {},
          ...(toolCall.arguments.length > 0 ? { inputText: toolCall.arguments } : {}),
          status: "pending",
        };
        await this.recordToolError(
          persistMessage,
          incompleteToolCall,
          `Stream terminated before tool-call event fired for "${toolCall.name}". ` +
            `Received ${toolCall.arguments.length} chars of partial tool-input deltas.`,
          { controller, encoder },
          currentMessages,
          toolCalls,
          {
            emitSse: toolCall.inputAnnounced === true,
            includeInResponse: options.includeInResponse,
          },
        );
        return true;
      };

      if (!shouldContinue) {
        for (const toolResult of finalToolResults.values()) {
          await persistToolResult(toolResult);
        }
        for (let toolCallIndex = 0; toolCallIndex < streamedToolCalls.length; toolCallIndex++) {
          // A rejected batch must close committed local calls too, without running
          // side effects or inventing a result for a provider-owned sibling.
          if (!ObjectHasOwn(streamedToolCalls, toolCallIndex)) continue;
          const toolCall = streamedToolCalls[toolCallIndex]!;
          if (
            toolCall.providerExecuted !== true && toolCall.inputAvailable === true &&
            !finalToolResults.has(toolCall.id) && !currentStepToolResults.has(toolCall.id)
          ) {
            const capturedInput = captureStreamedToolCallInput(toolCall);
            await this.recordToolError(
              persistMessage,
              {
                id: toolCall.id,
                name: toolCall.name,
                args: capturedInput.args,
                ...(capturedInput.inputText ? { inputText: capturedInput.inputText } : {}),
                status: "pending",
              },
              "Tool execution skipped because the model turn ended before local execution could continue.",
              { controller, encoder },
              currentMessages,
              toolCalls,
            );
            continue;
          }
          // Terminal. Every incomplete local call recorded here is also
          // terminalized into history, so announce unconditionally and let the
          // wire carry the same failure. `recordIncompleteLocalToolError`
          // guards on `providerExecuted`, completeness and a final result, so
          // only genuinely truncated local calls are announced, and
          // `announceStreamedToolCallInput` is idempotent for any already
          // surfaced upstream.
          await recordIncompleteLocalToolError(toolCall, { announceInput: true });
        }
        sendSSE(controller, encoder, {
          type: "step-end",
          ...(runtimeObservationStepId
            ? {
              privateRuntimeObservation: {
                version: 1,
                kind: "step_ended",
                stepId: runtimeObservationStepId,
              },
            }
            : {}),
        });
        completedWithinStepBudget = !exhaustedStepBudgetDuringInterruptedLocalToolRecovery;
        if (completedWithinStepBudget && persistRecoveryBoundary) {
          const runtimeContinuation = captureRecoveryContinuation(step + 1);
          await persistRecoveryBoundary({
            ...createRecoveryBoundary(
              currentMessages,
              createToolExposureCheckpoint(effectiveToolExposurePlan.authorized, toolExposureState),
            ),
            runtimeContinuation,
          });
        }
        if (!completedWithinStepBudget) await pauseAtBoundary(step + 1);
        break;
      }

      this.status = "tool_execution";
      if (shouldRecoverInterruptedLocalToolBatch) {
        // Treat parallel local calls as one batch. Executing the finalized
        // prefix here could apply only part of the model's intended mutation.
        recoveredInterruptedLocalToolBatch = true;
        interruptedLocalToolBatchRecoveryStep = step + 1;
        interruptedLocalToolBatchRecoveryText = hasSubstantiveAssistantText(stepAssistantText)
          ? stepAssistantText
          : undefined;
      }

      for (let toolCallIndex = 0; toolCallIndex < streamedToolCalls.length; toolCallIndex++) {
        if (!ObjectHasOwn(streamedToolCalls, toolCallIndex)) continue;
        const tc = streamedToolCalls[toolCallIndex]!;
        throwIfAborted(abortSignal);
        if (shouldRecoverInterruptedLocalToolBatch && tc.providerExecuted !== true) {
          if (await recordIncompleteLocalToolError(tc, { includeInResponse: false })) {
            continue;
          }
          const capturedInput = captureStreamedToolCallInput(tc);
          const interruptedBatchToolCall: ToolCall = {
            id: tc.id,
            name: tc.name,
            args: capturedInput.args,
            ...(capturedInput.inputText ? { inputText: capturedInput.inputText } : {}),
            status: "pending",
          };
          await this.recordToolError(
            persistMessage,
            interruptedBatchToolCall,
            "Tool execution skipped because another tool call in the same model step " +
              "was interrupted before its input completed.",
            { controller, encoder },
            currentMessages,
            toolCalls,
          );
          continue;
        }
        if (isRecoverablePlaceholderToolCall(tc)) {
          // Provisional empty-object placeholder that never finalized. If the
          // bounded recovery path was unavailable, do not execute or surface
          // it as a committed call.
          continue;
        }
        if (await recordIncompleteLocalToolError(tc)) {
          // Stream ended before the provider finalized this tool call. We
          // cannot execute it, so record a distinct stream-termination error
          // (not a tool-argument parse error) so the parent step and any
          // upstream orchestrator (e.g. the child-fork watchdog) see a
          // completed step with a clearly-labelled failure and can recover.
          continue;
        }
        const capturedInput = captureStreamedToolCallInput(tc);
        const toolCall: ToolCall = {
          id: tc.id,
          name: tc.name,
          args: capturedInput.args,
          ...(capturedInput.inputText ? { inputText: capturedInput.inputText } : {}),
          status: "pending",
        };
        const matchingResult = finalToolResults.get(tc.id);
        const persistedResult = currentStepToolResults.get(tc.id);
        const proxy = resolveProxyTarget(
          tc.name,
          toolCall.args,
          effectiveToolExposurePlan,
          sensitiveInputs,
          tc.id,
        );
        const executionName = proxy?.name ?? tc.name;
        const executionArgs = proxy
          ? sensitiveInputs.maskCall(tc.id, proxy.name, proxy.input)
          : toolCall.args;
        const executionAuthority =
          effectiveToolExposurePlan.proxy && tc.name === TOOL_CALL_TOOL_NAME
            ? proxy && { kind: "visible" as const, toolDefinition: proxy.definition }
            : resolveToolExecutionAuthority({
              toolName: executionName,
              plan: effectiveToolExposurePlan,
            });

        if (
          streamedBatchCompletionDeferred && tc.providerExecuted !== true && !matchingResult &&
          !persistedResult &&
          IntrinsicReflectApply(
            IntrinsicSetHas,
            providerReplayCheckpointEmission.invokeAgentToolNames,
            [tc.name as ProviderReplayInvokeAgentToolName],
          )
        ) {
          await completeDeferredProviderReplayCheckpointTurn(
            providerReplayCheckpointEmission,
            collectStreamedParallelInvokeAgentToolCalls(
              streamedToolCalls,
              finalToolResults,
              providerReplayCheckpointEmission.invokeAgentToolNames,
              shouldContinue,
              effectiveToolExposurePlan,
              {
                activeSkillDelegationOverrides: skillState.activeSkillDelegationOverrides,
                toolsConfig: this.config.tools,
                agentId: this.id,
                hasToolReplacements: false,
              },
            ),
          );
          streamedBatchCompletionDeferred = false;
        }

        if (matchingResult) {
          await persistToolResult(matchingResult);
          const trustedPlatformPolicyResult = (() => {
            const part = currentStepToolResults.get(tc.id);
            return part !== undefined && hasTrustedPlatformPolicyToolResultPart(part);
          })();
          toolCall.status = matchingResult.error === undefined ? "completed" : "error";
          toolCall.result = matchingResult.output;
          toolCall.error = matchingResult.error === undefined
            ? undefined
            : stringifyToolError(matchingResult.error);
          pushPrivateArray(toolCalls, toolCall);

          if (matchingResult.error === undefined) {
            if (shouldHideProjectToolAfterAgentWriteSuccess(tc.name)) {
              agentWriteFinalResponseToolGuardEnabled = true;
            }
            if (
              isLoadSkillToolName(tc.name) &&
              hasTrustedPlatformPolicyToolDefinition(executionAuthority?.toolDefinition) &&
              trustedPlatformPolicyResult
            ) {
              skillState.applySuccessfulResult(matchingResult.output);
            }
            const submittedFormInput = trustedPlatformPolicyResult &&
              isSubmittedFormInputExecutionResult(
                tc.name,
                matchingResult.output,
                executionAuthority?.toolDefinition,
              );
            skillState.markFormInputSubmitted(submittedFormInput);
            if (submittedFormInput) {
              currentRuntimeContext = markSubmittedFormInputRuntimeContext(currentRuntimeContext);
            }
          }
          continue;
        }

        if (persistedResult) {
          const trustedPlatformPolicyResult = hasTrustedPlatformPolicyToolResultPart(
            persistedResult,
          );
          const persistedError = getToolResultError(persistedResult.result);
          toolCall.status = persistedError === undefined ? "completed" : "error";
          toolCall.result = persistedResult.result;
          toolCall.error = persistedError;
          pushPrivateArray(toolCalls, toolCall);
          if (persistedError === undefined) {
            if (shouldHideProjectToolAfterAgentWriteSuccess(tc.name)) {
              agentWriteFinalResponseToolGuardEnabled = true;
            }
            if (
              isLoadSkillToolName(tc.name) &&
              hasTrustedPlatformPolicyToolDefinition(executionAuthority?.toolDefinition) &&
              trustedPlatformPolicyResult
            ) {
              skillState.applySuccessfulResult(persistedResult.result);
            }
            const submittedFormInput = trustedPlatformPolicyResult &&
              isSubmittedFormInputExecutionResult(
                tc.name,
                persistedResult.result,
                executionAuthority?.toolDefinition,
              );
            skillState.markFormInputSubmitted(submittedFormInput);
            if (submittedFormInput) {
              currentRuntimeContext = markSubmittedFormInputRuntimeContext(currentRuntimeContext);
            }
          }
          continue;
        }

        if (tc.providerExecuted === true) {
          await traceProviderExecutedTool({
            mode: "stream",
            agentId: this.id,
            toolName: tc.name,
            toolCallId: tc.id,
            context: {
              toolCallId: tc.id,
              ...toolContext,
              agentId: this.id,
            },
            args: toolCall.args,
          });
          toolCall.status = "completed";
          pushPrivateArray(toolCalls, toolCall);
          continue;
        }

        if (capturedInput.parseError) {
          logger.warn("Invalid streamed tool arguments", {
            toolCallId: tc.id,
            error: capturedInput.parseError,
          });

          const dynamic = isDynamicTool(tc.name, this.config.tools);
          sendSSE(controller, encoder, {
            type: "tool-input-error",
            toolCallId: tc.id,
            errorText: `Invalid tool arguments: ${capturedInput.parseError}`,
            ...(dynamic ? { dynamic: true } : {}),
          });

          await this.recordToolError(
            persistMessage,
            toolCall,
            `Invalid tool arguments: ${capturedInput.parseError}`,
            { controller, encoder },
            currentMessages,
            toolCalls,
          );
          continue;
        }

        if (isFrameworkToolSearch(tc.name, effectiveToolExposurePlan)) {
          let checkpoint: ToolExposureCheckpoint;
          try {
            callbacks?.onToolCall?.(toolCall);
            const search = executeFrameworkToolSearch({
              args: toolCall.args,
              plan: effectiveToolExposurePlan,
              state: toolExposureState,
            });
            searchMatch = rediscoveredTool(search.result);
            if (didReloadProjectAgentWriteTool(search.result)) {
              agentWriteFinalResponseToolGuardEnabled = false;
            }
            toolCall.status = "completed";
            toolCall.result = search.result;
            pushPrivateArray(toolCalls, toolCall);
            setOtelActiveSpanAttributes({
              "tool.search.result_count": search.result.resultCount,
              "tool.search.loaded_count": search.result.loadedCount,
              "tool.search.miss": search.result.miss,
            });
            sendSSE(controller, encoder, {
              type: "tool-output-available",
              toolCallId: toolCall.id,
              output: search.result,
            });
            const toolResultMessage = createToolResultMessage(tc.id, tc.name, search.result);
            pushPrivateArray(currentMessages, toolResultMessage);
            await persistMessage(toolResultMessage);
            checkpoint = search.checkpoint;
            currentStepToolResults.set(tc.id, toolResultMessage.parts[0] as ToolResultPart);
          } catch (error) {
            await this.recordToolError(
              persistMessage,
              toolCall,
              error instanceof Error ? error.message : String(error),
              { controller, encoder },
              currentMessages,
              toolCalls,
            );
            continue;
          }
          await persistToolExposureCheckpointBeforeContinuation({
            checkpoint,
            persist: persistToolExposureCheckpoint,
            required: requireToolExposureCheckpointPersistence,
          });
          continue;
        }

        if (
          shouldHandleToolResultRead({
            toolName: tc.name,
            plan: effectiveToolExposurePlan,
            context: toolResultContext,
          })
        ) {
          try {
            callbacks?.onToolCall?.(toolCall);
            if (toolResultContext === undefined) {
              throw new ReferenceError("Tool result context is not available");
            }
            const result = readToolResultContext(toolResultContext, toolCall.args);
            toolCall.status = "completed";
            toolCall.result = result;
            pushPrivateArray(toolCalls, toolCall);
            sendSSE(controller, encoder, {
              type: "tool-output-available",
              toolCallId: toolCall.id,
              output: result,
            });
            const toolResultMessage = createPolicyAwareToolResultMessage(
              tc.id,
              tc.name,
              result,
              executionAuthority?.toolDefinition,
            );
            pushPrivateArray(currentMessages, toolResultMessage);
            await persistMessage(toolResultMessage);
            currentStepToolResults.set(tc.id, toolResultMessage.parts[0] as ToolResultPart);
          } catch (error) {
            await this.recordToolError(
              persistMessage,
              toolCall,
              error instanceof Error ? error.message : String(error),
              { controller, encoder },
              currentMessages,
              toolCalls,
            );
          }
          continue;
        }
        if (
          shouldBlockToolResultReadName({
            toolName: tc.name,
            context: toolResultContext,
          })
        ) {
          await this.recordToolError(
            persistMessage,
            toolCall,
            toolResultReaderUnavailableError(),
            { controller, encoder },
            currentMessages,
            toolCalls,
          );
          continue;
        }
        if (executionAuthority === undefined) {
          await this.recordToolError(
            persistMessage,
            toolCall,
            proxyInputRecoveryError(
              tc.name,
              toolCall.args,
              effectiveToolExposurePlan,
              sensitiveInputs,
              tc.id,
            ) ?? unavailableToolCallError(tc.name, toolCall.args, effectiveToolExposurePlan),
            { controller, encoder },
            currentMessages,
            toolCalls,
          );
          continue;
        }
        const policyCheck = enforceSkillPolicy(
          executionName,
          {
            activeSkillId: skillState.activeSkillId,
            hasSubmittedFormInput: skillState.hasSubmittedFormInput,
            skillToolAvailability: skillState.activeSkillToolAvailability,
            toolInput: executionArgs,
            toolDefinition: executionAuthority.toolDefinition,
          },
        );
        if (!policyCheck.allowed) {
          await this.recordToolError(
            persistMessage,
            toolCall,
            policyCheck.error,
            { controller, encoder },
            currentMessages,
            toolCalls,
          );
          continue;
        }

        try {
          toolCall.status = "executing";
          const startTime = Date.now();
          const dispatchArgs = applySkillDelegationOverridesToToolInput(
            executionName,
            executionArgs,
            skillState.activeSkillDelegationOverrides,
            resolveConfiguredTool(this.config.tools, executionName, { agentId: this.id }) ??
              undefined,
          );

          if (!proxy) toolCall.args = dispatchArgs;
          callbacks?.onToolCall?.(toolCall);

          const executionContext = applicationExecutionContext(
            toolContext,
            providerObservedSkillBodies,
          );
          const result = await runWithToolCallOccurrenceDispatch(
            tc,
            () =>
              traceConfiguredToolExecution({
                mode: "stream",
                agentId: this.id,
                toolName: executionName,
                envelopeName: tc.name,
                proxyDefinition: proxy?.definition,
                toolCallId: tc.id,
                args: dispatchArgs,
                sensitiveInputs,
                admittedTurn,
                owner: currentMessages,
                failures: this.#permanentToolFailuresFor(currentMessages),
                prepareTerminalDispatch,
                toolsConfig: this.config.tools,
                toolApprovalRules: this.#toolApprovalRules,
                forwardedRemoteToolDefinitions,
                context: executionContext,
                allowedRemoteToolNames,
                remoteToolSources,
                inlineMcpServersBlocked: isInlineMcpServersBlocked(this.config),
                sourceIntegrationPolicy,
                frameworkLocalTools,
              }),
          );
          throwIfAborted(abortSignal);
          await this.notifyToolResult({
            mode: "stream",
            toolName: executionName,
            toolCallId: tc.id,
            input: dispatchArgs,
            result,
            context: executionContext,
          });

          const resultError = getToolResultError(result);
          toolCall.status = resultError === undefined ? "completed" : "error";
          toolCall.result = result;
          toolCall.error = resultError;
          toolCall.executionTime = Date.now() - startTime;
          pushPrivateArray(toolCalls, toolCall);

          if (resultError === undefined) {
            // Track skill policy from successful load_skill results
            if (
              isLoadSkillToolName(executionName) &&
              hasTrustedPlatformPolicyToolDefinition(executionAuthority.toolDefinition)
            ) {
              skillState.applySuccessfulResult(result);
            }
            const submittedFormInput = isSubmittedFormInputExecutionResult(
              executionName,
              result,
              executionAuthority.toolDefinition,
            );
            skillState.markFormInputSubmitted(submittedFormInput);
            if (submittedFormInput) {
              currentRuntimeContext = markSubmittedFormInputRuntimeContext(currentRuntimeContext);
            }
            if (shouldHideProjectToolAfterAgentWriteSuccess(executionName)) {
              agentWriteFinalResponseToolGuardEnabled = true;
            }
          }

          const dynamic = isDynamicTool(tc.name, this.config.tools);
          if (resultError === undefined) {
            sendSSE(controller, encoder, {
              type: "tool-output-available",
              toolCallId: toolCall.id,
              output: result,
              ...(dynamic ? { dynamic: true } : {}),
            });
          } else {
            sendSSE(controller, encoder, {
              type: "tool-output-error",
              toolCallId: toolCall.id,
              errorText: resultError,
              ...(dynamic ? { dynamic: true } : {}),
            });
          }

          const toolResultMessage = createPolicyAwareToolResultMessage(
            tc.id,
            tc.name,
            result,
            executionAuthority.toolDefinition,
            false,
            true,
          );
          if (!currentStepToolResults.has(tc.id)) {
            pushPrivateArray(currentMessages, toolResultMessage);
            await persistMessage(toolResultMessage);
            currentStepToolResults.set(tc.id, toolResultMessage.parts[0] as ToolResultPart);
          }
        } catch (error) {
          await this.recordToolError(
            persistMessage,
            toolCall,
            undefined,
            { controller, encoder },
            currentMessages,
            toolCalls,
            {
              terminal: { error, usage: totalUsage, abortSignal },
              errorGuidance: proxy && error instanceof ProxyInputValidationError
                ? proxyInputGuidance(proxy.definition)
                : undefined,
            },
          );
        }
      }

      for (const toolResult of finalToolResults.values()) {
        await persistToolResult(toolResult);
      }
      if (state.suppressedToolCalls.length > 0) {
        const unavailableNames = [
          ...new Set(state.suppressedToolCalls.map((toolCall) => toolCall.name)),
        ];
        pushPrivateArray(
          currentMessages,
          markRuntimeGeneratedUserMessage({
            id: `runtime_note_${Date.now()}_${step}`,
            role: "user",
            parts: [{
              type: "text",
              text: `Runtime recovery: ignored unavailable tool call(s): ${
                unavailableNames.join(", ")
              }. Continue using only currently available tools: ${runtimeToolNames.join(", ")}.`,
            }],
            timestamp: Date.now(),
          }),
        );
      }

      discoveryGuard.recordStep(
        step,
        streamedToolCalls.length === 1 && state.suppressedToolCalls.length === 0 &&
          toolCalls.length === firstToolIndex + 1
          ? discoveryExecutionCall(toolCalls[firstToolIndex])
          : undefined,
        searchMatch,
      );
      // The host may end the turn once this step's tool results are recorded
      // (a confirmed project switch does). The turn completes here: a recovered
      // execution must not call the model again either, so the boundary below
      // already records it as completed.
      const hostEndedTurn = this.#shouldEndTurn?.() === true;
      if (hostEndedTurn) {
        completedWithinStepBudget = true;
        finalFinishReason = "stop";
      }

      if (persistRecoveryBoundary) {
        const runtimeContinuation = captureRecoveryContinuation(step + 1);
        await persistRecoveryBoundary({
          ...createRecoveryBoundary(
            currentMessages,
            createToolExposureCheckpoint(effectiveToolExposurePlan.authorized, toolExposureState),
          ),
          runtimeContinuation,
        });
      }

      throwIfAborted(abortSignal);
      sendSSE(controller, encoder, {
        type: "step-end",
        ...(runtimeObservationStepId
          ? {
            privateRuntimeObservation: {
              version: 1,
              kind: "step_ended",
              stepId: runtimeObservationStepId,
            },
          }
          : {}),
      });
      if (hostEndedTurn) break;
      await pauseAtBoundary(step + 1);
      this.status = "thinking";
    }

    if (!completedWithinStepBudget) {
      // Step-budget exhaustion mirrors the generate loop's max-steps exit: the
      // partial result is still returned, so the structured-output parse is
      // best effort and a failure is surfaced in metadata instead of thrown.
      const parsedOutput = await tryParseMaxStepsOutput(
        latestAssistantText,
        outputSchema,
      );
      return attachOutputSchemaParser({
        text: latestAssistantText,
        ...(parsedOutput.parsed ? { data: parsedOutput.object, object: parsedOutput.object } : {}),
        messages: currentMessages,
        toolCalls,
        status: "completed",
        usage: totalUsage,
        metadata: withAgentRunRuntimeContextMetadata(runRuntimeContext, {
          warning: `Max steps (${runMaxSteps}) reached`,
          // The last turn asked for more tools: this exit has no final answer.
          [MAX_STEPS_REACHED_METADATA_KEY]: true,
          ...(finalFinishReason ? { finishReason: finalFinishReason } : {}),
          ...(!parsedOutput.parsed && parsedOutput.outputSchemaError !== undefined
            ? { outputSchemaError: parsedOutput.outputSchemaError }
            : {}),
        }),
      }, outputSchema);
    }

    return attachOutputSchemaParser({
      text: latestAssistantText,
      ...(outputSchema ? await parseStructuredOutput(outputSchema, latestAssistantText) : {}),
      messages: currentMessages,
      toolCalls,
      status: "completed",
      usage: totalUsage,
      metadata: withAgentRunRuntimeContextMetadata(
        runRuntimeContext,
        finalFinishReason ? { finishReason: finalFinishReason } : undefined,
      ),
    }, outputSchema);
  }

  /**
   * Record a tool error and send SSE event.
   */
  private async recordTerminalToolResult(
    error: unknown,
    toolCall: ToolCall,
    persistMessage: (message: Message) => Promise<void>,
    currentMessages: Message[],
    toolCalls: ToolCall[],
    usage: NonNullable<AgentResponse["usage"]>,
    stream?: { controller: ReadableStreamDefaultController; encoder: TextEncoder },
  ): Promise<void> {
    const dispatch = terminalDispatchRecord(error, currentMessages);
    if (
      !isTerminalRunControlError(error) || !dispatch || error.terminalToolCallId !== dispatch.callId
    ) return;
    toolCall = { ...toolCall, id: dispatch.callId, name: dispatch.callName };
    const admittedTurn = dispatch.turn as AdmittedToolTurn;
    const { controller, encoder } = stream ?? {};
    const acknowledged = error.acknowledgedResult !== undefined;
    const priorResult = findAdmittedToolResult(currentMessages, admittedTurn, dispatch.callId);
    toolCall.status = acknowledged ? "completed" : "error";
    if (acknowledged) toolCall.result = priorResult?.result ?? error.acknowledgedResult;
    else toolCall.error = error.message;
    pushPrivateArray(toolCalls, toolCall);
    if (!priorResult) {
      const message = acknowledged
        ? createToolResultMessage(toolCall.id, toolCall.name, error.acknowledgedResult)
        : createToolErrorMessage(toolCall.id, toolCall.name, error.message);
      await persistMessage(message);
      pushPrivateArray(currentMessages, message);
    }
    const siblings = this.unresolvedTerminalSiblings(currentMessages, admittedTurn);
    await forEachSequential(siblings, async (sibling) => {
      const reason = acknowledged
        ? "Run finalized before this tool was dispatched"
        : "Run outcome could not be confirmed; further tool dispatch stopped";
      const skipped = createToolErrorMessage(sibling.toolCallId, sibling.toolName, reason);
      await persistMessage(skipped);
      pushPrivateArray(currentMessages, skipped);
      pushPrivateArray(toolCalls, {
        id: sibling.toolCallId,
        name: sibling.toolName,
        args: sibling.input,
        status: "error",
        error: reason,
      });
      if (controller && encoder) {
        sendSSE(controller, encoder, {
          type: "tool-output-error",
          toolCallId: sibling.toolCallId,
          errorText: reason,
          ...(isDynamicTool(sibling.toolName, this.config.tools) ? { dynamic: true } : {}),
        });
      }
    });
    error.executionState = {
      messages: [...currentMessages],
      toolCalls: [...toolCalls],
      usage: { ...usage },
    };
    if (controller && encoder) {
      sendSSE(controller, encoder, {
        type: acknowledged ? "tool-output-available" : "tool-output-error",
        toolCallId: toolCall.id,
        ...(acknowledged ? { output: error.acknowledgedResult } : { errorText: error.message }),
        ...(isDynamicTool(toolCall.name, this.config.tools) ? { dynamic: true } : {}),
      });
    }
  }

  private unresolvedTerminalSiblings(currentMessages: Message[], turn: AdmittedToolTurn) {
    const resolvedIds = createPrivateSet<string>();
    for (let index = turn.start; index < currentMessages.length; index++) {
      forEachPrivateArray(currentMessages[index]!.parts, (part) => {
        if (part.type === "tool-result") resolvedIds.add(part.toolCallId);
      });
    }
    return filterPrivateArray(turn.calls, (call) => !resolvedIds.has(call.toolCallId));
  }

  private async recordToolError(
    persistMessage: (message: Message) => Promise<void>,
    toolCall: ToolCall,
    errorStr: string | undefined,
    stream: { controller: ReadableStreamDefaultController; encoder: TextEncoder },
    currentMessages: Message[],
    toolCalls: ToolCall[],
    options: {
      emitSse?: boolean;
      includeInResponse?: boolean;
      errorGuidance?: string;
      terminal?: {
        error: unknown;
        usage: NonNullable<AgentResponse["usage"]>;
        abortSignal?: AbortSignal;
      };
    } = {},
  ): Promise<void> {
    const { controller, encoder } = stream;
    if (options.terminal) {
      await this.recordTerminalToolResult(
        options.terminal.error,
        toolCall,
        persistMessage,
        currentMessages,
        toolCalls,
        options.terminal.usage,
        { controller, encoder },
      );
      throwIfAborted(options.terminal.abortSignal);
      const error = options.terminal.error;
      errorStr = error instanceof Error ? error.message : String(error);
    }
    errorStr ??= "Tool execution failed";
    if (options.errorGuidance) errorStr += " " + options.errorGuidance;
    toolCall.status = "error";
    toolCall.error = errorStr;
    if (options.includeInResponse !== false) {
      pushPrivateArray(toolCalls, toolCall);
    }

    if (options.emitSse !== false) {
      const dynamic = isDynamicTool(toolCall.name, this.config.tools);
      sendSSE(controller, encoder, {
        type: "tool-output-error",
        toolCallId: toolCall.id,
        errorText: errorStr,
        ...(dynamic ? { dynamic: true } : {}),
      });
    }

    const errorMessage = createToolErrorMessage(
      toolCall.id,
      toolCall.name,
      errorStr,
    );
    pushPrivateArray(currentMessages, errorMessage);
    await persistMessage(errorMessage);
  }

  /**
   * Resolve system prompt (handle string or function)
   */
  private async resolveSystemPrompt(providerOptionKey?: string): Promise<AgentSystem> {
    const { system } = this.config;
    if (system === undefined) return "You are a helpful assistant.";
    return await resolveAgentSystem(system, providerOptionKey);
  }

  /**
   * Compute max steps considering edge config and platform limits.
   */
  private computeMaxSteps(platformLimit: number): number {
    const edgeMaxSteps = this.config.edge?.enabled ? this.config.edge.maxSteps : undefined;
    return getMaxSteps(this.config.maxSteps, edgeMaxSteps, platformLimit);
  }

  private resolveTemperature(
    modelString?: string,
    providerOptions?: Record<string, unknown>,
  ): number | undefined {
    return resolveTemperatureParameter(
      modelString,
      this.config.temperature,
      DEFAULT_TEMPERATURE,
      providerOptions,
    );
  }

  private resolveMaxOutputTokens(
    modelString: string | undefined,
    maxOutputTokensOverride: number | undefined,
    servedOutputLimit: number | undefined,
  ): number {
    if (isMaxOutputTokensOverride(maxOutputTokensOverride)) {
      return Math.floor(maxOutputTokensOverride);
    }

    // A disabled memory config contributes nothing, exactly like omitting
    // `memory`, so its maxTokens (a conversation-window size) must not cap
    // model output.
    const memoryMaxTokens = this.config.memory?.enabled === false
      ? undefined
      : this.config.memory?.maxTokens;
    const defaultOutputTokens = memoryMaxTokens ??
      (modelString ? getModelMaxOutputTokens(modelString, servedOutputLimit) : undefined) ??
      DEFAULT_MAX_TOKENS;
    const ceiling = (this.config as RuntimeToolFilterConfig).__vfMaxOutputTokensCeiling;
    return isMaxOutputTokensOverride(ceiling)
      ? Math.min(defaultOutputTokens, Math.floor(ceiling))
      : defaultOutputTokens;
  }

  /**
   * Get memory instance (for advanced use cases)
   */
  getMemory(): Memory<Message> {
    return this.memory;
  }

  /**
   * Get memory stats
   */
  async getMemoryStats(): Promise<{
    totalMessages: number;
    estimatedTokens: number;
    type: string;
  }> {
    return this.memory.getStats();
  }

  /**
   * Clear agent memory
   */
  async clearMemory(): Promise<void> {
    await this.memory.clear();
  }
}

const agentRuntimePrivateMethodNames = [
  "restoreInputReplayMetadata",
  "prepareTurnMessages",
  "createTurnPersistence",
  "resolveRuntimeState",
  "notifyToolResult",
  "createGenerateReplacementTools",
  "resolveOutputSchema",
  "recordToolError",
  "recordTerminalToolResult",
  "unresolvedTerminalSiblings",
  "resolveSystemPrompt",
  "computeMaxSteps",
  "resolveTemperature",
  "resolveMaxOutputTokens",
] as const;
const agentRuntimePrivateMethods = ObjectGetOwnPropertyDescriptors(AgentRuntime.prototype);

type ProviderMetadataReconciler = (input: {
  providerMetadata: Record<string, unknown>;
  suppressedToolCalls: readonly { id: string; name: string }[];
  abortSignal?: AbortSignal;
}) => Record<string, unknown> | undefined | Promise<Record<string, unknown> | undefined>;

/**
 * Best-effort structured-output parse for the max-steps exit.
 *
 * The normal completion path is fail-loud, but a run cut off by the step limit
 * still returns its partial result. A parse or validation failure here must not
 * throw that result away, so the failure is captured as `outputSchemaError` for
 * the response metadata instead of being swallowed.
 */
type MaxStepsOutputParse =
  | {
    /** The configured schema parsed successfully, even if its transform returned undefined. */
    parsed: true;
    object: unknown;
  }
  | {
    /** No schema was configured, or the configured schema rejected the output. */
    parsed: false;
    outputSchemaError?: string;
  };

async function parseStructuredOutput(
  outputSchema: ResolvedAgentOutputSchema,
  text: string,
): Promise<{ data: unknown; object: unknown }> {
  const data = await outputSchema.parseOutput(text);
  return { data, object: data };
}

async function tryParseMaxStepsOutput(
  finalText: string,
  outputSchema: ResolvedAgentOutputSchema | undefined,
): Promise<MaxStepsOutputParse> {
  if (!outputSchema) return { parsed: false };
  try {
    return { parsed: true, object: await outputSchema.parseOutput(finalText) };
  } catch (error) {
    return {
      parsed: false,
      outputSchemaError: error instanceof Error ? error.message : String(error),
    };
  }
}

function withCachedMaxStepsOutputParse(
  outputSchema: ResolvedAgentOutputSchema | undefined,
  parsedOutput: MaxStepsOutputParse,
  finalText: string,
): ResolvedAgentOutputSchema | undefined {
  if (!outputSchema || !parsedOutput.parsed) return outputSchema;
  return {
    responseFormat: outputSchema.responseFormat,
    enforcement: outputSchema.enforcement,
    parseOutput(text: string): Promise<unknown> {
      if (text === finalText) return Promise.resolve(parsedOutput.object);
      return outputSchema.parseOutput(text);
    },
  };
}

/** Text of the latest assistant message, or empty when no assistant turn exists. */
function getFinalAssistantText(messages: Message[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role === "assistant") {
      return getTextFromParts(message.parts);
    }
  }
  return "";
}

async function reconcileSuppressedProviderMetadata(
  modelRuntime: ModelRuntime,
  providerMetadata: Record<string, unknown> | undefined,
  suppressedToolCalls: readonly { id: string; name: string }[],
  hasSurvivingToolCalls: boolean,
  abortSignal?: AbortSignal,
): Promise<Record<string, unknown> | undefined> {
  throwIfAborted(abortSignal);
  if (providerMetadata === undefined || suppressedToolCalls.length === 0) {
    return providerMetadata;
  }

  const reconcile = modelRuntime._reconcileProviderMetadata;
  if (typeof reconcile !== "function") {
    return undefined;
  }

  const reconciled = await (reconcile as ProviderMetadataReconciler).call(modelRuntime, {
    providerMetadata,
    suppressedToolCalls,
    abortSignal,
  });
  throwIfAborted(abortSignal);
  if (reconciled === undefined) {
    if (!hasSurvivingToolCalls) {
      return undefined;
    }
    throw new TypeError(
      "Model runtime did not preserve provider metadata for surviving tool calls",
    );
  }
  if (
    reconciled === null ||
    typeof reconciled !== "object" ||
    ArrayIsArray(reconciled)
  ) {
    throw new TypeError(
      "Model runtime returned invalid provider metadata after suppressing a tool call",
    );
  }
  return reconciled;
}
