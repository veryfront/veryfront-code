import { claimCacheSpaces } from "#veryfront/security/cache-storage.ts";
import {
  type RunHostWrite,
  type RunStopTransport,
} from "#veryfront/agent/hosted/run-credential-egress-client.ts";
import { captureInheritedGetter } from "#veryfront/platform/compat/primordials/accessor.ts";
import { createProjectRunObservationMirror } from "./project-run/observation-mirror.ts";
import { executeWorkflowRun } from "./project-run/workflow-execution.ts";
import { requiresProjectRunSchemaCapture } from "#veryfront/agent/runtime/project-run-schema-capture.ts";
import { getTrustedProjectEnvIdentity } from "#veryfront/server/project-env/storage.ts";
import {
  type ExecutorProjectRunInstall,
  getExecutorProjectRunInstallSchema,
  parseExecutorInstallation,
} from "#veryfront/agent/hosted/executor-runtime-install-schema.ts";
import {
  parseExecuteRequest,
  validateRuntimeTargetSelection,
} from "./project-run/execute-request.ts";
import { getBaseLogger, serverLogger } from "#veryfront/utils";
import {
  createCancellationStatusReader,
  readRunStopObserverExpiry,
  snapshotRunEgressReply,
} from "./project-run-cancellation-observer.ts";
import {
  getServiceRuntimeIdentity,
  RUNTIME_ID_HEADER,
  RUNTIME_MODE_HEADER,
  RUNTIME_NAME_HEADER,
} from "#veryfront/agent/service/runtime-identity.ts";
import { copyNativeResponse, readResponseValue, ResponseHeadersGet } from "./native-response.ts";
import { createRuntimeOwnershipChildProbe } from "./project-run-runtime-ownership-child-probe.ts";
import { createRuntimeOwnershipIndexProbe } from "./project-run-runtime-ownership-index-probe.ts";
import { runWithVeryfrontCloudContextAsync } from "#veryfront/provider/veryfront-cloud/context.ts";
import { createVeryfrontApiOriginBoundOutboundFetch } from "#veryfront/security/http/outbound-fetch.ts";
import { createTaskChildRunner } from "./task-child.ts";
import { readProjectExecutionParent } from "./project-run-parent.ts";
import { createWorkflowAgentNodeRunner } from "./workflow-agent-child.ts";
import { RunStopRegistry } from "#veryfront/internal-agents/run-stop-registry.ts";
import { agentRunSessionManager } from "#veryfront/internal-agents/session-manager.ts";
import {
  snapshotTaskDeadlineClock,
  systemTaskDeadlineClock,
  type TaskDeadlineClock,
} from "#veryfront/server/handlers/request/task-deadline-clock.ts";
import { VeryfrontError } from "#veryfront/errors";
import { CONTROL_PLANE_RUNS_PATH_PREFIX } from "#veryfront/channels/control-plane.ts";
import { CONTROL_PLANE_RUN_EXECUTE_PATH } from "#veryfront/channels/control-plane-routes.ts";
import {
  requireHostPrivateApiHttps,
  resolveHostOwnedSourceApiBaseUrl,
} from "#veryfront/config/host-api-base.ts";
import {
  IntrinsicPromise,
  primordialPromiseResolve,
} from "#veryfront/platform/compat/primordials/promise.ts";
import {
  createRunPauseAcknowledger,
  createRunStopAcknowledger,
} from "./project-run/run-acknowledgements.ts";
import {
  consumeControlPlaneExecuteIngress,
  ControlPlaneRequestError,
  verifyControlPlaneRequest,
} from "#veryfront/internal-agents/control-plane-auth.ts";
import {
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
import type { VeryfrontConfig } from "#veryfront/config";
import type { DiscoveryResult } from "#veryfront/discovery";
import type { CapturedRunSchemas, TaskExecutionLifecycle } from "#veryfront/task/run-definition.ts";
import { runTask, type RunTaskOptions, type TaskRunResult } from "#veryfront/task/runner.ts";
import { type DiscoveredEval, findEvalById } from "#veryfront/eval/discovery.ts";
import { runHostedEval } from "#veryfront/eval/runner.ts";
import {
  type AgentServiceEvalAdapterConfig,
  createAgentServiceEvalAdapter,
} from "#veryfront/eval/agent-service.ts";
import type {
  EvalAgentAdapter,
  EvalDefinition,
  EvalReport,
  RunEvalOptions,
} from "#veryfront/eval/types.ts";
import { computeHash } from "#veryfront/utils/hash-utils.ts";
import { type DiscoveredWorkflow, findWorkflowById } from "#veryfront/workflow/discovery";
import {
  createProgressBackendOpener,
  createRuntimeWorkflowClient,
  type RuntimeWorkflowClientOptions,
  type WorkflowClientView,
} from "./project-run/workflow-client.ts";
import type { WorkflowClientConfig } from "#veryfront/workflow";
import {
  createProjectRunInferenceEmbeddingModel,
  PROJECT_RUN_INFERENCE_TOKEN_HEADER,
  runWithProjectRunInferenceCredential,
} from "#veryfront/agent/runtime/project-run-inference-credential.ts";
import { requireInferenceProviderCredential } from "#veryfront/provider/runtime-loader/provider-request-init.ts";
import {
  createKnowledgeRuntimeProgressBridge,
  readRuntimeOwnershipEventAuthorityCanonicalRunId,
  shouldObserveProjectRunRuntime,
  withProjectRunRuntimeObservations,
} from "./project-run/runtime-observations.ts";
import { createExecutionFailure, enforceRunOutputLimit } from "./project-run/execute-response.ts";
import {
  type ProjectRunExecuteRequest,
  type ProjectRunExecuteResponse,
} from "./project-run/contract.ts";
import { requireProjectRunObservationParent } from "./project-run/observation-request.ts";
import {
  executeDependencyArtifactBuildRun,
  executeReleaseAssetBuildRun,
} from "./project-run/release-artifact-builds.ts";
import { createHostSchemaCapture, type HostSchemaCapture } from "./project-run/schema-capture.ts";
import { executeStyleArtifactBuildRun } from "./project-run/style-artifact-build.ts";
import { executeDiscoveredTaskRun, executeTaskRun } from "./project-run/task-execution.ts";
import { ensureProjectDiscovery } from "./api/project-discovery.ts";
import type { HandlerContext, HandlerMetadata, HandlerPriority, HandlerResult } from "../types.ts";
import { BaseHandler } from "../response/base.ts";
import { PRIORITY_MEDIUM_API } from "#veryfront/utils/constants/index.ts";
import {
  createProjectRunRuntimeOwnershipProbeFromHostEnv,
  type RuntimeOwnershipProbe,
} from "./project-run-runtime-ownership-probe.ts";
import {
  type EvalReportUploadInput,
  executeEvalTaskRun,
  serializeEvalReportFile,
} from "./project-run/eval-execution.ts";
import { createKnowledgeEventLogger } from "./project-run/event-logger.ts";
import { getRuntimeApiToken } from "./project-run/run-credentials.ts";
import { createRuntimeApiClient } from "./project-run/runtime-api-client.ts";
import { executeKnowledgeIngestRun } from "./project-run/knowledge-ingest.ts";

const cacheSpaces = claimCacheSpaces();

export {
  createKnowledgeEventLogger,
  createKnowledgeRuntimeProgressBridge,
  createRuntimeWorkflowClient,
};

export {
  projectWorkflowRedisConfig,
  projectWorkflowRedisPrefix,
  type ProjectWorkflowRedisTargetScope,
  projectWorkflowRedisUrl,
  projectWorkflowRetentionPrefix,
} from "./project-run/workflow-redis.ts";

export {
  type ProjectRunExecuteRequest,
  type ProjectRunExecuteResponse,
  TOOL_APPROVAL_REQUIRED_CODE,
  type WorkflowResumeSignal,
  type WorkflowWaitingDependency,
  type WorkflowWaitingDetails,
} from "./project-run/contract.ts";

const RuntimeEncodeURIComponent = encodeURIComponent;
/** Captured before project code runs, which may replace the global. */
const TaskError = Error;
const TaskSetTimeout = globalThis.setTimeout;
const TaskAbortController = AbortController;
const TaskAbort = AbortController.prototype.abort;
const TaskAbortSignalAny = AbortSignal.any;

const ReflectApply = Reflect.apply;
const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ObjectHasOwn = Object.hasOwn;
const NativeRequest = Request;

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
    options: RuntimeWorkflowClientOptions,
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

function getRunId(pathname: string): string | null {
  return CONTROL_PLANE_RUN_EXECUTE_PATH.exec(pathname)?.[1] ?? null;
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

export async function uploadEvalReportToProjectFiles(
  input: EvalReportUploadInput,
): Promise<string | null> {
  const client = createRuntimeApiClient(input.req, input.ctx, input.signal, {
    canonicalWriterAuthority: input.eventToken !== undefined,
    retainedWriterToken: input.eventToken,
  });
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

function resolveRuntimeOwnershipCanonicalBranchId(
  request: ProjectRunExecuteRequest,
): string | undefined | null {
  if (request.runtimeTargetKind === "preview_branch") return request.runtimeTargetBranchId ?? null;
  if (request.runtimeTargetKind === undefined || request.runtimeTargetKind === "main_branch") {
    return undefined;
  }
  return null;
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
  executeKnowledgeIngest: (input) =>
    executeKnowledgeIngestRun(input, createKnowledgeRuntimeProgressBridge),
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
  hostAppend?: RunHostWrite,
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
                { control, eventToken: retainedEventToken, onExecutionOwned },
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
                runChild: async (child, callerSignal) => {
                  const apiUrl = requireHostPrivateApiHttps(resolveHostOwnedSourceApiBaseUrl());
                  return await createTaskChildRunner({
                    runId: request.runId,
                    projectId: request.projectId,
                    apiUrl,
                    eventToken: retainedEventToken,
                    hostAppend,
                    authToken: getRuntimeApiToken(req, ctx),
                    signal: callerSignal
                      ? ReflectApply(TaskAbortSignalAny, AbortSignal, [[signal, callerSignal]])
                      : signal,
                    fetch: createVeryfrontApiOriginBoundOutboundFetch(apiUrl),
                    sleep: deps.sleep,
                  })(child);
                },
                authToken: getRuntimeApiToken(req, ctx),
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
  const openProgressBackend = request.workflow_progress_store === "api"
    ? createProgressBackendOpener({ request, apiUrl: hostApiUrl, authToken, eventToken, deps })
    : undefined;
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
      openProgressBackend,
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
    private readonly installedRunAppend?: RunHostWrite,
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
        // The proxy may have switched deployments since the API resolved this environment.
        if (
          request.runtimeTargetReleaseId !== undefined &&
          (ctx.projectId !== request.projectId ||
            ctx.environmentId !== request.runtimeTargetEnvironmentId ||
            ctx.releaseId !== request.runtimeTargetReleaseId)
        ) {
          throw new ControlPlaneRequestError(409, "Webhook release changed before execution");
        }
        // The run uses the caches of the environment that it was signed for.
        if (
          request.runtimeTargetEnvironmentId &&
          request.runtimeTargetEnvironmentId !== ctx.environmentId
        ) {
          cacheSpaces.continueIn({
            projectId: request.projectId,
            projectSlug: ctx.projectSlug,
            environmentId: request.runtimeTargetEnvironmentId,
          });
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
                createRuntimeApiClient(req, ctx, signal, {
                  canonicalWriterAuthority: true,
                  retainedWriterToken: eventToken,
                  authoritySurface: "canonical-source",
                }),
              ...(request.kind !== "task" || request.canonicalRunId === undefined ? {} : {
                childProbe: createRuntimeOwnershipChildProbe({
                  projectId: request.projectId,
                  canonicalRunId: request.canonicalRunId,
                  targetTaskId: "ce-runtime-proof-task",
                  createWriter: (signal) =>
                    createRuntimeApiClient(req, ctx, signal, {
                      canonicalWriterAuthority: true,
                      retainedWriterToken: eventToken,
                      retainedChildWriterAuthority: true,
                      authoritySurface: "child-admission",
                    }),
                  createReader: (signal) =>
                    createRuntimeApiClient(req, ctx, signal, { canonicalWriterAuthority: true }),
                  createEvents: (signal) =>
                    createRuntimeApiClient(req, ctx, signal, {
                      canonicalWriterAuthority: true,
                      retainedBearerToken: eventToken,
                      authoritySurface: "run-events",
                    }),
                }),
              }),
              ...(inferenceToken === undefined ? {} : {
                indexProbe: createRuntimeOwnershipIndexProbe({
                  projectId: request.projectId,
                  branchId: runtimeOwnershipCanonicalBranchId,
                  createWriter: (signal) =>
                    createRuntimeApiClient(req, ctx, signal, {
                      canonicalWriterAuthority: true,
                      retainedWriterToken: eventToken,
                      authoritySurface: "canonical-index",
                    }),
                  createReader: (signal) =>
                    createRuntimeApiClient(req, ctx, signal, { canonicalWriterAuthority: true }),
                  embed: async (text, signal) => {
                    const probeSignal = TaskAbortSignalAny([signal, executionSignal]);
                    return await withProjectRunRuntimeObservations({
                      createMirror: createProjectRunObservationMirror,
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
              createReadbackClient: (signal) =>
                createRuntimeApiClient(req, ctx, signal, { canonicalWriterAuthority: true }),
              createEventAppendClient: (signal) =>
                eventToken === undefined
                  ? createRuntimeApiClient(req, ctx, signal, { canonicalWriterAuthority: true })
                  : createRuntimeApiClient(req, ctx, signal, {
                    canonicalWriterAuthority: true,
                    retainedBearerToken: eventToken,
                    authoritySurface: "run-events",
                  }),
              createHeartbeatClient: (signal) =>
                createRuntimeApiClient(req, ctx, signal, {
                  canonicalWriterAuthority: true,
                  authoritySurface: "run-heartbeat",
                }),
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
                        createMirror: createProjectRunObservationMirror,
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
