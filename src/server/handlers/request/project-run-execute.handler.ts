import { cancelPrivateStream, getPrivateStreamReader } from "#veryfront/security/private-stream.ts";
import { assertProjectModulesRunHere } from "#veryfront/discovery/host-evaluation.ts";
import { createPrivateTextDecoder } from "#veryfront/security/private-text.ts";
import type {
  RunEgressReply,
  RunEventAppend,
  RunStopTransport,
} from "#veryfront/agent/hosted/run-credential-egress-client.ts";
import { captureInheritedGetter } from "#veryfront/platform/compat/primordials/accessor.ts";
import { readEmbeddingCallDescriptor } from "#veryfront/runtime/embedding-model-call-context.ts";
import { selectRunEventAppendEndpoint } from "#veryfront/runtime/embedding-model-call-context.ts";
import {
  type AgentRunModelCallCaptureReceipt,
  readModelCallCaptureWireReceipt,
} from "#veryfront/runtime/model-call-capture-receipt.ts";
import { requiresProjectRunSchemaCapture } from "#veryfront/agent/runtime/project-run-schema-capture.ts";
import {
  getProjectEnv,
  getTrustedProjectEnvIdentity,
} from "#veryfront/server/project-env/storage.ts";
import {
  type ExecutorProjectRunInstall,
  getExecutorProjectRunInstallSchema,
  parseExecutorInstallation,
} from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import { missingToolEnvironmentVariable } from "./tool-environment.ts";
import { parseProjectRunConfiguration } from "./project-run-configuration.ts";
import {
  type RuntimeConfigurationReference,
  snapshotRuntimeConfigurationReference,
} from "#veryfront/agent/runtime/runtime-configuration-reference.ts";
import { startRequestTiming } from "#veryfront/platform/compat/http/request-timing.ts";
import { getBaseLogger } from "#veryfront/utils";
import {
  PROVIDER_REQUEST_REJECTED_CODE,
  readProviderRequestRejectionMessage,
} from "#veryfront/provider/runtime-loader/provider-error-diagnostic.ts";
import {
  createCancellationStatusReader,
  observeProjectRunCancellation,
  readCancellationRequested,
  readRunStopObserverExpiry,
  snapshotRunEgressReply,
} from "./project-run-cancellation-observer.ts";
import { captureTaskDefinition } from "#veryfront/task/definition-snapshot.ts";
import type { JsonSchema, Schema } from "#veryfront/extensions/schema/index.ts";
import { captureWorkflowDefinition } from "#veryfront/workflow/executor/workflow-definition-snapshot.ts";
import type {
  StepExecutorConfig,
  StepLifecycleInfo,
} from "#veryfront/workflow/executor/step-executor.ts";
import {
  captureRunSchemaValidation,
  type RunSchemaPairSnapshot,
  serializeCapturedRunSchemaPair,
  snapshotRunSchemaPair,
} from "#veryfront/schemas/schema-identity.ts";
import { isCallableContractSchema } from "#veryfront/schemas/schema-input.ts";
import {
  getServiceRuntimeIdentity,
  RUNTIME_ID_HEADER,
  RUNTIME_MODE_HEADER,
  RUNTIME_NAME_HEADER,
} from "#veryfront/agent/service/runtime-identity.ts";
import { copyNativeResponse, readResponseValue, ResponseHeadersGet } from "./native-response.ts";
import { isRuntimeFileMutationRequest } from "./runtime-file-mutation-authority.ts";
import { createRuntimeOwnershipChildProbe } from "./project-run-runtime-ownership-child-probe.ts";
import { createRuntimeOwnershipIndexProbe } from "./project-run-runtime-ownership-index-probe.ts";
import { runWithVeryfrontCloudContextAsync } from "#veryfront/provider/veryfront-cloud/context.ts";
import {
  createVeryfrontApiDownloadOutboundFetch,
  createVeryfrontApiOriginBoundOutboundFetch,
  trustedHostFetch,
} from "#veryfront/security/http/outbound-fetch.ts";
import { createTaskChildRunner } from "./task-child.ts";
import { readProjectExecutionParent } from "./project-run-parent.ts";
import { bindCodeToolCallEventWriter } from "#veryfront/runtime/code-tool-call-writer.ts";
import {
  createWorkflowAgentNodeRunner,
  workflowStepEventId,
  workflowStepFinishedEvent,
  type WorkflowStepOutcome,
} from "./workflow-agent-child.ts";
import {
  PROJECT_WORKFLOW_STORE_PREFIX,
  redisWorkflowRetentionStores,
  sweepExpiredWorkflowRunsWhenDue,
  workflowRetentionSweepKey,
} from "./workflow-run-retention.ts";
import { DIRECT_TOOL_TIMEOUT_MS } from "#veryfront/server/runtime-handler/timeout-manager.ts";
import { adaptManagedEvalRunStream } from "./managed-eval-run-stream.ts";
import { RunStopRegistry } from "#veryfront/internal-agents/run-stop-registry.ts";
import { agentRunSessionManager } from "#veryfront/internal-agents/session-manager.ts";
import {
  snapshotTaskDeadlineClock,
  systemTaskDeadlineClock,
  type TaskDeadlineClock,
} from "#veryfront/server/handlers/request/task-deadline-clock.ts";
import {
  API_CLIENT_ERROR,
  getErrorMessage,
  INPUT_VALIDATION_FAILED,
  INVALID_ARGUMENT,
  NOT_SUPPORTED,
  ORCHESTRATION_ERROR,
  RESOURCE_NOT_FOUND,
  TIMEOUT_ERROR,
  VeryfrontError,
} from "#veryfront/errors";
import { EVAL_LOAD_FAILED, EVAL_NOT_FOUND } from "#veryfront/errors/error-registry/agent.ts";
import {
  formatSchemaValidationErrors,
  INPUT_VALIDATION_FAILED_CODE,
  OUTPUT_VALIDATION_FAILED_CODE,
  readSchemaValidationErrors,
  type SchemaValidationError,
} from "#veryfront/schemas/validation-errors.ts";
import { CONTROL_PLANE_RUNS_PATH_PREFIX } from "#veryfront/channels/control-plane.ts";
import {
  requireHostPrivateApiHttps,
  resolveHostOwnedSourceApiBaseUrl,
} from "#veryfront/config/host-api-base.ts";
import {
  addAbortSignalListenerOnce,
  getAbortSignalReason,
  isAbortSignalAborted,
  removeAbortSignalListener,
} from "#veryfront/platform/compat/abort-signal.ts";
import {
  IntrinsicPromise,
  primordialPromiseCatch,
  primordialPromiseResolve,
  primordialPromiseThen,
} from "#veryfront/platform/compat/primordials/promise.ts";
import {
  primordialArrayFilter,
  primordialArrayMap,
  primordialArrayPush,
  primordialArraySlice,
  primordialArrayValues,
} from "#veryfront/platform/compat/primordials/array.ts";
import { normalizeConversationRunEvents } from "#veryfront/agent/conversation/run-event-normalization.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";
import {
  CURATED_PROVIDER_FAILURE_CODES,
  curatedProviderFailure,
} from "#veryfront/chat/provider-error-registry.ts";
import { privateJsonParse, privateJsonStringify } from "#veryfront/security/private-json.ts";
import {
  buildConversationRunEventBatches,
  MAX_CONVERSATION_RUN_EVENT_APPEND_REQUEST_BYTES,
} from "#veryfront/agent/conversation/run-event-limits.ts";
import { getRequestTransportLifetime } from "#veryfront/platform/adapters/runtime/shared/request-peer.ts";
import {
  isExtendedFSAdapter,
  isVirtualFilesystem,
} from "#veryfront/platform/adapters/fs/wrapper.ts";
import {
  createNativeRequestInit,
  readOwnInitField,
} from "#veryfront/platform/compat/http/native-request-init.ts";
import {
  consumeControlPlaneExecuteIngress,
  ControlPlaneRequestError,
  verifyControlPlaneRequest,
} from "#veryfront/internal-agents/control-plane-auth.ts";
import {
  INGRESS_API_TOKEN_HEADER,
  INGRESS_AUTHORIZATION_HEADER,
  INGRESS_INFERENCE_TOKEN_HEADER,
  INGRESS_RUN_EVENT_TOKEN_HEADER,
  INGRESS_RUN_STOP_TOKEN_HEADER,
  inheritIngressCredentials,
  readIngressCredential,
} from "#veryfront/security/http/ingress-credentials.ts";
import {
  INTERNAL_AGENT_CONTROL_PLANE_MAX_BODY_BYTES,
  InternalAgentRequestBodyTooLargeError,
  readInternalAgentRequestBody,
} from "#veryfront/internal-agents/request-body.ts";
import type { RuntimeAdapter } from "#veryfront/platform";
import { telemetryErrorType } from "#veryfront/observability/telemetry-error.ts";
import {
  activeSpanLink,
  markSpanCompleted,
  setActiveSpanErrorStatus,
  withSpan,
} from "#veryfront/observability/tracing/otlp-setup.ts";
import type { VeryfrontApiClient } from "#veryfront/platform/adapters/veryfront-api-client/client.ts";
import type { ResolvedContentContext } from "#veryfront/platform/adapters/fs/veryfront/types.ts";
import type { StyleScopeProfile } from "#veryfront/html/styles-builder/style-scope-profile.ts";
import { getHostEnv } from "#veryfront/platform/compat/process.ts";
import { utf8ByteLength } from "#veryfront/utils/utf8-byte-length.ts";
import type { VeryfrontConfig } from "#veryfront/config";
import type { DiscoveryResult } from "#veryfront/discovery";
import { findProjectRuntimeTask } from "#veryfront/task/project-runtime.ts";
import { describeToolApproval, MAX_TOOL_APPROVERS } from "#veryfront/tool/approval.ts";
import { provideParsedToolInput, readSelfParsingExecute } from "#veryfront/tool/factory.ts";
import type { TaskDefinition } from "#veryfront/task/types.ts";
import { runTask, type RunTaskOptions, type TaskRunResult } from "#veryfront/task/runner.ts";
import {
  checkDeclaredSchema,
  schemaIdentitySha256,
  type SchemaViolation,
} from "#veryfront/task/io-contract.ts";
import {
  checkRunOutputBytes,
  measureSerializedRunOutputBytes,
  parseSerializedRunOutput,
  serializeRunOutput,
} from "#veryfront/task/run-output-limit.ts";
import { type DiscoveredEval, findEvalById, resolveEvalById } from "#veryfront/eval/discovery.ts";
import { runHostedEval } from "#veryfront/eval/runner.ts";
import { createToolAdapter, resolveToolTargetId } from "#veryfront/eval/tool-adapter.ts";
import {
  type AgentServiceEvalAdapterConfig,
  type AgentServiceEvalForwardedProps,
  type AgentServiceEvalRequestBody,
  createAgentServiceEvalAdapter,
} from "#veryfront/eval/agent-service.ts";
import { bindTrustedLocalEvalFetch } from "#veryfront/eval/agent-service/trusted-fetch.ts";
import { type AgUiRuntimeRestrictions, createAgUiHandler } from "#veryfront/agent/ag-ui/handler.ts";
import { runWithEvalEnvironmentContext } from "#veryfront/agent/runtime/eval-environment-context-scope.ts";
import { getAgUiRuntimeContextItemSchema } from "#veryfront/agent/runtime/ag-ui-contract.ts";
import { hostedChatRuntimeOverridesSchema } from "#veryfront/agent/hosted/chat-request.ts";
import { resolveConversationRunTargets } from "#veryfront/agent/conversation/durable-contracts.ts";
import type {
  EvalAgentAdapter,
  EvalDefinition,
  EvalMetricResult,
  EvalRecord,
  EvalReport,
  RunEvalOptions,
} from "#veryfront/eval/types.ts";
import { type Logger, serverLogger } from "#veryfront/utils";
import { computeHash, computeHash as computeObservationHash } from "#veryfront/utils/hash-utils.ts";
import { agentRegistry } from "#veryfront/agent/composition/index.ts";
import { type DiscoveredWorkflow, findWorkflowById } from "#veryfront/workflow/discovery";
import { createWorkflowClient, hasEventWaitSupport, RedisBackend } from "#veryfront/workflow";
import {
  CONTROL_PLANE_DECISION,
  CONTROL_PLANE_OWNED_START,
} from "#veryfront/workflow/dsl/validation.ts";
import { AGENT_NOT_FOUND_CODE } from "#veryfront/workflow/runtime/workflow-run-control.ts";
import type { WorkflowClientConfig } from "#veryfront/workflow";
import { MAX_WORKFLOW_CHILD_RUN_DEPENDENCIES } from "#veryfront/workflow/limits.ts";
import {
  type ApprovalAnswerError,
  approvalDataMismatchErrors,
  approvalDataMismatchReason,
  publishedApprovalResponseSchema,
} from "#veryfront/workflow/runtime/approval-manager.ts";
import { toolRegistry } from "#veryfront/tool/registry.ts";
import {
  createProjectRunInferenceEmbeddingModel,
  PROJECT_RUN_INFERENCE_TOKEN_HEADER,
  runWithProjectRunInferenceCredential,
} from "#veryfront/agent/runtime/project-run-inference-credential.ts";
import { requireInferenceProviderCredential } from "#veryfront/provider/runtime-loader/provider-request-init.ts";
import { ProviderError } from "#veryfront/provider/runtime-loader/provider-http.ts";
import type { ConversationRunChunkMirror } from "#veryfront/agent/conversation/run-chunk-mirror.ts";
import {
  createDurableRunEventSink,
  DurableRunEventPersistenceError,
} from "#veryfront/agent/hosted/durable-run-event-sink.ts";
import {
  getActiveRunEventSinks,
  runWithMandatoryRunEventSink,
} from "#veryfront/runtime/run-event-sink-context.ts";
import {
  bindRuntimeObservationWriterCapability,
  createRuntimeObservationWriterCapability,
  revokeRuntimeObservationWriterCapability,
} from "#veryfront/runtime/runtime-observation-carrier.ts";
import { withLocalChildExecution } from "#veryfront/agent/composition/local-child-execution.ts";
import {
  type AgUiRuntimeStreamEvent,
  createAgUiEncoderState,
  mapRuntimeStreamEventToAgUiEvents,
} from "#veryfront/agent/ag-ui/encoder.ts";
import { buildRuntimeEventRecordedEvent } from "#veryfront/agent/ag-ui/native-run-events.ts";
import {
  type AgentRunEventSink,
  type AgentRunRuntimeEventRecordedEvent,
  createTimedAgentRunEventSink,
} from "#veryfront/runtime/model-call-context.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import { coerceWireEvent } from "#veryfront/agent/ag-ui/sse-parser.ts";
import { ensureProjectDiscovery } from "./api/project-discovery.ts";
import type { HandlerContext, HandlerMetadata, HandlerPriority, HandlerResult } from "../types.ts";
import { BaseHandler } from "../response/base.ts";
import { PRIORITY_MEDIUM_API } from "#veryfront/utils/constants/index.ts";
import { parseProjectDomain } from "#veryfront/server/utils/domain-parser.ts";
import {
  classifyRuntimeOwnershipProbeApiResponse,
  createProjectRunRuntimeOwnershipProbeFromHostEnv,
  type RuntimeOwnershipProbe,
  type RuntimeOwnershipProbeAuthoritySurface,
} from "./project-run-runtime-ownership-probe.ts";

const RuntimeEncodeURIComponent = encodeURIComponent;
const TaskDate = Date;
/** Captured before project code runs, which may replace the global. */
const TaskError = Error;
const TaskDateParse = Date.parse;
const TaskSetTimeout = globalThis.setTimeout;
const TaskClearTimeout = globalThis.clearTimeout;
const TaskAbortController = AbortController;
const TaskAbortControllerSignalGetter = Object.getOwnPropertyDescriptor(
  AbortController.prototype,
  "signal",
)!.get!;
const TaskAbort = AbortController.prototype.abort;
const TaskAbortSignalAny = AbortSignal.any;
const RunStopTimeout = AbortSignal.timeout;
const RunStopAddListener = EventTarget.prototype.addEventListener;
const ResponsePrototypeJson = Response.prototype.json;

const EXECUTE_PATH_REGEX = /^\/api\/control-plane\/runs\/([^/]+)\/execute$/;
const DEFAULT_WORKFLOW_STATUS_POLL_INTERVAL_MS = 100;
const DEFAULT_WORKFLOW_STATUS_TIMEOUT_MS = 15 * 60 * 1_000;
/** How long a durable run may read `waiting` on no record before a backend without event waits is blamed. */
const WORKFLOW_UNPERSISTED_WAIT_GRACE_MS = 5_000;
/**
 * How long the response waits for the workflow client to release its backend.
 * Cleanup must never hold back a run's result.
 */
const DEFAULT_WORKFLOW_CLIENT_DESTROY_TIMEOUT_MS = 5_000;
/** When the control plane re-dispatches a resume whose request timed out, to report where the run got to. */
const WORKFLOW_RESUME_RECHECK_MS = 30_000;
/** At most one pause acknowledgement per run in this window; a boundary inside it skips the call. */
const WORKFLOW_PAUSE_CHECK_INTERVAL_MS = 1_000;
const WORKFLOW_PAUSE_ACK_ATTEMPTS = 3;
const WORKFLOW_PAUSE_ACK_RETRY_MS = 100;
/** One pause-ack request; the run waits for the answer at its boundary. */
const WORKFLOW_PAUSE_ACK_TIMEOUT_MS = 2_000;
/** Backoff between unknown decision rounds while retaining the safe boundary. */
const WORKFLOW_PAUSE_CHECK_BACKOFF_MS = 30_000;
/** Overall decision deadline; unknown authority leaves a resumable hold. */
const DEFAULT_WORKFLOW_PAUSE_DECISION_TIMEOUT_MS = 60_000;
const PROJECT_RUN_OBSERVATION_APPEND_TIMEOUT_MS = 30_000;
/**
 * A transient origin error (a rolling restart or node drain dropping the connection) used to fail
 * the whole run. The append carries an Idempotency-Key, so the same request is retried a bounded
 * number of times inside the append deadline before it fails as before.
 */
const PROJECT_RUN_OBSERVATION_APPEND_ATTEMPTS = 3;
const PROJECT_RUN_OBSERVATION_APPEND_RETRY_BASE_MS = 250;
const RELEASE_ASSET_FAILURE_REPORT_TIMEOUT_MS = 5_000;
const PROJECT_RUN_OBSERVATION_APPEND_BATCH_EVENT_COUNT = 100;
const PROJECT_RUN_OBSERVATION_FLUSH_DELAY_MS = 50;
const PROJECT_RUN_OBSERVATION_MAX_QUEUED_EVENT_COUNT = 300;
const PROJECT_RUN_PUBLIC_PROVIDER_FAILURES = createPrivateMap<
  string,
  { code: string; message: string }
>();
for (const code of primordialArrayValues(CURATED_PROVIDER_FAILURE_CODES)) {
  const failure = curatedProviderFailure(code);
  PROJECT_RUN_PUBLIC_PROVIDER_FAILURES.set(code, { code: failure.code, message: failure.message });
}

function resolveProjectRunObservationError(
  payload: Record<string, unknown>,
): { code?: string; message: string } {
  if (typeof payload.code === "string") {
    const providerFailure = PROJECT_RUN_PUBLIC_PROVIDER_FAILURES.get(payload.code);
    if (providerFailure) return providerFailure;
    if (payload.code === PROVIDER_REQUEST_REJECTED_CODE) {
      // Rebuilt from the status and allowlisted fields only, never forwarded as given.
      const message = readProviderRequestRejectionMessage(payload.message);
      if (message) return { code: PROVIDER_REQUEST_REJECTED_CODE, message };
    }
    if (payload.code === "EMPTY_ASSISTANT_OUTPUT") {
      return {
        code: "EMPTY_ASSISTANT_OUTPUT",
        message: "Agent run produced no assistant-visible output",
      };
    }
    if (payload.code === "AGENT_OUTPUT_SCHEMA_VALIDATION_FAILED") {
      return {
        code: "AGENT_OUTPUT_SCHEMA_VALIDATION_FAILED",
        message: "Agent output failed outputSchema validation",
      };
    }
  }
  return { message: "Provider stream failed" };
}
/**
 * How often a manual resume retries, 100ms apart, while the paused execution still holds the
 * run: about 35s, past the 30s workflow lock lease a parking execution that died may leave.
 */
const WORKFLOW_MANUAL_RESUME_ATTEMPTS = 350;
/** Prefix of a `wait_id` that lists one short hash per wait record of the pause. */
const WAIT_ID_PREFIX = "w";
const WAIT_ID_HASH_LENGTH = 16;
const WAIT_ID_MAX_LENGTH = 256;
const UNPERSISTED_EVENT_WAIT_ERROR =
  "The workflow backend cannot persist event waits, so this run cannot be resumed";
const DEFAULT_LOCAL_AG_UI_PORT = 3001;
const WORKFLOW_PERSISTENCE_REQUIRED_ERROR =
  "Workflow paused but runtime workflow persistence is not configured";
const KNOWLEDGE_LOG_MAX_EVENTS = 1_000;
const KNOWLEDGE_LOG_MAX_BYTES = 256 * 1_024;
const KNOWLEDGE_LOG_TRUNCATED_MESSAGE = "Knowledge ingest logs were truncated";
const KNOWLEDGE_PROGRESS_RUNTIME = "veryfront";
const KNOWLEDGE_PROGRESS_EVENT_KIND = "knowledge_ingest_progress";
const ReflectApply = Reflect.apply;
const FunctionPrototypeHasInstance = Function.prototype[Symbol.hasInstance];
const ArrayIsArray = Array.isArray;
const NumberIsFinite = Number.isFinite;
const NumberIsSafeInteger = Number.isSafeInteger;
const NumberParseInt = Number.parseInt;
const MathTrunc = Math.trunc;
const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ObjectHasOwn = Object.hasOwn;
const ObjectFreeze = Object.freeze;
const ResponseStatusGetter = ObjectGetOwnPropertyDescriptor(Response.prototype, "status")!.get!;
const ResponseOkGetter = ObjectGetOwnPropertyDescriptor(Response.prototype, "ok")!.get!;
const ObjectValues = Object.values;
const ArraySome = Array.prototype.some;
const ObjectSetPrototypeOf = Object.setPrototypeOf;
const NumberPrototypeToString = Number.prototype.toString;
const StringPrototypeCharCodeAt = String.prototype.charCodeAt;
const StringPrototypeTrim = String.prototype.trim;
const StringPrototypeIndexOf = String.prototype.indexOf;
const StringPrototypeSlice = String.prototype.slice;
const StringPrototypeToLowerCase = String.prototype.toLowerCase;
const NativeRequest = Request;
const RequestPrototypeClone = Request.prototype.clone;
const RequestPrototypeJson = Request.prototype.json;
const ParseHostedChatRuntimeOverrides = hostedChatRuntimeOverridesSchema.safeParse;
/** setTimeout fires at once for a longer delay, so a far deadline is re-armed in steps. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

function getOwnDataProperty(value: Record<string, unknown>, key: string): unknown {
  const descriptor = ObjectGetOwnPropertyDescriptor(value, key);
  return descriptor && ObjectHasOwn(descriptor, "value") ? descriptor.value : undefined;
}

/**
 * The eval environment context in a request's forwarded props. Own data
 * properties only, at each step: project code runs in this realm and can put
 * `forwardedProps`, `veryfront` or `environmentContext` on Object.prototype.
 */
function readOwnEvalEnvironmentContext(body: unknown): string | undefined {
  const value = readOwnRecordProperty(readOwnEvalForwardedVeryfront(body), "environmentContext");
  return typeof value === "string" && ReflectApply(StringPrototypeTrim, value, []) !== ""
    ? value
    : undefined;
}

/** The own `forwardedProps.veryfront` envelope of an eval request, if any. */
function readOwnEvalForwardedVeryfront(body: unknown): unknown {
  return readOwnRecordProperty(readOwnRecordProperty(body, "forwardedProps"), "veryfront");
}

function readOwnRecordProperty(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || ArrayIsArray(value)) return undefined;
  return getOwnDataProperty(value as Record<string, unknown>, key);
}

type CapturedRunSchemas = Extract<RunSchemaPairSnapshot, { state: "captured" }>;
type HostSchemaCapture = (
  definition: { readonly inputSchema?: unknown; readonly outputSchema?: unknown },
  signal?: AbortSignal,
) => Promise<CapturedRunSchemas>;

export interface ProjectRunExecuteRequest {
  /** Private immutable selection covered by the control-plane signature. */
  runtimeConfiguration?: RuntimeConfigurationReference;
  schema_snapshot_protocol?: 1;
  runId: string;
  /** Persisted Run UUID authenticated by the control-plane request signature. */
  canonicalRunId?: string;
  /** Current dispatch lease identity, included in the signed body for captured execution. */
  executionAttemptId?: string;
  kind: "task" | "workflow" | "tool";
  target: string;
  projectId: string;
  runtimeAgUiEndpoint?: string;
  runtimeTargetKind?: "main_branch" | "environment" | "preview_branch";
  runtimeTargetEnvironmentId?: string | null;
  runtimeTargetBranchId?: string | null;
  deadlineAt?: string;
  /** 1-based attempt under the run's backoff_limit; tasks read it as ctx.attempt. */
  attempt?: number;
  config?: Record<string, unknown>;
  /** Business input: any JSON value. Absent when the run was created without input. */
  input?: unknown;
  parentRunId?: string | null;
  rootRunId?: string | null;
  /** Why a waiting workflow run is dispatched again (#2102, #2110). Absent on a first dispatch. */
  resume?: WorkflowResumeSignal;
}

/**
 * The decision or deadline that releases a waiting workflow run, sent by the
 * control plane when it re-dispatches the same run id. Approval and event
 * decisions come from `POST /runs/{run_id}/resume` (#2102); `deadline` means
 * the pause's earliest wake-up or timeout has passed (#2110).
 */
export type WorkflowResumeSignal =
  | {
    type: "approval";
    node_id: string;
    approved: boolean;
    comment?: string;
    /** Structured response for an approval declared with a `responseSchema`. */
    data?: unknown;
    approver: string;
    /** Selectors the control plane resolved and checked for this person. */
    resolved_approvers?: string[];
    wait_id?: string;
  }
  | { type: "event"; name: string; payload?: unknown; wait_id?: string }
  | { type: "deadline"; wait_id?: string }
  | { type: "child_run"; wait_id: string }
  /** Continue a run that paused at a safe boundary on a manual pause request. It names no wait. */
  | { type: "manual" };

/** A resume that releases wait records, as opposed to a manual resume of a paused run. */
type WorkflowWaitResumeSignal = Exclude<WorkflowResumeSignal, { type: "manual" }>;

export interface WorkflowWaitingDependency {
  kind: "run";
  run_id: string;
  correlation: { kind: "workflow_node"; id: string };
}

/** What a paused workflow run waits on, reported with `status: "waiting"` (#2085, #2102, #2110). */
export interface WorkflowWaitingDetails {
  pending_approvals?: string[];
  /** A separate, lossless list. An empty selection must refuse the step even when its card is withheld. */
  approval_approvers?: { node_id: string; approvers: readonly string[] }[];
  /** The first awaited event name; `events` lists every one. */
  event?: string;
  events?: string[];
  /**
   * Identifies this pause boundary. The control plane sends it back with a
   * resume decision so a retried dispatch never applies the decision to a
   * later boundary the run reached in the meantime (#2102).
   */
  wait_id?: string;
  /** Earliest `delay()` wake-up or approval/event timeout, as an ISO timestamp. */
  resume_at?: string;
  /**
   * The `responseSchema` of each pending approval node, keyed by node id
   * (veryfront-issue-inbox#5586). The control plane checks a resume's `data`
   * against a reported JSON Schema before it re-dispatches the run:
   * - a JSON Schema: the node's responseSchema;
   * - `null`: the node declares one this report cannot carry (too large, not
   *   expressible, optional, or unreadable); the runtime alone checks the answer;
   * - no entry: the node declares none, so the control plane refuses `data`.
   */
  approval_response_schemas?: Record<string, JsonSchema | null>;
  /**
   * What each pending approval step asks its approver, keyed by node id
   * (veryfront-issue-inbox#5671): its `message` and the `payload` it decides
   * on. The control plane shows them on the step's Approval card. A payload
   * past {@link MAX_APPROVAL_PAYLOAD_BYTES} is left out; a step with neither
   * has no entry.
   */
  approval_requests?: Record<string, { message?: string; payload?: unknown }>;
}

/**
 * A direct run refuses a tool that declares a static or per-call approval policy.
 * `error_detail` carries `{ approval }`, the tool's published approval metadata,
 * so the caller can see who would have to decide (veryfront-issue-inbox#6076).
 */
export const TOOL_APPROVAL_REQUIRED_CODE = "TOOL_APPROVAL_REQUIRED";

export interface ProjectRunExecuteResponse {
  success: boolean;
  /** Lifecycle outcome. Sent for a pause, which `success` alone cannot express (#2085). */
  status?: "waiting";
  waiting_reason?: "approval" | "event" | "child_run" | "manual_pause";
  /** Every independently durable run that must terminate before this workflow continues. */
  waiting_on?: WorkflowWaitingDependency[];
  waiting?: WorkflowWaitingDetails;
  result?: unknown;
  logs?: string | null;
  error?: string | null;
  error_code?:
    | "RUN_TIMEOUT"
    | "INPUT_VALIDATION_FAILED"
    | "OUTPUT_VALIDATION_FAILED"
    | "OUTPUT_TOO_LARGE"
    | "TASK_FILESYSTEM_READ_ONLY"
    | "TASK_EXECUTION_FAILED"
    /** The tool declares a static or per-call approval policy (#6076). */
    | typeof TOOL_APPROVAL_REQUIRED_CODE
    | typeof AGENT_NOT_FOUND_CODE;
  /**
   * Structured failure detail, such as schema validation errors, or
   * `{ size_bytes, limit_bytes }` for `OUTPUT_TOO_LARGE`.
   */
  error_detail?: unknown;
  /**
   * The task threw a RetryableError, or a knowledge ingest failed only on a
   * transient provider error; the API may start another attempt.
   */
  retryable?: true;
  duration_ms?: number;
  artifacts?: unknown[];
  /** sha256 of the canonical declared input schema (task and workflow runs), or `null` when none. */
  input_schema_sha256?: string | null;
  /** sha256 of the canonical declared output schema (task and workflow runs), or `null` when none. */
  output_schema_sha256?: string | null;
  /** A recorded, non-fatal schema mismatch (warning phase), or `null`. */
  schema_violation?: SchemaViolation | null;
}

interface EvalReportUploadInput {
  request: ProjectRunExecuteRequest;
  ctx: HandlerContext;
  req: Request;
  report: EvalReport;
  projectReference: string;
  reportPath: string;
  eventToken?: string;
  content?: string;
  signal?: AbortSignal;
}

interface WorkflowRunView {
  status: string;
  output?: unknown;
  /** The nodes a `waiting` run is parked on. */
  currentNodes?: ReadonlyArray<string>;
  nodeStates?: Readonly<
    Record<string, { input?: unknown; status?: string; _waitInstanceId?: string } | undefined>
  >;
  error?: { message?: string; code?: string; detail?: unknown } | null;
  pendingApprovals?: ReadonlyArray<
    {
      id: string;
      nodeId: string;
      status?: string;
      expiresAt?: Date | string;
      message?: string;
      payload?: unknown;
      approvers?: readonly string[];
    }
  >;
}

interface WorkflowEventWaitView {
  id?: string;
  nodeId: string;
  eventName: string;
  waitKind: string;
  status?: string;
  expiresAt?: Date | string;
}

interface WorkflowStartHandle {
  runId: string;
  settled?(): Promise<void>;
}

interface WorkflowClientView {
  readonly statePersistence?: "durable" | "ephemeral";
  /** False when the durable backend cannot save event and delay waits. */
  readonly persistsEventWaits?: boolean;
  register(workflow: unknown): void;
  start(
    workflowId: string,
    input: unknown,
    options?: { runId?: string; [CONTROL_PLANE_OWNED_START]?: true },
  ): Promise<WorkflowStartHandle>;
  getRun(runId: string): Promise<WorkflowRunView | null>;
  getBackend?(): { isLocked?(runId: string): Promise<boolean> };
  /** Continue a durable run that paused at a safe boundary. */
  resume?(runId: string): Promise<void>;
  getPendingEventWaits?(runId: string): Promise<WorkflowEventWaitView[]>;
  resumeChildRuns?(
    runId: string,
    expectedBoundary: ReadonlyArray<{ nodeId: string; runIds: string[]; waitInstanceId: string }>,
  ): Promise<boolean>;
  approve?(
    runId: string,
    approvalId: string,
    approver: string,
    comment?: string,
    data?: unknown,
  ): Promise<unknown>;
  reject?(
    runId: string,
    approvalId: string,
    approver: string,
    comment?: string,
    data?: unknown,
  ): Promise<unknown>;
  /** Resolves with the workflow client's `PublishEventOutcome`. */
  publishEvent?(runId: string, eventName: string, payload?: unknown): Promise<string>;
  retryEventDelivery?(runId: string, eventName: string): Promise<boolean>;
  getApprovalManager?(): {
    [CONTROL_PLANE_DECISION]?(
      runId: string,
      approvalId: string,
      decision: { approved: boolean; approver: string; comment?: string; data?: unknown },
      targets: readonly string[],
    ): Promise<void>;
    checkExpiredApprovals(runId?: string): Promise<void>;
    /** The `responseSchema` a decision's `data` must satisfy, or undefined when none is declared. */
    getResponseSchema?(runId: string, approvalId: string): Promise<Schema<unknown> | undefined>;
  };
  getEventWaitManager?(): { checkExpiredEventWaits(runId?: string): Promise<void> };
  cancel(runId: string): Promise<void>;
  /**
   * Positive only for locally owned execution whose underlying operation has stopped.
   * Settled runs keep this evidence only with `executor.retainExecutionStopEvidence`.
   */
  waitForExecutionStopped?(runId: string): Promise<boolean>;
  destroy(): Promise<void>;
}

export interface ProjectRunExecuteHandlerDeps {
  /** Host-owned clock; defaults to intrinsics captured before project code runs. */
  taskDeadlineClock?: {
    now(): number;
    setTimeout: typeof globalThis.setTimeout;
    clearTimeout: typeof globalThis.clearTimeout;
  };
  runTask(options: RunTaskOptions, preparedSchemas?: CapturedRunSchemas): Promise<TaskRunResult>;
  findWorkflowById(
    workflowId: string,
    options: {
      projectDir: string;
      adapter: RuntimeAdapter;
      config?: VeryfrontConfig;
      debug?: boolean;
      allowHostProjectCodeExecution?: boolean;
    },
  ): Promise<DiscoveredWorkflow | null>;
  findEvalById(
    evalId: string,
    options: {
      projectDir: string;
      adapter: RuntimeAdapter;
      config?: VeryfrontConfig;
      debug?: boolean;
      allowHostProjectCodeExecution?: boolean;
    },
  ): Promise<DiscoveredEval | null>;
  /**
   * Resolve an eval after a `findEvalById` miss, throwing `eval-not-found` or
   * `eval-load-failed` with the cause. Defaults to `resolveEvalById`.
   */
  resolveEvalById?(
    evalId: string,
    options: {
      projectDir: string;
      adapter: RuntimeAdapter;
      config?: VeryfrontConfig;
      debug?: boolean;
      allowHostProjectCodeExecution?: boolean;
    },
  ): Promise<DiscoveredEval>;
  createWorkflowClient(
    config: WorkflowClientConfig | undefined,
    options: { projectId: string } & ProjectWorkflowRedisTargetScope,
  ): WorkflowClientView | Promise<WorkflowClientView>;
  runEval(definition: EvalDefinition, options: RunEvalOptions): Promise<EvalReport>;
  createEvalAgentAdapter(config: AgentServiceEvalAdapterConfig): EvalAgentAdapter;
  uploadEvalReport(input: EvalReportUploadInput): Promise<string | null>;
  ensureProjectDiscovery(ctx: HandlerContext): Promise<DiscoveryResult>;
  executeKnowledgeIngest(input: {
    request: ProjectRunExecuteRequest;
    ctx: HandlerContext;
    req: Request;
    signal: AbortSignal;
    onExecutionOwned?: () => void;
    eventToken?: string;
  }): Promise<ProjectRunExecuteResponse>;
  executeReleaseAssetBuild(input: {
    request: ProjectRunExecuteRequest;
    ctx: HandlerContext;
    req: Request;
    signal: AbortSignal;
    onExecutionOwned?: () => void;
  }): Promise<ProjectRunExecuteResponse>;
  executeDependencyArtifactBuild(input: {
    request: ProjectRunExecuteRequest;
    ctx: HandlerContext;
    req: Request;
    signal: AbortSignal;
    onExecutionOwned?: () => void;
  }): Promise<ProjectRunExecuteResponse>;
  executeStyleArtifactBuild(input: {
    request: ProjectRunExecuteRequest;
    ctx: HandlerContext;
    req: Request;
    signal: AbortSignal;
    onExecutionOwned?: () => void;
  }): Promise<ProjectRunExecuteResponse>;
  workflowResumeTimeoutMs?: number;
  /** Overall pause decision deadline; defaults to 60 seconds. */
  workflowPauseDecisionTimeoutMs?: number;
  /** How long a response waits for workflow client cleanup; defaults to 5 seconds. */
  workflowClientDestroyTimeoutMs?: number;
  createRuntimeOwnershipProbe?(nowMs: number): RuntimeOwnershipProbe | undefined;
  sleep(ms: number): Promise<void>;
  now(): number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !ArrayIsArray(value);
}

function parseRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw INPUT_VALIDATION_FAILED.create({ detail: "Expected object" });
  return value;
}

function parseOptionalUrl(value: unknown, fieldName: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0) {
    throw INPUT_VALIDATION_FAILED.create({ detail: `Invalid ${fieldName}` });
  }

  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw INPUT_VALIDATION_FAILED.create({ detail: `Invalid ${fieldName}` });
    }
    return url.toString();
  } catch {
    throw INPUT_VALIDATION_FAILED.create({ detail: `Invalid ${fieldName}` });
  }
}

function parseRuntimeTargetKind(value: unknown): ProjectRunExecuteRequest["runtimeTargetKind"] {
  if (value === undefined || value === null) return undefined;
  if (value === "main_branch" || value === "environment" || value === "preview_branch") {
    return value;
  }
  throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid runtimeTargetKind" });
}

function parseOptionalNullableString(value: unknown, fieldName: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string" || value.length === 0) {
    throw INPUT_VALIDATION_FAILED.create({ detail: `Invalid ${fieldName}` });
  }
  return value;
}

/**
 * Reject runtime target selections that carry no identifier for their kind.
 *
 * `validateRuntimeAgentTargetSelection` already treats these combinations as
 * invalid for the same selection, but that check runs on the agent invocation
 * contract, not on this wire format. Without it here, an `environment` target
 * missing its environment id — or a `preview_branch` target missing its branch
 * id — canonicalizes to the empty identifier, so every such request shares one
 * durable workflow namespace and can see another target's runs and approval
 * decision claims. An identifier belonging to a different kind is rejected for
 * the same reason: it is a malformed selection, not a namespace.
 *
 * A `main_branch` selection, or an omitted kind, is left alone. Omitted kinds
 * still reach this handler alongside a `runtimeTargetEnvironmentId` that
 * `executeTaskRun` reads as the legacy environment override, and
 * `canonicalWorkflowRedisTarget` already drops identifiers the default branch
 * does not own, so those cannot fork the namespace.
 */
function validateRuntimeTargetSelection(
  kind: ProjectRunExecuteRequest["runtimeTargetKind"],
  environmentId: string | null | undefined,
  branchId: string | null | undefined,
): void {
  if (kind === "environment" && (!environmentId || branchId)) {
    throw INPUT_VALIDATION_FAILED.create({
      detail: "environment target requires runtimeTargetEnvironmentId and no runtimeTargetBranchId",
    });
  }
  if (kind === "preview_branch" && (!branchId || environmentId)) {
    throw INPUT_VALIDATION_FAILED.create({
      detail:
        "preview_branch target requires runtimeTargetBranchId and no runtimeTargetEnvironmentId",
    });
  }
}

function isValidTaskDeadline(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/
      .test(value) ||
    !NumberIsFinite(TaskDateParse(value))
  ) return false;
  // Date.parse normalizes invalid days, so check the calendar date separately
  // from the timezone offset before accepting its instant.
  const day = value.slice(0, 10);
  const midnight = TaskDateParse(`${day}T00:00:00Z`);
  return NumberIsFinite(midnight) && new TaskDate(midnight).toISOString().slice(0, 10) === day;
}

function parseCanonicalProjectRunId(canonicalRunId: unknown): string | undefined {
  if (
    canonicalRunId !== undefined &&
    (typeof canonicalRunId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(canonicalRunId))
  ) {
    throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid canonicalRunId" });
  }
  return canonicalRunId;
}

function storeProjectRunModelCaptureReceipts(
  owner: { projectId: string; canonicalRunId: string },
  endpoint: "events" | "embedding-contexts",
  captures: unknown,
  receipts: ReturnType<
    typeof createPrivateMap<string, ReturnType<typeof freezeProjectModelCallCaptureReceipt>>
  >,
): void {
  if (captures !== undefined) {
    if (!ArrayIsArray(captures)) {
      throw new DurableRunEventPersistenceError(
        "Project run observation model-call receipt is invalid",
      );
    }
    for (const capture of primordialArrayValues(captures)) {
      const receipt = readModelCallCaptureWireReceipt(capture);
      if (
        receipt === undefined || (endpoint === "embedding-contexts") !== ("kind" in receipt) ||
        (IntrinsicReflectApply(StringToLowerCase, receipt.runId, []) as string) !==
          (IntrinsicReflectApply(StringToLowerCase, owner.canonicalRunId, []) as string) ||
        (IntrinsicReflectApply(StringToLowerCase, receipt.projectId, []) as string) !==
          (IntrinsicReflectApply(StringToLowerCase, owner.projectId, []) as string)
      ) {
        throw new DurableRunEventPersistenceError(
          "Project run observation model-call receipt is invalid",
        );
      }
      receipts.set(
        IntrinsicReflectApply(StringToLowerCase, receipt.modelCallId, []) as string,
        freezeProjectModelCallCaptureReceipt(receipt),
      );
    }
  }
}

function encodeProjectRunObservationCandidate(
  type: ReturnType<typeof mapRuntimeStreamEventToAgUiEvents>[number]["event"],
  payload: ReturnType<typeof mapRuntimeStreamEventToAgUiEvents>[number]["payload"],
  encoder: ReturnType<typeof createAgUiEncoderState>,
) {
  if (type === "RunError") {
    return {
      ...buildRuntimeEventRecordedEvent({
        runtime: "veryfront",
        kind: "agent_error",
        value: {
          ...resolveProjectRunObservationError(payload),
          ...(encoder.messageId ? { messageId: encoder.messageId } : {}),
        },
      }).durable,
      ...(ObjectHasOwn(payload, "elapsedMs") ? { elapsedMs: payload.elapsedMs } : {}),
      ...(ObjectHasOwn(payload, "emittedAt") ? { emittedAt: payload.emittedAt } : {}),
    };
  }
  if (type === "ToolCallResult") return { type: "TOOL_CALL_RESULT", ...payload };
  return coerceWireEvent(type, payload);
}

function parseProjectRunAttempt(attempt: unknown): number | undefined {
  if (
    attempt !== undefined &&
    (typeof attempt !== "number" || !Number.isInteger(attempt) || attempt < 1)
  ) {
    throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid attempt" });
  }

  return attempt;
}

interface WorkflowWaitPollingState {
  deadline: number;
  result: WorkflowRunView | undefined;
  previousKeys: string[] | undefined;
  parkedOnNothingSince: number | undefined;
}

function hasUnpersistedWorkflowWait(
  client: WorkflowClientView,
  run: WorkflowRunView,
  keys: string[],
  polling: WorkflowWaitPollingState,
  deps: ProjectRunExecuteHandlerDeps,
): boolean {
  if (keys.length === 0 && client.persistsEventWaits === false && !isParkedOnApproval(run)) {
    polling.parkedOnNothingSince ??= deps.now();
    return deps.now() - polling.parkedOnNothingSince >= WORKFLOW_UNPERSISTED_WAIT_GRACE_MS;
  }
  polling.parkedOnNothingSince = undefined;
  return false;
}

function hasSettledWorkflowWait(
  keys: string[],
  releasedKeys: string[] | undefined,
  previousKeys: string[] | undefined,
): boolean {
  return keys.length > 0 &&
    !(releasedKeys && sameKeys(keys, releasedKeys)) &&
    previousKeys !== undefined && sameKeys(keys, previousKeys);
}

function parseProjectRunDeadline(deadlineAt: unknown): string | undefined {
  if (deadlineAt !== undefined && !isValidTaskDeadline(deadlineAt)) {
    throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid deadlineAt" });
  }

  return deadlineAt;
}

function parseSchemaSnapshotProtocol(value: unknown): 1 {
  if (value !== 1) throw new ControlPlaneRequestError(400, "Unsupported schema snapshot protocol");
  return 1;
}

function parseExecuteRequest(value: unknown, pathRunId: string): ProjectRunExecuteRequest {
  if (!isRecord(value)) throw INPUT_VALIDATION_FAILED.create({ detail: "Expected object" });

  const runId = value.runId;
  const canonicalRunId = parseCanonicalProjectRunId(value.canonicalRunId);
  const executionAttemptId = parseCanonicalProjectRunId(value.executionAttemptId);
  const kind = value.kind;
  const target = value.target;
  const projectId = value.projectId;

  if (typeof runId !== "string" || !runId) {
    throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid runId" });
  }
  if (runId !== pathRunId) {
    throw INPUT_VALIDATION_FAILED.create({ detail: "Run id does not match request path" });
  }
  if (kind === "eval") {
    throw new ControlPlaneRequestError(
      400,
      "Run kind 'eval' is retired; use kind 'task' with target 'task:eval'",
    );
  }
  if (kind !== "task" && kind !== "workflow" && kind !== "tool") {
    throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid run kind" });
  }
  if (typeof target !== "string" || !target) {
    throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid target" });
  }
  if (typeof projectId !== "string" || !projectId) {
    throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid projectId" });
  }
  if (kind === "task" && !target.startsWith("task:")) {
    throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid task target" });
  }
  if (kind === "workflow" && !target.startsWith("workflow:")) {
    throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid workflow target" });
  }
  if (kind === "tool" && !target.startsWith("tool:")) {
    throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid tool target" });
  }

  if (kind === "tool" && value.schema_snapshot_protocol !== undefined) {
    throw INPUT_VALIDATION_FAILED.create({
      detail: "Schema snapshot protocol is unavailable for tool runs",
    });
  }

  const deadlineAt = parseProjectRunDeadline(value.deadlineAt);

  const attempt = parseProjectRunAttempt(value.attempt);

  const runtimeTargetKind = parseRuntimeTargetKind(value.runtimeTargetKind);
  const runtimeTargetEnvironmentId = parseOptionalNullableString(
    value.runtimeTargetEnvironmentId,
    "runtimeTargetEnvironmentId",
  );
  const runtimeTargetBranchId = parseOptionalNullableString(
    value.runtimeTargetBranchId,
    "runtimeTargetBranchId",
  );
  validateRuntimeTargetSelection(
    runtimeTargetKind,
    runtimeTargetEnvironmentId,
    runtimeTargetBranchId,
  );

  const runtimeConfiguration = parseProjectRunConfiguration(value.runtimeConfiguration, {
    projectId,
    canonicalRunId,
    executionAttemptId,
    runtimeTargetKind,
    runtimeTargetEnvironmentId,
    runtimeTargetBranchId,
  });
  return {
    ...(runtimeConfiguration ? { runtimeConfiguration } : {}),
    runId,
    ...(value.schema_snapshot_protocol === undefined
      ? {}
      : { schema_snapshot_protocol: parseSchemaSnapshotProtocol(value.schema_snapshot_protocol) }),
    ...(canonicalRunId === undefined ? {} : { canonicalRunId }),
    ...(executionAttemptId === undefined ? {} : { executionAttemptId }),
    kind,
    target,
    projectId,
    runtimeAgUiEndpoint: parseOptionalUrl(value.runtimeAgUiEndpoint, "runtimeAgUiEndpoint"),
    runtimeTargetKind,
    runtimeTargetEnvironmentId,
    runtimeTargetBranchId,
    deadlineAt,
    attempt,
    config: parseRecord(value.config),
    input: value.input,
    parentRunId: parseOptionalNullableString(value.parentRunId, "parentRunId"),
    rootRunId: parseOptionalNullableString(value.rootRunId, "rootRunId"),
    ...(value.resume === undefined ? {} : { resume: parseResumeSignal(value.resume, kind) }),
  };
}

/** The resume field limits the control plane enforces on `POST /runs/{run_id}/resume`. */
const RESUME_ID_MAX_LENGTH = 256;
const RESUME_COMMENT_MAX_LENGTH = 4_000;

function parseBoundedString(
  value: unknown,
  fieldName: string,
  { minLength, maxLength }: { minLength: number; maxLength: number },
): string {
  if (typeof value !== "string" || value.length < minLength || value.length > maxLength) {
    throw INPUT_VALIDATION_FAILED.create({ detail: `Invalid ${fieldName}` });
  }
  return value;
}

function parseResumeId(value: unknown, fieldName: string): string {
  return parseBoundedString(value, fieldName, { minLength: 1, maxLength: RESUME_ID_MAX_LENGTH });
}

function parseResumeWaitId(value: unknown): { wait_id?: string } {
  return value === undefined ? {} : { wait_id: parseResumeId(value, "resume.wait_id") };
}

function parseResolvedApprovers(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || value.length > MAX_TOOL_APPROVERS) {
    throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid resume.resolved_approvers" });
  }
  return value.map((key) => parseResumeId(key, "resume.resolved_approvers"));
}

function parseResumeSignal(
  value: unknown,
  kind: ProjectRunExecuteRequest["kind"],
): WorkflowResumeSignal {
  if (kind !== "workflow") {
    throw INPUT_VALIDATION_FAILED.create({ detail: "Only workflow runs can be resumed" });
  }
  if (!isRecord(value)) throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid resume" });
  switch (value.type) {
    case "approval": {
      if (typeof value.approved !== "boolean") {
        throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid resume.approved" });
      }
      return {
        type: "approval",
        node_id: parseResumeId(value.node_id, "resume.node_id"),
        approved: value.approved,
        approver: parseResumeId(value.approver, "resume.approver"),
        ...(value.resolved_approvers === undefined ? {} : {
          resolved_approvers: parseResolvedApprovers(value.resolved_approvers),
        }),
        ...(value.data === undefined ? {} : { data: value.data }),
        ...parseResumeWaitId(value.wait_id),
        // An empty comment is valid, as on the control plane's resume route.
        ...(value.comment === undefined ? {} : {
          comment: parseBoundedString(value.comment, "resume.comment", {
            minLength: 0,
            maxLength: RESUME_COMMENT_MAX_LENGTH,
          }),
        }),
      };
    }
    case "event":
      return {
        type: "event",
        name: parseResumeId(value.name, "resume.name"),
        ...(value.payload === undefined ? {} : { payload: value.payload }),
        ...parseResumeWaitId(value.wait_id),
      };
    case "deadline":
      return { type: "deadline", ...parseResumeWaitId(value.wait_id) };
    case "child_run":
      return { type: "child_run", wait_id: parseResumeId(value.wait_id, "resume.wait_id") };
    case "manual":
      return { type: "manual" };
    default:
      throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid resume.type" });
  }
}

function sanitizePathSegment(value: string, fallback: string): string {
  const normalized = value
    .replace(/^eval:/, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|(?<!-)-+$/g, "")
    .slice(0, 120);
  return normalized || fallback;
}

function buildEvalReportPath(report: EvalReport, request: ProjectRunExecuteRequest): string {
  const evalId = sanitizePathSegment(report.definitionId || request.target, "eval");
  const runId = sanitizePathSegment(request.runId, "run");
  return `evals/reports/${evalId}/${runId}.json`;
}

// Capture before project code can replace the process-wide serializer.
const capturedArtifactJsonStringify = JSON.stringify.bind(JSON);

function serializeEvalReportFile(report: EvalReport, reportPath: string): string {
  return `${capturedArtifactJsonStringify({ __proto__: null, ...report, reportPath }, null, 2)}\n`;
}

async function createEvalReportArtifact(
  path: string,
  content: string,
): Promise<Record<string, unknown>> {
  return {
    __proto__: null,
    kind: "eval-report",
    path,
    contentType: "application/json",
    size_bytes: utf8ByteLength(content),
    sha256: await computeHash(content),
  };
}

function getRunId(pathname: string): string | null {
  return EXECUTE_PATH_REGEX.exec(pathname)?.[1] ?? null;
}

function stripTargetPrefix(target: string, prefix: "task:" | "workflow:" | "tool:"): string {
  return target.slice(prefix.length);
}

/** A failure's message, read without the live global Error; never throws. */
function errorMessage(error: unknown): string {
  return getErrorMessage(error);
}

/**
 * A workflow input that failed its inputSchema, as a failed run carrying
 * `INPUT_VALIDATION_FAILED` and the validation errors.
 * Any other error yields `null`.
 */
function createInputValidationFailure(
  error: unknown,
  durationMs: number,
): ProjectRunExecuteResponse | null {
  if (!(error instanceof VeryfrontError) || error.slug !== "input-validation-failed") return null;
  const context = error.context;
  const errors: SchemaValidationError[] | undefined = readSchemaValidationErrors(
    typeof context === "object" && context !== null
      ? (context as { errors?: unknown }).errors
      : undefined,
  );
  if (!errors) return null;
  return {
    success: false,
    error: error.message,
    error_code: INPUT_VALIDATION_FAILED_CODE,
    error_detail: { errors },
    logs: null,
    duration_ms: durationMs,
  };
}

/** Keep artifact identity outside the shared prototype graph during wire serialization. */
function serializeRunResponseEnvelope(response: ProjectRunExecuteResponse): string {
  const envelope = { __proto__: null, ...response };
  if (ArrayIsArray(envelope.artifacts)) {
    envelope.artifacts = ObjectSetPrototypeOf(
      primordialArrayMap(
        envelope.artifacts!,
        (artifact) =>
          typeof artifact === "object" && artifact !== null && !ArrayIsArray(artifact)
            ? { __proto__: null, ...artifact }
            : artifact,
      ),
      null,
    );
  }
  return serializeRunOutput(envelope) ?? "null";
}

/**
 * Applies the run output limit before a response is sent.
 * A successful result over the limit becomes an OUTPUT_TOO_LARGE failure without the result; a
 * failed response drops an oversized result and keeps its own error. Nothing is truncated.
 */
function enforceRunOutputLimit(response: ProjectRunExecuteResponse): {
  response: ProjectRunExecuteResponse;
  wireJson: string;
} {
  if (!("result" in response)) {
    return { response, wireJson: serializeRunResponseEnvelope(response) };
  }
  // Serialize once: the checked serialization is the one sent, so a result whose `toJSON`
  // or getters change between serializations cannot slip past the limit.
  const serialized = serializeRunOutput(response.result);
  const tooLarge = checkRunOutputBytes(measureSerializedRunOutputBytes(serialized));
  if (!tooLarge) {
    const safeResponse = {
      ...response,
      result: serialized === undefined ? undefined : parseSerializedRunOutput(serialized),
    };
    // Emit the exact bytes that were measured. Re-serializing the parsed copy can grow it,
    // for example `JSON.rawJSON("1e20")` is 4 bytes checked but 21 bytes once parsed.
    const { result: _checked, ...envelope } = response;
    return {
      response: safeResponse,
      wireJson: withSerializedResult(serializeRunResponseEnvelope(envelope), serialized),
    };
  }

  const { result: _oversized, ...withoutResult } = response;
  const safeResponse = response.success
    ? {
      ...withoutResult,
      success: false,
      error: tooLarge.message,
      error_code: tooLarge.code,
      error_detail: tooLarge.detail,
    }
    : withoutResult;
  return { response: safeResponse, wireJson: serializeRunResponseEnvelope(safeResponse) };
}

/** Appends an already serialized `result` member to a serialized response envelope. */
function withSerializedResult(envelopeJson: string, serializedResult: string | undefined): string {
  if (serializedResult === undefined) return envelopeJson;
  const member = `"result":${serializedResult}`;
  return envelopeJson === "{}" ? `{${member}}` : `${envelopeJson.slice(0, -1)},${member}}`;
}

function createExecutionFailure(error: unknown, durationMs: number): ProjectRunExecuteResponse {
  return {
    success: false,
    error: errorMessage(error),
    logs: null,
    duration_ms: durationMs,
  };
}

/**
 * Build the Redis key prefix for one project's durable workflow state on one
 * runtime target.
 *
 * Hosted project runtimes share a single Redis instance, so every durable
 * workflow key must be namespaced per project and runtime target. Without this
 * isolation the approval decision claim recovery scan in one runtime can
 * enumerate and resume runs that belong to a different project, environment,
 * or preview branch. Characters outside a conservative allowlist are escaped
 * so distinct identifiers cannot produce colliding prefixes or Redis SCAN
 * glob metacharacters.
 */
function encodeWorkflowRedisScope(value: string): string {
  let encoded = "";
  for (let index = 0; index < value.length; index++) {
    const codeUnit = ReflectApply(StringPrototypeCharCodeAt, value, [index]) as number;
    const allowed = codeUnit >= 48 && codeUnit <= 57 ||
      codeUnit >= 65 && codeUnit <= 90 ||
      codeUnit >= 97 && codeUnit <= 122 ||
      codeUnit === 45 || codeUnit === 95;
    encoded += allowed
      ? value[index]
      : `.${ReflectApply(NumberPrototypeToString, codeUnit, [16]) as string}.`;
  }
  return encoded;
}

export interface ProjectWorkflowRedisTargetScope {
  canonicalRunId?: string;
  runtimeConfiguration?: RuntimeConfigurationReference;
  runtimeTargetKind?: ProjectRunExecuteRequest["runtimeTargetKind"];
  runtimeTargetEnvironmentId?: string | null;
  runtimeTargetBranchId?: string | null;
}

/**
 * Reduce a runtime target selection to its one canonical form.
 *
 * `runtimeTargetKind` is optional on the wire and an omitted kind means the
 * default branch, exactly as `resolveControlPlaneBranchBinding` treats it. The
 * identifier fields are also only meaningful for the kind that owns them. If
 * either were encoded verbatim, two wire representations of the same target
 * would derive different Redis namespaces and approval recovery started under
 * one representation could not see runs waiting under the other.
 */
function canonicalWorkflowRedisTarget(
  target: ProjectWorkflowRedisTargetScope,
): { kind: string; environmentId: string; branchId: string } {
  const kind = target.runtimeTargetKind ?? "main_branch";
  return {
    kind,
    environmentId: kind === "environment" ? target.runtimeTargetEnvironmentId ?? "" : "",
    branchId: kind === "preview_branch" ? target.runtimeTargetBranchId ?? "" : "",
  };
}

export function projectWorkflowRedisPrefix(
  projectId: string,
  target: ProjectWorkflowRedisTargetScope = {},
): string {
  const canonical = canonicalWorkflowRedisTarget(target);
  const projectScope = encodeWorkflowRedisScope(projectId);
  const targetKind = encodeWorkflowRedisScope(canonical.kind);
  const environmentScope = encodeWorkflowRedisScope(canonical.environmentId);
  const branchScope = encodeWorkflowRedisScope(canonical.branchId);
  const prefix =
    `vf:workflow:project:${projectScope}:target:${targetKind}:environment:${environmentScope}:branch:${branchScope}:`;
  if (target.runtimeConfiguration === undefined) return prefix;
  const reference = snapshotRuntimeConfigurationReference(target.runtimeConfiguration);
  const run = parseCanonicalProjectRunId(target.canonicalRunId);
  if (
    !run || reference.projectId !== projectId || canonical.kind !== "environment" ||
    reference.environmentId !== canonical.environmentId || target.runtimeTargetBranchId != null
  ) {
    throw INPUT_VALIDATION_FAILED.create({
      detail: "Captured workflow persistence scope mismatch",
    });
  }
  // Retries and resumes reuse this namespace. Neither current deployment selection nor attempt IDs belong here.
  return `${prefix}release:${encodeWorkflowRedisScope(reference.releaseId)}:deployment:${
    encodeWorkflowRedisScope(reference.deploymentId)
  }:configuration:${encodeWorkflowRedisScope(reference.configurationId)}:run:${
    encodeWorkflowRedisScope(run)
  }:`;
}

export function projectWorkflowRedisConfig(
  projectId: string,
  target: ProjectWorkflowRedisTargetScope = {},
): {
  prefix: string;
  streamKey: string;
  groupName: string;
} {
  if (!projectId) {
    throw INPUT_VALIDATION_FAILED.create({
      detail: "Durable workflow persistence requires a project scope",
    });
  }

  const prefix = projectWorkflowRedisPrefix(projectId, target);
  return {
    prefix,
    streamKey: `${prefix}stream`,
    groupName: `${prefix}workers`,
  };
}

/**
 * Where retention looks for stores on the Redis that `projectWorkflowRedisUrl` selects.
 *
 * The host Redis holds every project's stores. A captured workflow's Redis is the project's own
 * credential, so its sweep stays inside that project's namespace.
 */
export function projectWorkflowRetentionPrefix(
  projectId: string,
  target: ProjectWorkflowRedisTargetScope = {},
): string {
  if (target.runtimeConfiguration === undefined) return PROJECT_WORKFLOW_STORE_PREFIX;
  return `${PROJECT_WORKFLOW_STORE_PREFIX}${encodeWorkflowRedisScope(projectId)}:`;
}

/** Captured workflows may use only their installed project's persisted-state credential. */
export function projectWorkflowRedisUrl(
  projectId: string,
  target: ProjectWorkflowRedisTargetScope = {},
): string | undefined {
  if (target.runtimeConfiguration === undefined) {
    return getHostEnv("REDIS_URL")?.trim() || undefined;
  }
  // Validate the complete retained namespace before reading any project credential.
  projectWorkflowRedisPrefix(projectId, target);
  const identity = getTrustedProjectEnvIdentity();
  if (
    identity?.projectId !== projectId ||
    identity.environmentId !== target.runtimeConfiguration.environmentId
  ) {
    throw INPUT_VALIDATION_FAILED.create({
      detail: "Captured workflow environment scope is unavailable",
    });
  }
  return getProjectEnv("REDIS_URL")?.trim() || undefined;
}

async function createRuntimeWorkflowClient(
  config: WorkflowClientConfig | undefined,
  options: { projectId: string } & ProjectWorkflowRedisTargetScope,
): Promise<WorkflowClientView> {
  const clientConfig = withRuntimeStepRegistries(config);
  const redisUrl = projectWorkflowRedisUrl(options.projectId, options);
  if (!redisUrl) {
    return Object.assign(createWorkflowClient(clientConfig), {
      statePersistence: "ephemeral" as const,
    });
  }

  const backend = new RedisBackend({
    url: redisUrl,
    ...projectWorkflowRedisConfig(options.projectId, options),
    debug: config?.debug,
  });
  if (backend.initialize) {
    await backend.initialize();
  }
  // Run state has no TTL; at most one sweep an hour per Redis server and scope deletes finished
  // runs. The sweep runs in the background and never throws.
  const retentionScope = projectWorkflowRetentionPrefix(options.projectId, options);
  void sweepExpiredWorkflowRunsWhenDue(
    workflowRetentionSweepKey(redisUrl, retentionScope),
    redisWorkflowRetentionStores(redisUrl, retentionScope),
    Date.now(),
  );

  return Object.assign(createWorkflowClient({ ...clientConfig, backend, debug: config?.debug }), {
    statePersistence: "durable" as const,
    persistsEventWaits: hasEventWaitSupport(backend),
  });
}

function withRuntimeStepRegistries(config?: WorkflowClientConfig): WorkflowClientConfig {
  return {
    ...config,
    executor: {
      ...config?.executor,
      stepExecutor: {
        ...config?.executor?.stepExecutor,
        agentRegistry: config?.executor?.stepExecutor?.agentRegistry ?? agentRegistry,
        toolRegistry: config?.executor?.stepExecutor?.toolRegistry ?? toolRegistry,
      },
    },
  };
}

interface TaskDeadlineControl {
  signal: AbortSignal;
  throwIfExpired(): void;
}

async function runWhileActive<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const result = await operation();
  signal.throwIfAborted();
  return result;
}

async function executeTaskRun(
  request: ProjectRunExecuteRequest,
  execute: (control?: TaskDeadlineControl) => Promise<ProjectRunExecuteResponse>,
  clock: TaskDeadlineClock,
  acknowledgeStop?: (recheckCancellation?: boolean) => Promise<void>,
): Promise<ProjectRunExecuteResponse> {
  let execution: Promise<ProjectRunExecuteResponse> | undefined;
  const acknowledgeSettlement = async () =>
    execution !== undefined
      ? primordialPromiseThen(
        execution,
        (result) => acknowledgeStop?.(!result.success),
        () => acknowledgeStop?.(true),
      )
      : acknowledgeStop?.(true);
  if (!request.deadlineAt) {
    execution = execute();
    try {
      return await execution;
    } finally {
      await acknowledgeSettlement();
    }
  }
  const deadline = TaskDateParse(request.deadlineAt);
  const controller = new TaskAbortController();
  let expired = false;
  const signal = controller.signal;
  const error = TIMEOUT_ERROR.create({
    detail: request.kind === "tool"
      ? "Tool exceeded its execution deadline. Tool code that ignores cancellation may keep running."
      : "Task exceeded its execution deadline; non-cooperative task code may continue inside the runtime process",
  });
  let timer: ReturnType<TaskDeadlineClock["setTimer"]> | undefined;
  // The abort reason and the thrown value are the same error: once the signal
  // is aborted, the catch below knows the deadline, not the task, failed.
  const expire = () => {
    expired = true;
    ReflectApply(TaskAbort, controller, [error]);
    return error;
  };
  const control: TaskDeadlineControl = {
    signal,
    throwIfExpired() {
      if (clock.now() >= deadline) throw expire();
    },
  };
  try {
    control.throwIfExpired();
    const expiration = new Promise<never>((_resolve, reject) => {
      const arm = () => {
        const remaining = deadline - clock.now();
        if (remaining <= 0) {
          reject(expire());
        } else {
          timer = clock.setTimer(arm, Math.min(remaining, MAX_TIMER_DELAY_MS));
        }
      };
      arm();
    });
    execution = execute(control);
    const result = await Promise.race([expiration, execution]);
    control.throwIfExpired();
    return result;
  } catch (error_) {
    if (!expired && clock.now() >= deadline) expire();
    if (!expired) throw error_;
    return { success: false, error: error.message, error_code: "RUN_TIMEOUT" };
  } finally {
    clock.clearTimer(timer);
    // Fix the outcome before status I/O. A timeout does not prove execution stopped.
    if (expired && execution !== undefined) {
      void primordialPromiseCatch(acknowledgeSettlement(), () => {});
    } else {
      await acknowledgeSettlement();
    }
  }
}

type TaskExecutionLifecycle = {
  started(): Promise<void>;
  finished(success: boolean): Promise<void>;
};

type DiscoveredRun = {
  task: RunTaskOptions["task"];
  input: unknown;
  config: Record<string, unknown>;
  runChild?: RunTaskOptions["runChild"];
};

/**
 * Whether the runner's check of `inputSchema` runs the very validator `execute` parses with, so
 * handing its result over replaces that parse rather than skipping it.
 *
 * The runner calls `safeParse` on a contract schema, which is the parser the execute captured from
 * the same object. It checks any other declaration — a raw JSON Schema, a `dynamicTool`'s
 * `inputSchemaJson` — with a compiled JSON Schema validator instead, which admits input the
 * execute's own parser rejects: `{}` accepts null and primitives that a `dynamicTool` refuses as
 * "input must be a non-null object". Such a tool keeps its own parsing step, so a direct run calls
 * project code with exactly the arguments a normal tool call would.
 */
function runnerValidatesAsExecuteWould(execute: unknown, inputSchema: unknown): boolean {
  const selfParsing = readSelfParsingExecute(execute);
  if (selfParsing?.parse === undefined) return false;
  return inputSchema === selfParsing.inputSchema && isCallableContractSchema(inputSchema);
}

/** Adapt a source tool to the task runner without granting task configuration or child runs. */
function resolveToolRun(
  request: ProjectRunExecuteRequest,
  discovery: DiscoveryResult,
  signal: AbortSignal,
): DiscoveredRun | ProjectRunExecuteResponse {
  const toolId = stripTargetPrefix(request.target, "tool:");
  const tool = discovery.tools.get(toolId);
  // An agent-owned tool is invisible outside its owner's context, so a direct run answers for it
  // exactly as it does for a tool that does not exist: a caller cannot probe for another agent's
  // owned tools.
  if (!tool || tool.ownerAgentId !== undefined) {
    return { success: false, error: `Tool not found: ${toolId}`, logs: null, duration_ms: 0 };
  }
  if (tool.approval) {
    // A direct run has no approval channel. Report the published approvers or
    // per-call marker without invoking project code to decide the policy.
    return {
      success: false,
      error: `Tool "${toolId}" requires approval and cannot be run directly`,
      error_code: TOOL_APPROVAL_REQUIRED_CODE,
      error_detail: { approval: describeToolApproval(tool.approval) },
      logs: null,
      duration_ms: 0,
    };
  }
  // Omitted arguments still go through input validation, even on a run with config. An explicit
  // null is a supplied argument, not an omission: the request contract carries any JSON value, and
  // a tool whose schema admits null is called with it rather than with a substituted object.
  const input = request.input === undefined ? {} : request.input;
  // A dynamic tool may declare only a JSON Schema, which its own parser does not check. Validate
  // against it so such a tool still refuses mismatched input before it runs.
  const inputSchema = tool.inputSchema ?? tool.inputSchemaJson;
  // A tool() or dynamicTool() parses its own input inside execute. Validating with the same schema
  // first and handing that result over keeps a stateful transform or default to a single run, as an
  // agent call does; without the handover the schema would compose twice.
  const handsParse = runnerValidatesAsExecuteWould(tool.execute, inputSchema);
  // A dynamic tool declares its result contract in outputSchemaJson only. Carrying it here keeps
  // the run's output schema identity and violation reporting on such a tool.
  const outputSchema = tool.outputSchema ?? tool.outputSchemaJson;
  const definition: TaskDefinition = {
    name: tool.id,
    description: tool.description,
    ...(inputSchema === undefined ? {} : { inputSchema }),
    ...(outputSchema === undefined ? {} : { outputSchema }),
    // Pass the original arguments as agents do, so a tool that parses them itself sees the call as
    // made; the runner's parse of this exact input is handed over so it is not repeated.
    run: async (ctx) => {
      if (handsParse) provideParsedToolInput(tool, input, ctx.input);
      return await tool.execute(input, {
        runId: request.runId,
        projectId: request.projectId,
        abortSignal: signal,
      });
    },
  };
  return { task: { id: tool.id, name: tool.id, definition }, input, config: {} };
}

function resolveTaskRun(
  request: ProjectRunExecuteRequest,
  discovery: DiscoveryResult,
  runChild: RunTaskOptions["runChild"],
): DiscoveredRun | ProjectRunExecuteResponse {
  const taskId = stripTargetPrefix(request.target, "task:");
  if (taskId === "knowledge-ingest") {
    throw NOT_SUPPORTED.create({
      detail: "Knowledge ingest must be executed through the knowledge ingest executor",
    });
  }
  const task = findProjectRuntimeTask(discovery, taskId);
  if (!task) {
    return { success: false, error: `Task not found: ${taskId}`, logs: null, duration_ms: 0 };
  }
  return { task, input: request.input, config: request.config ?? {}, runChild };
}

function observeTaskDefinition(
  executionDefinition: TaskDefinition,
  taskSignal: AbortSignal,
  lifecycle?: TaskExecutionLifecycle,
): TaskDefinition {
  const run = executionDefinition.run;
  return lifecycle
    ? {
      ...executionDefinition,
      run: async (...args: Parameters<typeof run>) => {
        await lifecycle.started();
        // Persistence awaited before entry; cancellation during it must not enter project code.
        if (isAbortSignalAborted(taskSignal)) throw getProjectRunObservationAbortReason(taskSignal);
        let success = false;
        try {
          const value = await IntrinsicReflectApply(run, executionDefinition, args);
          success = true;
          return value;
        } finally {
          // An abort is not settlement evidence and terminal runs reject new observations.
          if (!isAbortSignalAborted(taskSignal)) await lifecycle.finished(success);
        }
      },
    }
    : executionDefinition;
}

async function executeDiscoveredTaskRun(options: {
  request: ProjectRunExecuteRequest;
  ctx: HandlerContext;
  signal: AbortSignal;
  deps: ProjectRunExecuteHandlerDeps;
  control?: TaskDeadlineControl;
  runChild: ReturnType<typeof createTaskChildRunner>;
  onCompleted?: () => void;
  onExecutionOwned?: () => void;
  captureSchemas?: HostSchemaCapture;
  lifecycle?: TaskExecutionLifecycle;
}): Promise<ProjectRunExecuteResponse> {
  const {
    request,
    ctx,
    signal,
    deps,
    control,
    onCompleted,
    onExecutionOwned,
    captureSchemas,
    lifecycle,
  } = options;
  if (request.kind !== "tool") assertProjectModulesRunHere("Tasks");
  const discovery = await deps.ensureProjectDiscovery(ctx);
  const resolved = request.kind === "tool"
    ? resolveToolRun(request, discovery, signal)
    : resolveTaskRun(request, discovery, options.runChild);
  if ("success" in resolved) return resolved;
  control?.throwIfExpired();
  const { task, input, config, runChild } = resolved;
  const definition = captureTaskDefinition(task.definition);
  const pinInput = captureSchemas ? captureRunSchemaValidation(definition.inputSchema) : undefined;
  const pinOutput = captureSchemas
    ? captureRunSchemaValidation(definition.outputSchema)
    : undefined;
  const schemas = captureSchemas ? await captureSchemas(definition, signal) : undefined;
  const executionDefinition = schemas
    ? {
      ...definition,
      inputSchema: pinInput!(schemas.input),
      outputSchema: pinOutput!(schemas.output),
    }
    : definition;
  const observedDefinition = observeTaskDefinition(executionDefinition, signal, lifecycle);
  const result = await deps.runTask({
    task: { id: task.id, name: task.name, definition: observedDefinition },
    targetKind: request.kind === "tool" ? "tool" : "task",
    onExecutionStarted: onExecutionOwned,
    ...(runChild === undefined ? {} : { runChild }),
    ...(request.attempt === undefined ? {} : { attempt: request.attempt }),
    config,
    input,
    runId: request.runId,
    projectId: request.projectId,
    environmentId: request.runtimeTargetEnvironmentId === undefined
      ? ctx.environmentId
      : request.runtimeTargetEnvironmentId ?? undefined,
    // The control plane aborts its request when the run is cancelled; the
    // task sees that, or its deadline, as ctx.signal and can stop cooperatively.
    signal,
    debug: ctx.debug,
  }, schemas);

  if (result.success && !signal.aborted) onCompleted?.();

  return taskRunResponse(result);
}

function taskRunResponse(result: TaskRunResult): ProjectRunExecuteResponse {
  return {
    success: result.success,
    result: result.result,
    error: result.error,
    ...(result.errorCode === undefined ? {} : { error_code: result.errorCode }),
    ...(result.errorDetail === undefined ? {} : { error_detail: result.errorDetail }),
    duration_ms: result.durationMs,
    logs: null,
    ...(result.retryable ? { retryable: true as const } : {}),
    // Omitted rather than null, so a schema-less task response is byte-identical to before.
    ...(result.inputSchemaSha256 ? { input_schema_sha256: result.inputSchemaSha256 } : {}),
    ...(result.outputSchemaSha256 ? { output_schema_sha256: result.outputSchemaSha256 } : {}),
    ...(result.schemaViolation ? { schema_violation: result.schemaViolation } : {}),
  };
}

interface WorkflowWaitControls {
  releasedKeys: string[] | undefined;
  pollingStopped: AbortSignal | undefined;
  cancelRun: (() => Promise<void>) | undefined;
}

async function inspectWaitingWorkflowRun(
  client: WorkflowClientView,
  runId: string,
  run: WorkflowRunView,
  deps: ProjectRunExecuteHandlerDeps,
  polling: WorkflowWaitPollingState,
  releasedKeys: string[] | undefined,
): Promise<void> {
  if (client.statePersistence !== "durable") {
    polling.result = run;
    return;
  }
  const parked = await readPendingWaits(client, runId, run);
  if (isManualPause(run, parked)) {
    polling.result = run;
    return;
  }
  const keys = waitKeys(parked);
  // A backend without event waits saves no record for a `waitForEvent()`
  // or `delay()`, so nothing can ever resume the run: fail it instead of
  // polling until the status timeout. An approval pause still saves its
  // record on such a backend, so a slow write there is only awaited.
  if (hasUnpersistedWorkflowWait(client, run, keys, polling, deps)) {
    await client.cancel(runId);
    polling.result = {
      status: "failed",
      output: run.output,
      error: { message: UNPERSISTED_EVENT_WAIT_ERROR },
    };
    return;
  }
  const settled = hasSettledWorkflowWait(keys, releasedKeys, polling.previousKeys);
  if (settled) {
    polling.result = run;
    return;
  }
  polling.previousKeys = keys;
}

async function pollWorkflowRun(
  client: WorkflowClientView,
  runId: string,
  signal: AbortSignal,
  deps: ProjectRunExecuteHandlerDeps,
  polling: WorkflowWaitPollingState,
  controls: WorkflowWaitControls,
): Promise<void> {
  const run = await client.getRun(runId);
  if (!run) throw RESOURCE_NOT_FOUND.create({ detail: `Workflow run not found: ${runId}` });

  // A waiting run is resumable, so an aborted request cancels it too.
  if (isAbortSignalAborted(signal) && !isTerminalWorkflowStatus(run.status)) {
    await (controls.cancelRun ? controls.cancelRun() : client.cancel(runId));
    polling.result = {
      status: "cancelled",
      output: run.output,
      error: { message: "Workflow run cancelled" },
    };
    return;
  }

  if ((controls.pollingStopped !== undefined && isAbortSignalAborted(controls.pollingStopped))) {
    throw TIMEOUT_ERROR.create({ detail: `Workflow run timed out: ${runId}` });
  }

  if (isTerminalWorkflowStatus(run.status)) {
    polling.result = run;
    return;
  }

  if (run.status === "waiting") {
    await inspectWaitingWorkflowRun(client, runId, run, deps, polling, controls.releasedKeys);
    if (polling.result !== undefined) return;
  } else {
    polling.previousKeys = undefined;
    polling.parkedOnNothingSince = undefined;
  }

  if (deps.now() >= polling.deadline) {
    throw TIMEOUT_ERROR.create({ detail: `Workflow run timed out: ${runId}` });
  }

  await deps.sleep(DEFAULT_WORKFLOW_STATUS_POLL_INTERVAL_MS);
}

/**
 * Polls a workflow run until it settles. When the control plane aborts the
 * request (the run was cancelled), the workflow run is cancelled instead of
 * being polled to completion.
 *
 * The runtime marks a run `waiting` before it saves the approvals and event
 * waits it pauses on, so a durable `waiting` counts as a pause only once it
 * names at least one pending wait and the same waits on two consecutive polls.
 * A pause reported earlier would name no wait, or only some of several
 * parallel waits. `releasedKeys` are the waits a resume just released: the
 * run may still read `waiting` on them while the resumed execution catches up.
 */
async function waitForWorkflowResult(
  client: WorkflowClientView,
  runId: string,
  signal: AbortSignal,
  deps: ProjectRunExecuteHandlerDeps,
  releasedKeys?: string[],
  pollingStopped?: AbortSignal,
  cancelRun?: () => Promise<void>,
): Promise<WorkflowRunView> {
  const deadline = deps.now() + DEFAULT_WORKFLOW_STATUS_TIMEOUT_MS;
  const polling: WorkflowWaitPollingState = {
    deadline,
    result: undefined,
    previousKeys: undefined,
    parkedOnNothingSince: undefined,
  };

  const controls: WorkflowWaitControls = { releasedKeys, pollingStopped, cancelRun };
  while (true) {
    await pollWorkflowRun(client, runId, signal, deps, polling, controls);
    if (polling.result !== undefined) return polling.result;
  }
}

/** True when a `waiting` run is parked on an approval node, whose record every durable backend saves. */
function isParkedOnApproval(run: WorkflowRunView): boolean {
  return (run.currentNodes ?? []).some((nodeId) => {
    const input = run.nodeStates?.[nodeId]?.input;
    return typeof input === "object" && input !== null &&
      (input as { type?: unknown }).type === "approval";
  });
}

interface PendingWorkflowWaits {
  approvals: NonNullable<WorkflowRunView["pendingApprovals"]>;
  eventWaits: WorkflowEventWaitView[];
  childRunWaits: Array<{ nodeId: string; runIds: string[]; waitInstanceId: string }>;
}

function isPendingWait(entry: { status?: string }): boolean {
  return entry.status === undefined || entry.status === "pending";
}

/** The approvals and event waits (including `delay()`) a run is still parked on. */
async function readPendingWaits(
  client: WorkflowClientView,
  runId: string,
  run: WorkflowRunView,
): Promise<PendingWorkflowWaits> {
  const childRunWaits = (run.currentNodes ?? []).flatMap((nodeId) => {
    const state = run.nodeStates?.[nodeId];
    const input = state?.input as { type?: unknown; runIds?: unknown } | undefined;
    if (
      input?.type !== "child_run" ||
      !Array.isArray(input.runIds) || input.runIds.length === 0 ||
      input.runIds.some((runId) => typeof runId !== "string" || runId.length === 0) ||
      typeof state?._waitInstanceId !== "string" || state._waitInstanceId.length === 0
    ) return [];
    return [{
      nodeId,
      runIds: input.runIds as string[],
      waitInstanceId: state._waitInstanceId,
    }];
  });
  return {
    approvals: (run.pendingApprovals ?? []).filter(isPendingWait),
    eventWaits: (await client.getPendingEventWaits?.(runId) ?? []).filter(isPendingWait),
    childRunWaits,
  };
}

function deadlineMs(value: Date | string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const ms = new Date(value).getTime();
  return NumberIsFinite(ms) ? ms : undefined;
}

/**
 * What a durably paused run is parked on: the approval nodes still pending,
 * the events it awaits (a `delay()` exposes no internal event name), the
 * earliest deadline among them, which the control plane uses to dispatch the
 * run again when nothing else will (#2110), and the id of this boundary.
 */
async function describeWorkflowWait(
  parked: PendingWorkflowWaits,
  responseSchemas?: Record<string, JsonSchema | null>,
): Promise<WorkflowWaitingDetails> {
  const { approvals, eventWaits } = parked;
  const deadlines = [...approvals, ...eventWaits]
    .map((entry) => deadlineMs(entry.expiresAt))
    .filter((deadline): deadline is number => deadline !== undefined);
  const events = eventWaits
    .filter((wait) => wait.waitKind === "event")
    .map((wait) => wait.eventName);

  return {
    ...(approvals.length
      ? {
        pending_approvals: approvals.map((approval) => approval.nodeId),
        approval_approvers: approvals.map(({ nodeId, approvers }) => ({
          node_id: nodeId,
          approvers: approvers ?? [],
        })),
      }
      : {}),
    ...(events.length ? { event: events[0], events } : {}),
    ...(deadlines.length ? { resume_at: new Date(Math.min(...deadlines)).toISOString() } : {}),
    ...(responseSchemas ? { approval_response_schemas: responseSchemas } : {}),
    ...describeApprovalRequests(approvals),
    wait_id: await waitBoundaryId(parked),
  };
}

/** The control plane withholds a larger payload too; this bound keeps the pause report small. */
const MAX_APPROVAL_PAYLOAD_BYTES = 65_536;

/** Each pending approval's message and payload, keyed by node id, for its Approval card (#5671). */
function describeApprovalRequests(
  approvals: PendingWorkflowWaits["approvals"],
): Pick<WorkflowWaitingDetails, "approval_requests"> {
  const entries = approvals.flatMap((approval) => {
    const message = typeof approval.message === "string" && approval.message.trim()
      ? approval.message
      : undefined;
    let payload = approval.payload;
    try {
      const encoded = payload === undefined ? undefined : JSON.stringify(payload);
      if (
        encoded === undefined ||
        new TextEncoder().encode(encoded).byteLength > MAX_APPROVAL_PAYLOAD_BYTES
      ) payload = undefined;
    } catch {
      payload = undefined;
    }
    if (message === undefined && payload === undefined) return [];
    return [
      [approval.nodeId, {
        ...(message !== undefined ? { message } : {}),
        ...(payload !== undefined ? { payload } : {}),
      }] as const,
    ];
  });
  // Own properties even for a node id such as `__proto__`.
  return entries.length ? { approval_requests: Object.fromEntries(entries) } : {};
}

/**
 * The `responseSchema` of each pending approval, keyed by node id, or undefined
 * when there is no approval or no way to read the schemas. A schema that cannot
 * be reported is withheld as `null` rather than left out: no entry tells the
 * control plane the node declares none, and it would refuse the node's answer.
 */
async function describeApprovalResponseSchemas(
  client: WorkflowClientView,
  runId: string,
  approvals: PendingWorkflowWaits["approvals"],
): Promise<Record<string, JsonSchema | null> | undefined> {
  const manager = client.getApprovalManager?.();
  if (!approvals.length || !manager?.getResponseSchema) return undefined;
  const schemas: Record<string, JsonSchema | null> = {};
  // An own entry for every node id, `__proto__` included: assignment would call Node's inherited setter.
  const report = (nodeId: string, schema: JsonSchema | null) =>
    Object.defineProperty(schemas, nodeId, {
      value: schema,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  for (const approval of approvals) {
    try {
      const schema = await manager.getResponseSchema(runId, approval.id);
      if (!schema) continue;
      report(approval.nodeId, null);
      const jsonSchema = publishedApprovalResponseSchema(
        schema,
        (bytes) =>
          serverLogger.warn("[project-run-execute] Approval responseSchema too large to report", {
            runId,
            nodeId: approval.nodeId,
            bytes,
          }),
      );
      if (!jsonSchema) continue;
      report(approval.nodeId, jsonSchema);
    } catch (error) {
      report(approval.nodeId, null);
      serverLogger.warn("[project-run-execute] Could not report an approval responseSchema", {
        runId,
        nodeId: approval.nodeId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return schemas;
}

function childRunDependencies(parked: PendingWorkflowWaits): WorkflowWaitingDependency[] {
  return parked.childRunWaits.flatMap(({ nodeId, runIds }) =>
    runIds.map((runId) => ({
      kind: "run" as const,
      run_id: runId,
      correlation: { kind: "workflow_node" as const, id: nodeId },
    }))
  );
}

/**
 * The approval and wait records a run is parked on. A later pause, even on
 * the same node (a loop), creates new records, so the keys change with it.
 */
function waitKeys({ approvals, eventWaits, childRunWaits }: PendingWorkflowWaits): string[] {
  return [
    ...approvals.map((approval) => `approval:${approval.id}`),
    ...eventWaits.map(eventWaitKey),
    ...childRunWaits.flatMap(({ runIds, waitInstanceId }) =>
      runIds.map((runId) => `child:${waitInstanceId}:${runId}`)
    ),
  ].sort((left, right) => left.localeCompare(right));
}

function eventWaitKey(wait: WorkflowEventWaitView): string {
  const identity = wait.id ?? `${wait.nodeId}:${wait.eventName}`;
  return `wait:${identity}`;
}

function sameKeys(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((key, index) => key === right[index]);
}

function isParkedOnNothing(
  { approvals, eventWaits, childRunWaits }: PendingWorkflowWaits,
): boolean {
  return approvals.length === 0 && eventWaits.length === 0 && childRunWaits.length === 0;
}

/**
 * A run paused at a safe boundary on request. A wait pause always names the
 * nodes it is parked on; a manual pause names none and holds no wait record.
 */
function isManualPause(run: WorkflowRunView, parked: PendingWorkflowWaits): boolean {
  return run.status === "waiting" && run.currentNodes !== undefined &&
    run.currentNodes.length === 0 && isParkedOnNothing(parked);
}

async function waitKeyHash(key: string): Promise<string> {
  return (await computeHash(key)).slice(0, WAIT_ID_HASH_LENGTH);
}

/**
 * Identifies a pause by its wait records: one short hash per record, so a
 * decision for one of several parallel waits still matches after another of
 * them was released. A pause on too many records to list falls back to one
 * hash of the whole set.
 */
async function waitBoundaryId(parked: PendingWorkflowWaits): Promise<string> {
  const keys = waitKeys(parked);
  const hashes = await Promise.all(keys.map(waitKeyHash));
  const id = [WAIT_ID_PREFIX, ...hashes].join(".");
  return id.length <= WAIT_ID_MAX_LENGTH ? id : computeHash(keys.join("\n"));
}

/** The wait-record hashes a listed `wait_id` names, or undefined for a whole-set hash. */
function listedWaitHashes(waitId: string): Set<string> | undefined {
  const [prefix, ...hashes] = waitId.split(".");
  return prefix === WAIT_ID_PREFIX ? new Set(hashes) : undefined;
}

/**
 * Matches the runtime's expiry sweeps, which release a wait only once the
 * clock is past its deadline, not at the deadline itself.
 */
function hasDueWait({ approvals, eventWaits }: PendingWorkflowWaits, nowMs: number): boolean {
  return [...approvals, ...eventWaits].some((wait) => {
    const deadline = deadlineMs(wait.expiresAt);
    return deadline !== undefined && deadline < nowMs;
  });
}

/**
 * Deliver the event the run waits on. Resolves with whether a wait was
 * released, or a failure when delivery failed even after one retry of the same
 * buffered envelope. A `buffered` or `run-terminal` outcome released nothing,
 * so the caller reports where the run is now.
 */
async function deliverResumeEvent(
  client: WorkflowClientView,
  runId: string,
  resume: Extract<WorkflowResumeSignal, { type: "event" }>,
): Promise<{ released: boolean } | { failure: string }> {
  if (!client.publishEvent) return { failure: "Workflow client cannot deliver events" };
  const outcome = await client.publishEvent(runId, resume.name, resume.payload);
  if (outcome === "delivered") return { released: true };
  if (outcome !== "delivery-failed") return { released: false };
  if (await client.retryEventDelivery?.(runId, resume.name)) return { released: true };
  return { failure: `Delivering event "${resume.name}" to the workflow run failed` };
}

/**
 * Apply one decision or deadline to the waits the run is parked on. Resolves
 * with whether anything was released, or a failure.
 *
 * A deadline release runs the workflow client's expiry pass for this run
 * only, so it releases this run's due waits and no other run's.
 */
async function applyResumeSignal(
  client: WorkflowClientView,
  runId: string,
  resume: WorkflowWaitResumeSignal,
  parked: PendingWorkflowWaits,
  nowMs: number,
): Promise<{ released: boolean } | { failure: string }> {
  if (resume.type === "child_run") {
    if (!client.resumeChildRuns) {
      return { failure: "Workflow client cannot release child-run waits" };
    }
    return { released: await client.resumeChildRuns(runId, parked.childRunWaits) };
  }
  if (resume.type === "event") return deliverResumeEvent(client, runId, resume);
  if (resume.type === "deadline") {
    if (!client.getApprovalManager || !client.getEventWaitManager) {
      return { failure: "Workflow client cannot release due waits" };
    }
    const released = hasDueWait(parked, nowMs);
    await client.getApprovalManager().checkExpiredApprovals(runId);
    await client.getEventWaitManager().checkExpiredEventWaits(runId);
    return { released };
  }
  const approval = parked.approvals.find((candidate) => candidate.nodeId === resume.node_id);
  if (!approval) return { released: false };
  const decide = resume.approved ? client.approve : client.reject;
  if (!decide) return { failure: "Workflow client cannot decide approvals" };
  try {
    if (resume.resolved_approvers) {
      const manager = client.getApprovalManager?.();
      if (!manager?.[CONTROL_PLANE_DECISION]) {
        return { failure: "Workflow client cannot decide named approvals" };
      }
      const { approved, approver, comment, data } = resume;
      await manager[CONTROL_PLANE_DECISION](runId, approval.id, {
        approved,
        approver,
        comment,
        data,
      }, resume.resolved_approvers);
    } else {
      await decide.call(client, runId, approval.id, resume.approver, resume.comment, resume.data);
    }
  } catch (error) {
    const reason = approvalDataMismatchReason(error);
    if (reason === undefined) throw error;
    // A bad answer does not end the run (veryfront-issue-inbox#5586): nothing was applied, so the
    // approval stays open and the run reports the same wait for the approver to answer again.
    await recordRefusedApprovalAnswer(
      runId,
      resume.node_id,
      reason,
      approvalDataMismatchErrors(error),
    );
    return { released: false };
  }
  return { released: true };
}

/**
 * Put a refused approval answer on the run. `reason` holds validation issue codes only, and
 * `errors` names each refused field by its declared path with a fixed message
 * (veryfront-issue-inbox#5601), so neither the event nor the log repeats the answer. Evidence, not
 * control: a lost write is logged.
 */
async function recordRefusedApprovalAnswer(
  runId: string,
  nodeId: string,
  reason: string,
  errors: ApprovalAnswerError[],
): Promise<void> {
  serverLogger.warn("[project-run-execute] Approval answer refused; the approval stays open", {
    runId,
    nodeId,
    reason,
  });
  const mandatory = getActiveRunEventSinks().mandatory;
  const write = mandatory ? projectRunStepEventWriters.get(mandatory) : undefined;
  if (!write) return;
  try {
    await write({
      type: "RUNTIME_EVENT_RECORDED",
      runtime: "veryfront",
      kind: "workflow_approval_answer_refused",
      value: { node_id: nodeId, reason, ...(errors.length > 0 ? { errors } : {}) },
    });
  } catch (error) {
    serverLogger.warn("[project-run-execute] Refused approval answer was not recorded", {
      runId,
      error: telemetryErrorType(error),
    });
  }
}

/**
 * Whether a decision was issued for a different boundary than the one the run
 * is parked on now: an earlier dispatch applied it and the run moved on before
 * its response reached the control plane. Such a retry reports where the run
 * is and applies nothing, so it cannot decide a later boundary (#2102).
 *
 * An approval or event decision is checked against the waits it targets, so
 * the second of two parallel waits still accepts its decision after the first
 * was released. A deadline releases every due wait, so it applies only while
 * every pending wait belongs to the pause it was scheduled for.
 */
async function isStaleDecision(
  resume: WorkflowWaitResumeSignal,
  parked: PendingWorkflowWaits,
): Promise<boolean> {
  if (resume.wait_id === undefined) return false;
  if (isParkedOnNothing(parked)) return false;
  const named = listedWaitHashes(resume.wait_id);
  if (!named) return resume.wait_id !== await waitBoundaryId(parked);

  const pending = waitKeys(parked);
  const targeted = targetedWaitKeys(resume, parked);
  const hashes = await Promise.all(pending.map(waitKeyHash));
  const isNamed = (key: string) => named.has(hashes[pending.indexOf(key)]!);
  if (resume.type === "child_run") {
    return targeted.length === 0 || !targeted.every(isNamed);
  }
  if (resume.type === "deadline" || targeted.length === 0) return !pending.every(isNamed);
  return !targeted.some(isNamed);
}

/** The pending wait records an approval or event decision would release. */
function targetedWaitKeys(
  resume: WorkflowWaitResumeSignal,
  parked: PendingWorkflowWaits,
): string[] {
  if (resume.type === "child_run") {
    return waitKeys({ approvals: [], eventWaits: [], childRunWaits: parked.childRunWaits });
  }
  if (resume.type === "approval") {
    return parked.approvals
      .filter((approval) => approval.nodeId === resume.node_id)
      .map((approval) => `approval:${approval.id}`);
  }
  if (resume.type === "event") {
    return parked.eventWaits
      .filter((wait) => wait.waitKind === "event" && wait.eventName === resume.name)
      .map(eventWaitKey);
  }
  return [];
}

/**
 * Continue a durable run the control plane re-dispatched under the same run
 * id: apply the approval or event decision (#2102), or release the waits whose
 * deadline passed (#2110), then poll to the next boundary. The decision is
 * applied through the workflow client, exactly as the runtime's own approval
 * route would, so the resumed execution is the same.
 */
async function resumeWaitingWorkflowRun(
  client: WorkflowClientView,
  runId: string,
  resume: WorkflowResumeSignal,
  signal: AbortSignal,
  deps: ProjectRunExecuteHandlerDeps,
  pollingStopped: AbortSignal,
  cancelRun: () => Promise<void>,
  acknowledgePause?: (decisionStopped?: AbortSignal) => Promise<boolean | undefined>,
): Promise<{ run: WorkflowRunView } | { failure: string }> {
  if (client.statePersistence !== "durable") {
    return { failure: "Cannot resume a workflow run without durable workflow persistence" };
  }
  if (resume.type === "manual") {
    return await resumeManuallyPausedRun(
      client,
      runId,
      signal,
      deps,
      pollingStopped,
      cancelRun,
      acknowledgePause,
    );
  }
  const current = await client.getRun(runId);
  if (!current) return { failure: `Workflow run not found: ${runId}` };

  // A re-dispatch that repeats a decision already applied (the previous
  // attempt died after applying it) just reports where the run is now. An
  // older attempt the control plane told to stop may park it meanwhile; that
  // pause continues like a manual resume, which asks the control plane first.
  if (current.status !== "waiting") {
    return await resumeManuallyPausedRun(
      client,
      runId,
      signal,
      deps,
      pollingStopped,
      cancelRun,
      acknowledgePause,
    );
  }

  const parked = await readPendingWaits(client, runId, current);
  // A pause the control plane did not keep (it told a stale attempt to stop) parks the run
  // with no wait. It continues like a manual resume, which asks the control plane first.
  if (isManualPause(current, parked)) {
    return await resumeManuallyPausedRun(
      client,
      runId,
      signal,
      deps,
      pollingStopped,
      cancelRun,
      acknowledgePause,
    );
  }
  if (await isStaleDecision(resume, parked)) {
    return await resumeManuallyPausedRun(
      client,
      runId,
      signal,
      deps,
      pollingStopped,
      cancelRun,
      acknowledgePause,
    );
  }
  // A timed-out request still applies its decision: the timeout reports the
  // run waiting and the recheck dispatch names no decision to apply again.
  if (isAbortSignalAborted(signal)) {
    await cancelRun();
    return { run: { status: "cancelled", error: { message: "Workflow run cancelled" } } };
  }
  const applied = isParkedOnNothing(parked)
    ? { released: true }
    : await applyResumeSignal(client, runId, resume, parked, deps.now());
  if ("failure" in applied) return applied;

  // The decision can resume the run in the background, so the run may still
  // read `waiting` on the boundary it was just released from while the
  // released node completes. Poll past it; a later pause is a new boundary.
  const releasedKeys = applied.released ? waitKeys(parked) : undefined;
  return {
    run: await waitForWorkflowResult(
      client,
      runId,
      signal,
      deps,
      releasedKeys,
      pollingStopped,
      cancelRun,
    ),
  };
}

/**
 * Continue a run paused at a safe boundary under the same run id. The
 * persisted node states carry every completed node, so only the rest runs.
 * The paused execution may still be releasing the run when this dispatch
 * arrives: wait for it to settle, and retry while it still holds the run.
 *
 * The run is still at a boundary, so the attempt asks the control plane
 * before every resume. A duplicate of an earlier resume dispatch, or an
 * attempt whose run was paused again meanwhile, is told to stop and reports
 * the pause instead of releasing it.
 */
async function awaitRunPauseDecision(
  acknowledge: (decisionStopped?: AbortSignal) => Promise<boolean | undefined>,
  signal: AbortSignal,
  deps: Pick<ProjectRunExecuteHandlerDeps, "sleep" | "workflowPauseDecisionTimeoutMs">,
  runId: string,
  pollingStopped?: AbortSignal,
): Promise<boolean> {
  const deadline = new TaskAbortController();
  const timer = TaskSetTimeout(
    () => ReflectApply(TaskAbort, deadline, []),
    deps.workflowPauseDecisionTimeoutMs ?? DEFAULT_WORKFLOW_PAUSE_DECISION_TIMEOUT_MS,
  );
  const stopped = ReflectApply(TaskAbortSignalAny, AbortSignal, [[
    signal,
    ReflectApply(TaskAbortControllerSignalGetter, deadline, []) as AbortSignal,
    ...(pollingStopped ? [pollingStopped] : []),
  ]]) as AbortSignal;
  try {
    let round = 1;
    while (!isAbortSignalAborted(stopped)) {
      const decision = await pauseAcknowledgementUntilStopped(acknowledge, stopped);
      // A late continue cannot release a boundary already reported as held.
      if (isAbortSignalAborted(stopped)) break;
      if (decision !== undefined) return decision;
      serverLogger.warn("[project-run-execute] Pause decision unknown; holding the boundary", {
        runId,
        round,
      });
      await sleepUntilAborted(
        (ms) => deps.sleep(ms),
        WORKFLOW_PAUSE_CHECK_BACKOFF_MS,
        [stopped],
      );
      round++;
    }
    return true;
  } finally {
    TaskClearTimeout(timer);
  }
}

/** A deadline must also end an in-flight acknowledgement that never answers. */
async function pauseAcknowledgementUntilStopped(
  acknowledge: (decisionStopped?: AbortSignal) => Promise<boolean | undefined>,
  stopped: AbortSignal,
): Promise<boolean | undefined> {
  if (isAbortSignalAborted(stopped)) return true;
  let finish: (decision: boolean | undefined) => void = () => {};
  let fail: (error: unknown) => void = () => {};
  const answer = new IntrinsicPromise<boolean | undefined>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  const onAbort = () => finish(true);
  addAbortSignalListenerOnce(stopped, onAbort);
  try {
    void primordialPromiseThen(acknowledge(stopped), finish, fail);
    return await answer;
  } finally {
    removeAbortSignalListener(stopped, onAbort);
  }
}

/**
 * Sleep that ends early once any of the signals aborts. Project code may have
 * replaced the global Promise by the time a pause boundary waits, so the race
 * is built from host-captured Promise operations.
 */
async function sleepUntilAborted(
  sleep: (ms: number) => Promise<void>,
  ms: number,
  signals: readonly AbortSignal[],
): Promise<void> {
  for (const signal of signals) {
    if (isAbortSignalAborted(signal)) return;
  }
  let wake: (() => void) | undefined;
  let fail: ((error: unknown) => void) | undefined;
  const woken = new IntrinsicPromise<void>((resolve, reject) => {
    wake = () => resolve();
    fail = reject;
  });
  const onAbort = () => wake?.();
  for (const signal of signals) {
    addAbortSignalListenerOnce(signal, onAbort);
  }
  try {
    // Listeners are in place first: the sleep itself may observe the abort.
    void primordialPromiseThen(sleep(ms), () => wake?.(), (error) => fail?.(error));
    await woken;
  } finally {
    for (const signal of signals) removeAbortSignalListener(signal, onAbort);
  }
}

function isRecoverableManualPauseBoundary(
  run: WorkflowRunView,
  parked: PendingWorkflowWaits,
): boolean {
  return run.status === "running" && run.currentNodes?.length === 0 &&
    isParkedOnNothing(parked) &&
    IntrinsicReflectApply(ArraySome, ObjectValues(run.nodeStates ?? {}), [
        (state: NonNullable<WorkflowRunView["nodeStates"]>[string]) =>
          state?.status === "completed" || state?.status === "skipped",
      ]) === true;
}

async function resumeManuallyPausedRun(
  client: WorkflowClientView,
  runId: string,
  signal: AbortSignal,
  deps: ProjectRunExecuteHandlerDeps,
  pollingStopped: AbortSignal,
  cancelRun: () => Promise<void>,
  acknowledgePause?: (decisionStopped?: AbortSignal) => Promise<boolean | undefined>,
): Promise<{ run: WorkflowRunView } | { failure: string }> {
  const settle = () =>
    waitForWorkflowResult(client, runId, signal, deps, undefined, pollingStopped, cancelRun);
  let current = await client.getRun(runId);
  if (!current) return { failure: "Workflow run was not found" };
  let attempt = 1;
  for (;;) {
    if (isAbortSignalAborted(signal) || isAbortSignalAborted(pollingStopped)) {
      return { run: await settle() };
    }
    const parked = await readPendingWaits(client, runId, current);
    if (
      isRecoverableManualPauseBoundary(current, parked) &&
      await client.getBackend?.().isLocked?.(runId)
    ) {
      // A live execution can have the same durable boundary as a post-ack crash.
      // Keep observing it until it advances, parks, or its lease expires.
      await sleepUntilAborted(
        (ms) => deps.sleep(ms),
        DEFAULT_WORKFLOW_STATUS_POLL_INTERVAL_MS,
        [signal, pollingStopped],
      );
      current = await client.getRun(runId);
      if (!current) return { failure: "Workflow run was not found" };
      continue;
    }
    if (!isManualPause(current, parked) && !isRecoverableManualPauseBoundary(current, parked)) {
      current = await settle();
      if (!isManualPause(current, await readPendingWaits(client, runId, current))) {
        return { run: current };
      }
      continue;
    }
    if (!acknowledgePause) return { failure: "Manual resume requires a run stop capability" };
    const stop = await awaitRunPauseDecision(
      acknowledgePause,
      signal,
      deps,
      runId,
      pollingStopped,
    );
    if (isAbortSignalAborted(signal)) {
      await cancelRun();
      return { run: { status: "cancelled", error: { message: "Workflow run cancelled" } } };
    }
    if (stop) return { run: { ...current, status: "waiting", currentNodes: [] } };
    if (!client.resume) return { failure: "Workflow client cannot resume paused runs" };
    try {
      await client.resume(runId);
      break;
    } catch (error) {
      if (attempt++ >= WORKFLOW_MANUAL_RESUME_ATTEMPTS) throw error;
      await deps.sleep(DEFAULT_WORKFLOW_STATUS_POLL_INTERVAL_MS);
      current = await client.getRun(runId);
      if (!current) return { failure: "Workflow run was not found" };
    }
  }
  return { run: await settle() };
}

function isTerminalWorkflowStatus(status: string): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

async function executeWorkflowRun(
  request: ProjectRunExecuteRequest,
  ctx: HandlerContext,
  signal: AbortSignal,
  deps: ProjectRunExecuteHandlerDeps,
  acknowledgeStop?: (recheckCancellation?: boolean) => Promise<void>,
  acknowledgePause?: (decisionStopped?: AbortSignal) => Promise<boolean | undefined>,
  releaseStop?: () => void,
  runAgentNode?: ReturnType<typeof createWorkflowAgentNodeRunner>,
  onCompleted?: () => void,
  onExecutionOwned?: () => void,
  captureSchemas?: HostSchemaCapture,
  ownerStopSignal?: AbortSignal,
  retainCancellationClient = false,
): Promise<ProjectRunExecuteResponse> {
  let executionEntered = false;
  try {
    const startedAt = deps.now();
    const workflowId = stripTargetPrefix(request.target, "workflow:");
    assertProjectModulesRunHere("Workflows");
    await deps.ensureProjectDiscovery(ctx);
    const workflow = await deps.findWorkflowById(workflowId, {
      projectDir: ctx.projectDir,
      adapter: ctx.adapter,
      config: ctx.config,
      debug: ctx.debug,
      allowHostProjectCodeExecution: ctx.allowHostProjectCodeExecution,
    });

    if (!workflow) {
      // An initial dispatch has no execution to stop; a resume may still run elsewhere.
      if (!request.resume) await acknowledgeStop?.(true);
      return {
        success: false,
        error: `Workflow not found: ${workflowId}`,
        logs: null,
        duration_ms: 0,
      };
    }

    // The same identity a task run reports, from the same helper, so the API stores one
    // canonical sha256 per declared schema whatever the run kind (#2108).
    const definition = captureWorkflowDefinition(workflow.definition, { allowEmptySteps: true });
    const { inputSchema, outputSchema } = definition;
    const pinInput = captureSchemas ? captureRunSchemaValidation(inputSchema) : undefined;
    const pinOutput = captureSchemas ? captureRunSchemaValidation(outputSchema) : undefined;
    const schemas = captureSchemas ? await captureSchemas(definition) : undefined;
    const executionDefinition = schemas
      ? {
        ...definition,
        inputSchema: pinInput!(schemas.input),
        outputSchema: pinOutput!(schemas.output),
      }
      : definition;
    const inputSchemaSha256 = schemas
      ? schemas.input?.sha256 ?? null
      : await schemaIdentitySha256(inputSchema);
    const outputSchemaSha256 = schemas
      ? schemas.output?.sha256 ?? null
      : await schemaIdentitySha256(outputSchema);
    let response: ProjectRunExecuteResponse;
    try {
      executionEntered = true;
      response = await runDiscoveredWorkflow(
        request,
        ctx,
        { ...workflow, definition: executionDefinition },
        signal,
        deps,
        startedAt,
        acknowledgeStop,
        acknowledgePause,
        releaseStop,
        runAgentNode,
        onCompleted,
        onExecutionOwned,
        ownerStopSignal,
        retainCancellationClient,
      );
    } catch (error) {
      // A failure after discovery still ran against the declared schemas; keep their identity.
      response = createExecutionFailure(error, Math.max(0, deps.now() - startedAt));
    }
    return {
      ...response,
      // Omitted rather than null, so a schema-less workflow response is byte-identical to before.
      ...(inputSchemaSha256 ? { input_schema_sha256: inputSchemaSha256 } : {}),
      ...(outputSchemaSha256 ? { output_schema_sha256: outputSchemaSha256 } : {}),
    };
  } finally {
    // Discovery/schema preparation never admitted execution. A resume may still run
    // elsewhere, so it drops its local registration without claiming settlement.
    if (!executionEntered) {
      if (request.resume) releaseStop?.();
      else await acknowledgeStop?.(true);
    }
  }
}

async function runDiscoveredWorkflow(
  request: ProjectRunExecuteRequest,
  ctx: HandlerContext,
  workflow: DiscoveredWorkflow,
  signal: AbortSignal,
  deps: ProjectRunExecuteHandlerDeps,
  startedAt: number,
  acknowledgeStop?: (recheckCancellation?: boolean) => Promise<void>,
  acknowledgePause?: (decisionStopped?: AbortSignal) => Promise<boolean | undefined>,
  releaseStop?: () => void,
  runAgentNode?: ReturnType<typeof createWorkflowAgentNodeRunner>,
  onCompleted?: () => void,
  onExecutionOwned?: () => void,
  ownerStopSignal?: AbortSignal,
  retainCancellationClient = false,
): Promise<ProjectRunExecuteResponse> {
  // Only a durable run can pause: an ephemeral one has nothing to resume from.
  let pauseChecksEnabled = false;
  let lastPauseCheckAt: number | undefined;
  const shouldPause = async (runId: string): Promise<boolean> => {
    if (!acknowledgePause || !pauseChecksEnabled || runId !== request.runId) return false;
    if (isAbortSignalAborted(signal)) return false;
    const now = deps.now();
    if (
      lastPauseCheckAt !== undefined && now - lastPauseCheckAt < WORKFLOW_PAUSE_CHECK_INTERVAL_MS
    ) return false;
    const answer = await awaitRunPauseDecision(acknowledgePause, signal, deps, runId);
    lastPauseCheckAt = deps.now();
    return answer;
  };
  let client: WorkflowClientView;
  try {
    client = await deps.createWorkflowClient(
      // Per-request client: keep stop evidence for the cancellation acknowledgement.
      withRuntimeStepRegistries({
        debug: ctx.debug,
        executor: {
          retainExecutionStopEvidence: true,
          onStart: onExecutionOwned,
          stepExecutor: { runAgentNode, ...createWorkflowCodeStepEventHooks(request.runId) },
          ...(acknowledgePause ? { shouldPause } : {}),
        },
      }),
      {
        projectId: request.projectId,
        ...(request.runtimeConfiguration
          ? {
            runtimeConfiguration: request.runtimeConfiguration,
            canonicalRunId: request.canonicalRunId,
          }
          : {}),
        runtimeTargetKind: request.runtimeTargetKind,
        runtimeTargetEnvironmentId: request.runtimeTargetEnvironmentId,
        runtimeTargetBranchId: request.runtimeTargetBranchId,
      },
    );
  } catch (error) {
    if (!request.resume) await acknowledgeStop?.(true);
    else releaseStop?.();
    throw error;
  }
  pauseChecksEnabled = client.statePersistence === "durable";
  let executionStarted = false;
  let preserveClientUntilStopped = retainCancellationClient;
  let activeResume: Promise<unknown> | undefined;
  let stopped: Promise<boolean> | undefined;
  let stopAcknowledgement: Promise<void> | undefined;
  let releaseCancellationDelivery = () => {};
  let recheckCancellation = true;
  const acknowledgeSettledStop = () => {
    if (stopped === undefined || stopAcknowledgement !== undefined) return;
    stopAcknowledgement = primordialPromiseThen(stopped, async (confirmed) => {
      releaseCancellationDelivery();
      // Without ownership evidence this pod never ran the execution: retire, never acknowledge.
      if (confirmed) await acknowledgeStop?.(recheckCancellation);
      else releaseStop?.();
    });
  };
  try {
    client.register(workflow.definition);
    // A first dispatch has no durable run yet. A resume must cancel its persisted run below.
    if (isAbortSignalAborted(signal) && !request.resume) {
      await acknowledgeStop?.(true);
      return {
        success: false,
        error: "Workflow run cancelled",
        logs: null,
        duration_ms: Math.max(0, deps.now() - startedAt),
      };
    }

    let run: WorkflowRunView;
    if (request.resume) {
      const resumeRequest = new TaskAbortController();
      const pollingStopped = new TaskAbortController();
      let cancellation: Promise<void> | undefined;
      let cancellationResult: WorkflowRunView | undefined;
      const cancelRun = () =>
        cancellation ??= (async () => {
          const current = await client.getRun(request.runId);
          if (current && isTerminalWorkflowStatus(current.status)) {
            cancellationResult = current;
            return;
          }
          try {
            await client.cancel(request.runId);
          } catch (error) {
            const latest = await client.getRun(request.runId);
            if (!latest || !isTerminalWorkflowStatus(latest.status)) throw error;
            cancellationResult = latest;
            return;
          }
          cancellationResult = {
            status: "cancelled",
            error: { message: "Workflow run cancelled" },
          };
        })();
      const forwardCancellation = () => {
        ReflectApply(TaskAbort, resumeRequest, []);
        void cancelRun().catch(() => {});
      };
      signal.addEventListener("abort", forwardCancellation, { once: true });
      if (ownerStopSignal) {
        addAbortSignalListenerOnce(ownerStopSignal, forwardCancellation);
        releaseCancellationDelivery = () =>
          removeAbortSignalListener(ownerStopSignal, forwardCancellation);
      }
      if (isAbortSignalAborted(signal)) forwardCancellation();
      const operation = resumeWaitingWorkflowRun(
        client,
        request.runId,
        request.resume,
        ReflectApply(TaskAbortControllerSignalGetter, resumeRequest, []) as AbortSignal,
        deps,
        ReflectApply(TaskAbortControllerSignalGetter, pollingStopped, []) as AbortSignal,
        cancelRun,
        acknowledgePause,
      ).then(async (result) => {
        await cancellation;
        return cancellationResult ? { run: cancellationResult } : result;
      }, async (error) => {
        await cancellation;
        if (cancellationResult) return { run: cancellationResult };
        throw error;
      });
      activeResume = operation;
      void operation.then(() => {
        activeResume = undefined;
      }, () => {
        activeResume = undefined;
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const resumed = await Promise.race([
        operation,
        new Promise<{ timedOut: true }>((resolve) => {
          timer = setTimeout(() => {
            signal.removeEventListener("abort", forwardCancellation);
            ReflectApply(TaskAbort, pollingStopped, []);
            resolve({ timedOut: true });
          }, deps.workflowResumeTimeoutMs ?? DEFAULT_WORKFLOW_STATUS_TIMEOUT_MS);
        }),
      ]).finally(() => {
        clearTimeout(timer);
        signal.removeEventListener("abort", forwardCancellation);
      });
      // A settled cancellation reports what it found, including a run that
      // was already terminal. One still in flight leaves the run to the recheck.
      const outcome = "timedOut" in resumed && cancellationResult
        ? { run: cancellationResult }
        : resumed;
      if ("timedOut" in outcome) {
        recheckCancellation = false;
        // The resumed execution keeps running durably, so the run did not
        // fail: keep the canonical run waiting and have the control plane
        // dispatch it again soon. That dispatch names no pending wait, so it
        // releases nothing and reports where the run got to.
        return {
          success: true,
          status: "waiting",
          waiting_reason: "event",
          waiting: {
            wait_id: WAIT_ID_PREFIX,
            resume_at: new Date(deps.now() + WORKFLOW_RESUME_RECHECK_MS).toISOString(),
          },
          logs: null,
          duration_ms: Math.max(0, deps.now() - startedAt),
        };
      }
      if ("failure" in outcome) {
        return {
          success: false,
          error: outcome.failure,
          logs: null,
          duration_ms: Math.max(0, deps.now() - startedAt),
        };
      }
      run = outcome.run;
    } else {
      // A null input counts as no input, the same as on the API run record.
      let handle: Awaited<ReturnType<typeof client.start>>;
      try {
        executionStarted = true;
        handle = await client.start(workflow.id, request.input ?? {}, {
          runId: request.runId,
          [CONTROL_PLANE_OWNED_START]: true,
        });
      } catch (error) {
        const failure = createInputValidationFailure(error, Math.max(0, deps.now() - startedAt));
        if (failure) {
          // Input parsing happens before the workflow backend creates a run,
          // so this typed failure proves that no lifecycle was admitted.
          await acknowledgeStop?.(true);
          return failure;
        }
        throw error;
      }
      preserveClientUntilStopped = true;
      let cancellation: Promise<void> | undefined;
      const cancelLocalRun = () =>
        cancellation ??= (async () => {
          const current = await client.getRun(handle.runId);
          if (current && isTerminalWorkflowStatus(current.status)) return;
          await client.cancel(handle.runId);
        })();
      const forwardCancellation = () => {
        void primordialPromiseCatch(cancelLocalRun(), () => {});
      };
      if (ownerStopSignal) {
        addAbortSignalListenerOnce(ownerStopSignal, forwardCancellation);
        releaseCancellationDelivery = () =>
          removeAbortSignalListener(ownerStopSignal, forwardCancellation);
        if (isAbortSignalAborted(ownerStopSignal)) forwardCancellation();
      }
      const cancelFromPolling = () =>
        ownerStopSignal && isAbortSignalAborted(ownerStopSignal)
          ? cancelLocalRun()
          : client.cancel(handle.runId);
      run = await waitForWorkflowResult(
        client,
        handle.runId,
        signal,
        deps,
        undefined,
        undefined,
        cancelFromPolling,
      );
      const pausedOn = run.status === "waiting"
        ? waitKeys(await readPendingWaits(client, handle.runId, run))
        : undefined;
      await handle.settled?.();
      if (pausedOn) {
        const refreshed = await client.getRun(handle.runId) ?? run;
        // An expiring delay or a delivered event can advance the run past the
        // polled pause while it settles: poll it again until a new pause
        // stabilizes, which also cancels the run when the request was aborted.
        run = isTerminalWorkflowStatus(refreshed.status) ||
            (refreshed.status === "waiting" &&
              sameKeys(waitKeys(await readPendingWaits(client, handle.runId, refreshed)), pausedOn))
          ? refreshed
          : await waitForWorkflowResult(
            client,
            handle.runId,
            signal,
            deps,
            undefined,
            undefined,
            cancelFromPolling,
          );
      }
      // An eligible observer may deliver cancellation after this result boundary.
      // Keep its backend live until stop evidence settles, rather than taking
      // a one-time snapshot of whether cancellation has already arrived.
      preserveClientUntilStopped = retainCancellationClient ||
        (ownerStopSignal !== undefined && isAbortSignalAborted(ownerStopSignal));
    }
    const durationMs = Math.max(0, deps.now() - startedAt);

    recheckCancellation = run.status !== "completed" && run.status !== "waiting";
    // The cancel can arrive after the last poll, while the pause is persisted.
    if (run.status === "waiting" && isAbortSignalAborted(signal)) {
      await client.cancel(request.runId);
      return {
        success: false,
        result: run.output,
        error: "Workflow run cancelled",
        logs: null,
        duration_ms: durationMs,
      };
    }

    if (run.status === "waiting") {
      if (client.statePersistence !== "durable") {
        return {
          success: false,
          error: WORKFLOW_PERSISTENCE_REQUIRED_ERROR,
          logs: null,
          duration_ms: durationMs,
        };
      }

      // A pause is not a result: report what the run waits on so the control
      // plane keeps the canonical run `waiting` (#2085) and knows when to
      // dispatch it again (#2110). The pause payload is never sent as output.
      const parked = await readPendingWaits(client, request.runId, run);
      if (isManualPause(run, parked)) {
        // The control plane already recorded this pause through the pause
        // acknowledgement; this response converges a lost acknowledgement.
        return {
          success: true,
          status: "waiting",
          waiting_reason: "manual_pause",
          waiting: {},
          logs: null,
          duration_ms: durationMs,
        };
      }
      const waiting = await describeWorkflowWait(
        parked,
        await describeApprovalResponseSchemas(client, request.runId, parked.approvals),
      );
      const waitingOn = childRunDependencies(parked);
      if (waitingOn.length > MAX_WORKFLOW_CHILD_RUN_DEPENDENCIES) {
        return {
          success: false,
          error: `A workflow pause can wait on at most ` +
            `${MAX_WORKFLOW_CHILD_RUN_DEPENDENCIES} child-run dependencies`,
          logs: null,
          duration_ms: durationMs,
        };
      }
      const resolveWaitingReason = (): "child_run" | "approval" | "event" => {
        if (waitingOn.length > 0) return "child_run";
        if (waiting.pending_approvals?.length) return "approval";
        return "event";
      };
      return {
        success: true,
        status: "waiting",
        waiting_reason: resolveWaitingReason(),
        ...(waitingOn.length > 0 ? { waiting_on: waitingOn } : {}),
        waiting,
        logs: null,
        duration_ms: durationMs,
      };
    }

    if (run.status === "completed") {
      onCompleted?.();
      return {
        success: true,
        result: run.output,
        logs: null,
        duration_ms: durationMs,
      };
    }

    const validationErrors = run.error?.code === INPUT_VALIDATION_FAILED_CODE
      ? readSchemaValidationErrors((run.error.detail as { errors?: unknown } | undefined)?.errors)
      : undefined;
    return {
      success: false,
      ...(validationErrors
        ? {
          error_code: INPUT_VALIDATION_FAILED_CODE,
          error_detail: { errors: validationErrors },
        }
        : {}),
      result: run.output,
      error: run.error?.message ?? `Workflow ended with status: ${run.status}`,
      ...(run.error?.code === OUTPUT_VALIDATION_FAILED_CODE
        ? {
          error_code: OUTPUT_VALIDATION_FAILED_CODE,
          ...(run.error.detail === undefined ? {} : { error_detail: run.error.detail }),
        }
        : {}),
      // A step called an agent the project does not define; the control plane
      // holds the run's schedule on this code until the workflow is fixed.
      ...(run.error?.code === AGENT_NOT_FOUND_CODE ? { error_code: AGENT_NOT_FOUND_CODE } : {}),
      logs: null,
      duration_ms: durationMs,
    };
  } finally {
    // Initial preparation did not admit execution; resumes can still run remotely.
    if (!request.resume && !executionStarted) await acknowledgeStop?.(true);
    const captureStopped = async (): Promise<boolean> => {
      try {
        return await (client.waitForExecutionStopped?.(request.runId) ?? false);
      } catch {
        return false;
      }
    };
    if (activeResume !== undefined) {
      // Capture ownership after resume admission, before cleanup can retire it.
      // Do not join this continuation to the timeout response.
      const finishResume = async () => {
        const evidence = captureStopped();
        // A resumed result can settle before raw work. A retained observer may
        // still affirm cancellation, so its backend must remain available.
        if (
          retainCancellationClient || (ownerStopSignal && isAbortSignalAborted(ownerStopSignal))
        ) {
          await evidence;
        }
        await destroyWorkflowClient(
          client,
          request.runId,
          deps.workflowClientDestroyTimeoutMs ?? DEFAULT_WORKFLOW_CLIENT_DESTROY_TIMEOUT_MS,
        );
        return await evidence;
      };
      stopped = primordialPromiseThen(activeResume, finishResume, finishResume);
      acknowledgeSettledStop();
    } else {
      stopped = captureStopped();
      acknowledgeSettledStop();
      if (preserveClientUntilStopped) {
        // Retained owner cancellation needs a live backend until the actual
        // operation stops. Do not join cleanup to the timeout HTTP response.
        void primordialPromiseCatch(
          primordialPromiseThen(stopped, () =>
            destroyWorkflowClient(
              client,
              request.runId,
              deps.workflowClientDestroyTimeoutMs ?? DEFAULT_WORKFLOW_CLIENT_DESTROY_TIMEOUT_MS,
            )),
          () => {},
        );
      } else {
        try {
          await destroyWorkflowClient(
            client,
            request.runId,
            deps.workflowClientDestroyTimeoutMs ?? DEFAULT_WORKFLOW_CLIENT_DESTROY_TIMEOUT_MS,
          );
        } finally {
          if (isAbortSignalAborted(signal)) await stopAcknowledgement;
        }
      }
    }
  }
}

/**
 * Release the workflow client without letting cleanup decide the response: a
 * cleanup that fails or does not finish in time is logged, and the run's
 * result is still returned. Uses the host timers
 * captured at load, because project code may have replaced the globals.
 */
async function destroyWorkflowClient(
  client: WorkflowClientView,
  runId: string,
  timeoutMs: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Started inside a promise so a synchronous throw is logged like a rejection.
  const destroyed = Promise.resolve().then(() => client.destroy()).then(
    () => true,
    (error: unknown) => {
      serverLogger.warn("[project-run-execute] Failed to destroy workflow client", {
        runId,
        errorName: error instanceof TaskError ? error.name : "unknown",
      });
      return true;
    },
  );
  const finished = await Promise.race([
    destroyed,
    new Promise<false>((resolve) => {
      timer = TaskSetTimeout(() => resolve(false), timeoutMs);
    }),
  ]).finally(() => TaskClearTimeout(timer));
  if (!finished) {
    serverLogger.warn("[project-run-execute] Workflow client cleanup did not finish", {
      runId,
      timeoutMs,
    });
  }
}

interface RuntimeApiClient {
  putBytes<T>(
    path: string,
    bytes: Uint8Array,
    headers: Record<string, string>,
    options?: { signal?: AbortSignal },
  ): Promise<T>;
  postRaw<T>(
    path: string,
    body: string,
    options?: { signal?: AbortSignal; idempotencyKey?: string },
  ): Promise<T>;
  getStream(path: string, options?: { signal?: AbortSignal }): Promise<ReadableStream<Uint8Array>>;
  get<T>(
    path: string,
    params?: Record<string, string>,
    options?: { signal?: AbortSignal },
  ): Promise<T>;
  post<T>(path: string, body?: unknown, options?: { signal?: AbortSignal }): Promise<T>;
  put<T>(
    path: string,
    body?: unknown,
    options?: {
      signal?: AbortSignal;
      params?: Record<string, string>;
      retryPolicy?: "default" | "none";
    },
  ): Promise<T>;
  patch<T>(path: string, body?: unknown): Promise<T>;
  delete<T>(path: string): Promise<T>;
}

const IntrinsicReflectApply = Reflect.apply;
// Resolved along the prototype chain, not read as own properties: a host
// that installs `class extends Request {}` as the global (what
// @hono/node-server's serve() does) leaves the native accessors one hop up.
const readRequestHeaders = captureInheritedGetter<Headers>(
  Request.prototype,
  "headers",
  "Request",
);
const readRequestUrl = captureInheritedGetter<string>(Request.prototype, "url", "Request");
const readRequestMethod = captureInheritedGetter<string>(Request.prototype, "method", "Request");
const readRequestSignal = captureInheritedGetter<AbortSignal>(
  Request.prototype,
  "signal",
  "Request",
);
const HeadersAppend = Headers.prototype.append;
const HeadersSet = Headers.prototype.set;
const HeadersEntries = Headers.prototype.entries;
const HeadersIteratorNext = Object.getPrototypeOf(new Headers().entries()).next as (
  this: IterableIterator<[string, string]>,
) => IteratorResult<[string, string]>;
const StringToLowerCase = String.prototype.toLowerCase;
const NativeHeaders = Headers;

/**
 * The execute request as the run sees it: the same URL, method and headers,
 * and cancellation signal, minus the inference and stop acknowledgement credentials. Project code (a task, workflow or eval
 * module) loads during execution and can patch `Headers.prototype.get`, so the
 * request it can reach must no longer carry the credential. The body was read
 * and verified before this point and is not needed again.
 */
function withoutProjectRunInferenceToken(req: Request, signal?: AbortSignal): Request {
  // Copied entry by entry with iteration primitives captured at load, and the
  // credential is skipped rather than deleted afterwards: handing the original
  // Headers to a constructor would run a patchable `Symbol.iterator` over it.
  const source = readRequestHeaders(req);
  const iterator = IntrinsicReflectApply(HeadersEntries, source, []) as IterableIterator<
    [string, string]
  >;
  const skipped = IntrinsicReflectApply(StringToLowerCase, PROJECT_RUN_INFERENCE_TOKEN_HEADER, []);
  const headers = new NativeHeaders();
  while (true) {
    const step = IntrinsicReflectApply(HeadersIteratorNext, iterator, []) as IteratorResult<
      [string, string]
    >;
    if (step.done) break;
    const name = step.value[0];
    const lowerName = IntrinsicReflectApply(StringToLowerCase, name, []);
    if (
      lowerName === skipped || lowerName === INGRESS_RUN_STOP_TOKEN_HEADER ||
      lowerName === INGRESS_RUN_EVENT_TOKEN_HEADER
    ) continue;
    IntrinsicReflectApply(HeadersAppend, headers, [name, step.value[1]]);
  }
  const copy = new NativeRequest(readRequestUrl(req), {
    method: readRequestMethod(req),
    headers,
    // The run is cancelled through this signal; the copy must keep it.
    signal: signal ?? readRequestSignal(req),
  });
  // The run still reads its `x-token` from the ingress credentials.
  return inheritIngressCredentials(req, copy);
}

/**
 * The execute request's gateway-only inference credential, validated with the
 * same visible-ASCII and size checks hosted runs apply to theirs. Read raw:
 * trimming first would turn a malformed header into a valid one. `undefined`
 * when the control plane sent none, which keeps the pre-header behaviour.
 */
function readProjectRunInferenceToken(req: Request): string | undefined {
  // Held outside the headers since ingress, or read through captured accessors
  // for a request that did not pass it: a project that patches
  // `Headers.prototype.get` must not see the credential of this or any later
  // execute request on the same host.
  const value = readIngressCredential(req, INGRESS_INFERENCE_TOKEN_HEADER);
  if (value === null) return undefined;
  return requireInferenceProviderCredential(value, "Inference token header");
}

function getProjectRunObservationAbortReason(signal: AbortSignal): unknown {
  return getAbortSignalReason(signal) ??
    new DOMException("This operation was aborted", "AbortError");
}

async function withProjectRunObservationDeadline<T>(input: {
  abortSignal: AbortSignal;
  timeoutMs: number;
  operationName: "events" | "embedding-contexts" | "schema_snapshot";
  operation: (signal: AbortSignal, timing: ReturnType<typeof startRequestTiming>) => Promise<T>;
}): Promise<T> {
  if (isAbortSignalAborted(input.abortSignal)) {
    throw getProjectRunObservationAbortReason(input.abortSignal);
  }
  const controller = new TaskAbortController();
  const signal = IntrinsicReflectApply(
    TaskAbortControllerSignalGetter,
    controller,
    [],
  ) as AbortSignal;
  const timing = startRequestTiming(signal, input.timeoutMs);
  const timeout = TaskSetTimeout(() => {
    const snapshot = timing.snapshot();
    IntrinsicReflectApply(TaskAbort, controller, [
      new DurableRunEventPersistenceError("Project run observation append timed out"),
    ]);
    executeLogger.warn("Project run observation deadline reached", {
      operation: input.operationName,
      ...snapshot,
    });
  }, input.timeoutMs);
  const forwardAbort = () =>
    IntrinsicReflectApply(TaskAbort, controller, [
      getProjectRunObservationAbortReason(input.abortSignal),
    ]);
  addAbortSignalListenerOnce(input.abortSignal, forwardAbort);
  let rejectAbort: (reason: unknown) => void = () => {};
  const onAbort = () => rejectAbort(getProjectRunObservationAbortReason(signal));
  const aborted = new IntrinsicPromise<never>((_resolve, reject) => {
    rejectAbort = reject;
    addAbortSignalListenerOnce(signal, onAbort);
  });
  try {
    return await new IntrinsicPromise<T>((resolve, reject) => {
      // Observe cancellation before starting work; project code may replace Promise.race.
      void primordialPromiseThen(aborted, resolve, reject);
      void primordialPromiseThen(input.operation(signal, timing), resolve, reject);
    });
  } finally {
    TaskClearTimeout(timeout);
    removeAbortSignalListener(input.abortSignal, forwardAbort);
    removeAbortSignalListener(signal, onAbort);
  }
}

function createDirectRunEventAppend(canonicalRunId: string, eventToken: string): RunEventAppend {
  const apiUrl = requireHostPrivateApiHttps(resolveHostOwnedSourceApiBaseUrl());
  const transport = createVeryfrontApiOriginBoundOutboundFetch(apiUrl);
  return async (endpoint, body, signal, digest) =>
    snapshotRunEgressReply(
      await transport(`${apiUrl}/runs/${canonicalRunId}/${endpoint}`, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${eventToken}`,
          "Content-Type": "application/json",
          ...(digest === undefined
            ? {}
            : { "Idempotency-Key": `project-runtime-observation:${digest}` }),
        },
        body,
        signal,
      }),
    );
}

function createHostSchemaCapture(
  request: ProjectRunExecuteRequest,
  eventToken: string | undefined,
  abortSignal: AbortSignal,
  hostAppend: RunEventAppend | undefined,
): HostSchemaCapture {
  const parent = requireProjectRunObservationParent(request, eventToken);
  const append = hostAppend ?? createDirectRunEventAppend(parent.canonicalRunId, parent.eventToken);
  return async (definition, executionSignal) => {
    const signal = executionSignal === undefined
      ? abortSignal
      : ReflectApply(TaskAbortSignalAny, AbortSignal, [[
        abortSignal,
        executionSignal,
      ]]) as AbortSignal;
    const pair = await snapshotRunSchemaPair(definition);
    if (pair.state !== "captured") throw new Error("Run schema snapshot is unavailable");
    await withProjectRunObservationDeadline({
      operationName: "schema_snapshot",
      abortSignal: signal,
      timeoutMs: PROJECT_RUN_OBSERVATION_APPEND_TIMEOUT_MS,
      operation: async (signal) => {
        const response = await append(
          "events",
          `{"events":[],"schema_snapshot":${serializeCapturedRunSchemaPair(pair)}}`,
          signal,
        );
        if (response.status !== 200) {
          await cancelAcknowledgementBody(response);
          throw new Error(`Run schema snapshot acknowledgment failed (HTTP ${response.status})`);
        }
        const body = await readRunReply(response);
        if (
          !isRecord(body) || body.run_id !== parent.canonicalRunId || body.appended_count !== 0 ||
          !NumberIsSafeInteger(body.latest_event_id) || typeof body.latest_event_id !== "number" ||
          body.latest_event_id < 0 ||
          !isRecord(body.schema_snapshot_ack) || body.schema_snapshot_ack.version !== 1 ||
          (body.schema_snapshot_ack.outcome !== "stored" &&
            body.schema_snapshot_ack.outcome !== "exact_replay" &&
            body.schema_snapshot_ack.outcome !== "mismatch_warning")
        ) {
          throw new Error("Run schema snapshot acknowledgment is invalid");
        }
        if (isAbortSignalAborted(signal)) throw getProjectRunObservationAbortReason(signal);
      },
    });
    return pair;
  };
}

type ProjectRunObservationEvent = Record<string, unknown> & { type: string };

function projectRunObservationBatchRequiresCursor(
  events: readonly Record<string, unknown>[],
): boolean {
  for (const event of primordialArrayValues(events)) {
    if (event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED") return true;
  }
  return false;
}

/**
 * Rejections that say the writer may no longer append to this run. They stay
 * fatal even for advisory events; any other failed advisory append is dropped.
 */
function isProjectRunObservationTransientStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504 || status === 520;
}

/** Waits before the next append attempt; an abort ends the wait at once and is thrown. */
async function waitForProjectRunObservationRetry(
  attempt: number,
  signal: AbortSignal,
): Promise<void> {
  const ms = PROJECT_RUN_OBSERVATION_APPEND_RETRY_BASE_MS * 2 ** (attempt - 1);
  await sleepUntilAborted(
    (delay) => new IntrinsicPromise<void>((resolve) => void TaskSetTimeout(resolve, delay)),
    ms,
    [signal],
  );
  if (isAbortSignalAborted(signal)) throw getProjectRunObservationAbortReason(signal);
}

function isProjectRunObservationAuthorityRejection(status: number): boolean {
  return status === 401 || status === 403 || status === 404 || status === 409;
}

const projectRunAdvisoryEventSinks = createPrivateWeakStore<AgentRunEventSink, AgentRunEventSink>();
/** The advisory lane of a run's writer for events that are not agent run events. */
const projectRunStepEventWriters = createPrivateWeakStore<
  AgentRunEventSink,
  (event: Record<string, unknown>) => Promise<void>
>();

/**
 * Step lifecycle hooks that put a workflow's code steps on its run as STEP_STARTED
 * and STEP_FINISHED. Agent nodes are left to their own runner, which must commit the
 * start before it may admit the child run. The events are evidence, not control: a
 * write that fails is logged and the step settles exactly as it would have.
 */
function createWorkflowCodeStepEventHooks(
  runId: string,
): Pick<StepExecutorConfig, "onStepStart" | "onStepComplete" | "onStepError"> {
  const mandatory = getActiveRunEventSinks().mandatory;
  const write = mandatory ? projectRunStepEventWriters.get(mandatory) : undefined;
  if (!write) return {};
  const record = async (
    nodeId: string,
    step: StepLifecycleInfo,
    build: (identity: { stepId: string; stepName: string }) => Record<string, unknown>,
  ) => {
    try {
      const stepId = await workflowStepEventId(step.executionPath, nodeId);
      await write(build({ stepId, stepName: nodeId }));
    } catch (error) {
      serverLogger.warn("[project-run-execute] Workflow step event was not recorded", {
        runId,
        error: telemetryErrorType(error),
      });
    }
  };
  const finish = (nodeId: string, step: StepLifecycleInfo, outcome: WorkflowStepOutcome) =>
    record(nodeId, step, (identity) => workflowStepFinishedEvent(identity, outcome));
  return {
    onStepStart: async (nodeId, _input, stepRunId, step) => {
      // A retried step is one step on the run: only its first attempt starts it.
      if (stepRunId !== runId || step?.kind !== "tool" || step.attempt !== 1) return;
      await record(nodeId, step, (identity) => ({ type: "STEP_STARTED", ...identity }));
    },
    onStepComplete: async (nodeId, _output, stepRunId, step) => {
      if (stepRunId !== runId || step?.kind !== "tool") return;
      await finish(nodeId, step, { status: "completed" });
    },
    onStepError: async (nodeId, error, stepRunId, step) => {
      if (stepRunId !== runId || step?.kind !== "tool") return;
      await finish(nodeId, step, { status: "failed", errorMessage: error.message });
    },
  };
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && NumberIsSafeInteger(value) && value > 0;
}

function snapshotProjectRunObservationEvent(
  event: Record<string, unknown>,
): ProjectRunObservationEvent {
  const encoded = privateJsonStringify(
    event,
    null,
    undefined,
    MAX_CONVERSATION_RUN_EVENT_APPEND_REQUEST_BYTES,
  );
  if (typeof encoded !== "string") {
    throw new DurableRunEventPersistenceError("Project run observation event is invalid");
  }
  const snapshot: unknown = privateJsonParse(encoded);
  if (!isRecord(snapshot) || typeof snapshot.type !== "string") {
    throw new DurableRunEventPersistenceError("Project run observation event is invalid");
  }
  return { ...snapshot, type: snapshot.type };
}

function freezeProjectModelCallCaptureReceipt(
  receipt: AgentRunModelCallCaptureReceipt,
): AgentRunModelCallCaptureReceipt {
  return IntrinsicReflectApply(ObjectFreeze, Object, [{
    eventId: receipt.eventId,
    projectId: receipt.projectId,
    runId: receipt.runId,
    modelCallId: receipt.modelCallId,
    ...("kind" in receipt ? { kind: receipt.kind, requestSha256: receipt.requestSha256 } : {}),
  }]) as AgentRunModelCallCaptureReceipt;
}

function createProjectRunObservationMirror(input: {
  stepName: "task" | "tool";
  projectId: string;
  runId: string;
  canonicalRunId: string;
  attemptId: string;
  send: RunEventAppend;
  abortSignal: AbortSignal;
  timeoutMs?: number;
}): ConversationRunChunkMirror & {
  appendExecutionEntry(): Promise<void>;
  appendTaskStep(started: boolean, success?: boolean): Promise<void>;
  appendAdvisoryEvent(event: Record<string, unknown>): Promise<void>;
} {
  let latestEventId = 0;
  let disabled = false;
  let advisoryLaneClosed = false;
  let appendOrdinal = 0;
  let pendingEvents: Record<string, unknown>[] = [];
  let appendQueue: Promise<void> = primordialPromiseResolve(undefined);
  let appendFailure: unknown;
  let scheduledAppendCount = 0;
  let queuedEventCount = 0;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  const modelCallCaptureReceipts = createPrivateMap<
    string,
    AgentRunModelCallCaptureReceipt
  >();
  const append = async (
    events: Record<string, unknown>[],
    executionEntryOccurrenceId?: string,
    stepObservation?: { kind: "step_started" | "step_ended"; step_id: string; event_index: number },
    advisory?: { rejectedStatus?: number },
    callerSignal?: AbortSignal,
  ) => {
    if (disabled || events.length === 0) return;
    // An advisory batch may be lost without losing the lane, unless the rejection
    // says this writer no longer holds authority over the run.
    let fatal = advisory === undefined;
    function rejectAppend(status: number): never {
      if (advisory) advisory.rejectedStatus = status;
      if (isProjectRunObservationAuthorityRejection(status)) fatal = true;
      if (fatal) disabled = true;
      throw new DurableRunEventPersistenceError(
        `Project run observation append failed (${status})`,
      );
    }

    const ordinal = ++appendOrdinal;
    const requiresCursor = projectRunObservationBatchRequiresCursor(events);
    if (requiresCursor && latestEventId <= 0) {
      disabled = true;
      throw new DurableRunEventPersistenceError(
        "Project run observation append cursor is unavailable",
      );
    }
    let body: unknown;
    try {
      const endpoint = selectRunEventAppendEndpoint(events);
      const logicalPayload = {
        events,
        ...(executionEntryOccurrenceId || stepObservation
          ? {
            runtime_observations: {
              version: 1,
              observations: stepObservation ? [stepObservation] : [{
                kind: "execution_entry",
                occurrence_id: executionEntryOccurrenceId,
                event_index: 0,
              }],
            },
          }
          : {}),
      };
      const encodedLogicalPayload = privateJsonStringify(
        logicalPayload,
        null,
        undefined,
        MAX_CONVERSATION_RUN_EVENT_APPEND_REQUEST_BYTES,
      );
      const encodedBody = requiresCursor
        ? privateJsonStringify(
          {
            expected_previous_event_id: latestEventId,
            ...logicalPayload,
          },
          null,
          undefined,
          MAX_CONVERSATION_RUN_EVENT_APPEND_REQUEST_BYTES,
        )
        : encodedLogicalPayload;
      if (typeof encodedLogicalPayload !== "string" || typeof encodedBody !== "string") {
        throw new DurableRunEventPersistenceError(
          "Project run observation append body is invalid",
        );
      }
      // Hash the logical event payload, not the cursor wrapper; fresh model facts never reuse an old key.
      const scopeHash = await computeObservationHash(privateJsonStringify([
        "project-runtime-observation-v1",
        input.runId,
        input.canonicalRunId,
        input.attemptId,
        ordinal,
      ]));
      const payloadHash = await computeObservationHash(encodedLogicalPayload);
      const digest = await computeObservationHash(`${scopeHash}:${payloadHash}`);
      body = await withProjectRunObservationDeadline({
        operationName: endpoint,
        abortSignal: callerSignal
          ? ReflectApply(TaskAbortSignalAny, AbortSignal, [[
            input.abortSignal,
            callerSignal,
          ]]) as AbortSignal
          : input.abortSignal,
        timeoutMs: input.timeoutMs ?? PROJECT_RUN_OBSERVATION_APPEND_TIMEOUT_MS,
        operation: async (signal, timing) => {
          let response: RunEgressReply | undefined;
          for (let attempt = 1;; attempt++) {
            const last = attempt >= PROJECT_RUN_OBSERVATION_APPEND_ATTEMPTS;
            try {
              // Every attempt sends the same body under the same Idempotency-Key.
              response = await input.send(endpoint, encodedBody, signal, digest);
            } catch (error) {
              // A network error may be retried; an abort or the deadline never is.
              if (last || isAbortSignalAborted(signal)) throw error;
              timing.retryWait();
              await waitForProjectRunObservationRetry(attempt, signal);
              continue;
            }
            if (response.status >= 200 && response.status < 300) break;
            await cancelAcknowledgementBody(response);
            if (last || !isProjectRunObservationTransientStatus(response.status)) {
              rejectAppend(response.status);
            }
            timing.retryWait();
            await waitForProjectRunObservationRetry(attempt, signal);
          }
          // An accepted append must still describe this run, advisory or not.
          fatal = true;
          const body = await readRunReply(response);
          if (isAbortSignalAborted(signal)) throw getProjectRunObservationAbortReason(signal);
          return body;
        },
      });
      if (!body || typeof body !== "object" || ArrayIsArray(body)) {
        throw new DurableRunEventPersistenceError(
          "Project run observation append receipt is invalid",
        );
      }
      const receipt = body as Record<string, unknown>;
      if (receipt.run_id !== input.canonicalRunId) {
        throw new DurableRunEventPersistenceError(
          "Project run observation append identified a different run",
        );
      }
      storeProjectRunModelCaptureReceipts(
        input,
        endpoint,
        receipt.model_call_captures,
        modelCallCaptureReceipts,
      );
      if (endpoint === "embedding-contexts") {
        for (const event of primordialArrayValues(events)) {
          const descriptor = readEmbeddingCallDescriptor(event.embedding);
          const key = typeof event.modelCallId === "string"
            ? IntrinsicReflectApply(StringToLowerCase, event.modelCallId, []) as string
            : undefined;
          const capture = key === undefined ? undefined : modelCallCaptureReceipts.get(key);
          if (
            !descriptor || !capture || !("kind" in capture) || capture.kind !== "embedding" ||
            !("requestSha256" in capture) ||
            capture.requestSha256 !== descriptor.requestSha256
          ) {
            throw new DurableRunEventPersistenceError(
              "Durable model capture receipt is missing or invalid",
            );
          }
        }
      }
      if (isAbortSignalAborted(input.abortSignal)) {
        throw getProjectRunObservationAbortReason(input.abortSignal);
      }
      if (callerSignal && isAbortSignalAborted(callerSignal)) {
        throw getProjectRunObservationAbortReason(callerSignal);
      }
      if (isPositiveSafeInteger(receipt.latest_event_id)) {
        latestEventId = receipt.latest_event_id;
      } else if (requiresCursor) {
        throw new DurableRunEventPersistenceError(
          "Project run observation append receipt cursor is invalid",
        );
      }
    } catch (error) {
      if (fatal || isAbortSignalAborted(input.abortSignal)) disabled = true;
      throw error;
    }
  };
  const appendAdvisory = async (event: Record<string, unknown>) => {
    if (advisoryLaneClosed) return;
    const attempt: { rejectedStatus?: number } = {};
    try {
      await append([snapshotProjectRunObservationEvent(event)], undefined, undefined, attempt);
    } catch (error) {
      if (disabled) throw error;
      // Stop offering advisory events; each further attempt would hold the
      // mandatory queue behind a write that is already known to fail.
      advisoryLaneClosed = true;
      serverLogger.warn(
        "[project-run-execute] Advisory run event was not recorded; continuing without it",
        {
          runId: input.runId,
          error: telemetryErrorType(error),
          // The response status tells a rejected write from one that never arrived.
          ...(attempt.rejectedStatus === undefined ? {} : { status: attempt.rejectedStatus }),
        },
      );
    }
  };
  const scheduleAppend = (events: Record<string, unknown>[], callerSignal?: AbortSignal) => {
    if (disabled || events.length === 0) return;
    clearFlushTimer();
    scheduledAppendCount++;
    queuedEventCount += events.length;
    appendQueue = primordialPromiseThen(
      appendQueue,
      async () => {
        try {
          await append(events, undefined, undefined, undefined, callerSignal);
        } finally {
          scheduledAppendCount--;
          queuedEventCount -= events.length;
        }
      },
      (error) => {
        scheduledAppendCount--;
        queuedEventCount -= events.length;
        throw error;
      },
    );
    void primordialPromiseCatch(appendQueue, (error) => {
      disabled = true;
      appendFailure ??= error;
    });
  };
  const startFlushTimer = () => {
    if (disabled || flushTimer !== undefined || pendingEvents.length === 0) return;
    flushTimer = TaskSetTimeout(() => {
      flushTimer = undefined;
      schedulePendingBatches(true);
    }, PROJECT_RUN_OBSERVATION_FLUSH_DELAY_MS);
  };
  const clearFlushTimer = () => {
    if (flushTimer === undefined) return;
    TaskClearTimeout(flushTimer);
    flushTimer = undefined;
  };
  const schedulePendingBatches = (flushAll: boolean) => {
    if (flushAll) clearFlushTimer();
    let scheduledEventCount = 0;
    for (
      const batch of primordialArrayValues(
        buildConversationRunEventBatches({
          events: pendingEvents,
          maxEventsPerBatch: PROJECT_RUN_OBSERVATION_APPEND_BATCH_EVENT_COUNT,
        }),
      )
    ) {
      const isTailBatch = scheduledEventCount + batch.length === pendingEvents.length;
      if (
        !flushAll && isTailBatch &&
        batch.length < PROJECT_RUN_OBSERVATION_APPEND_BATCH_EVENT_COUNT
      ) break;
      scheduleAppend(batch);
      scheduledEventCount += batch.length;
    }
    if (scheduledEventCount > 0) {
      pendingEvents = primordialArraySlice(pendingEvents, scheduledEventCount);
    }
    if (!flushAll) startFlushTimer();
  };
  return {
    appendEvents: async (events, options) => {
      if (options?.abortSignal && isAbortSignalAborted(options.abortSignal)) {
        throw getProjectRunObservationAbortReason(options.abortSignal);
      }
      if (appendFailure !== undefined) throw appendFailure;
      if (disabled || events.length === 0) return;
      const snapshots: Record<string, unknown>[] = [];
      for (const event of primordialArrayValues(events)) {
        primordialArrayPush(snapshots, snapshotProjectRunObservationEvent(event));
      }
      if (selectRunEventAppendEndpoint(snapshots) === "embedding-contexts") {
        // Reserve the private batch synchronously, before another producer can
        // add public observations. It never shares the pending public buffer.
        schedulePendingBatches(true);
        for (
          const batch of primordialArrayValues(buildConversationRunEventBatches({
            events: snapshots,
            maxEventsPerBatch: PROJECT_RUN_OBSERVATION_APPEND_BATCH_EVENT_COUNT,
          }))
        ) scheduleAppend(batch, options?.abortSignal);
        await appendQueue;
        if (appendFailure !== undefined) throw appendFailure;
        return;
      }
      for (
        const batch of primordialArrayValues(
          buildConversationRunEventBatches({
            events: snapshots,
            maxEventsPerBatch: PROJECT_RUN_OBSERVATION_APPEND_BATCH_EVENT_COUNT,
          }),
        )
      ) {
        for (const event of primordialArrayValues(batch)) primordialArrayPush(pendingEvents, event);
        schedulePendingBatches(false);
        if (queuedEventCount >= PROJECT_RUN_OBSERVATION_MAX_QUEUED_EVENT_COUNT) {
          try {
            await appendQueue;
          } catch (error) {
            disabled = true;
            appendFailure ??= error;
            throw error;
          }
        }
      }
      if (appendFailure !== undefined) throw appendFailure;
    },
    appendAdvisoryEvent: async (event) => {
      if (appendFailure !== undefined) throw appendFailure;
      if (disabled) {
        throw new DurableRunEventPersistenceError("Project run observation sink is disabled");
      }
      // Ordered behind earlier appends so the mirror's cursor stays coherent.
      scheduledAppendCount++;
      const attempt = primordialPromiseThen(
        appendQueue,
        async () => {
          try {
            await appendAdvisory(event);
          } finally {
            scheduledAppendCount--;
          }
        },
        (error) => {
          scheduledAppendCount--;
          throw error;
        },
      );
      appendQueue = attempt;
      void primordialPromiseCatch(attempt, (error) => {
        disabled = true;
        appendFailure ??= error;
      });
      await attempt;
    },
    appendTaskStep: async (started, success) => {
      if (disabled) {
        throw new DurableRunEventPersistenceError("Project run observation sink is disabled");
      }
      const failure = input.stepName === "tool" ? "Tool execution failed" : "Task execution failed";
      // Same signed attempt replays the same source identity; retries have distinct attempt IDs.
      const hash = await computeObservationHash(privateJsonStringify([
        "project-task-step-v1",
        input.runId,
        input.canonicalRunId,
        input.attemptId,
      ]));
      const segment = (start: number, end: number) =>
        IntrinsicReflectApply(StringSlice, hash, [start, end]) as string;
      const stepId = `${segment(0, 8)}-${segment(8, 12)}-8${segment(13, 16)}-8${segment(17, 20)}-${
        segment(20, 32)
      }`;
      await append(
        [{
          type: started ? "STEP_STARTED" : "STEP_FINISHED",
          stepId,
          stepName: input.stepName,
          ...(!started
            ? {
              status: success ? "completed" : "failed",
              exitCode: success ? 0 : 1,
              errorMessage: success ? null : failure,
            }
            : {}),
        }],
        undefined,
        { kind: started ? "step_started" : "step_ended", step_id: stepId, event_index: 0 },
      );
    },
    appendExecutionEntry: async () => {
      // A redelivered trusted attempt records the same logical entry and exact payload.
      const hash = await computeObservationHash(privateJsonStringify([
        "project-runtime-execution-entry-v1",
        input.runId,
        input.canonicalRunId,
        input.attemptId,
      ]));
      const segment = (start: number, end: number) =>
        IntrinsicReflectApply(StringSlice, hash, [start, end]) as string;
      const occurrenceId = `${segment(0, 8)}-${segment(8, 12)}-8${segment(13, 16)}-8${
        segment(17, 20)
      }-${segment(20, 32)}`;
      await append([{
        type: "RUNTIME_EVENT_RECORDED",
        runtime: "veryfront",
        kind: "runtime_context",
        value: { runId: input.runId },
      }], occurrenceId);
    },
    handleChunk: async () => {},
    takeModelCallCaptureReceipt(modelCallId) {
      const key = IntrinsicReflectApply(StringToLowerCase, modelCallId, []) as string;
      const receipt = modelCallCaptureReceipts.get(key);
      if (receipt) modelCallCaptureReceipts.delete(key);
      return receipt;
    },
    async flush() {
      for (;;) {
        schedulePendingBatches(true);
        const queue = appendQueue;
        try {
          await queue;
        } catch (error) {
          disabled = true;
          appendFailure ??= error;
          throw error;
        }
        if (pendingEvents.length === 0 && scheduledAppendCount === 0 && appendQueue === queue) {
          break;
        }
      }
      return {
        disabled,
        latestEventId,
        latestExternalEventSequence: 0,
        inFlight: scheduledAppendCount > 0,
        pendingEventCount: pendingEvents.length,
        hasFlushTimer: flushTimer !== undefined,
        hasRetryTimer: false,
        consecutiveFailures: 0,
      };
    },
    getSnapshot() {
      return {
        disabled,
        latestEventId,
        latestExternalEventSequence: 0,
        inFlight: scheduledAppendCount > 0,
        pendingEventCount: pendingEvents.length,
        hasFlushTimer: flushTimer !== undefined,
        hasRetryTimer: false,
        consecutiveFailures: 0,
      };
    },
    dispose() {
      clearFlushTimer();
      disabled = true;
    },
  };
}

function isPermittedProjectRunObservationEventType(type: string): boolean {
  switch (type) {
    case "RUN_STARTED":
    case "RUN_FINISHED":
    case "RUN_ERROR":
      return false;
    default:
      return true;
  }
}

function readRuntimeOwnershipEventAuthorityCanonicalRunId(
  request: ProjectRunExecuteRequest,
  eventToken: string | undefined,
): string | undefined {
  if (eventToken === undefined) return undefined;
  try {
    return readProjectExecutionParent(
      eventToken,
      request.runId,
      request.projectId,
    ).canonicalRunId;
  } catch {
    return undefined;
  }
}

function shouldObserveProjectRunRuntime(request: ProjectRunExecuteRequest): boolean {
  if (request.kind === "workflow") return true;
  switch (request.target) {
    case "task:eval":
    case "task:release-asset-build":
    case "task:dependency-artifact-build":
    case "task:style-artifact-build":
      return false;
    default:
      return true;
  }
}

function requireProjectRunObservationParent(
  request: ProjectRunExecuteRequest,
  eventToken: string | undefined,
) {
  if (!eventToken) {
    throw ORCHESTRATION_ERROR.create({
      detail: "Project run observation requires run event authority",
    });
  }
  const parent = readProjectExecutionParent(
    eventToken,
    request.runId,
    request.projectId,
  );
  if (
    request.canonicalRunId !== undefined &&
    (IntrinsicReflectApply(StringToLowerCase, request.canonicalRunId, []) as string) !==
      (IntrinsicReflectApply(StringToLowerCase, parent.canonicalRunId, []) as string)
  ) {
    throw ORCHESTRATION_ERROR.create({ detail: "Project run observation authority mismatch" });
  }

  return { ...parent, eventToken };
}

async function withProjectRunRuntimeObservations<T>(
  input: {
    request: ProjectRunExecuteRequest;
    abortSignal: AbortSignal;
    eventToken: string | undefined;
    hostAppend: RunEventAppend | undefined;
    entry?: "runtime_ownership_index_probe";
    operation: (lifecycle?: TaskExecutionLifecycle) => Promise<T>;
  },
): Promise<T> {
  const parent = requireProjectRunObservationParent(input.request, input.eventToken);

  const mirror = createProjectRunObservationMirror({
    stepName: input.request.kind === "tool" ? "tool" : "task",
    projectId: input.request.projectId,
    runId: input.request.runId,
    canonicalRunId: parent.canonicalRunId,
    attemptId: parent.attemptId,
    send: input.hostAppend ?? createDirectRunEventAppend(parent.canonicalRunId, parent.eventToken),
    abortSignal: input.abortSignal,
  });

  const runtimeObservationWriterCapability = createRuntimeObservationWriterCapability({
    scope: {
      runId: input.request.runId,
      canonicalRunId: parent.canonicalRunId,
      projectId: input.request.projectId,
    },
    assertActive: () => {
      if (mirror.getSnapshot().disabled) {
        throw new DurableRunEventPersistenceError(
          "Project run observation sink is no longer active",
        );
      }
    },
  });
  const sink = createDurableRunEventSink({
    mirror,
    abortSignal: input.abortSignal,
  });
  bindRuntimeObservationWriterCapability(sink, runtimeObservationWriterCapability);
  // Progress-style events share the run's writer but must not take the mandatory
  // lane down with them when one write is lost. The advisory lane is ordered on the
  // mirror's queue only, not on the mandatory sink's persistence tail, so it suits
  // work that emits no mandatory-sink events of its own while it reports progress.
  projectRunAdvisoryEventSinks.set(
    sink,
    createTimedAgentRunEventSink((event) => mirror.appendAdvisoryEvent({ ...event })),
  );
  projectRunStepEventWriters.set(sink, (event) => mirror.appendAdvisoryEvent(event));
  // Integration calls made by workflow or task code go on the advisory lane too,
  // bounded like an agent's tool events so an oversized result cannot be refused.
  bindCodeToolCallEventWriter(sink, async (events) => {
    for (const event of primordialArrayValues(normalizeConversationRunEvents(events as never))) {
      await mirror.appendAdvisoryEvent(event);
    }
  });
  const createObserver = () => {
    const encoder = createAgUiEncoderState();
    return async (event: AgUiRuntimeStreamEvent) => {
      try {
        // Parent entry is recorded once by this host boundary; nested agent contexts
        // must not create a second parent execution-start occurrence.
        if (event.type === "data-veryfront.runtime_context") return;
        const events: ProjectRunObservationEvent[] = [];
        for (
          const { event: type, payload } of primordialArrayValues(
            mapRuntimeStreamEventToAgUiEvents(encoder, event),
          )
        ) {
          // The enclosing Task/Workflow owns terminal lifecycle. Retain a nested
          // agent's streamed failure as a native, nonterminal runtime observation.
          const candidate = encodeProjectRunObservationCandidate(type, payload, encoder);
          if (typeof candidate.type !== "string") {
            throw new Error(
              "Invalid encoded project run observation event",
            );
          }
          primordialArrayPush(events, { ...candidate, type: candidate.type });
        }
        const normalized = normalizeConversationRunEvents(
          primordialArrayFilter(
            events,
            (candidate) => isPermittedProjectRunObservationEventType(candidate.type),
          ),
        );
        await mirror.appendEvents(normalized);
      } catch (error) {
        // Encoding and batching failures also lose mandatory evidence, even when
        // project code catches the error before any append reaches the API.
        mirror.dispose();
        throw error;
      }
    };
  };

  try {
    // This host boundary observes entry into the runtime, before project code runs.
    // The API binds the accepted source occurrence to the current signed attempt.
    if (input.entry === "runtime_ownership_index_probe") {
      // Establish the signed attempt's cursor without claiming project execution.
      await mirror.appendEvents([{
        type: "RUNTIME_EVENT_RECORDED",
        runtime: "veryfront",
        kind: "runtime_ownership_index_probe_started",
        value: { runId: input.request.runId },
      }]);
      await mirror.flush({ abortSignal: input.abortSignal, throwOnTimeoutRetry: true });
    } else {
      await mirror.appendExecutionEntry();
    }
    const executeChild: Parameters<typeof withLocalChildExecution>[0] = (invocation) =>
      withLocalChildExecution(
        executeChild,
        () => invocation.execute({ onEvent: createObserver() }),
        undefined,
        undefined,
        createObserver,
      );
    const result = await runWithMandatoryRunEventSink(
      sink,
      () =>
        withLocalChildExecution(
          executeChild,
          () =>
            input.operation({
              started: async () => {
                await mirror.flush({ abortSignal: input.abortSignal, throwOnTimeoutRetry: true });
                await mirror.appendTaskStep(true);
              },
              finished: async (success) => {
                await mirror.flush({ abortSignal: input.abortSignal, throwOnTimeoutRetry: true });
                await mirror.appendTaskStep(false, success);
              },
            }),
          undefined,
          undefined,
          createObserver,
        ),
    );
    const snapshot = await mirror.flush({
      abortSignal: input.abortSignal,
      throwOnTimeoutRetry: true,
    });
    const failedExecution = isRecord(result) && result.success === false;
    if (snapshot.disabled && !failedExecution) {
      throw new DurableRunEventPersistenceError("Project run observation sink is disabled");
    }
    return result;
  } catch (error) {
    const snapshot = mirror.getSnapshot();
    if (!snapshot.disabled || snapshot.pendingEventCount > 0 || snapshot.inFlight) {
      await mirror.flush({
        abortSignal: input.abortSignal,
        throwOnTimeoutRetry: true,
      });
    }
    throw error;
  } finally {
    revokeRuntimeObservationWriterCapability(runtimeObservationWriterCapability);
    mirror.dispose();
  }
}

/** Release acknowledgement bodies through operations captured before project code runs. */
async function cancelAcknowledgementBody({ body }: RunEgressReply): Promise<void> {
  if (body) await cancelPrivateStream(body);
}

async function readRunReply({ body }: RunEgressReply): Promise<unknown> {
  if (!body) return undefined;
  const reader = getPrivateStreamReader(body);
  try {
    const decoder = createPrivateTextDecoder("utf-8", { fatal: true });
    let text = "";
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return privateJsonParse(text + decoder.decode());
      text += decoder.decode(chunk.value, { stream: true });
    }
  } catch (error) {
    await reader.cancel();
    throw error;
  } finally {
    reader.releaseLock();
  }
}

const RunStopObserverNow = Date.now;

function createDirectRunStopTransport(req: Request, runId: string): RunStopTransport | undefined {
  const rawToken = readIngressCredential(req, INGRESS_RUN_STOP_TOKEN_HEADER);
  if (rawToken === null) return undefined;
  const token = requireInferenceProviderCredential(rawToken, "Run stop token header");
  try {
    const apiUrl = requireHostPrivateApiHttps(resolveHostOwnedSourceApiBaseUrl());
    const base = `${apiUrl}/runs/${encodeURIComponent(runId)}`;
    const transport = createVeryfrontApiOriginBoundOutboundFetch(apiUrl);
    const post = (url: string) => async (signal: AbortSignal) =>
      snapshotRunEgressReply(
        await transport(url, {
          method: "POST",
          redirect: "error",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: "{}",
          signal,
        }),
      );
    return {
      expiresAt: readRunStopObserverExpiry(token),
      readStatus: createCancellationStatusReader(transport, `${base}/cancellation-status`, token),
      acknowledgeCancellation: post(`${base}/cancellation-ack`),
      acknowledgePause: post(`${base}/pause-ack`),
    };
  } catch {
    serverLogger.warn("[project-run-execute] Stop acknowledgement transport is unavailable", {
      runId,
    });
    return undefined;
  }
}

/** Independent evidence of a settled execution, never evidence from abort alone. */
function createRunStopAcknowledger(
  req: Request,
  runId: string,
  stop: RunStopTransport | undefined,
  executionSignal?: AbortSignal,
  afterAcknowledged?: () => Promise<void>,
  onCancellationRequested?: () => void,
): {
  acknowledge: (recheckCancellation?: boolean) => Promise<void>;
  startObserver: () => boolean;
  disposeObserver: () => void;
} | undefined {
  if (!stop) return undefined;
  const { expiresAt, readStatus, acknowledgeCancellation } = stop;
  let observerStarted = false;
  let observerDisposed = false;
  let stopObservation = () => {};
  const disposeObserver = () => {
    observerDisposed = true;
    stopObservation();
  };
  const startObserver = () => {
    if (observerStarted || observerDisposed) return false;
    observerStarted = true;
    if (onCancellationRequested && expiresAt !== undefined && expiresAt > RunStopObserverNow()) {
      stopObservation = observeProjectRunCancellation({
        readStatus,
        expiresAt,
        onStopRequested: () => {
          // Canonical cancellation survives completed HTTP transport. It is still not
          // settlement evidence: acknowledge() must follow the actual callback stop.
          cancellationObserved = true;
          onCancellationRequested();
        },
      });
      return true;
    }
    return false;
  };
  const lifetime = getRequestTransportLifetime(req);
  const signal = executionSignal ?? lifetime?.signal ??
    readRequestSignal(req);
  let stopped = false;
  let cancellationObserved = isAbortSignalAborted(signal);
  let acknowledgement: Promise<void> | undefined;
  let settlementObservation: Promise<void> | undefined;
  const observeSettledCancellation = async () => {
    if (cancellationObserved || expiresAt === undefined || expiresAt <= RunStopObserverNow()) {
      return;
    }
    try {
      const signal = ReflectApply(RunStopTimeout, AbortSignal, [1_000]) as AbortSignal;
      const response = await readStatus(signal);
      if (response.status !== 200 || !response.body) {
        await cancelAcknowledgementBody(response);
        return;
      }
      if (
        await readCancellationRequested(response.body, signal) &&
        expiresAt > RunStopObserverNow() && !isAbortSignalAborted(signal)
      ) cancellationObserved = true;
    } catch {
      // An unavailable or refused observation cannot establish cancellation.
    }
  };
  const reconcile = (): Promise<void> => {
    if (!stopped || !cancellationObserved) return primordialPromiseResolve(undefined);
    acknowledgement ??= sendAcknowledgement();
    return acknowledgement;
  };
  const observeCancellation = () => {
    if (!isAbortSignalAborted(signal)) return;
    cancellationObserved = true;
    removeAbortSignalListener(signal, observeCancellation);
    void reconcile();
  };
  ReflectApply(RunStopAddListener, signal, ["abort", observeCancellation]);
  if (isAbortSignalAborted(signal)) observeCancellation();
  const finishResponse = () => {
    // Completion retires observation, not pending positive settlement evidence.
    if (isAbortSignalAborted(signal)) observeCancellation();
    removeAbortSignalListener(signal, observeCancellation);
  };
  if (lifetime?.completed) {
    void primordialPromiseThen(lifetime.completed, finishResponse, finishResponse);
  }
  async function sendAcknowledgement(): Promise<void> {
    try {
      // Execution's signal is already aborted; this request owns its deadline.
      const response = await acknowledgeCancellation(
        ReflectApply(RunStopTimeout, AbortSignal, [10_000]),
      );
      await cancelAcknowledgementBody(response);
      if (response.status < 200 || response.status >= 300) {
        throw new TaskError("Run stop acknowledgement rejected");
      }
      try {
        await afterAcknowledged?.();
      } catch {
        serverLogger.warn(
          "[project-run-execute] Runtime ownership probe failed after stop acknowledgement",
          {
            runId,
          },
        );
      }
    } catch {
      // Best effort. Missing acknowledgement remains unconfirmed in the API.
      serverLogger.warn("[project-run-execute] Could not acknowledge stopped execution", { runId });
    }
  }
  return {
    startObserver,
    disposeObserver,
    acknowledge: async (recheckCancellation = false) => {
      stopped = true;
      // A child can report cancellation before the parent's transport is aborted.
      // Failed attempts spend up to one extra second checking for a committed stop.
      if (recheckCancellation) {
        settlementObservation ??= observeSettledCancellation();
        await settlementObservation;
      }
      return reconcile();
    },
  };
}

const StringSlice = String.prototype.slice;

/**
 * The bearer token of the `Authorization` the control plane sent, which the
 * ingress seal took off this run route. Parsed with captured methods: the
 * value is a credential and project code may have patched `String.prototype`.
 */
function readSealedBearerToken(req: Request): string | undefined {
  const authorization = readIngressCredential(req, INGRESS_AUTHORIZATION_HEADER);
  if (authorization === null || authorization.length <= 7) return undefined;
  const scheme = IntrinsicReflectApply(
    StringToLowerCase,
    IntrinsicReflectApply(StringSlice, authorization, [0, 7]) as string,
    [],
  );
  if (scheme !== "bearer ") return undefined;
  return IntrinsicReflectApply(StringSlice, authorization, [7]) as string;
}

async function rejectRunPauseAcknowledgement(
  response: RunEgressReply,
  status: number,
  runId: string,
): Promise<boolean | undefined> {
  if (status === 401 || status === 403 || status === 404) {
    serverLogger.warn(
      "[project-run-execute] Pause acknowledgement was rejected; holding the boundary",
      {
        runId,
        status,
      },
    );
    await cancelAcknowledgementBody(response);
    return true;
  }
  await cancelAcknowledgementBody(response);
  return undefined;
}

function isRunPauseAcknowledgementBody(
  status: number,
  body: unknown,
): body is Record<string, unknown> & { stop: boolean } {
  return status === 200 && isRecord(body) && ObjectHasOwn(body, "stop") &&
    typeof body.stop === "boolean";
}

async function readRunPauseAcknowledgement(
  response: RunEgressReply,
  runId: string,
  afterPauseAcknowledged: (() => Promise<void>) | undefined,
): Promise<boolean | undefined | "retry"> {
  const { status } = response;
  if (status < 500) {
    if (response.status < 200 || response.status >= 300) {
      return await rejectRunPauseAcknowledgement(response, status, runId);
    }
    const body: unknown = await readRunReply(response);
    if (isRunPauseAcknowledgementBody(status, body)) {
      // Only the actual successful server acknowledgement may trigger the probe.
      // Conservative stop decisions after rejection or cancellation are not pause evidence.
      if (body.stop) {
        try {
          await afterPauseAcknowledged?.();
        } catch {
          // Diagnostic probe failures must not change the server acknowledgement decision.
        }
      }
      return body.stop;
    }
  }
  await cancelAcknowledgementBody(response);
  return "retry";
}

/**
 * Ask the control plane whether this attempt should stop at a safe boundary.
 * A `{ "stop": true }` reply means the API confirmed a requested pause for this
 * attempt, or the attempt no longer holds the run. The call is idempotent, so a
 * transport error or 5xx is retried a few times and then answers `undefined`.
 * Permanent 401/403/404 rejections hold immediately. Other unknown and malformed
 * replies never authorize continuation.
 */
function createRunPauseAcknowledger(
  req: Request,
  runId: string,
  stop: RunStopTransport | undefined,
  sleep: (ms: number) => Promise<void>,
  afterPauseAcknowledged?: () => Promise<void>,
): ((decisionStopped?: AbortSignal) => Promise<boolean | undefined>) | undefined {
  if (!stop) return undefined;
  const { acknowledgePause } = stop;
  // Captured before project code runs, so a replaced `Request.prototype.signal` getter cannot
  // throw from or forge the acknowledgement.
  const signal = readRequestSignal(req);
  return async (decisionStopped) => {
    const requestStopped = decisionStopped
      ? ReflectApply(TaskAbortSignalAny, AbortSignal, [[signal, decisionStopped]]) as AbortSignal
      : signal;
    for (let attempt = 1;; attempt++) {
      if (isAbortSignalAborted(requestStopped)) return true;
      try {
        // A cancelled request stops waiting for the answer at once.
        const response = await acknowledgePause(ReflectApply(TaskAbortSignalAny, AbortSignal, [[
          requestStopped,
          ReflectApply(RunStopTimeout, AbortSignal, [WORKFLOW_PAUSE_ACK_TIMEOUT_MS]),
        ]]));
        const decision = await readRunPauseAcknowledgement(response, runId, afterPauseAcknowledged);
        if (decision !== "retry") return decision;
      } catch {
        // A transport failure or unreadable reply is retried like a 5xx.
      }
      // A cancelled request stops at this boundary; the cancellation then ends the run.
      if (isAbortSignalAborted(requestStopped)) return true;
      if (attempt >= WORKFLOW_PAUSE_ACK_ATTEMPTS) {
        serverLogger.warn("[project-run-execute] Could not read the pause acknowledgement", {
          runId,
        });
        return undefined;
      }
      await sleepUntilAborted(sleep, WORKFLOW_PAUSE_ACK_RETRY_MS, [requestStopped]);
    }
  };
}

function getRuntimeApiToken(req: Request, ctx: HandlerContext): string {
  return readIngressCredential(req, INGRESS_API_TOKEN_HEADER) ?? readSealedBearerToken(req) ??
    ctx.proxyToken ?? ctx.requestContext?.token ?? "";
}

function getHeaderFirstValue(value: string | null): string | undefined {
  return value?.split(",")[0]?.trim() || undefined;
}

function getForwardedProtocol(req: Request): "http:" | "https:" | undefined {
  const value = getHeaderFirstValue(req.headers.get("x-forwarded-proto"))?.replace(/:$/, "");
  return value === "http" || value === "https" ? `${value}:` : undefined;
}

function getRequestOriginCandidates(req: Request): Set<string> {
  const url = new URL(req.url);
  const protocols = new Set([url.protocol]);
  const forwardedProtocol = getForwardedProtocol(req);
  if (forwardedProtocol) protocols.add(forwardedProtocol);

  const hosts = new Set([url.host]);
  const hostHeader = getHeaderFirstValue(req.headers.get("host"));
  const forwardedHost = getHeaderFirstValue(req.headers.get("x-forwarded-host"));
  if (hostHeader) hosts.add(hostHeader);
  if (forwardedHost) hosts.add(forwardedHost);

  const origins = new Set<string>();
  for (const protocol of protocols) {
    for (const host of hosts) {
      origins.add(`${protocol}//${host}`);
    }
  }
  return origins;
}

function isRequestSiblingAgUiEndpoint(endpoint: string, req: Request): boolean {
  try {
    const endpointUrl = new URL(endpoint);
    if (endpointUrl.pathname !== "/api/ag-ui") return false;
    return getRequestOriginCandidates(req).has(endpointUrl.origin);
  } catch {
    return false;
  }
}

function isLocalHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
}

function isLocalAgUiEndpoint(endpoint: string): boolean {
  try {
    return isLocalHostname(new URL(endpoint).hostname);
  } catch {
    return false;
  }
}

interface ManagedProjectAgUiEndpointContext {
  forwardedHost: string;
  forwardedProto: string;
  environment: "preview" | "production";
}

function getManagedProjectAgUiEndpointContext(
  endpoint?: string,
  projectSlug?: string,
): ManagedProjectAgUiEndpointContext | null {
  if (!endpoint || !projectSlug) return null;
  try {
    const endpointUrl = new URL(endpoint);
    if (endpointUrl.pathname !== "/api/ag-ui") return null;
    const parsed = parseProjectDomain(endpointUrl.host);
    if (!parsed.isVeryfrontDomain || parsed.slug !== projectSlug) return null;
    return {
      forwardedHost: endpointUrl.host,
      forwardedProto: endpointUrl.protocol.replace(/:$/, ""),
      environment: parsed.environment === "preview" ? "preview" : "production",
    };
  } catch {
    return null;
  }
}

function getRuntimeLocalPort(req: Request): number {
  const url = new URL(req.url);
  const requestPort = isLocalHostname(url.hostname) ? url.port : "";
  for (const value of [getHostEnv("PORT"), getHostEnv("VERYFRONT_PORT"), requestPort]) {
    if (!value) continue;
    const port = Number.parseInt(value, 10);
    if (Number.isInteger(port) && port > 0 && port <= 65_535) return port;
  }
  return DEFAULT_LOCAL_AG_UI_PORT;
}

function getLocalAgUiEndpoint(req: Request): string {
  return `http://127.0.0.1:${getRuntimeLocalPort(req)}/api/ag-ui`;
}

function resolveEvalAgUiEndpoint(
  req: Request,
  endpoint?: string,
  projectSlug?: string,
): string {
  if (!endpoint) {
    return getLocalAgUiEndpoint(req);
  }
  const shouldUseLocalEndpoint = isRequestSiblingAgUiEndpoint(endpoint, req) ||
    !!getManagedProjectAgUiEndpointContext(endpoint, projectSlug) ||
    isLocalAgUiEndpoint(endpoint);
  if (!shouldUseLocalEndpoint) {
    return endpoint;
  }
  return getLocalAgUiEndpoint(req);
}

/**
 * Read the tool allowlist and step budget the eval adapter forwarded for a run.
 *
 * The hosted AG-UI path derives the same values from `runtimeOverrides` and
 * applies them to runtime creation, so the localized path must apply them too:
 * an eval that requests a constrained tool surface must not reach the source
 * agent's full configured tools and MCP servers.
 */
async function readLocalEvalRuntimeRestrictions(
  request: Request,
): Promise<AgUiRuntimeRestrictions | undefined> {
  let body: unknown;
  try {
    const cloned = ReflectApply(RequestPrototypeClone, request, []) as Request;
    body = await (ReflectApply(RequestPrototypeJson, cloned, []) as Promise<unknown>);
  } catch {
    // The AG-UI handler rejects a body it cannot parse, so there is nothing to
    // restrict here.
    return undefined;
  }

  if (!isRecord(body) || !isRecord(body.forwardedProps)) return undefined;
  const veryfront = body.forwardedProps.veryfront;
  if (!isRecord(veryfront)) return undefined;
  const runtimeOverrides = veryfront.runtimeOverrides;
  if (runtimeOverrides === undefined) return undefined;

  const parsed = ParseHostedChatRuntimeOverrides(runtimeOverrides);
  if (!parsed.success) {
    // Fail closed: forwarded restrictions that cannot be read must not degrade
    // into an unrestricted eval run.
    throw INVALID_ARGUMENT.create({ detail: "Eval runtime overrides are invalid" });
  }

  const { allowedTools, maxSteps } = parsed.data;
  if (allowedTools === undefined && maxSteps === undefined) return undefined;
  return {
    ...(allowedTools === undefined ? {} : { allowedTools }),
    ...(maxSteps === undefined ? {} : { maxSteps }),
  };
}

/**
 * The eval adapter's init without its `Authorization` and `x-token`. The local
 * AG-UI handler runs the project's agent in this isolate and reads no
 * credential from its request, so the request it gets carries none. The
 * headers become a null-prototype record first (the adapter sends one), so
 * removing the two is a plain own-property delete.
 */
function withoutLocalEvalCredentials(init: RequestInit | undefined): RequestInit {
  const local = createNativeRequestInit(init);
  const headers = readOwnInitField(local, "headers") as Record<string, string> | undefined;
  if (headers !== undefined) {
    delete headers["authorization"];
    delete headers[INGRESS_API_TOKEN_HEADER];
  }
  return local;
}

/**
 * The restrictions a local eval run applies, resolved per field.
 *
 * A field the eval config sets wins: it comes from the control-plane request
 * and project code cannot rewrite it on its way here. A field the config
 * leaves unset falls back to the value the eval adapter forwarded in the
 * request body (for example an eval case's own `allowedTools` or `maxSteps`),
 * the same `config ?? case` resolution the hosted path's forwarded runtime
 * overrides get. Taking the configured set whole would drop a forwarded field
 * the config never set and run the source agent with its full tool set or
 * step budget. The forwarded body only fills fields the config left open, so
 * it can add a restriction but never loosen a configured one.
 */
async function resolveLocalEvalRuntimeRestrictions(
  configured: AgUiRuntimeRestrictions | undefined,
  request: Request,
): Promise<AgUiRuntimeRestrictions | undefined> {
  if (configured?.allowedTools !== undefined && configured.maxSteps !== undefined) {
    return configured;
  }
  const forwarded = await readLocalEvalRuntimeRestrictions(request);
  const allowedTools = configured?.allowedTools ?? forwarded?.allowedTools;
  const maxSteps = configured?.maxSteps ?? forwarded?.maxSteps;
  if (allowedTools === undefined && maxSteps === undefined) return undefined;
  return {
    ...(allowedTools === undefined ? {} : { allowedTools }),
    ...(maxSteps === undefined ? {} : { maxSteps }),
  };
}

function createLocalEvalAgentFetch(input: {
  endpoint: string;
  agentId?: string;
  runtimeRestrictions?: AgUiRuntimeRestrictions;
}): AgentServiceEvalAdapterConfig["fetch"] | undefined {
  if (!input.agentId || !isLocalAgUiEndpoint(input.endpoint)) return undefined;

  const agent = agentRegistry.get(input.agentId);
  if (!agent) return undefined;

  return async (requestInput, init) => {
    const request = new NativeRequest(requestInput, withoutLocalEvalCredentials(init));
    // Not local: the adapter's credentials are minted for the local endpoint
    // only, so the request goes without them, through the host transport
    // captured at load rather than a global fetch project code may replace.
    if (!isLocalAgUiEndpoint(request.url)) {
      return trustedHostFetch(requestInput, withoutLocalEvalCredentials(init));
    }
    const runtimeRestrictions = await resolveLocalEvalRuntimeRestrictions(
      input.runtimeRestrictions,
      request,
    );
    const handler = createAgUiHandler({
      agent,
      context: { runIdBindsToolAuthorization: false },
      ...(runtimeRestrictions ? { runtimeRestrictions } : {}),
    });
    // The generic AG-UI handler does not read the eval's environment context,
    // so render it for this agent the way a local CLI eval does.
    const environmentContext = readEvalAgentEnvironmentContext(init);
    return environmentContext === undefined
      ? await handler(request)
      : await runWithEvalEnvironmentContext(agent.id, environmentContext, () => handler(request));
  };
}

/** The eval or example environment context an agent-service eval request forwards. */
function readEvalAgentEnvironmentContext(init: RequestInit | undefined): string | undefined {
  if (typeof init?.body !== "string") return undefined;
  try {
    // Parsed with the parser captured at load: the project eval module has
    // loaded by now and may have replaced the global JSON.parse.
    return readOwnEvalEnvironmentContext(privateJsonParse(init.body));
  } catch {
    return undefined;
  }
}

interface DurableEvalAgentFetchInput extends
  Pick<
    ProjectRunExecuteRequest,
    "runtimeTargetKind" | "runtimeTargetEnvironmentId" | "runtimeTargetBranchId"
  > {
  apiBaseUrl: string;
  authToken: string;
  projectId: string;
  parentRunId: string;
  agentId: string;
}

function parseEvalAgentRequestBody(init: RequestInit | undefined): AgentServiceEvalRequestBody {
  if (typeof init?.body !== "string") {
    throw INVALID_ARGUMENT.create({ detail: "Managed eval agent request body must be JSON" });
  }

  const body: unknown = JSON.parse(init.body);
  if (
    typeof body !== "object" || body === null ||
    typeof (body as { runId?: unknown }).runId !== "string" ||
    !Array.isArray((body as { messages?: unknown }).messages)
  ) {
    throw INVALID_ARGUMENT.create({ detail: "Managed eval agent request body is invalid" });
  }

  return body as AgentServiceEvalRequestBody;
}

function getEvalAgentPrompt(request: AgentServiceEvalRequestBody): string {
  const prompt = request.messages
    .flatMap((message) => message.parts)
    .map((part) => part.text)
    .join("\n");
  if (prompt.trim().length === 0) {
    throw INVALID_ARGUMENT.create({ detail: "Managed eval agent prompt is required" });
  }
  return prompt;
}

function createApiUrl(apiBaseUrl: string, path: string): URL {
  const baseHref = apiBaseUrl.endsWith("/") ? apiBaseUrl : `${apiBaseUrl}/`;
  const relativePath = path.startsWith("/") ? path.slice(1) : path;
  return new URL(relativePath, baseHref);
}

function createDurableEvalAgentForwardedProps(
  input: DurableEvalAgentFetchInput,
  request: AgentServiceEvalRequestBody,
): Record<string, unknown> {
  // The durable hosted runtime reads `model` and `runtimeOverrides` from the
  // top level of the forwarded props, so promote the eval overrides out of the
  // `veryfront` envelope while keeping the remaining metadata nested.
  // Read as an own property: an inherited `veryfront` is not the eval's.
  const veryfront = readOwnEvalForwardedVeryfront(request) as
    | AgentServiceEvalForwardedProps
    | undefined;
  return {
    ...request.forwardedProps,
    // The adapter body never carries agent selection (public AG-UI must not
    // honor it), so stamp the server-resolved agent here instead.
    veryfront: { ...veryfront, agentId: input.agentId },
    ...(veryfront?.model !== undefined ? { model: veryfront.model } : {}),
    ...(veryfront?.runtimeOverrides !== undefined
      ? { runtimeOverrides: veryfront.runtimeOverrides }
      : {}),
    prompt: getEvalAgentPrompt(request),
  };
}

function createDurableEvalAgentRunBody(
  input: DurableEvalAgentFetchInput,
  request: AgentServiceEvalRequestBody,
) {
  const targets = resolveConversationRunTargets({
    projectId: input.projectId,
    runtimeTargetKind: input.runtimeTargetKind ?? null,
    environmentId: input.runtimeTargetEnvironmentId ?? null,
    branchId: input.runtimeTargetBranchId ?? null,
  });
  function createRuntimeTarget() {
    if (targets.runtimeTargetKind === "environment") {
      return { type: "environment", id: targets.targetEnvironmentId };
    }
    if (targets.runtimeTargetKind === "preview_branch") {
      return { type: "preview_branch", id: targets.targetBranchId };
    }
    return { type: "main_branch" };
  }
  const environmentContext = readOwnEvalEnvironmentContext(request);
  // Durable runs also read the environment context from the `studio_context`
  // item, the same item a Studio message carries. Run admission caps each item
  // at 16 KB, so a larger context travels only in the forwarded props, which
  // the runtime reads in place of the agent's configured context.
  const studioContextItem = environmentContext === undefined
    ? undefined
    : { type: "json" as const, title: "studio_context", data: { environmentContext } };
  const context = studioContextItem !== undefined &&
      getAgUiRuntimeContextItemSchema().safeParse(studioContextItem).success
    ? [...request.context, studioContextItem]
    : request.context;
  return {
    project_id: input.projectId,
    target: { type: "agent", id: input.agentId },
    parent_run_id: input.parentRunId,
    input: getEvalAgentPrompt(request),
    execution: {
      runtime: createRuntimeTarget(),
    },
    config: {
      // Eval examples are isolated headless executions. A runtime service
      // account's owner is attribution, not authority to own a conversation.
      conversation_mode: "none",
      tools: request.tools,
      context,
      forwarded_props: createDurableEvalAgentForwardedProps(input, request),
    },
  };
}

function resolveCanonicalEvalParentRunId(request: ProjectRunExecuteRequest): string {
  const id = request.canonicalRunId;
  if (
    id === undefined || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
  ) {
    throw INPUT_VALIDATION_FAILED.create({
      detail: "Managed eval requires the authenticated canonical parent run UUID",
    });
  }
  return id;
}

function createDurableEvalAgentFetch(
  input: DurableEvalAgentFetchInput,
): NonNullable<AgentServiceEvalAdapterConfig["fetch"]> {
  // The bearer goes out through the Veryfront API transport, captured before
  // project code loaded, in null-prototype inits: the eval module that runs
  // around this fetch can replace the global fetch or Object.prototype getters.
  const send = createVeryfrontApiOriginBoundOutboundFetch(input.apiBaseUrl);

  return async (_requestInput, init) => {
    const requestBody = parseEvalAgentRequestBody(init);
    const createRunUrl = createApiUrl(input.apiBaseUrl, "/runs");
    const createResponse = await send(
      createRunUrl,
      createNativeRequestInit(undefined, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${input.authToken}`,
          Accept: "application/json",
          "Content-Type": "application/json",
          "Idempotency-Key": `eval:${input.parentRunId}:${requestBody.runId}`,
        },
        body: privateJsonStringify(createDurableEvalAgentRunBody(input, requestBody)),
        signal: init?.signal,
      }),
    );
    if (!createResponse.ok) {
      throw API_CLIENT_ERROR.create({
        detail:
          `Veryfront API request failed: ${createResponse.status} ${createResponse.statusText}`,
      });
    }

    const created: unknown = await createResponse.json();
    const runId = (created as { id?: unknown }).id;
    if (
      typeof runId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(runId)
    ) {
      throw API_CLIENT_ERROR.create({
        detail: "Veryfront API returned an invalid durable agent run",
      });
    }

    const streamUrl = createApiUrl(
      input.apiBaseUrl,
      `/runs/${encodeURIComponent(runId)}/stream`,
    );
    const streamResponse = await send(
      streamUrl,
      createNativeRequestInit(undefined, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${input.authToken}`,
          Accept: "text/event-stream",
        },
        signal: init?.signal,
      }),
    );
    if (!streamResponse.ok) {
      throw API_CLIENT_ERROR.create({
        detail:
          `Veryfront API request failed: ${streamResponse.status} ${streamResponse.statusText}`,
      });
    }

    return adaptManagedEvalRunStream(streamResponse);
  };
}

function getEndpointHost(endpoint?: string): string | undefined {
  if (!endpoint) return undefined;
  try {
    return new URL(endpoint).host;
  } catch {
    return undefined;
  }
}

function getEndpointProtocol(endpoint?: string): string | undefined {
  if (!endpoint) return undefined;
  try {
    return new URL(endpoint).protocol.replace(/:$/, "");
  } catch {
    return undefined;
  }
}

function requireCanonicalWriterHttps(apiUrl: string): string {
  const scheme = ReflectApply(StringPrototypeSlice, apiUrl, [0, 8]) as string;
  if (ReflectApply(StringPrototypeToLowerCase, scheme, []) !== "https://") {
    throw new TypeError("The knowledge writer credential requires an HTTPS API endpoint");
  }
  return apiUrl;
}

/** API origin for requests made on behalf of a run: the one the host configured. */
function resolveRunApiBaseUrl(): string {
  return requireHostPrivateApiHttps(resolveHostOwnedSourceApiBaseUrl());
}

const KNOWLEDGE_ASSET_ROUTE = "/knowledge/assets/";

/**
 * A binary write targets one knowledge asset, and its path reaches the API as
 * written. A path that URL parsing would rewrite is not sent.
 */
function isKnowledgeAssetWritePath(apiUrl: string, path: string): boolean {
  if (!isRuntimeFileMutationRequest("PUT", path)) return false;
  const projectEnd = ReflectApply(StringPrototypeIndexOf, path, [
    "/",
    "/projects/".length,
  ]) as number;
  const route = ReflectApply(StringPrototypeSlice, path, [
    projectEnd,
    projectEnd + KNOWLEDGE_ASSET_ROUTE.length,
  ]) as string;
  if (projectEnd < 0 || route !== KNOWLEDGE_ASSET_ROUTE) return false;
  const queryStart = ReflectApply(StringPrototypeIndexOf, path, ["?"]) as number;
  const pathname = queryStart < 0
    ? path
    : ReflectApply(StringPrototypeSlice, path, [0, queryStart]) as string;
  let sentPathname: string;
  try {
    sentPathname = new URL(`${apiUrl}${path}`).pathname;
  } catch {
    return false;
  }
  return ReflectApply(StringPrototypeSlice, sentPathname, [-pathname.length]) === pathname;
}

function createRuntimeApiClient(
  req: Request,
  ctx: HandlerContext,
  defaultSignal?: AbortSignal,
  canonicalWriterAuthority = false,
  retainedWriterToken?: string,
  retainedBearerToken?: string,
  retainedChildWriterAuthority = false,
  authoritySurface: RuntimeOwnershipProbeAuthoritySurface = "current-generation",
): RuntimeApiClient {
  // Every client uses the host-owned API origin; project env files cannot
  // select it. A client that may carry the current-attempt writer credential
  // also requires HTTPS: a boot-configured HTTP API origin does not extend to
  // that credential.
  const apiUrl = canonicalWriterAuthority
    ? requireCanonicalWriterHttps(resolveRunApiBaseUrl())
    : resolveRunApiBaseUrl();
  const token = retainedBearerToken ?? getRuntimeApiToken(req, ctx);
  // The execution request no longer carries the event token; it is retained
  // by the handler and passed in explicitly.
  const writerToken = canonicalWriterAuthority ? retainedWriterToken ?? null : null;
  if (!token) {
    throw INVALID_ARGUMENT.create({ detail: "Missing project runtime API token" });
  }
  // Not the global fetch, which project code loaded for the run can replace.
  const send = createVeryfrontApiOriginBoundOutboundFetch(apiUrl);
  const download = createVeryfrontApiDownloadOutboundFetch(apiUrl);

  async function requestJson<T>(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
    params?: Record<string, string>,
    signal: AbortSignal | undefined = defaultSignal,
    retainedWireBody?: string,
    retainedIdempotencyKey?: string,
    raw?: { bytes: Uint8Array; headers: Record<string, string> },
  ): Promise<T> {
    const url = new URL(`${apiUrl}${path}`);
    for (const [key, value] of Object.entries(params ?? {})) {
      url.searchParams.set(key, value);
    }

    const canonicalMutation = isRuntimeFileMutationRequest(method, path);
    const response = await send(
      url.toString(),
      createNativeRequestInit(undefined, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          ...(raw?.headers ?? {}),
          "Content-Type": raw ? "application/octet-stream" : "application/json",
          ...(retainedIdempotencyKey ? { "Idempotency-Key": retainedIdempotencyKey } : {}),
          ...(writerToken &&
              (canonicalMutation ||
                (retainedChildWriterAuthority && method === "POST" && path === "/runs"))
            ? { "X-Veryfront-Run-Event-Token": writerToken }
            : {}),
        },
        body: raw ? new Uint8Array(raw.bytes) : retainedWireBody ??
          (body === undefined ? undefined : capturedArtifactJsonStringify(body)),
        ...(raw ? { redirect: "error" } : {}),
        signal,
      }),
    );

    if (!ReflectApply(ResponseOkGetter, response, [])) {
      const status = ReflectApply(ResponseStatusGetter, response, []) as number;
      const error = API_CLIENT_ERROR.create({
        detail: `Veryfront API request failed: ${status} ${response.statusText}`,
        status,
      });
      throw await classifyRuntimeOwnershipProbeApiResponse(response, error, authoritySurface);
    }

    if (ReflectApply(ResponseStatusGetter, response, []) === 204) return undefined as T;

    // Project code shares this process and can replace Response.prototype.json; probe
    // readbacks and other API results are parsed with the reader captured at load.
    return await ReflectApply(ResponsePrototypeJson, response, []) as T;
  }

  return {
    putBytes<T>(
      path: string,
      bytes: Uint8Array,
      headers: Record<string, string>,
      options?: { signal?: AbortSignal },
    ): Promise<T> {
      if (!isKnowledgeAssetWritePath(apiUrl, path)) {
        throw INVALID_ARGUMENT.create({
          detail: "Binary writes require a scoped knowledge asset endpoint",
        });
      }
      return requestJson<T>(
        "PUT",
        path,
        undefined,
        undefined,
        options?.signal ?? defaultSignal,
        undefined,
        undefined,
        { bytes, headers },
      );
    },
    postRaw<T>(
      path: string,
      body: string,
      options?: { signal?: AbortSignal; idempotencyKey?: string },
    ): Promise<T> {
      return requestJson<T>(
        "POST",
        path,
        undefined,
        undefined,
        options?.signal,
        body,
        options?.idempotencyKey,
      );
    },
    async getStream(
      path: string,
      options?: { signal?: AbortSignal },
    ): Promise<ReadableStream<Uint8Array>> {
      const response = await download(
        `${apiUrl}${path}`,
        createNativeRequestInit(undefined, {
          method: "GET",
          redirect: "error",
          signal: options?.signal ?? defaultSignal,
          headers: { Authorization: `Bearer ${token}`, Accept: "application/octet-stream" },
        }),
      );
      const contentType = response.headers.get("content-type");
      let mimeType: string | undefined;
      if (contentType !== null) {
        const separator = ReflectApply(StringPrototypeIndexOf, contentType, [";"]) as number;
        const bareType = separator < 0
          ? contentType
          : ReflectApply(StringPrototypeSlice, contentType, [0, separator]) as string;
        const trimmedType = ReflectApply(StringPrototypeTrim, bareType, []) as string;
        mimeType = ReflectApply(StringPrototypeToLowerCase, trimmedType, []) as string;
      }
      if (!response.ok || !response.body || mimeType !== "application/octet-stream") {
        await response.body?.cancel();
        throw API_CLIENT_ERROR.create({
          detail: `Veryfront API upload download failed: ${response.status}`,
        });
      }
      return response.body;
    },
    get<T>(
      path: string,
      params?: Record<string, string>,
      options?: { signal?: AbortSignal },
    ): Promise<T> {
      return requestJson<T>("GET", path, undefined, params, options?.signal);
    },
    post<T>(path: string, body?: unknown, options?: { signal?: AbortSignal }): Promise<T> {
      return requestJson<T>("POST", path, body, undefined, options?.signal);
    },
    put<T>(
      path: string,
      body?: unknown,
      options?: { signal?: AbortSignal; params?: Record<string, string> },
    ): Promise<T> {
      return requestJson<T>("PUT", path, body, options?.params, options?.signal);
    },
    patch<T>(path: string, body?: unknown): Promise<T> {
      return requestJson<T>("PATCH", path, body);
    },
    delete<T>(path: string): Promise<T> {
      return requestJson<T>("DELETE", path);
    },
  };
}

export async function uploadEvalReportToProjectFiles(
  input: EvalReportUploadInput,
): Promise<string | null> {
  const client = createRuntimeApiClient(
    input.req,
    input.ctx,
    input.signal,
    input.eventToken !== undefined,
    input.eventToken,
  );
  const encodedProject = encodeURIComponent(input.projectReference);
  const encodedPath = encodeURIComponent(input.reportPath);
  const { runtimeTargetKind, runtimeTargetBranchId, runtimeTargetEnvironmentId } = input.request;
  validateRuntimeTargetSelection(
    runtimeTargetKind,
    runtimeTargetEnvironmentId,
    runtimeTargetBranchId,
  );
  const response = await client.put<{ path?: string }>(
    `/projects/${encodedProject}/files/${encodedPath}`,
    // The native serializer must not invoke an inherited project toJSON hook.
    {
      __proto__: null,
      content: input.content ?? serializeEvalReportFile(input.report, input.reportPath),
    },
    {
      signal: input.signal,
      params: runtimeTargetKind === "preview_branch" && runtimeTargetBranchId
        ? { branch_id: runtimeTargetBranchId }
        : undefined,
    },
  );
  input.signal?.throwIfAborted();
  return response.path ?? input.reportPath;
}

function getStringArrayConfig(
  config: Record<string, unknown>,
  keys: readonly string[],
): string[] {
  for (let keyIndex = 0; keyIndex < keys.length; keyIndex++) {
    const key = keys[keyIndex];
    if (key === undefined) continue;
    const value = getOwnDataProperty(config, key);
    if (ArrayIsArray(value)) {
      const strings: string[] = [];
      for (let valueIndex = 0; valueIndex < value.length; valueIndex++) {
        const item = value[valueIndex];
        if (typeof item === "string" && item.length > 0) strings[strings.length] = item;
      }
      return strings;
    }
  }

  return [];
}

/**
 * Read the eval tool allowlist from the run config, failing closed.
 *
 * Only an absent key (or one holding `undefined`, which JSON cannot carry)
 * leaves the allowlist unset. Any other value must be an array of non-empty
 * strings. A malformed value, including `null`, is rejected rather than read
 * as unset: unset hands the run the eval case's allowlist or the agent's full
 * tool set, so a typo such as `allowed_tools: "lookup"` would widen the run.
 * Every present key is checked, so a valid alias cannot hide a malformed one.
 */
function getEvalAllowedToolsConfig(config: Record<string, unknown>): string[] | undefined {
  const keys = ["allowed_tools", "allowedTools"] as const;
  let allowedTools: string[] | undefined;
  for (let keyIndex = 0; keyIndex < keys.length; keyIndex++) {
    const key = keys[keyIndex]!;
    const value = getOwnDataProperty(config, key);
    if (value === undefined) continue;
    if (!ArrayIsArray(value)) {
      throw INVALID_ARGUMENT.create({
        detail: "Eval allowed_tools must be an array of tool names",
      });
    }
    const names: string[] = [];
    for (let valueIndex = 0; valueIndex < value.length; valueIndex++) {
      const item = value[valueIndex];
      if (typeof item !== "string" || item.length === 0) {
        throw INVALID_ARGUMENT.create({
          detail: "Eval allowed_tools must contain only non-empty tool names",
        });
      }
      names[names.length] = item;
    }
    allowedTools ??= names;
  }
  return allowedTools;
}

function getStringConfig(
  config: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (let keyIndex = 0; keyIndex < keys.length; keyIndex++) {
    const key = keys[keyIndex];
    if (key === undefined) continue;
    const value = getOwnDataProperty(config, key);
    if (typeof value === "string" && value.length > 0) return value;
  }

  return undefined;
}

async function resolveUploadIdsToPaths(
  client: RuntimeApiClient,
  projectReference: string,
  uploadIds: string[],
): Promise<string[]> {
  const paths: string[] = [];
  for (const uploadId of uploadIds) {
    const upload = await client.get<{ path?: string }>(
      `/projects/${encodeURIComponent(projectReference)}/uploads/${encodeURIComponent(uploadId)}`,
    );
    if (!upload.path) {
      throw RESOURCE_NOT_FOUND.create({ detail: `Upload not found: ${uploadId}` });
    }
    paths.push(upload.path);
  }
  return paths;
}

type KnowledgeRuntimeProgressValue = {
  version: 1;
  phase: string;
  source_ordinal: number;
  source_count: number;
  source_type: string;
  progress: {
    unit: string;
    current: number;
    total?: number;
  };
};

type KnowledgeRuntimeProgressBridge = {
  record: (level: string, message: string, metadata?: Record<string, unknown>) => void;
  flush: () => Promise<void>;
};

const KNOWLEDGE_RUNTIME_PROGRESS_PHASES = new Set([
  "file_processing",
  "parser_started_pre_call",
  "pdf_page_completed",
  "ppt_slide_completed",
  "document_file_completed",
  "file_completed",
  "file_failed",
]);
const KNOWLEDGE_RUNTIME_PROGRESS_SOURCE_TYPES = new Set([
  "pdf",
  "pptx",
  "docx",
  "markdown",
  "json",
  "text",
  "html",
  "csv",
  "unknown",
]);
const KNOWLEDGE_RUNTIME_PROGRESS_UNITS = new Set(["file", "page", "slide"]);
const KNOWLEDGE_RUNTIME_PARSER_PROGRESS_PHASES = new Set([
  "pdf_page_completed",
  "ppt_slide_completed",
  "document_file_completed",
]);

function readKnowledgeProgressString(
  metadata: Record<string, unknown>,
  key: string,
  allowed: Set<string>,
): string | undefined {
  const value = getOwnDataProperty(metadata, key);
  if (typeof value !== "string") return undefined;
  return allowed.has(value) ? value : undefined;
}

function readKnowledgeProgressInteger(
  metadata: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = getOwnDataProperty(metadata, key);
  if (typeof value !== "number" || !NumberIsFinite(value) || MathTrunc(value) !== value) {
    return undefined;
  }
  return value > 0 ? value : undefined;
}

function readKnowledgeRuntimeProgressValue(
  metadata: Record<string, unknown> | undefined,
): KnowledgeRuntimeProgressValue | undefined {
  if (metadata === undefined) return undefined;
  const phase = readKnowledgeProgressString(
    metadata,
    "phase",
    KNOWLEDGE_RUNTIME_PROGRESS_PHASES,
  );
  const sourceOrdinal = readKnowledgeProgressInteger(metadata, "source_ordinal") ??
    readKnowledgeProgressInteger(metadata, "progress_current");
  const sourceCount = readKnowledgeProgressInteger(metadata, "source_count") ??
    readKnowledgeProgressInteger(metadata, "progress_total");
  const sourceType = readKnowledgeProgressString(
    metadata,
    "source_type",
    KNOWLEDGE_RUNTIME_PROGRESS_SOURCE_TYPES,
  ) ?? "unknown";
  if (phase === undefined || sourceOrdinal === undefined || sourceCount === undefined) {
    return undefined;
  }

  const progressUnit = readKnowledgeProgressString(
    metadata,
    "progress_unit",
    KNOWLEDGE_RUNTIME_PROGRESS_UNITS,
  ) ?? "file";
  const progressCurrent = readKnowledgeProgressInteger(metadata, "progress_current") ??
    sourceOrdinal;
  const progressTotal = readKnowledgeProgressInteger(metadata, "progress_total");
  return {
    version: 1,
    phase,
    source_ordinal: sourceOrdinal,
    source_count: sourceCount,
    source_type: sourceType,
    progress: {
      unit: progressUnit,
      current: progressCurrent,
      ...(progressTotal === undefined ? {} : { total: progressTotal }),
    },
  };
}

export function createKnowledgeRuntimeProgressBridge(): KnowledgeRuntimeProgressBridge | undefined {
  const mandatory = getActiveRunEventSinks().mandatory;
  if (!mandatory) return undefined;
  // Progress is advisory: the host's advisory lane reports only failures that end
  // the run's writer authority. A sink without that lane keeps every failure fatal.
  const sink = projectRunAdvisoryEventSinks.get(mandatory) ?? mandatory;
  const pending: Promise<void>[] = [];
  const emittedParserProgress = new Set<string>();
  let firstFailure: unknown;

  const queue = (event: AgentRunRuntimeEventRecordedEvent) => {
    if (firstFailure !== undefined) throw firstFailure;
    try {
      const result = sink(event);
      if (result && typeof result === "object" && "then" in result) {
        const pendingResult = Promise.resolve(result).then(() => undefined);
        pendingResult.catch((error) => {
          firstFailure ??= error;
        });
        pending.push(pendingResult);
      }
    } catch (error) {
      firstFailure ??= error;
      throw error;
    }
  };

  return {
    record: (_level, _message, metadata) => {
      const value = readKnowledgeRuntimeProgressValue(metadata);
      if (value === undefined) return;

      if (KNOWLEDGE_RUNTIME_PARSER_PROGRESS_PHASES.has(value.phase)) {
        const key = `${value.source_ordinal}:${value.phase}`;
        const parserProgressSeen = emittedParserProgress.has(key);
        const parserProgressComplete = value.progress.total !== undefined &&
          value.progress.current >= value.progress.total;
        if (parserProgressSeen && !parserProgressComplete) return;
        emittedParserProgress.add(key);
      }

      queue({
        type: "RUNTIME_EVENT_RECORDED",
        runtime: KNOWLEDGE_PROGRESS_RUNTIME,
        kind: KNOWLEDGE_PROGRESS_EVENT_KIND,
        value,
      });
    },
    async flush() {
      await Promise.allSettled(pending);
      if (firstFailure !== undefined) throw firstFailure;
    },
  };
}

export function createKnowledgeEventLogger(
  lines: string[],
  truncatedMessage = KNOWLEDGE_LOG_TRUNCATED_MESSAGE,
  progressBridge?: KnowledgeRuntimeProgressBridge,
): Logger {
  const encoder = new TextEncoder();
  const truncatedLine = JSON.stringify({ level: "warn", message: truncatedMessage });
  const truncatedLineBytes = encoder.encode(truncatedLine).byteLength;
  let eventCount = 0;
  let byteCount = 0;
  let truncated = false;

  const truncate = () => {
    if (truncated) return;
    truncated = true;
    const separatorBytes = lines.length > 0 ? 1 : 0;
    if (byteCount + separatorBytes + truncatedLineBytes <= KNOWLEDGE_LOG_MAX_BYTES) {
      lines.push(truncatedLine);
    }
  };
  const append = (level: string, message: string, metadata?: Record<string, unknown>) => {
    progressBridge?.record(level, message, metadata);
    if (truncated || eventCount >= KNOWLEDGE_LOG_MAX_EVENTS) {
      truncate();
      return;
    }

    const line = JSON.stringify({ level, message, ...(metadata ?? {}) });
    const lineBytes = encoder.encode(line).byteLength;
    const separatorBytes = lines.length > 0 ? 1 : 0;
    if (
      byteCount + separatorBytes + lineBytes + truncatedLineBytes + 1 >
        KNOWLEDGE_LOG_MAX_BYTES
    ) {
      truncate();
      return;
    }

    lines.push(line);
    eventCount += 1;
    byteCount += separatorBytes + lineBytes;
  };
  const logger: Logger = {
    info: (message: string, metadata?: Record<string, unknown>) =>
      append("info", message, metadata),
    warn: (message: string, metadata?: Record<string, unknown>) =>
      append("warn", message, metadata),
    error: (message: string, metadata?: Record<string, unknown>) =>
      append("error", message, metadata),
    debug: (message: string, metadata?: Record<string, unknown>) =>
      append("debug", message, metadata),
    async time<T>(_label: string, fn: () => Promise<T>): Promise<T> {
      return fn();
    },
    child: () => logger,
    component: () => logger,
  };
  return logger;
}

function resolveKnowledgeOutputDestination(
  request: ProjectRunExecuteRequest,
): { branchId: string } | undefined {
  if (request.runtimeTargetKind === "preview_branch") {
    if (!request.runtimeTargetBranchId) {
      throw INVALID_ARGUMENT.create({
        detail: "Knowledge ingest preview targets require runtimeTargetBranchId",
      });
    }
    return { branchId: request.runtimeTargetBranchId };
  }
  if (request.runtimeTargetKind === undefined || request.runtimeTargetKind === "main_branch") {
    return undefined;
  }
  throw INVALID_ARGUMENT.create({
    detail: "Knowledge ingest requires an explicit writable main_branch or preview_branch target",
  });
}
function resolveRuntimeOwnershipCanonicalBranchId(
  request: ProjectRunExecuteRequest,
): string | undefined | null {
  if (request.runtimeTargetKind === "preview_branch") return request.runtimeTargetBranchId ?? null;
  if (request.runtimeTargetKind === undefined || request.runtimeTargetKind === "main_branch") {
    return undefined;
  }
  return null;
}

const MAX_PROVIDER_FAILURE_CAUSE_DEPTH = 8;

/**
 * True only when the nearest provider error in the cause chain is one the
 * provider classified as transient (rate limit, overload, timeout). Policy
 * refusals, 4xx rejections and every non-provider failure stay terminal.
 * Project code shares this realm, so the checks use the captured constructors
 * and %Function.prototype%[Symbol.hasInstance], never the live global Error or
 * a replaced hasInstance, and read only own data properties. Anything that
 * throws while inspecting the error leaves it terminal.
 */
function isRetryableProviderFailure(error: unknown): boolean {
  try {
    let current = error;
    for (let depth = 0; depth < MAX_PROVIDER_FAILURE_CAUSE_DEPTH; depth++) {
      if (!ReflectApply(FunctionPrototypeHasInstance, TaskError, [current])) return false;
      if (ReflectApply(FunctionPrototypeHasInstance, ProviderError, [current])) {
        return readOwnRecordProperty(current, "retryable") === true;
      }
      current = readOwnRecordProperty(current, "cause");
    }
  } catch {
    return false;
  }
  return false;
}

function knowledgeIngestFailureMessage(failedCount: number, ingestedCount: number): string | null {
  if (failedCount > 0) {
    return `${failedCount} knowledge source${failedCount === 1 ? "" : "s"} failed`;
  }
  if (ingestedCount === 0) return "No knowledge sources were ingested";
  return null;
}

function validateCanonicalKnowledgeChecksum(
  checksum: string | null,
  selectedChecksum: unknown,
  computedChecksum: string,
): boolean {
  const legacyChecksum = checksum === null &&
    (selectedChecksum === null || selectedChecksum === undefined);
  if (
    !legacyChecksum &&
    (selectedChecksum !== checksum || computedChecksum !== checksum)
  ) {
    throw new TaskError("File read does not match the admitted canonical version.");
  }
  return legacyChecksum;
}

function readCanonicalKnowledgeSelection(
  selected: unknown,
  fileId: string,
  versionId: string,
  path: string,
) {
  if (!isRecord(selected)) {
    throw new TaskError("File read does not match the admitted canonical version.");
  }
  const content = getOwnDataProperty(selected, "content");
  if (
    getOwnDataProperty(selected, "id") !== fileId ||
    getOwnDataProperty(selected, "version_id") !== versionId ||
    getOwnDataProperty(selected, "path") !== path ||
    typeof content !== "string"
  ) {
    throw new TaskError("File read does not match the admitted canonical version.");
  }
  const selectedChecksum = getOwnDataProperty(selected, "checksum");
  return { content, selectedChecksum };
}

function parseCanonicalKnowledgeIndexInput(config: Record<string, unknown>) {
  const path = getOwnDataProperty(config, "file_path");
  const fileId = getOwnDataProperty(config, "file_id");
  const versionId = getOwnDataProperty(config, "expected_version_id");
  const checksum = getOwnDataProperty(config, "checksum");
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (
    typeof path !== "string" || path.length === 0 ||
    typeof fileId !== "string" || !uuid.test(fileId) ||
    typeof versionId !== "string" || !uuid.test(versionId) ||
    (checksum !== null &&
      (typeof checksum !== "string" || !/^[0-9a-f]{64}$/i.test(checksum)))
  ) {
    throw INVALID_ARGUMENT.create({
      detail:
        "Existing canonical indexing requires file_path, file_id, expected_version_id, and SHA-256 checksum (or explicit null for a legacy version).",
    });
  }
  return { path, fileId, versionId, checksum };
}

async function executeKnowledgeIngestRun(input: {
  request: ProjectRunExecuteRequest;
  ctx: HandlerContext;
  req: Request;
  signal: AbortSignal;
  onExecutionOwned?: () => void;
  eventToken?: string;
}): Promise<ProjectRunExecuteResponse> {
  const startedAt = Date.now();
  const config = input.request.config ?? {};
  const client = createRuntimeApiClient(
    input.req,
    input.ctx,
    input.signal,
    true,
    input.eventToken,
  );
  const projectReference = input.ctx.projectSlug ?? input.request.projectId;
  const outputDir = await Deno.makeTempDir({ prefix: "veryfront-knowledge-run-" });
  const logLines: string[] = [];

  try {
    input.signal.throwIfAborted();
    const {
      buildKnowledgeIngestRunResult,
    } = await import("#cli/commands/knowledge/result");
    const {
      collectKnowledgeSources,
      ingestResolvedSources,
      resolveKnowledgeDownloadOutputDir,
      runKnowledgeParser,
    } = await import("#cli/commands/knowledge/command");
    const { downloadUploadToFile } = await import("#cli/commands/uploads/command");
    const { deleteRemoteFile, putRemoteFileFromLocal, readRemoteFileIfExists } = await import(
      "#cli/commands/files/command"
    );
    const { putBinaryKnowledgeAsset } = await import(
      "../../../../cli/commands/knowledge/binary-assets.ts"
    );
    const { findRemoteKnowledgeIngestSource, listRemoteKnowledgeSuffixPaths } = await import(
      "../../../../cli/commands/knowledge/command-helpers.ts"
    );
    const { indexKnowledgeDocument } = await import(
      "../../../../cli/commands/knowledge/indexing.ts"
    );

    const { createEmbeddingFacade } = await import("#veryfront/embedding/embedding.ts");
    const { getDefaultVeryfrontCloudEmbeddingModel } = await import(
      "#veryfront/platform/cloud/resolver.ts"
    );

    const outputDestination = resolveKnowledgeOutputDestination(input.request);
    const indexCanonical: typeof indexKnowledgeDocument = (indexInput) =>
      runWithVeryfrontCloudContextAsync({
        projectSlug: projectReference,
        serviceLayer: "cloud",
      }, () => {
        const modelId = getDefaultVeryfrontCloudEmbeddingModel();
        const model = createProjectRunInferenceEmbeddingModel(modelId);
        if (!model) {
          throw new TaskError("Knowledge indexing requires a managed run inference credential.");
        }
        return indexKnowledgeDocument({
          ...indexInput,
          embedder: createEmbeddingFacade({}, modelId, model),
        });
      });

    // Lifecycle work indexes an admitted immutable version without publishing again.
    // The branch comes only from the signed runtime target, never the task config.
    if (getOwnDataProperty(config, "mode") === "index_existing_canonical") {
      const { path, fileId, versionId, checksum } = parseCanonicalKnowledgeIndexInput(config);
      const selected = await client.get<unknown>(
        `/projects/${encodeURIComponent(projectReference)}/files/${encodeURIComponent(path)}`,
        outputDestination ? { branch_id: outputDestination.branchId } : undefined,
        { signal: input.signal },
      );
      input.signal.throwIfAborted();
      const { content, selectedChecksum } = readCanonicalKnowledgeSelection(
        selected,
        fileId,
        versionId,
        path,
      );
      const computedChecksum = await computeHash(content);
      const legacyChecksum = validateCanonicalKnowledgeChecksum(
        checksum,
        selectedChecksum,
        computedChecksum,
      );
      const localPath = `${outputDir}/canonical.md`;
      input.signal.throwIfAborted();
      input.onExecutionOwned?.();
      await Deno.writeTextFile(localPath, content);
      input.signal.throwIfAborted();
      const receipt = await indexCanonical({
        client,
        projectSlug: projectReference,
        branch: outputDestination?.branchId ?? "main",
        published: { path, file_id: fileId, version_id: versionId, checksum: computedChecksum },
        ...(legacyChecksum ? { checksumAcknowledgement: "legacy-null" as const } : {}),
        localPath,
        signal: input.signal,
      });
      input.signal.throwIfAborted();
      return {
        success: true,
        result: { kind: "canonical_knowledge_index", mode: "index_existing_canonical", ...receipt },
        logs: null,
        duration_ms: Date.now() - startedAt,
      };
    }

    const uploadIds = getStringArrayConfig(config, ["upload_ids", "uploadIds"]);
    const paths = getStringArrayConfig(config, ["paths", "upload_paths", "uploadPaths"]);
    const uploadPaths = [
      ...paths,
      ...await resolveUploadIdsToPaths(client, projectReference, uploadIds),
    ];
    input.signal.throwIfAborted();
    const pathPrefix = getStringConfig(config, [
      "path_prefix",
      "upload_prefix",
      "pathPrefix",
      "uploadPrefix",
    ]);
    const knowledgePath = getStringConfig(config, ["knowledge_path", "knowledgePath"]) ??
      "knowledge";
    const description = getStringConfig(config, ["description"]);
    const recursive = config.recursive === undefined ? true : Boolean(config.recursive);
    const okfBundle = getOwnDataProperty(config, "okf_bundle") === true ||
      getOwnDataProperty(config, "okfBundle") === true;

    if (uploadPaths.length > 0 && pathPrefix) {
      throw INVALID_ARGUMENT.create({ detail: "Use upload paths or upload prefix, not both." });
    }

    const options = {
      projectSlug: projectReference,
      projectDir: input.ctx.projectDir,
      sources: uploadPaths,
      path: pathPrefix,
      all: pathPrefix !== undefined,
      recursive,
      outputDir,
      knowledgePath,
      description,
      slug: getStringConfig(config, ["slug"]),
      json: true,
      quiet: true,
      okfBundle,
    };
    const downloadOutputDir = resolveKnowledgeDownloadOutputDir(outputDir);
    const sourceMode = pathPrefix ? "path_prefix" : "explicit_sources";
    const collection = await collectKnowledgeSources(options, {
      client,
      projectSlug: projectReference,
      downloadUploads: async (uploadTargets) => {
        const downloads = uploadTargets.map((uploadPath) =>
          downloadUploadToFile(
            client,
            projectReference,
            uploadPath,
            downloadOutputDir,
            input.signal,
          )
        );
        try {
          return await Promise.all(downloads);
        } catch (error) {
          // A rejected download does not prove its siblings have stopped.
          // Settle every started operation before cleanup and stop acknowledgement.
          await Promise.allSettled(downloads);
          throw error;
        }
      },
      signal: input.signal,
    });
    input.signal.throwIfAborted();
    const requestedCount = collection.sources.length + collection.skipped.length;
    if (requestedCount === 0) {
      throw INVALID_ARGUMENT.create({ detail: "No supported knowledge sources were found." });
    }

    input.signal.throwIfAborted();
    input.onExecutionOwned?.();
    const progressBridge = createKnowledgeRuntimeProgressBridge();
    // Each document indexes at most once, so this counts the documents that
    // failed on a transient provider error while embedding. A source split into
    // part documents reports one failure per part that failed.
    let retryableIndexFailures = 0;
    const indexSource: typeof indexKnowledgeDocument = async (indexInput) => {
      try {
        return await indexCanonical(indexInput);
      } catch (error) {
        if (isRetryableProviderFailure(error)) retryableIndexFailures++;
        throw error;
      }
    };
    const results = await (async () => {
      try {
        return await ingestResolvedSources(collection.sources, options, {
          client,
          projectSlug: projectReference,
          outputDir,
          runParser: runKnowledgeParser,
          eventLogger: createKnowledgeEventLogger(
            logLines,
            KNOWLEDGE_LOG_TRUNCATED_MESSAGE,
            progressBridge,
          ),
          destinationBranch: outputDestination?.branchId ?? "main",
          findRemoteKnowledgeSource: (source) =>
            findRemoteKnowledgeIngestSource({
              ...source,
              client,
              projectSlug: projectReference,
              branchId: outputDestination?.branchId,
              signal: input.signal,
            }),
          listRemoteKnowledgeSuffixPaths: (stem) =>
            listRemoteKnowledgeSuffixPaths({
              client,
              projectSlug: projectReference,
              branchId: outputDestination?.branchId,
              stem,
              signal: input.signal,
            }),
          readRemoteKnowledgeFile: (remotePath) =>
            readRemoteFileIfExists(
              client,
              projectReference,
              remotePath,
              outputDestination,
              input.signal,
            ),
          // Retiring a part a shrunk source no longer needs writes through the
          // same runtime client and output destination the run published it to,
          // at the version the run confirmed the part's identity at.
          deleteRemoteKnowledgeFile: (remotePath, expected) =>
            deleteRemoteFile(client, projectReference, remotePath, outputDestination, expected),
          indexKnowledgeDocument: indexSource,
          uploadKnowledgeFile: (remotePath, localPath, metadata, storageKind, expected) =>
            storageKind === "binary"
              ? putBinaryKnowledgeAsset({
                client,
                project: projectReference,
                path: remotePath,
                localPath,
                branch: outputDestination?.branchId ?? "main",
                expected: { kind: "absent" },
                signal: input.signal,
              })
              : putRemoteFileFromLocal(
                client,
                projectReference,
                remotePath,
                localPath,
                input.signal,
                outputDestination,
                metadata,
                expected,
              ),
          signal: input.signal,
        });
      } finally {
        await progressBridge?.flush();
      }
    })();
    input.signal.throwIfAborted();
    const result = buildKnowledgeIngestRunResult({
      requestedCount,
      sourceMode,
      knowledgePath,
      ingested: results.ingested,
      skipped: collection.skipped,
      failed: results.failed,
      okfBundle: options.okfBundle,
    });
    const failedCount = result.summary.failed_count;
    const ingestedCount = result.summary.ingested_count;
    // Retry only when every failed source failed on a transient provider error.
    // A retry finds each published document by its source and republishes it
    // against its current version, so attempts converge on one document.
    const retryable = failedCount > 0 && retryableIndexFailures === failedCount;

    return {
      success: failedCount === 0 && ingestedCount > 0,
      result,
      error: knowledgeIngestFailureMessage(failedCount, ingestedCount),
      logs: logLines.length > 0 ? logLines.join("\n") : null,
      duration_ms: Date.now() - startedAt,
      ...(retryable ? { retryable: true as const } : {}),
    };
  } catch (error) {
    input.signal.throwIfAborted();
    return {
      success: false,
      error: errorMessage(error),
      logs: logLines.length > 0 ? logLines.join("\n") : null,
      duration_ms: Date.now() - startedAt,
      ...(isRetryableProviderFailure(error) ? { retryable: true as const } : {}),
    };
  } finally {
    await Deno.remove(outputDir, { recursive: true }).catch(() => undefined);
  }
}

function getNumberConfig(
  config: Record<string, unknown>,
  keys: readonly string[],
): number | undefined {
  for (let keyIndex = 0; keyIndex < keys.length; keyIndex++) {
    const key = keys[keyIndex];
    if (key === undefined) continue;
    const value = getOwnDataProperty(config, key);
    if (typeof value === "number" && NumberIsFinite(value)) return value;
    if (
      typeof value === "string" &&
      ReflectApply(StringPrototypeTrim, value, []) !== ""
    ) {
      const parsed = NumberParseInt(value, 10);
      if (NumberIsFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function getPositiveIntConfig(
  config: Record<string, unknown>,
  keys: readonly string[],
): number | undefined {
  const value = getNumberConfig(config, keys);
  if (value === undefined) return undefined;
  const normalized = MathTrunc(value);
  return normalized > 0 ? normalized : undefined;
}

function isBlockingEvalResult(result: EvalMetricResult): boolean {
  return !result.skipped && result.pass === false &&
    (result.severity === "gate" || result.severity === "budget");
}

function evalRecordFailed(record: EvalRecord): boolean {
  if (!record.completed || record.error) return true;
  return [...(record.metrics ?? []), ...(record.checks ?? [])].some(isBlockingEvalResult);
}

function countFailedEvalRecords(report: EvalReport): number {
  return report.records.filter(evalRecordFailed).length;
}

function withEvalRunConfig(
  definition: EvalDefinition,
  config: Record<string, unknown>,
): EvalDefinition {
  const repetitions = getPositiveIntConfig(config, ["repetitions", "repeat", "repetitionCount"]);
  if (repetitions === undefined || repetitions === definition.repetitions) {
    return definition;
  }

  return {
    ...definition,
    repetitions,
  };
}

function getEvalTargetAgentId(definition: EvalDefinition): string | undefined {
  if (definition.targetKind !== "agent") return undefined;
  const target = definition.target.startsWith("agent:")
    ? definition.target.slice("agent:".length)
    : definition.target;
  return target.length > 0 ? target : undefined;
}

function createEvalAdapterConfig(input: {
  request: ProjectRunExecuteRequest;
  definition: EvalDefinition;
  req: Request;
  ctx: HandlerContext;
}): AgentServiceEvalAdapterConfig {
  const config = input.request.config ?? {};
  // Eval input is an optional bag of target hints (branch_id); other JSON shapes carry no hints.
  const runInput = isRecord(input.request.input) ? input.request.input : {};
  const authToken = getRuntimeApiToken(input.req, input.ctx);
  if (!authToken) {
    throw INVALID_ARGUMENT.create({ detail: "Missing project runtime API token" });
  }
  const managedEndpointContext = getManagedProjectAgUiEndpointContext(
    input.request.runtimeAgUiEndpoint,
    input.ctx.projectSlug,
  );
  const endpoint = resolveEvalAgUiEndpoint(
    input.req,
    input.request.runtimeAgUiEndpoint,
    input.ctx.projectSlug,
  );
  const agentId = getEvalTargetAgentId(input.definition);
  // An eval that names no allowed tools sends no allowlist, so its agent run
  // keeps the tools a direct run gets. An explicit empty list still allows
  // none, and a malformed one is rejected rather than read as unset.
  const allowedTools = getEvalAllowedToolsConfig(config);
  const maxSteps = getPositiveIntConfig(config, ["max_steps", "maxSteps"]);
  const hasMaxSteps = maxSteps != null;
  const configuredRestrictions: AgUiRuntimeRestrictions = {
    ...(allowedTools !== undefined ? { allowedTools } : {}),
    ...(hasMaxSteps ? { maxSteps } : {}),
  };
  // The local fetch fills each field this leaves unset from the restrictions
  // the adapter forwards (for example an eval case's own allowedTools), so a
  // partial config never widens the run past the case's own ceiling.
  const localFetch = createLocalEvalAgentFetch({
    endpoint,
    agentId,
    runtimeRestrictions: configuredRestrictions,
  });

  function resolveAdapterFetch() {
    if (managedEndpointContext && agentId) {
      return bindTrustedLocalEvalFetch(
        createDurableEvalAgentFetch({
          apiBaseUrl: resolveRunApiBaseUrl(),
          authToken,
          projectId: input.request.projectId,
          parentRunId: resolveCanonicalEvalParentRunId(input.request),
          agentId,
          runtimeTargetKind: input.request.runtimeTargetKind,
          runtimeTargetEnvironmentId: input.request.runtimeTargetEnvironmentId,
          runtimeTargetBranchId: input.request.runtimeTargetBranchId,
        }),
        agentId,
      );
    }
    if (localFetch && agentId) return bindTrustedLocalEvalFetch(localFetch, agentId);
    return undefined;
  }

  return {
    endpoint,
    authToken,
    agentId,
    projectId: input.request.projectId,
    projectSlug: input.ctx.projectSlug,
    releaseId: input.req.headers.get("x-release-id") ?? input.ctx.releaseId,
    contentSourceId: input.req.headers.get("x-content-source-id"),
    branchId: getStringConfig(config, ["branch_id", "branchId"]) ??
      getStringConfig(runInput, ["branch_id", "branchId"]) ??
      input.req.headers.get("x-branch-id"),
    branchName: input.req.headers.get("x-branch-name"),
    environment: managedEndpointContext?.environment ?? input.req.headers.get("x-environment") ??
      input.ctx.resolvedEnvironment,
    environmentId: input.req.headers.get("x-environment-id") ?? input.ctx.environmentId,
    forwardedHost: managedEndpointContext?.forwardedHost ??
      getHeaderFirstValue(input.req.headers.get("x-forwarded-host")) ??
      getEndpointHost(input.request.runtimeAgUiEndpoint),
    forwardedProto: managedEndpointContext?.forwardedProto ??
      getHeaderFirstValue(input.req.headers.get("x-forwarded-proto")) ??
      getEndpointProtocol(input.request.runtimeAgUiEndpoint),
    model: getStringConfig(config, ["model"]),
    ...(allowedTools !== undefined ? { allowedTools } : {}),
    maxSteps,
    fetch: resolveAdapterFetch(),
  };
}

async function executeEvalRun(
  request: ProjectRunExecuteRequest,
  ctx: HandlerContext,
  req: Request,
  deps: ProjectRunExecuteHandlerDeps,
  options: {
    evalId?: string;
    signal?: AbortSignal;
    summaryOnly?: boolean;
    progressLogs?: string[];
    eventToken?: string;
    onExecutionOwned?: () => void;
  } = {},
): Promise<ProjectRunExecuteResponse> {
  const startedAt = deps.now();
  const evalId = options.evalId ?? request.target;
  const progressLogs = options.progressLogs ?? [];
  const progressLogger = options.summaryOnly
    ? createKnowledgeEventLogger(progressLogs, "Eval progress logs were truncated")
    : undefined;
  assertProjectModulesRunHere("Evals");
  const discovery = await deps.ensureProjectDiscovery(ctx);
  const evalLookup = {
    projectDir: ctx.projectDir,
    adapter: ctx.adapter,
    config: ctx.config,
    debug: ctx.debug,
    allowHostProjectCodeExecution: ctx.allowHostProjectCodeExecution,
  };
  let evalItem = await deps.findEvalById(evalId, evalLookup);

  if (!evalItem) {
    // Discovery skips files that fail to load. Resolve again to name the cause.
    try {
      evalItem = await (deps.resolveEvalById ?? resolveEvalById)(evalId, evalLookup);
    } catch (error) {
      if (
        !(error instanceof VeryfrontError) ||
        (error.slug !== EVAL_NOT_FOUND.slug && error.slug !== EVAL_LOAD_FAILED.slug)
      ) {
        throw error;
      }
      return {
        success: false,
        error: error.message,
        logs: null,
        duration_ms: 0,
      };
    }
  }

  if (evalItem.definition.inputSchema !== undefined) {
    const check = await checkDeclaredSchema(evalItem.definition.inputSchema, request.input);
    if (check.outcome === "invalid") {
      return {
        success: false,
        error: `Eval "${evalItem.id}" input failed inputSchema validation: ${
          formatSchemaValidationErrors(check.errors)
        }`,
        error_code: INPUT_VALIDATION_FAILED_CODE,
        error_detail: { errors: check.errors },
        logs: null,
        duration_ms: Math.max(0, deps.now() - startedAt),
      };
    }
    if (check.outcome === "schema_uncompilable") {
      throw INVALID_ARGUMENT.create({
        detail: `Eval "${evalItem.id}" inputSchema could not be compiled`,
      });
    }
  }

  const config = request.config ?? {};
  const definition = withEvalRunConfig(evalItem.definition, config);
  function createEvalProgressOptions(): Pick<RunEvalOptions, "signal" | "onProgress"> {
    return {
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.summaryOnly
        ? {
          onProgress: (event) => {
            if (event.type !== "record-finished") return;
            progressLogger?.info("Eval case completed", {
              case_index: event.index + 1,
              total_cases: event.total,
              repetition: event.repetition,
            });
          },
        }
        : {}),
    };
  }

  const adapters: RunEvalOptions["adapters"] = {};
  if (definition.targetKind === "agent") {
    adapters.agent = deps.createEvalAgentAdapter(
      createEvalAdapterConfig({ request, definition, req, ctx }),
    );
  } else if (definition.targetKind === "tool") {
    // Only the current project's discovery snapshot owns this target. A global
    // registry can also contain tools from other projects or earlier revisions.
    const toolId = resolveToolTargetId(definition.target);
    const tool = discovery.tools.get(toolId);
    if (!tool) {
      return {
        success: false,
        error: `Tool "${toolId}" not found for eval target.`,
        logs: null,
        duration_ms: Math.max(0, deps.now() - startedAt),
      };
    }
    const missing = missingToolEnvironmentVariable(tool, ctx.environmentName);
    if (missing) {
      return {
        success: false,
        error: missing,
        logs: null,
        duration_ms: Math.max(0, deps.now() - startedAt),
      };
    }
    const execute = createToolAdapter(tool, {
      projectId: request.projectId,
      projectSlug: ctx.projectSlug,
    });
    adapters.tool = async (context) => {
      const result = await execute(context);
      // The task returns only a summary, so its terminal output check never
      // sees the tool result. Grade and store the same bounded JSON snapshot.
      const serialized = serializeRunOutput(result.output);
      const tooLarge = checkRunOutputBytes(measureSerializedRunOutputBytes(serialized));
      if (tooLarge) throw new Error(tooLarge.message);
      return {
        ...result,
        output: serialized === undefined ? undefined : parseSerializedRunOutput(serialized),
      };
    };
  }
  const projectFs = ctx.adapter.fs;
  const runOptions: RunEvalOptions = {
    adapters,
    // The task deadline covers the entire dataset. Bound each tool case separately.
    ...(definition.targetKind === "tool" ? { recordTimeoutMs: DIRECT_TOOL_TIMEOUT_MS } : {}),
    baseDir: ctx.projectDir,
    // Virtual-filesystem project files live behind the adapter, not on this host's disk.
    // A disk adapter keeps resolving dataset paths against `baseDir`.
    // `readOptionalTextFile` reads the exact path (no module extension resolution or
    // framework-module guard) and forwards cancellation to the remote fetch.
    ...(isExtendedFSAdapter(projectFs) && isVirtualFilesystem(projectFs)
      ? {
        readTextFile: (path: string) =>
          projectFs.readOptionalTextFile(
            path,
            options.signal ? { signal: options.signal } : {},
          ),
      }
      : {}),
    runId: request.runId,
    ...createEvalProgressOptions(),
  };
  options.signal?.throwIfAborted();
  options.onExecutionOwned?.();
  const report = await deps.runEval(definition, runOptions);
  options.signal?.throwIfAborted();
  const failed = Math.max(report.summary.failed, countFailedEvalRecords(report));
  const projectReference = ctx.projectSlug ?? request.projectId;
  const requestedReportPath = buildEvalReportPath(report, request);
  let artifact: Record<string, unknown> | null = null;
  let reportPath: string | null = null;
  let uploadError: string | null = null;
  try {
    const reportContent = serializeEvalReportFile(report, requestedReportPath);
    artifact = await createEvalReportArtifact(requestedReportPath, reportContent);
    options.signal?.throwIfAborted();
    reportPath = await deps.uploadEvalReport({
      request,
      ctx,
      req,
      report,
      projectReference,
      reportPath: requestedReportPath,
      eventToken: options.eventToken,
      content: reportContent,
      signal: options.signal,
    });
  } catch (error) {
    uploadError = `Eval report upload failed: ${errorMessage(error)}`;
  }
  options.signal?.throwIfAborted();
  function selectEvalResult() {
    if (options.summaryOnly) return report.summary;
    if (reportPath) return { ...report, reportPath };
    return report;
  }
  const result = selectEvalResult();
  const requiredUploadError = options.summaryOnly && !reportPath
    ? uploadError ?? "Eval report upload failed: report was not stored"
    : null;
  function createEvalFailureMessages() {
    const failureMessages = [
      ...(failed > 0 ? [`${failed} eval record${failed === 1 ? "" : "s"} failed`] : []),
      ...(requiredUploadError ? [requiredUploadError] : []),
    ];
    return failureMessages;
  }
  const failureMessages = createEvalFailureMessages();
  const logs = [...progressLogs, ...(uploadError ? [uploadError] : [])].join("\n") || null;

  return {
    success: failureMessages.length === 0,
    result,
    ...(reportPath ? { artifacts: [{ __proto__: null, ...artifact, path: reportPath }] } : {}),
    ...(failureMessages.length > 0 ? { error: failureMessages.join("; ") } : {}),
    logs,
    duration_ms: Math.max(0, deps.now() - startedAt),
  };
}

async function executeEvalTaskRun(
  request: ProjectRunExecuteRequest,
  ctx: HandlerContext,
  req: Request,
  signal: AbortSignal,
  deps: ProjectRunExecuteHandlerDeps,
  control?: TaskDeadlineControl,
  retainedEventToken?: string,
  onExecutionOwned?: () => void,
): Promise<ProjectRunExecuteResponse> {
  const evalId = getStringConfig(request.config ?? {}, ["eval_id"]);
  if (!evalId) {
    return {
      success: false,
      error: "task:eval requires config.eval_id",
      logs: null,
      duration_ms: 0,
    };
  }
  const taskSignal = control
    ? ReflectApply(TaskAbortSignalAny, AbortSignal, [[signal, control.signal]])
    : signal;
  const progressLogs: string[] = [];
  const taskResult = await deps.runTask({
    task: {
      id: "eval",
      name: "Run eval",
      definition: {
        name: "Run eval",
        run: (taskContext) =>
          executeEvalRun(request, ctx, req, deps, {
            evalId,
            signal: taskContext.signal ?? taskSignal,
            summaryOnly: true,
            progressLogs,
            eventToken: retainedEventToken,
            onExecutionOwned,
          }),
      },
    },
    ...(request.attempt === undefined ? {} : { attempt: request.attempt }),
    config: request.config ?? {},
    input: request.input,
    runId: request.runId,
    projectId: request.projectId,
    environmentId: request.runtimeTargetEnvironmentId === undefined
      ? ctx.environmentId
      : request.runtimeTargetEnvironmentId ?? undefined,
    signal: taskSignal,
    debug: ctx.debug,
  });
  if (!taskResult.success) {
    return {
      success: false,
      error: taskResult.error,
      logs: progressLogs.join("\n") || null,
      duration_ms: taskResult.durationMs,
      ...(taskResult.errorCode === undefined ? {} : { error_code: taskResult.errorCode }),
      ...(taskResult.retryable ? { retryable: true as const } : {}),
    };
  }
  return taskResult.result as ProjectRunExecuteResponse;
}

async function executeReleaseAssetBuildRun(input: {
  request: ProjectRunExecuteRequest;
  ctx: HandlerContext;
  req: Request;
  signal: AbortSignal;
  onExecutionOwned?: () => void;
}): Promise<ProjectRunExecuteResponse> {
  const startedAt = Date.now();
  const config = input.request.config ?? {};
  const projectReference = input.ctx.projectSlug ?? input.request.projectId;
  const releaseId = getStringConfig(config, ["release_id", "releaseId"]);
  const releaseVersion = getNumberConfig(config, ["release_version", "releaseVersion"]);
  const tempDir = await Deno.makeTempDir({ prefix: "veryfront-release-assets-" });

  try {
    input.signal.throwIfAborted();
    if (!releaseId || releaseVersion === undefined) {
      throw INVALID_ARGUMENT.create({
        detail: "Missing release_id or release_version for release asset build",
      });
    }

    const { VeryfrontApiClient } = await import(
      "#veryfront/platform/adapters/veryfront-api-client/client.ts"
    );
    const { runHostedReleaseAssetBuild } = await import(
      "#veryfront/release-assets/hosted-dependency-vendoring.ts"
    );
    const { transformToESM } = await import("#veryfront/transforms/esm-transform.ts");
    const { createCompileProjectCss } = await import(
      "#veryfront/release-assets/css-compile.ts"
    );

    const apiBaseUrl = resolveRunApiBaseUrl();
    const token = getRuntimeApiToken(input.req, input.ctx);
    if (!token) throw INVALID_ARGUMENT.create({ detail: "Missing project runtime API token" });

    const apiClient = new VeryfrontApiClient({
      apiBaseUrl,
      apiToken: token,
      projectSlug: projectReference,
      projectId: input.ctx.projectId,
    });
    apiClient.setProjectSlug(projectReference);

    const releaseVersionRef = releaseId;
    const releaseConfig = input.ctx.config;
    if (!releaseConfig) {
      throw INVALID_ARGUMENT.create({ detail: "Missing validated project config" });
    }

    // Production CSS compiler: compiles the project's Tailwind CSS in-runtime
    // via the pure `generateTailwindCSS` primitive (no distributed-cache /
    // candidate-contract machinery). Missing providers and compile errors
    // propagate to the executor, which records an explicit CSS gap.
    const compileProjectCss = createCompileProjectCss({
      projectScope: projectReference,
    });

    input.signal.throwIfAborted();
    input.onExecutionOwned?.();
    // Dependency mode comes from the hosted vendoring gate (default off:
    // source mode, no vendor). See release-assets/hosted-dependency-vendoring.ts.
    const result = await runHostedReleaseAssetBuild({
      projectReference,
      projectId: input.ctx.projectId ?? input.request.projectId,
      releaseId,
      releaseVersion,
      releaseVersionRef,
      adapter: input.ctx.adapter,
      transform: (source, sourceFile, projectDir, adapter, options) =>
        runWhileActive(input.signal, () =>
          transformToESM(source, sourceFile, projectDir, adapter, {
            projectId: options.projectId,
            dev: options.dev,
            ssr: options.ssr,
            studioEmbed: false,
            reactVersion: options.reactVersion,
            serverExternalPackages: releaseConfig.build?.serverExternalPackages,
            dependencyPinningCacheKey: options.dependencyPinningSnapshot?.cacheKey,
            dependencyPinningDependencies: options.dependencyPinningSnapshot?.dependencies,
            dependencyPinningConfiguredVersions: options.dependencyPinningSnapshot
              ?.configuredVersions,
            dependencyPinningSource: options.dependencyPinningSource,
          })),
      loadConfig: () => {
        input.signal.throwIfAborted();
        return Promise.resolve(releaseConfig);
      },
      client: {
        beginReleaseAssetManifestBuild: (version) =>
          runWhileActive(
            input.signal,
            () => apiClient.startReleaseAssetManifestBuild(version, undefined, input.signal),
          ),
        listAllReleaseFiles: async (version) => {
          const files = await runWhileActive(
            input.signal,
            () => apiClient.listAllReleaseFiles(version, {}, input.signal),
          );
          return files.map((file) => {
            if (typeof file.content !== "string") {
              throw API_CLIENT_ERROR.create({
                detail: "Release file list omitted file content",
                status: 502,
              });
            }
            return { path: file.path, content: file.content };
          });
        },
        uploadReleaseAsset: (version, hash, contentType, bytes) =>
          runWhileActive(
            input.signal,
            () =>
              apiClient.writeReleaseAsset(
                version,
                hash,
                contentType,
                bytes,
                undefined,
                input.signal,
              ),
          ),
        putReleaseAssetManifest: (version, manifest) =>
          runWhileActive(
            input.signal,
            () => apiClient.writeReleaseAssetManifest(version, manifest, undefined, input.signal),
          ),
        reportReleaseAssetManifestState: (version, state, error, manifestVersion) =>
          apiClient.updateReleaseAssetManifestState(
            version,
            state,
            error,
            undefined,
            ReflectApply(RunStopTimeout, AbortSignal, [RELEASE_ASSET_FAILURE_REPORT_TIMEOUT_MS]),
            manifestVersion,
          ),
        compileProjectCss: (...args) =>
          runWhileActive(input.signal, () => compileProjectCss(...args)),
      },
    }, tempDir);
    input.signal.throwIfAborted();

    return {
      success: result.success,
      result,
      error: result.error ?? null,
      logs: null,
      duration_ms: Date.now() - startedAt,
    };
  } catch (error) {
    input.signal.throwIfAborted();
    return {
      success: false,
      error: errorMessage(error),
      logs: null,
      duration_ms: Date.now() - startedAt,
    };
  } finally {
    await Deno.remove(tempDir, { recursive: true }).catch(() => undefined);
  }
}

async function executeDependencyArtifactBuildRun(input: {
  request: ProjectRunExecuteRequest;
  ctx: HandlerContext;
  req: Request;
  signal: AbortSignal;
  onExecutionOwned?: () => void;
}): Promise<ProjectRunExecuteResponse> {
  const startedAt = Date.now();
  try {
    input.signal.throwIfAborted();
    const {
      parseDependencyArtifactBuildTaskInput,
      runDependencyArtifactBuild,
    } = await import("#veryfront/release-assets/dependency-artifact-builder.ts");
    const taskInput = parseDependencyArtifactBuildTaskInput(input.request.config);
    const token = getRuntimeApiToken(input.req, input.ctx);
    if (!token) {
      throw INVALID_ARGUMENT.create({ detail: "Missing project runtime API token" });
    }

    const { VeryfrontApiClient } = await import(
      "#veryfront/platform/adapters/veryfront-api-client/client.ts"
    );
    const apiClient = new VeryfrontApiClient({
      apiBaseUrl: resolveRunApiBaseUrl(),
      apiToken: token,
      projectSlug: input.ctx.projectSlug,
      projectId: input.ctx.projectId,
    });
    input.signal.throwIfAborted();
    input.onExecutionOwned?.();
    const result = await runDependencyArtifactBuild(taskInput, {
      writeAsset: ({ artifactId, attemptCount, contentHash, contentType, bytes }) =>
        runWhileActive(input.signal, () =>
          apiClient.writeDependencyArtifactAsset(
            artifactId,
            attemptCount,
            contentHash,
            contentType,
            bytes,
            input.signal,
          )),
      createResult: ({ artifactId, attemptCount, result }) =>
        runWhileActive(input.signal, () =>
          apiClient.createDependencyArtifactBuildResult(
            artifactId,
            attemptCount,
            result,
            input.signal,
          )),
    }, { signal: input.signal });
    input.signal.throwIfAborted();

    return {
      success: result.success,
      result,
      ...(result.success ? {} : { error: result.failureCode }),
      logs: null,
      duration_ms: Date.now() - startedAt,
    };
  } catch (error) {
    input.signal.throwIfAborted();
    return {
      success: false,
      error: errorMessage(error),
      logs: null,
      duration_ms: Date.now() - startedAt,
    };
  }
}

type StyleArtifactBuildSelector = {
  branch?: string;
  environmentName?: string;
  releaseId?: string;
};

type StyleArtifactSourceFile = { path: string; content?: string };

type StyleArtifactSourceProvider = {
  getAllSourceFiles: () => Promise<StyleArtifactSourceFile[]> | StyleArtifactSourceFile[];
  getContentContext?: () => ResolvedContentContext | null;
};

type OptionalTextFileReader = {
  readOptionalTextFile(path: string): Promise<string>;
};

const DEFAULT_STYLESHEET_PATHS = [
  "globals.css",
  "global.css",
  "styles/globals.css",
  "app/globals.css",
  "src/globals.css",
  "src/styles/globals.css",
];

function optionalString(value: string | null | undefined): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function resolveStyleArtifactBuildSelector(
  config: Record<string, unknown>,
  ctx: HandlerContext,
): StyleArtifactBuildSelector {
  const explicitSelector: StyleArtifactBuildSelector = {
    branch: getStringConfig(config, ["branch"]),
    environmentName: getStringConfig(config, ["environment_name", "environmentName"]),
    releaseId: getStringConfig(config, ["release_id", "releaseId"]),
  };
  const hasExplicitSelector = ReflectApply(ArraySome, ObjectValues(explicitSelector), [
    (value: unknown) => typeof value === "string" && value.length > 0,
  ]) as boolean;
  const selector: StyleArtifactBuildSelector = hasExplicitSelector ? explicitSelector : {
    branch: optionalString(ctx.parsedDomain?.branch),
    environmentName: optionalString(ctx.environmentName),
    releaseId: optionalString(ctx.releaseId),
  };
  let count = 0;
  if (typeof selector.branch === "string" && selector.branch.length > 0) count += 1;
  if (typeof selector.environmentName === "string" && selector.environmentName.length > 0) {
    count += 1;
  }
  if (typeof selector.releaseId === "string" && selector.releaseId.length > 0) count += 1;

  if (count !== 1) {
    throw INVALID_ARGUMENT.create({ detail: "Exactly one style artifact selector is required" });
  }

  return selector;
}

function getStyleArtifactSourceProvider(ctx: HandlerContext): StyleArtifactSourceProvider | null {
  const wrappedFs = ctx.adapter.fs as { getUnderlyingAdapter?: () => unknown };
  if (typeof wrappedFs.getUnderlyingAdapter !== "function") return null;

  const fsAdapter = wrappedFs.getUnderlyingAdapter() as {
    getAllSourceFiles?: StyleArtifactSourceProvider["getAllSourceFiles"];
    getContentContext?: StyleArtifactSourceProvider["getContentContext"];
  };
  if (typeof fsAdapter.getAllSourceFiles !== "function") return null;

  return {
    getAllSourceFiles: fsAdapter.getAllSourceFiles.bind(fsAdapter),
    getContentContext: typeof fsAdapter.getContentContext === "function"
      ? fsAdapter.getContentContext.bind(fsAdapter)
      : undefined,
  };
}

function stylesheetCandidatePaths(stylesheetPath?: string): string[] {
  return stylesheetPath ? [stylesheetPath.replace(/^\/+/, "")] : DEFAULT_STYLESHEET_PATHS;
}

function textFromFileContent(content: Uint8Array | string): string {
  return typeof content === "string" ? content : new TextDecoder().decode(content);
}

function getOptionalTextFileReader(ctx: HandlerContext): OptionalTextFileReader | null {
  const wrappedFs = ctx.adapter.fs as {
    getUnderlyingAdapter?: () => unknown;
    readOptionalTextFile?: OptionalTextFileReader["readOptionalTextFile"];
  };

  if (typeof wrappedFs.readOptionalTextFile === "function") {
    return { readOptionalTextFile: wrappedFs.readOptionalTextFile.bind(wrappedFs) };
  }

  if (typeof wrappedFs.getUnderlyingAdapter !== "function") return null;
  const underlying = wrappedFs.getUnderlyingAdapter() as Partial<OptionalTextFileReader>;
  if (typeof underlying.readOptionalTextFile !== "function") return null;

  return { readOptionalTextFile: underlying.readOptionalTextFile.bind(underlying) };
}

async function readStylesheetFromAdapter(
  ctx: HandlerContext,
  stylesheetPath?: string,
): Promise<string | undefined> {
  const optionalReader = getOptionalTextFileReader(ctx);

  for (const path of stylesheetCandidatePaths(stylesheetPath)) {
    try {
      const content = optionalReader
        ? await optionalReader.readOptionalTextFile(path)
        : textFromFileContent(await ctx.adapter.fs.readFile(path));
      if (content) return content;
    } catch {
      // keep searching
    }
  }

  return undefined;
}

async function resolveStyleArtifactSourceFiles(
  ctx: HandlerContext,
  styleProfile: StyleScopeProfile,
  collectLocalProjectSourceFiles: (
    options: { projectDir: string; styleProfile: StyleScopeProfile },
  ) => Promise<StyleArtifactSourceFile[]>,
): Promise<{ files: StyleArtifactSourceFile[]; contentContext: ResolvedContentContext | null }> {
  const sourceProvider = getStyleArtifactSourceProvider(ctx);
  if (sourceProvider) {
    return {
      files: await sourceProvider.getAllSourceFiles(),
      contentContext: sourceProvider.getContentContext?.() ?? null,
    };
  }

  return {
    files: await collectLocalProjectSourceFiles({
      projectDir: ctx.projectDir,
      styleProfile,
    }),
    contentContext: null,
  };
}

function findReleaseStyleConfigSource(
  files: StyleArtifactSourceFile[],
  fileNames: readonly import("#veryfront/config/config-files.ts").VeryfrontConfigFileName[],
) {
  let source: import("#veryfront/config/loader.ts").HostedConfigSource | null = null;
  for (let index = 0; index < fileNames.length; index++) {
    const fileName = fileNames[index]!;
    const file = primordialArrayFilter(files, (file) => file.path === fileName)[0];
    if (typeof file?.content === "string") {
      source = { fileName, source: file.content };
      break;
    }
  }
  return source;
}

async function executeStyleArtifactBuildRun(input: {
  request: ProjectRunExecuteRequest;
  ctx: HandlerContext;
  req: Request;
  signal: AbortSignal;
  onExecutionOwned?: () => void;
}): Promise<ProjectRunExecuteResponse> {
  const startedAt = Date.now();
  const config = input.request.config ?? {};
  const projectReference = input.ctx.projectSlug ?? input.request.projectId;
  let apiClient: VeryfrontApiClient | null = null;
  let selector: StyleArtifactBuildSelector | null = null;
  let styleProfileHash: string | null = null;

  try {
    input.signal.throwIfAborted();
    const { VeryfrontApiClient } = await import(
      "#veryfront/platform/adapters/veryfront-api-client/client.ts"
    );
    const {
      buildPreparedCSSArtifactFromFiles,
      collectLocalProjectSourceFiles,
      findStylesheetFromFiles,
      readLocalProjectStylesheet,
    } = await import("#veryfront/html/styles-builder/css-pregeneration.ts");
    const { resolveStyleContentVersion } = await import(
      "#veryfront/html/styles-builder/content-version.ts"
    );
    const { createStyleScopeProfile } = await import(
      "#veryfront/html/styles-builder/style-scope-profile.ts"
    );

    const token = getRuntimeApiToken(input.req, input.ctx);
    if (!token) throw INVALID_ARGUMENT.create({ detail: "Missing project runtime API token" });

    apiClient = new VeryfrontApiClient({
      apiBaseUrl: resolveRunApiBaseUrl(),
      apiToken: token,
      projectSlug: projectReference,
      projectId: input.ctx.projectId,
    });
    apiClient.setProjectSlug(projectReference);

    selector = resolveStyleArtifactBuildSelector(config, input.ctx);
    const requestedStyleProfileHash = getStringConfig(config, [
      "style_profile_hash",
      "styleProfileHash",
    ]);
    styleProfileHash = requestedStyleProfileHash ?? null;
    let styleConfig = input.ctx.config;
    let releaseFiles: StyleArtifactSourceFile[] | undefined;
    if (selector.releaseId) {
      const listedFiles = await apiClient.listAllReleaseFiles(selector.releaseId, {}, input.signal);
      releaseFiles = primordialArrayMap(listedFiles, (file) => {
        if (typeof file.content !== "string") {
          throw API_CLIENT_ERROR.create({
            detail: "Release file list omitted file content",
            status: 502,
          });
        }
        return { path: file.path, content: file.content };
      });
      const { VERYFRONT_CONFIG_FILES } = await import("#veryfront/config/config-files.ts");
      const { evaluateHostedConfigSource } = await import("#veryfront/config/loader.ts");
      const source = findReleaseStyleConfigSource(releaseFiles, VERYFRONT_CONFIG_FILES);
      styleConfig = await evaluateHostedConfigSource({
        cacheKey: `release-style:${projectReference}:${selector.releaseId}`,
        source,
        environmentName: "release",
        environment: {},
        signal: input.signal,
      });
    }
    const styleProfile = createStyleScopeProfile(styleConfig);
    styleProfileHash = requestedStyleProfileHash ?? styleProfile.hash;

    if (requestedStyleProfileHash && requestedStyleProfileHash !== styleProfile.hash) {
      throw INVALID_ARGUMENT.create({
        detail:
          `Style profile hash mismatch: expected ${requestedStyleProfileHash}, got ${styleProfile.hash}`,
      });
    }

    const { files, contentContext } = releaseFiles
      ? {
        files: releaseFiles,
        contentContext: {
          sourceType: "release" as const,
          projectSlug: projectReference,
          releaseId: selector.releaseId,
        },
      }
      : await resolveStyleArtifactSourceFiles(
        input.ctx,
        styleProfile,
        collectLocalProjectSourceFiles,
      );
    input.signal.throwIfAborted();
    if (files.length === 0) {
      throw INVALID_ARGUMENT.create({
        detail: "No project source files were available to build the style artifact",
      });
    }

    const stylesheetPath = styleConfig?.tailwind?.stylesheet;
    const stylesheet = findStylesheetFromFiles(files, stylesheetPath) ??
      (releaseFiles
        ? undefined
        : getStyleArtifactSourceProvider(input.ctx)
        ? await readStylesheetFromAdapter(input.ctx, stylesheetPath)
        : await readLocalProjectStylesheet(input.ctx.projectDir, stylesheetPath));
    input.signal.throwIfAborted();
    input.onExecutionOwned?.();
    const result = await buildPreparedCSSArtifactFromFiles({
      projectSlug: projectReference,
      projectVersion: resolveStyleContentVersion(contentContext, {
        branch: selector.branch,
        environmentName: selector.environmentName,
        releaseId: selector.releaseId,
      }),
      projectDir: input.ctx.projectDir,
      files,
      styleProfile,
      stylesheet,
      stylesheetPath,
      minify: true,
      environment: "preview",
      buildMode: "production",
    });
    input.signal.throwIfAborted();

    await apiClient.styleArtifacts.update(
      {
        ...selector,
        styleProfileHash,
        status: "ready",
        artifactHash: result.hash,
        assetPath: `/_vf/css/${result.hash}.css`,
        contentType: "text/css; charset=utf-8",
        buildRunId: input.request.runId,
      },
      undefined,
      input.signal,
    );
    input.signal.throwIfAborted();

    return {
      success: true,
      result: {
        state: "ready",
        artifactHash: result.hash,
        assetPath: `/_vf/css/${result.hash}.css`,
        candidateCount: result.candidateCount,
        fromCache: result.fromCache,
      },
      logs: null,
      duration_ms: Date.now() - startedAt,
    };
  } catch (error) {
    if (input.signal.aborted) throw input.signal.reason;
    if (apiClient && selector && styleProfileHash) {
      await apiClient.styleArtifacts.update(
        {
          ...selector,
          styleProfileHash,
          status: "failed",
          buildRunId: input.request.runId,
          failureReason: errorMessage(error),
        },
        undefined,
        input.signal,
      ).catch(() => undefined);
      input.signal.throwIfAborted();
    }

    return {
      success: false,
      error: errorMessage(error),
      logs: null,
      duration_ms: Date.now() - startedAt,
    };
  }
}

const defaultDeps: ProjectRunExecuteHandlerDeps = {
  runTask: (options, schemas) => runTask(options, undefined, undefined, schemas),
  findWorkflowById,
  findEvalById,
  createWorkflowClient: createRuntimeWorkflowClient,
  runEval: runHostedEval,
  createEvalAgentAdapter: createAgentServiceEvalAdapter,
  uploadEvalReport: uploadEvalReportToProjectFiles,
  ensureProjectDiscovery,
  executeKnowledgeIngest: executeKnowledgeIngestRun,
  executeReleaseAssetBuild: executeReleaseAssetBuildRun,
  executeDependencyArtifactBuild: executeDependencyArtifactBuildRun,
  executeStyleArtifactBuild: executeStyleArtifactBuildRun,
  createRuntimeOwnershipProbe: (nowMs) => createProjectRunRuntimeOwnershipProbeFromHostEnv(nowMs),
  sleep: (ms) => new IntrinsicPromise<void>((resolve) => TaskSetTimeout(resolve, ms)),
  now: () => Date.now(),
};

/** Runs the task, tool, or workflow a control-plane execute request names. */
async function executeProjectRun(
  request: ProjectRunExecuteRequest,
  ctx: HandlerContext,
  req: Request,
  deps: ProjectRunExecuteHandlerDeps,
  taskClock: TaskDeadlineClock,
  acknowledgeStop?: (recheckCancellation?: boolean) => Promise<void>,
  acknowledgePause?: (decisionStopped?: AbortSignal) => Promise<boolean | undefined>,
  releaseStop?: () => void,
  retainedEventToken?: string,
  observeExecution?: (
    operation: (lifecycle?: TaskExecutionLifecycle) => Promise<ProjectRunExecuteResponse>,
    signal: AbortSignal,
  ) => Promise<ProjectRunExecuteResponse>,
  onCompleted?: () => void,
  onExecutionOwned?: () => void,
  captureSchemas?: HostSchemaCapture,
  ownerStopSignal?: AbortSignal,
  retainCancellationClient = false,
  hostAppend?: RunEventAppend,
): Promise<ProjectRunExecuteResponse> {
  if (captureSchemas && !requiresProjectRunSchemaCapture(request.kind, request.target)) {
    throw new Error("Schema snapshot protocol is unavailable for this internal task");
  }
  if (request.kind === "tool" || request.kind === "task") {
    return executeTaskRun(
      request,
      async (control) => {
        const signal = control
          ? ReflectApply(TaskAbortSignalAny, AbortSignal, [[req.signal, control.signal]])
          : req.signal;
        const execute = async (
          lifecycle?: TaskExecutionLifecycle,
        ): Promise<ProjectRunExecuteResponse> => {
          switch (request.target) {
            case "task:eval":
              return await executeEvalTaskRun(
                request,
                ctx,
                req,
                req.signal,
                deps,
                control,
                retainedEventToken,
                onExecutionOwned,
              );
            case "task:knowledge-ingest":
              return await deps.executeKnowledgeIngest({
                request,
                ctx,
                req,
                signal,
                eventToken: retainedEventToken,
                onExecutionOwned,
              });
            case "task:release-asset-build":
              return await deps.executeReleaseAssetBuild({
                request,
                ctx,
                req,
                signal,
                onExecutionOwned,
              });
            case "task:dependency-artifact-build":
              return await deps.executeDependencyArtifactBuild({
                request,
                ctx,
                req,
                signal,
                onExecutionOwned,
              });
            case "task:style-artifact-build":
              return await deps.executeStyleArtifactBuild({
                request,
                ctx,
                req,
                signal,
                onExecutionOwned,
              });
            default:
              return await executeDiscoveredTaskRun({
                request,
                ctx,
                signal,
                deps,
                control,
                runChild: async (child) => {
                  const apiUrl = requireHostPrivateApiHttps(resolveHostOwnedSourceApiBaseUrl());
                  return await createTaskChildRunner({
                    runId: request.runId,
                    projectId: request.projectId,
                    apiUrl,
                    eventToken: retainedEventToken,
                    hostAppend,
                    authToken: getRuntimeApiToken(req, ctx),
                    signal,
                    fetch: createVeryfrontApiOriginBoundOutboundFetch(apiUrl),
                    sleep: deps.sleep,
                  })(child);
                },
                onCompleted,
                onExecutionOwned,
                captureSchemas,
                lifecycle,
              });
          }
        };
        return observeExecution ? await observeExecution(execute, signal) : await execute();
      },
      taskClock,
      acknowledgeStop,
    );
  }
  const hostApiUrl = resolveHostOwnedSourceApiBaseUrl();
  const eventToken = retainedEventToken;
  const authToken = getRuntimeApiToken(req, ctx);
  let runAgentNode: ReturnType<typeof createWorkflowAgentNodeRunner> | undefined;
  let workflowStarted = false;
  const execute = () => {
    workflowStarted = true;
    return executeWorkflowRun(
      request,
      ctx,
      req.signal,
      deps,
      acknowledgeStop,
      acknowledgePause,
      releaseStop,
      async (invocation) => {
        if (!runAgentNode) {
          const apiUrl = requireHostPrivateApiHttps(hostApiUrl);
          runAgentNode = createWorkflowAgentNodeRunner({
            runId: request.runId,
            projectId: request.projectId,
            apiUrl,
            fetch: createVeryfrontApiOriginBoundOutboundFetch(apiUrl),
            eventToken,
            hostAppend,
            authToken,
          });
        }
        return await runAgentNode(invocation);
      },
      onCompleted,
      onExecutionOwned,
      captureSchemas,
      ownerStopSignal,
      retainCancellationClient,
    );
  };
  try {
    return observeExecution ? await observeExecution(execute, req.signal) : await execute();
  } catch (error) {
    if (!workflowStarted) releaseStop?.();
    throw error;
  }
}

const executeLogger = getBaseLogger("SERVER").component("project-run-execute");

export class ProjectRunExecuteHandler extends BaseHandler {
  metadata: HandlerMetadata = {
    name: "ProjectRunExecuteHandler",
    priority: PRIORITY_MEDIUM_API as HandlerPriority,
    patterns: [
      { pattern: CONTROL_PLANE_RUNS_PATH_PREFIX, prefix: true, method: "POST" },
    ],
  };

  private readonly taskDeadlineClock: TaskDeadlineClock;
  private readonly installedRun?: ExecutorProjectRunInstall;

  constructor(
    private readonly deps: ProjectRunExecuteHandlerDeps = defaultDeps,
    taskDeadlineClock?: TaskDeadlineClock,
    private readonly stopRegistry: RunStopRegistry = agentRunSessionManager.stopRegistry,
    installedRun?: ExecutorProjectRunInstall,
    private readonly installedRunStop?: RunStopTransport,
    private readonly installedRunAppend?: RunEventAppend,
  ) {
    super();
    this.installedRun = installedRun === undefined
      ? undefined
      : parseExecutorInstallation(getExecutorProjectRunInstallSchema(), installedRun);
    const descriptor = ObjectGetOwnPropertyDescriptor(deps, "taskDeadlineClock");
    const hostClock = descriptor && ObjectHasOwn(descriptor, "value")
      ? descriptor.value as ProjectRunExecuteHandlerDeps["taskDeadlineClock"]
      : undefined;
    const hostNow = hostClock?.now;
    const hostSchedule = hostClock?.setTimeout;
    const hostClear = hostClock?.clearTimeout;
    const clock = taskDeadlineClock ?? (hostClock
      ? {
        now: () => ReflectApply(hostNow!, hostClock, []),
        setTimer: (callback: () => void, delayMs: number) =>
          ReflectApply(hostSchedule!, hostClock, [callback, delayMs]),
        clearTimer: (handle: ReturnType<typeof setTimeout> | undefined) =>
          ReflectApply(hostClear!, hostClock, [handle]),
      }
      : systemTaskDeadlineClock);
    this.taskDeadlineClock = snapshotTaskDeadlineClock(clock);
  }

  async handle(req: Request, ctx: HandlerContext): Promise<HandlerResult> {
    if (!this.shouldHandle(req, ctx)) {
      return this.continue();
    }

    const runId = getRunId(new URL(req.url).pathname);
    if (!runId) {
      return this.continue();
    }

    return this.withProxyContext(ctx, async () => {
      const builder = this.createResponseBuilder(ctx)
        .withCORS(req, ctx.securityConfig?.cors)
        .withSecurity(ctx.securityConfig ?? undefined, req);

      let phase = "read_body";
      try {
        const ingress = consumeControlPlaneExecuteIngress(req, ctx, runId);
        const rawBody = ingress?.rawBody ?? await readInternalAgentRequestBody(
          req,
          INTERNAL_AGENT_CONTROL_PLANE_MAX_BODY_BYTES,
        );
        phase = "parse_request";
        const request = parseExecuteRequest(JSON.parse(rawBody), runId);
        phase = "verify_signature";
        const claims = ingress?.claims ?? await verifyControlPlaneRequest(req, ctx, rawBody, {
          expectedSubject: runId,
          expectedSurface: "studio",
        });

        if (
          request.projectId !== claims.project_id ||
          (ctx.projectId !== undefined && request.projectId !== ctx.projectId)
        ) {
          return this.respond(builder.json({ error: "Invalid control-plane signature" }, 401));
        }
        const eventToken = readIngressCredential(req, INGRESS_RUN_EVENT_TOKEN_HEADER) ?? undefined;
        // Captured runs may not downgrade to this host's ambient/current source.
        // The separately installed isolated run receiver must consume this protocol.
        if (request.runtimeConfiguration) {
          phase = "captured_runtime_admission";
          const installed = this.installedRun, identity = getTrustedProjectEnvIdentity();
          const reference = request.runtimeConfiguration;
          const schemaCaptureRequired = requiresProjectRunSchemaCapture(
            request.kind,
            request.target,
          );
          if (
            !eventToken || schemaCaptureRequired && request.schema_snapshot_protocol !== 1 ||
            !installed ||
            (installed.hostEvents === true) !== (typeof this.installedRunAppend === "function") ||
            installed.owner.scopeKind !== "project" ||
            installed.source.type !== "release" ||
            installed.runId !== request.runId ||
            installed.canonicalRunId !== request.canonicalRunId ||
            installed.attemptId !== request.executionAttemptId || installed.kind !== request.kind ||
            installed.target !== request.target ||
            installed.owner.projectId !== reference.projectId ||
            installed.source.releaseId !== reference.releaseId ||
            await computeHash(rawBody) !==
              installed.requestSha256 ||
            ctx.allowHostProjectCodeExecution !== true || ctx.projectId !== reference.projectId ||
            ctx.releaseId !== reference.releaseId ||
            ctx.environmentId !== reference.environmentId ||
            identity?.projectId !== reference.projectId ||
            identity?.environmentId !== reference.environmentId ||
            ([
              "version",
              "projectId",
              "environmentId",
              "releaseId",
              "deploymentId",
              "configurationId",
            ] as const)
              .some((key) => installed.runtimeConfiguration[key] !== reference[key])
          ) {
            throw new ControlPlaneRequestError(
              503,
              "Captured project run execution is unavailable",
            );
          }
          const writer = readProjectExecutionParent(eventToken, request.runId, request.projectId);
          if (
            writer.canonicalRunId !== installed.canonicalRunId ||
            writer.attemptId !== installed.attemptId
          ) {
            throw new ControlPlaneRequestError(503, "Captured project run writer is unavailable");
          }
        }
        phase = "setup_execution";
        const inferenceToken = readProjectRunInferenceToken(req);
        const observeRuntime =
          (inferenceToken !== undefined || request.runtimeConfiguration !== undefined) &&
          shouldObserveProjectRunRuntime(request);
        const stopController = new TaskAbortController();
        const executionSignal = ReflectApply(TaskAbortSignalAny, AbortSignal, [[
          readRequestSignal(req),
          stopController.signal,
        ]]) as AbortSignal;
        const hostAppend = request.runtimeConfiguration && this.installedRun?.hostEvents === true
          ? this.installedRunAppend
          : undefined;
        const captureSchemas = request.schema_snapshot_protocol === 1
          ? createHostSchemaCapture(request, eventToken, executionSignal, hostAppend)
          : undefined;
        const startedAt = this.deps.now();
        const hostObservedAt = this.taskDeadlineClock.now();
        const runtimeOwnershipProbe = this.deps.createRuntimeOwnershipProbe?.(hostObservedAt);
        const runtimeOwnershipCanonicalBranchId = runtimeOwnershipProbe === undefined
          ? null
          : resolveRuntimeOwnershipCanonicalBranchId(request);
        const runtimeOwnershipEventAuthorityCanonicalRunId = runtimeOwnershipProbe === undefined
          ? undefined
          : readRuntimeOwnershipEventAuthorityCanonicalRunId(request, eventToken);
        const createOwnershipProbeSession = () => {
          return runtimeOwnershipCanonicalBranchId === null
            ? undefined
            : runtimeOwnershipProbe?.createSession({
              request: { ...request, resumedManually: request.resume?.type === "manual" },
              ctx,
              nowMs: hostObservedAt,
              readNowMs: () => this.taskDeadlineClock.now(),
              retainedEventToken: runtimeOwnershipEventAuthorityCanonicalRunId !== undefined,
              eventAuthorityCanonicalRunId: runtimeOwnershipEventAuthorityCanonicalRunId,
              authorityAttemptId: runtimeOwnershipEventAuthorityCanonicalRunId === undefined ||
                  eventToken === undefined
                ? undefined
                : readProjectExecutionParent(eventToken, request.runId, request.projectId)
                  .attemptId,
              canonicalBranchId: runtimeOwnershipCanonicalBranchId,
              createCanonicalClient: (signal) =>
                createRuntimeApiClient(
                  req,
                  ctx,
                  signal,
                  true,
                  eventToken,
                  undefined,
                  false,
                  "canonical-source",
                ),
              ...(request.kind !== "task" || request.canonicalRunId === undefined ? {} : {
                childProbe: createRuntimeOwnershipChildProbe({
                  projectId: request.projectId,
                  canonicalRunId: request.canonicalRunId,
                  targetTaskId: "ce-runtime-proof-task",
                  createWriter: (signal) =>
                    createRuntimeApiClient(
                      req,
                      ctx,
                      signal,
                      true,
                      eventToken,
                      undefined,
                      true,
                      "child-admission",
                    ),
                  createReader: (signal) => createRuntimeApiClient(req, ctx, signal, true),
                  createEvents: (signal) =>
                    createRuntimeApiClient(
                      req,
                      ctx,
                      signal,
                      true,
                      undefined,
                      eventToken,
                      false,
                      "run-events",
                    ),
                }),
              }),
              ...(inferenceToken === undefined ? {} : {
                indexProbe: createRuntimeOwnershipIndexProbe({
                  projectId: request.projectId,
                  branchId: runtimeOwnershipCanonicalBranchId,
                  createWriter: (signal) =>
                    createRuntimeApiClient(
                      req,
                      ctx,
                      signal,
                      true,
                      eventToken,
                      undefined,
                      false,
                      "canonical-index",
                    ),
                  createReader: (signal) => createRuntimeApiClient(req, ctx, signal, true),
                  embed: async (text, signal) => {
                    const probeSignal = TaskAbortSignalAny([signal, executionSignal]);
                    return await withProjectRunRuntimeObservations({
                      request,
                      abortSignal: probeSignal,
                      eventToken,
                      hostAppend,
                      entry: "runtime_ownership_index_probe",
                      operation: async () => {
                        const { createEmbeddingFacade } = await import(
                          "#veryfront/embedding/embedding.ts"
                        );
                        const modelId = "veryfront-cloud/google/gemini-embedding-001";
                        // The ownership probe owns its capture writer, so it captures
                        // regardless of the host flag.
                        const model = createProjectRunInferenceEmbeddingModel(modelId, {
                          captureModelCalls: true,
                        });
                        if (!model) {
                          throw new TaskError(
                            "Runtime ownership indexing requires actual managed inference authority",
                          );
                        }
                        return await runWithVeryfrontCloudContextAsync({
                          projectSlug: ctx.projectSlug ?? request.projectId,
                          serviceLayer: "cloud",
                        }, () =>
                          createEmbeddingFacade({}, modelId, model).embed(text, {
                            signal: probeSignal,
                          }));
                      },
                    });
                  },
                }),
              }),
              createReadbackClient: (signal) => createRuntimeApiClient(req, ctx, signal, true),
              createEventAppendClient: (signal) =>
                eventToken === undefined
                  ? createRuntimeApiClient(req, ctx, signal, true)
                  : createRuntimeApiClient(
                    req,
                    ctx,
                    signal,
                    true,
                    undefined,
                    eventToken,
                    false,
                    "run-events",
                  ),
              createHeartbeatClient: (signal) =>
                createRuntimeApiClient(
                  req,
                  ctx,
                  signal,
                  true,
                  undefined,
                  undefined,
                  false,
                  "run-heartbeat",
                ),
            });
        };
        const runtimeOwnershipProbeSession = createOwnershipProbeSession();
        const stop = request.runtimeConfiguration && this.installedRunStop
          ? this.installedRunStop
          : createDirectRunStopTransport(req, request.runId);
        const stopCallbacks = createRunStopAcknowledger(
          req,
          request.runId,
          stop,
          executionSignal,
          () =>
            runtimeOwnershipProbeSession?.afterStopAcknowledged() ??
              primordialPromiseResolve(undefined),
          () => ReflectApply(TaskAbort, stopController, [new TaskError("Run cancelled")]),
        );
        const acknowledgePause = request.kind === "workflow"
          ? createRunPauseAcknowledger(
            req,
            request.runId,
            stop,
            this.deps.sleep,
            () =>
              runtimeOwnershipProbeSession?.afterPauseAcknowledged?.() ??
                primordialPromiseResolve(undefined),
          )
          : undefined;
        const executionRequest = withoutProjectRunInferenceToken(req, executionSignal);
        let settledStop: ReturnType<RunStopRegistry["register"]>;
        try {
          settledStop = this.stopRegistry.register(request.runId, () => {
            ReflectApply(TaskAbort, stopController, [new TaskError("Run cancelled")]);
          });
        } catch (error) {
          stopCallbacks?.disposeObserver();
          throw error;
        }
        const acknowledgeStop = async (recheckCancellation = false) => {
          // This callback follows actual task/workflow settlement, even after an HTTP timeout.
          stopCallbacks?.disposeObserver();
          settledStop();
          await stopCallbacks?.acknowledge(recheckCancellation);
        };
        const releaseStop = () => {
          stopCallbacks?.disposeObserver();
          settledStop("abandoned");
        };

        const runtimeIdentity = getServiceRuntimeIdentity();
        const runtimeNameHeader = RuntimeEncodeURIComponent(runtimeIdentity.name);
        const withRuntimeIdentity = (response: Response, executionOwned: boolean): Response => {
          if (!executionOwned) return response;
          const result = copyNativeResponse(response);
          const headers = readResponseValue<Headers>(result, ResponseHeadersGet);
          IntrinsicReflectApply(HeadersSet, headers, [RUNTIME_ID_HEADER, runtimeIdentity.id]);
          IntrinsicReflectApply(HeadersSet, headers, [RUNTIME_MODE_HEADER, runtimeIdentity.mode]);
          IntrinsicReflectApply(HeadersSet, headers, [RUNTIME_NAME_HEADER, runtimeNameHeader]);
          return result;
        };

        return await withSpan(
          "project_run.execute",
          async (span) => {
            let completed = false;
            const onCompleted = () => {
              completed = true;
            };
            let executionOwned = false;
            try {
              // All handler setup has completed; no observer survives failed admission setup.
              const retainCancellationClient = stopCallbacks?.startObserver() ?? false;
              const execute = async () => {
                await runtimeOwnershipProbeSession?.beforeExecute();
                if (observeRuntime) {
                  requireProjectRunObservationParent(request, eventToken);
                }
                return executeProjectRun(
                  request,
                  ctx,
                  executionRequest,
                  this.deps,
                  this.taskDeadlineClock,
                  acknowledgeStop,
                  acknowledgePause,
                  releaseStop,
                  eventToken,
                  observeRuntime
                    ? (operation, signal) => {
                      return withProjectRunRuntimeObservations({
                        request,
                        abortSignal: signal,
                        eventToken,
                        hostAppend,
                        operation,
                      });
                    }
                    : undefined,
                  onCompleted,
                  () => {
                    executionOwned = true;
                  },
                  captureSchemas,
                  stopController.signal,
                  retainCancellationClient,
                  hostAppend,
                );
              };
              const limited = enforceRunOutputLimit(
                inferenceToken === undefined
                  ? await execute()
                  : await runWithProjectRunInferenceCredential(
                    inferenceToken,
                    execute,
                  ),
              );
              const response = limited.response;
              if (!response.success) setActiveSpanErrorStatus(new TaskError("Project run failed"));
              else if (completed && !executionSignal.aborted) markSpanCompleted(span);
              return this.respond(
                withRuntimeIdentity(
                  builder.withContentType("application/json; charset=utf-8", limited.wireJson, 200),
                  executionOwned,
                ),
              );
            } catch (error) {
              if (!executionOwned) releaseStop();
              setActiveSpanErrorStatus(new TaskError(telemetryErrorType(error)));
              return this.respond(
                withRuntimeIdentity(
                  builder.json(
                    createExecutionFailure(error, Math.max(0, this.deps.now() - startedAt)),
                    200,
                  ),
                  executionOwned,
                ),
              );
            }
          },
          {
            "run.id": request.runId,
            "run.kind": request.kind,
            "project.id": request.projectId,
            "parent.run.id": request.parentRunId ?? undefined,
            "root.run.id": request.rootRunId ?? undefined,
          },
          // A run must stay findable by run.id when the control-plane request was
          // sampled out, so it roots its own trace and links back to the request.
          { root: true, links: [activeSpanLink()].filter((link) => link !== undefined) },
        );
      } catch (error) {
        // Keep refusal diagnostics finite and free of body, credential and exception text.
        const reasonCode = error instanceof InternalAgentRequestBodyTooLargeError
          ? "body_too_large"
          : error instanceof ControlPlaneRequestError
          ? "control_plane_rejected"
          : error instanceof VeryfrontError && error.slug === "input-validation-failed"
          ? "invalid_input"
          : "unexpected_refusal";
        const status = error instanceof InternalAgentRequestBodyTooLargeError ||
            error instanceof ControlPlaneRequestError
          ? error.status
          : 400;
        executeLogger.warn("Project run execute refused", { reasonCode, phase, status });
        if (error instanceof InternalAgentRequestBodyTooLargeError) {
          return this.respond(builder.json({ error: error.message }, error.status));
        }

        if (error instanceof ControlPlaneRequestError) {
          return this.respond(builder.json({ error: error.message }, error.status));
        }

        if (error instanceof VeryfrontError && error.slug === "input-validation-failed") {
          return this.respond(builder.json({ error: error.detail ?? error.message }, 400));
        }

        return this.respond(builder.json({ error: "Invalid project run execute request" }, 400));
      }
    });
  }
}
