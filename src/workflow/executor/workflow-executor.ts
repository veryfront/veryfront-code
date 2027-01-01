/**************************
 * Workflow Executor
 *
 * Main orchestrator for executing durable workflows
 **************************/
import { runWithConsoleRun } from "#veryfront/agent/runtime/project-console.ts";

import { canJoinSettledSave } from "#veryfront/workflow/backends/settled-save.ts";
import { logger as baseLogger, sleep } from "#veryfront/utils";
import {
  ensureError,
  INVALID_ARGUMENT,
  NOT_SUPPORTED,
  ORCHESTRATION_ERROR,
  RESOURCE_NOT_FOUND,
  TIMEOUT_ERROR,
} from "#veryfront/errors";
import type {
  BlobResolver,
  CapturedTenantContext,
  NodeState,
  StepBuilderContext,
  WaitNodeConfig,
  WorkflowChildRunWaitBoundary,
  WorkflowContext,
  WorkflowDefinition,
  WorkflowNode,
  WorkflowRun,
  WorkflowStatus,
} from "../types.ts";
import { generateId, parseDuration } from "../types.ts";
import {
  hasChildRunWaitBoundaryUpdateSupport,
  hasEventWaitSupport,
  hasExecutionOwnershipSupport,
  hasRunPatchKeyMergeSupport,
  isSameWaitNodeExecution,
  restoreRunStateIfStatus,
  updateRunIfStatus,
  type WorkflowBackend,
} from "../backends/types.ts";
import { childRunWaitBoundary, sameChildRunWaitBoundary } from "../child-run-wait-boundary.ts";
import { hasRuntimeRequestContextOverride } from "#veryfront/platform/runtime-request-context.ts";
import { getCurrentRequestContext } from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import { env as getProcessEnv, unrefTimer } from "#veryfront/compat/process.ts";
import { mergeInjectedWorkflowEnv } from "#veryfront/runs/runtime-env.ts";
import { DAGExecutor } from "./dag-executor.ts";
import { parseWorkflowInput } from "./workflow-input.ts";
import { parseWorkflowOutput } from "./output-validation.ts";
import {
  callProjectFunction,
  mapProjectCall,
  PendingProjectCall,
  type ProjectCallOptions,
  startProjectCall,
} from "./project-callback.ts";
import { CheckpointManager } from "./checkpoint-manager.ts";
import { runWithWorkflowTenant, StepExecutor, type StepExecutorConfig } from "./step-executor.ts";
import { retryTelemetryErrorType } from "./retry-policy.ts";
import {
  activeSpanLink,
  setActiveSpanErrorStatus,
  traceparentLink,
  withSpan,
} from "#veryfront/observability/tracing/otlp-setup.ts";
import { isBlobRef } from "../blob/guards.ts";
import type { BlobStorage } from "../blob/types.ts";
import {
  captureWorkflowSourceIntegrationPolicy,
  runWithWorkflowSourceIntegrationPolicy,
} from "../source-integration-policy.ts";
import {
  executeWorkflowRunControl,
  toPersistedWorkflowContext,
} from "../runtime/workflow-run-control.ts";
import { projectRunPendingApprovals } from "../runtime/pending-approval-metadata.ts";
import { reconcileApprovalDecisionClaimsBeforeRetry } from "../runtime/approval-manager.ts";
import {
  CONTROL_PLANE_OWNED_START,
  isControlPlaneWorkflowRunId,
  validateWorkflowPathSegment,
} from "../dsl/validation.ts";
import { captureWorkflowNodes } from "./workflow-definition-snapshot.ts";

const logger = baseLogger.component("workflow-executor");

/** Options for starting a workflow run. */
export interface WorkflowStartOptions {
  /** Run id to use instead of a generated one. */
  runId?: string;
  /**
   * Who starts the run, usually the authenticated user id. Approvals the run's
   * `waitForApproval` nodes open name this identity as their requester, so it can
   * never approve them. Omit it and those approvals apply no requester check.
   */
  startedBy?: string;
}

/** Read `startedBy`, refusing a blank or non-string identity rather than dropping the check. */
function readStartedBy(options: WorkflowStartOptions | undefined): string | undefined {
  const startedBy = options?.startedBy;
  if (startedBy === undefined) return undefined;
  if (typeof startedBy !== "string" || startedBy.trim().length === 0) {
    throw INVALID_ARGUMENT.create({ detail: "startedBy must name who starts the run" });
  }
  return startedBy;
}

function requireDurableWorkflowSourceContext(): void {
  if (hasRuntimeRequestContextOverride()) {
    throw ORCHESTRATION_ERROR.create({
      detail: "Connected runtimes cannot execute durable workflows. " +
        "Durable workflow recovery requires an independently authorized source binding.",
    });
  }
}

/** Default polling interval for waiting on workflow result */
const DEFAULT_RESULT_POLL_INTERVAL_MS = 1_000;

/** Default max time waitForResult() polls before giving up (5 minutes) */
const DEFAULT_RESULT_WAIT_TIMEOUT_MS = 5 * 60 * 1_000;

/** Time allowed for an aborted graph to finish its cooperative cleanup. */
const DEFAULT_CANCELLATION_GRACE_PERIOD_MS = 1_000;
const CANCELLED_WAIT_CLEANUP_RETRY_BASE_MS = 1_000;
const CANCELLED_WAIT_CLEANUP_RETRY_MAX_MS = 60_000;
const MAX_CANCELLED_WAIT_CLEANUP_ATTEMPTS = 8;

/**
 * Workflow executor configuration
 */
export interface WorkflowExecutorConfig {
  /** Backend for persistence */
  backend: WorkflowBackend;
  /** Blob storage for large data */
  blobStorage?: BlobStorage;
  /** Step executor configuration */
  stepExecutor?: StepExecutorConfig;
  /** Maximum concurrent parallel executions */
  maxConcurrency?: number;
  /** Enable debug logging */
  debug?: boolean;
  /** Lock duration in milliseconds for distributed execution (default: 30000) */
  lockDuration?: number;
  /** Heartbeat and remote-cancellation poll interval in milliseconds (default: 10000) */
  heartbeatInterval?: number;
  /** Enable distributed locking (default: true if backend supports it) */
  enableLocking?: boolean;
  /** Max time result()/waitForResult waits for a terminal state (default: 300000) */
  resultWaitTimeout?: number;
  /** Max milliseconds to wait for aborted execution to settle before detaching it (default: 1000) */
  cancellationGracePeriod?: number;
  /**
   * @internal Keep each run's stop evidence after its operations settle, until
   * clearExecutionStopEvidence(). Only short-lived clients that acknowledge
   * cancellation need it; long-lived clients would otherwise grow per run.
   */
  retainExecutionStopEvidence?: boolean;
  /** Callback when workflow starts */
  onStart?: (run: WorkflowRun) => void;
  /** Callback when workflow completes */
  onComplete?: (run: WorkflowRun) => void;
  /** Callback when workflow fails */
  onError?: (run: WorkflowRun, error: Error) => void;
  /** Callback when workflow is waiting */
  onWaitingPersist?: (
    run: WorkflowRun,
    nodeId: string,
    waitConfig?: WaitNodeConfig,
  ) => void | Promise<void>;
  /** Callback when workflow is waiting */
  onWaiting?: (
    run: WorkflowRun,
    nodeId: string,
    waitConfig?: WaitNodeConfig,
  ) => void | Promise<void>;
  /** Callback when resume observes an already-live wait record. */
  onLiveWaiting?: (
    run: WorkflowRun,
    nodeId: string,
    waitConfig?: WaitNodeConfig,
  ) => void | Promise<void>;
  /** Callback after every wait in one settled DAG batch has been persisted. */
  onWaitingBatchComplete?: (run: WorkflowRun) => void | Promise<void>;
  /** Notify the owning wait manager after cancellation resolves a durable wait. */
  onEventWaitResolved?: (runId: string, waitId: string) => void | Promise<void>;
  /** Ask whether a run should pause at its next safe batch boundary; see `DAGExecutorConfig`. */
  shouldPause?: (runId: string) => Promise<boolean> | boolean;
}

/** Controller for a running workflow. */
export interface WorkflowHandle<TOutput = unknown> {
  /** Run ID */
  runId: string;
  /** Wait for background workflow execution and cleanup to finish */
  settled(): Promise<void>;
  /** Get current status */
  status(): Promise<WorkflowRun>;
  /** Wait for completion and get result */
  result(): Promise<TOutput>;
  /** Cancel the workflow */
  cancel(): Promise<void>;
}

/**
 * The tenant this execution runs as. The control plane mints a bearer for each execution attempt and refuses
 * the previous attempt's once a later one owns the run, so a resumed run sends the bearer of the request that
 * resumed it instead of the one captured at its first start (veryfront-issue-inbox#4516). Only a bearer for
 * the same project is taken; the rest of the captured tenant, such as its release, stays as it was.
 */
function executionTenant(
  captured: CapturedTenantContext | undefined,
): CapturedTenantContext | undefined {
  const request = getCurrentRequestContext();
  if (
    !captured || !request?.token || request.token === captured.token ||
    request.projectSlug !== captured.projectSlug || request.projectId !== captured.projectId
  ) {
    return captured;
  }
  return { ...captured, token: request.token };
}

/**
 * Workflow Executor class
 *
 * Main entry point for executing workflows. Handles:
 * - Starting new workflow runs
 * - Resuming from checkpoints
 * - Coordinating DAG execution
 * - Managing workflow lifecycle
 */
export class WorkflowExecutor {
  private config: WorkflowExecutorConfig;
  private stepExecutor: StepExecutor;
  private checkpointManager: CheckpointManager;
  private dagExecutor: DAGExecutor;
  // deno-lint-ignore no-explicit-any -- type-erased registry: register() accepts WorkflowDefinition<TInput, TOutput> with arbitrary type params
  private workflows = new Map<string, WorkflowDefinition<any, any>>();
  private blobResolver?: BlobResolver;
  private activeRunControllers = new Map<string, AbortController>();
  private cancellationUpdates = new Map<string, Promise<void>>();
  private cancelledWaitCleanupTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private cancelledWaitCleanupAttempts = new Map<string, number>();
  private executionOperations = new Map<string, Set<Promise<unknown>>>();

  /** Default lock duration: 30 seconds */
  private static readonly DEFAULT_LOCK_DURATION = 30_000;
  /** Heartbeat interval for long-running workflow liveness tracking */
  private static readonly HEARTBEAT_INTERVAL_MS = 10_000;

  constructor(config: WorkflowExecutorConfig) {
    this.config = {
      maxConcurrency: 10,
      debug: false,
      lockDuration: WorkflowExecutor.DEFAULT_LOCK_DURATION,
      heartbeatInterval: WorkflowExecutor.HEARTBEAT_INTERVAL_MS,
      ...config,
    };

    this.stepExecutor = new StepExecutor({
      cancellationGracePeriod: this.config.cancellationGracePeriod,
      ...this.config.stepExecutor,
      blobStorage: this.config.blobStorage,
    });

    this.checkpointManager = new CheckpointManager({
      backend: this.config.backend,
      debug: this.config.debug,
    });

    this.dagExecutor = new DAGExecutor({
      stepExecutor: this.stepExecutor,
      checkpointManager: this.checkpointManager,
      prepareNodeStatesForPersistence: (runId, nodeStates) =>
        this.config.backend.prepareNodeStatesForPersistence?.(runId, nodeStates) ?? nodeStates,
      maxConcurrency: this.config.maxConcurrency,
      debug: this.config.debug,
      shouldPause: this.config.shouldPause,
      canJoinSettledSave: (runId) => canJoinSettledSave(this.config.backend, runId),
      // waiting state is handled by executeAsync() after DAG execution returns with waiting: true
      onWaiting: () => {},
      onChildRecoveryAdmitted: ({ runId, nodeStatePatch, ownership }) => {
        // Only a key-merge backend can commit a child fragment without
        // replacing the run's whole node-state map; others keep the legacy
        // charge-on-parent-return semantics.
        if (!hasRunPatchKeyMergeSupport(this.config.backend)) return undefined;
        return updateRunIfStatus(
          this.config.backend,
          runId,
          ["running"],
          {
            nodeStates: nodeStatePatch.set,
            nodeStateDeletes: nodeStatePatch.delete,
          },
          ownership?.workerId,
        );
      },
      onNodeStatesChanged: ({
        runId,
        nodeStates,
        nodeStatePatch,
        currentNodes,
        context,
        contextPatch,
        ownership,
      }) => {
        const keyMerge = hasRunPatchKeyMergeSupport(this.config.backend);
        const { _tenant, ...publicContextPatch } = contextPatch.set;
        const publicContextDeletes = contextPatch.delete.filter((key) => key !== "_tenant");
        return updateRunIfStatus(
          this.config.backend,
          runId,
          ["running"],
          {
            currentNodes,
            ...(keyMerge
              ? {
                nodeStates: nodeStatePatch.set,
                nodeStateDeletes: nodeStatePatch.delete,
                context: publicContextPatch,
                contextDeletes: publicContextDeletes,
              }
              : {
                nodeStates,
                context: toPersistedWorkflowContext(context),
              }),
          },
          ownership?.workerId,
        );
      },
    });

    const bs = this.config.blobStorage;
    if (!bs) return;

    const resolveIfBlob = <T>(
      ref: unknown,
      fn: (id: string) => Promise<T>,
      fallback: T,
    ): Promise<T> => {
      return isBlobRef(ref) ? fn(ref.id) : Promise.resolve(fallback);
    };

    this.blobResolver = {
      getText: (ref) => resolveIfBlob(ref, (id) => bs.getText(id), null),
      getBytes: (ref) => resolveIfBlob(ref, (id) => bs.getBytes(id), null),
      getStream: (ref) => resolveIfBlob(ref, (id) => bs.getStream(id), null),
      stat: (ref) => resolveIfBlob(ref, (id) => bs.stat(id), null),
      delete: (ref) => resolveIfBlob(ref, (id) => bs.delete(id), undefined),
    };
  }

  /**
   * Register a workflow definition
   */
  register<TInput, TOutput>(workflow: WorkflowDefinition<TInput, TOutput>): void {
    validateWorkflowPathSegment(workflow.id, "Workflow ID");
    this.workflows.set(workflow.id, workflow);
  }

  /**
   * Get a registered workflow
   */
  // deno-lint-ignore no-explicit-any -- type-erased registry lookup
  getWorkflow(id: string): WorkflowDefinition<any, any> | undefined {
    return this.workflows.get(id);
  }

  /**
   * Start a new workflow run
   */
  async start<TInput, TOutput>(
    workflowId: string,
    input: TInput,
    options?: WorkflowStartOptions & { [CONTROL_PLANE_OWNED_START]?: true },
  ): Promise<WorkflowHandle<TOutput>> {
    requireDurableWorkflowSourceContext();
    const startedBy = readStartedBy(options);
    if (options?.runId !== undefined) {
      validateWorkflowPathSegment(options.runId, "Workflow run ID");
      if (
        isControlPlaneWorkflowRunId(options.runId) && options[CONTROL_PLANE_OWNED_START] !== true
      ) {
        throw INVALID_ARGUMENT.create({
          detail:
            "Workflow run IDs of the form <uuid> or run_<uuid> are reserved for the Veryfront control plane",
        });
      }
    }
    const workflow = this.workflows.get(workflowId);
    if (!workflow) {
      throw RESOURCE_NOT_FOUND.create({ detail: `Workflow not found: ${workflowId}` });
    }

    // Steps see the parsed input (schema transforms and defaults applied);
    // the run record keeps the input as submitted (#2107).
    const inputCall = parseWorkflowInput(workflow, input);
    const parsedInput = inputCall instanceof PendingProjectCall
      ? await inputCall.answer
      : inputCall;

    // Capture current tenant context for multi-tenant run execution.
    // When a workflow is started from an API route, the request context
    // carries the tenant info (slug, token, etc.). We persist it on the run
    // so that worker processes can restore the context when executing runs.
    const requestCtx = getCurrentRequestContext();
    const tenant = requestCtx
      ? {
        projectSlug: requestCtx.projectSlug,
        token: requestCtx.token,
        projectId: requestCtx.projectId,
        productionMode: requestCtx.productionMode ?? false,
        releaseId: requestCtx.releaseId ?? null,
        branch: requestCtx.branch ?? null,
        environmentName: requestCtx.environmentName ?? null,
      }
      : undefined;
    const injectedProjectEnv = mergeInjectedWorkflowEnv(undefined, getProcessEnv());
    const executionWorkerId = hasExecutionOwnershipSupport(this.config.backend)
      ? `run-execution:${generateId("exec")}`
      : undefined;

    const run: WorkflowRun<TInput, TOutput> = {
      id: options?.runId ?? generateId("run"),
      workflowId,
      version: workflow.version,
      status: "pending",
      input,
      nodeStates: {},
      currentNodes: [],
      context: {
        input: parsedInput,
        ...(injectedProjectEnv ? { env: injectedProjectEnv } : {}),
      },
      checkpoints: [],
      pendingApprovals: [],
      createdAt: new Date(),
      workerId: executionWorkerId,
      ...(startedBy === undefined ? {} : { startedBy }),
      ...(options?.[CONTROL_PLANE_OWNED_START] === true ? { _controlPlaneOwned: true } : {}),
      sourceIntegrationPolicy: captureWorkflowSourceIntegrationPolicy(),
      _tenant: tenant,
    };

    await this.config.backend.createRun(run);

    const settled = this.executeAsync(run.id, undefined, executionWorkerId).catch((error) => {
      logger.error("Workflow failed", { runId: run.id }, error);
    });

    return this.createHandle<TOutput>(run.id, settled);
  }

  /**
   * Resume a paused/waiting workflow
   */
  async resume(
    runId: string,
    fromCheckpoint?: string,
    expectedWorkerId?: string,
  ): Promise<void> {
    requireDurableWorkflowSourceContext();
    const run = await this.config.backend.getRun(runId);
    if (!run) throw RESOURCE_NOT_FOUND.create({ detail: `Run not found: ${runId}` });

    // A run execution owns its run for the lifetime of its immutable worker id.
    // If persisted ownership has moved on (e.g. a new owner reclaimed a stalled
    // run), this execution must not resume it and clobber the new owner's work.
    if (expectedWorkerId !== undefined && run.workerId !== expectedWorkerId) {
      throw ORCHESTRATION_ERROR.create({
        detail: "Cannot resume workflow run because execution ownership has changed",
      });
    }
    const executionWorkerId = expectedWorkerId ?? run.workerId;

    await runWithWorkflowSourceIntegrationPolicy(
      run,
      () => runWithConsoleRun(run.id, () => this.resumeRun(run, fromCheckpoint, executionWorkerId)),
    );
  }

  /** Complete every child-run wait in the current durable pause, then continue the same run. */
  async resumeChildRuns(
    runId: string,
    expectedBoundary: readonly WorkflowChildRunWaitBoundary[],
  ): Promise<boolean> {
    requireDurableWorkflowSourceContext();
    const backend = this.config.backend;
    if (
      !hasRunPatchKeyMergeSupport(backend) ||
      !hasChildRunWaitBoundaryUpdateSupport(backend)
    ) {
      throw NOT_SUPPORTED.create({
        detail:
          "Durable child-run waits require atomic boundary updates on a key-merge workflow backend",
      });
    }
    if (expectedBoundary.length === 0) return false;
    const run = await backend.getRun(runId);
    if (!run || run.status !== "waiting") return false;
    const currentBoundary = childRunWaitBoundary(run);
    if (!sameChildRunWaitBoundary(currentBoundary, expectedBoundary)) return false;
    const workerId = run.workerId;

    const completedAt = new Date();
    const contextPatch: Record<string, unknown> = {};
    const nodeStatePatch: Record<string, NodeState> = {};
    for (const boundary of currentBoundary) {
      const state = run.nodeStates[boundary.nodeId]!;
      if (state.status === "completed") continue;
      const output = { runIds: [...boundary.runIds] };
      contextPatch[boundary.nodeId] = output;
      nodeStatePatch[boundary.nodeId] = {
        ...state,
        status: "completed",
        output,
        error: undefined,
        completedAt,
      };
    }

    const updated = await backend.updateRunIfChildWaitBoundary(
      runId,
      expectedBoundary,
      { context: contextPatch, nodeStates: nodeStatePatch },
      workerId,
    );
    if (!updated) return false;
    await this.resume(runId, undefined, workerId);
    return true;
  }

  /**
   * Retry a failed workflow run from its failed node state.
   */
  async retry(runId: string): Promise<void> {
    requireDurableWorkflowSourceContext();
    const run = await this.config.backend.getRun(runId);
    if (!run) throw RESOURCE_NOT_FOUND.create({ detail: `Run not found: ${runId}` });

    if (run.status !== "failed") {
      throw ORCHESTRATION_ERROR.create({
        status: 409,
        detail: `Cannot retry workflow run "${runId}": current status is "${run.status}". ` +
          `Only failed runs can be retried.`,
      });
    }

    await this.finalizeTimedWaitClaimsBeforeRetry(run);

    const executionWorkerId = hasExecutionOwnershipSupport(this.config.backend)
      ? `run-execution:${generateId("exec")}`
      : undefined;
    const reactivated = await updateRunIfStatus(
      this.config.backend,
      runId,
      ["failed"],
      {
        status: "pending",
        currentNodes: [],
        workerId: executionWorkerId,
        error: undefined,
        output: undefined,
        completedAt: undefined,
        heartbeatAt: undefined,
      },
    );
    if (!reactivated) {
      throw ORCHESTRATION_ERROR.create({
        status: 409,
        detail: `Cannot retry workflow run "${runId}": status changed before retry started.`,
      });
    }

    let reconciledRun: WorkflowRun;
    try {
      await reconcileApprovalDecisionClaimsBeforeRetry(this.config.backend, runId);
      const latest = await this.config.backend.getRun(runId);
      if (!latest) throw RESOURCE_NOT_FOUND.create({ detail: `Run not found: ${runId}` });
      reconciledRun = latest;
    } catch (error) {
      await restoreRunStateIfStatus(
        this.config.backend,
        runId,
        ["pending"],
        {
          status: "failed",
          context: run.context,
          nodeStates: run.nodeStates,
          currentNodes: run.currentNodes,
          workerId: run.workerId,
          error: run.error,
          output: run.output,
          startedAt: run.startedAt,
          heartbeatAt: run.heartbeatAt,
          completedAt: run.completedAt,
          _traceContext: run._traceContext,
        },
        executionWorkerId,
      );
      throw error;
    }

    if (reconciledRun.status !== "pending") return;

    const settled = runWithWorkflowSourceIntegrationPolicy(
      run,
      () => this.executeAsync(runId, undefined, executionWorkerId),
    );
    settled.catch((error) => {
      logger.error("Workflow retry failed", { runId }, error);
    });
  }

  private async finalizeTimedWaitClaimsBeforeRetry(run: WorkflowRun): Promise<void> {
    if (!hasEventWaitSupport(this.config.backend)) return;
    for (const wait of await this.config.backend.listTimedEventWaitClaims(run.id)) {
      const currentState = run.nodeStates[wait.nodeId];
      if (
        !isSameWaitNodeExecution(wait, {
          nodeId: wait.nodeId,
          waitInstanceId: currentState?._waitInstanceId,
        })
      ) {
        await this.config.backend.finalizeTimedEventWaitClaim(run.id, wait.id);
        continue;
      }
      const committedStatus = wait.waitKind === "delay" ? "completed" : "failed";
      if (currentState?.status !== committedStatus) {
        throw ORCHESTRATION_ERROR.create({
          status: 409,
          detail: `Cannot retry workflow run "${run.id}": timed wait "${wait.id}" ` +
            "has not finished reconciling.",
        });
      }
      await this.config.backend.finalizeTimedEventWaitClaim(run.id, wait.id);
    }
  }

  private async resumeRun(
    run: WorkflowRun,
    fromCheckpoint?: string,
    expectedWorkerId?: string,
  ): Promise<void> {
    const runId = run.id;

    if (run.status !== "waiting" && run.status !== "pending" && run.status !== "running") {
      throw ORCHESTRATION_ERROR.create({
        // Asking to resume a run that already finished is the caller being out
        // of date, not the orchestrator failing. Surfaced over HTTP it has to
        // read as a conflict, or a stale retry button reports a server error.
        status: 409,
        detail: `Cannot resume workflow run "${runId}": current status is "${run.status}". ` +
          `Only runs in "waiting", "pending", or "running" status can be resumed.`,
      });
    }

    const workflow = this.workflows.get(run.workflowId);
    if (!workflow) {
      throw RESOURCE_NOT_FOUND.create({ detail: `Workflow not found: ${run.workflowId}` });
    }

    const controller = new AbortController();
    const nodesCall = this.resolveNodes(workflow, run.context, { signal: controller.signal });
    let nodes: WorkflowNode[];
    if (nodesCall instanceof PendingProjectCall) {
      // The run does not execute yet, so its timeout and cancellation have to end this wait. An
      // execution that is already active stays the one that a cancellation stops.
      if (!this.activeRunControllers.has(runId)) this.activeRunControllers.set(runId, controller);
      try {
        nodes = await this.executeWithTimeout(
          runId,
          () => nodesCall.answer,
          workflow.timeout,
          controller,
        );
      } finally {
        if (this.isCurrentExecution(runId, controller)) this.activeRunControllers.delete(runId);
      }
    } else {
      nodes = nodesCall;
    }
    // A waiting run already contains the authoritative event/approval handoff
    // in its persisted context and node states. Restoring an older checkpoint
    // here can erase that decision immediately before execution resumes.
    // Explicit checkpoint recovery still restores the requested snapshot, and
    // pending/running recovery retains the existing latest-checkpoint behavior.
    const resumeInfo = run.status === "waiting" && fromCheckpoint === undefined
      ? null
      : await this.checkpointManager.prepareResume(runId, nodes, fromCheckpoint);

    if (fromCheckpoint && !resumeInfo) {
      throw RESOURCE_NOT_FOUND.create({
        detail: `Checkpoint "${fromCheckpoint}" not found for run "${runId}". ` +
          `Cannot resume from non-existent checkpoint.`,
      });
    }

    if (resumeInfo) {
      // A checkpoint restore is a snapshot replacement, never a merge: keys
      // written after the checkpoint must not survive it, or a node completed
      // later stays marked completed and is skipped on replay while stale
      // context values outlive the rollback.
      const restored = await restoreRunStateIfStatus(
        this.config.backend,
        runId,
        [run.status],
        {
          status: "running",
          context: resumeInfo.context,
          nodeStates: resumeInfo.nodeStates,
        },
        expectedWorkerId,
      );
      if (!restored) {
        throw ORCHESTRATION_ERROR.create({
          detail: "Cannot resume workflow run because execution ownership or status changed",
        });
      }
      await this.retireEventWaitsExcludedBySnapshot(runId, resumeInfo.nodeStates);
    }

    await this.executeAsync(runId, resumeInfo?.startFromNode, expectedWorkerId);
  }

  /**
   * Retire durable event waits created after an explicitly restored snapshot.
   *
   * Delivery and timeout claims are first returned to their durable pending
   * form so the same cancellation path can close them. Restoring a delivery
   * claim also puts its event back in the mailbox for the replayed wait rather
   * than consuming it on an execution the checkpoint discarded.
   */
  private async retireEventWaitsExcludedBySnapshot(
    runId: string,
    nodeStates: Record<string, NodeState>,
  ): Promise<void> {
    const backend = this.config.backend;
    if (!hasEventWaitSupport(backend)) return;
    const isExcluded = (wait: { nodeId: string; waitInstanceId?: string }): boolean => {
      const state = nodeStates[wait.nodeId];
      return state?.status !== "running" || !isSameWaitNodeExecution(wait, {
        nodeId: wait.nodeId,
        waitInstanceId: state._waitInstanceId,
      });
    };

    for (const claim of await backend.listRunEventDeliveryClaims(runId)) {
      if (!isExcluded(claim.wait)) continue;
      await backend.restoreRunEventDelivery(runId, claim.wait.id, claim.event);
    }
    for (const wait of await backend.listTimedEventWaitClaims(runId)) {
      if (!isExcluded(wait)) continue;
      await backend.restorePendingEventWait(runId, wait.id);
    }
    for (const wait of await backend.getPendingEventWaits(runId)) {
      if (!isExcluded(wait)) continue;
      const resolved = await backend.resolvePendingEventWait(runId, wait.id, "cancelled");
      if (resolved) await this.config.onEventWaitResolved?.(runId, wait.id);
    }
  }

  /**
   * Execute a workflow run asynchronously
   *
   * Uses distributed locking (when backend supports it) to prevent
   * concurrent execution of the same workflow run.
   */
  async executeAsync(
    runId: string,
    startFromNode?: string,
    expectedWorkerId?: string,
  ): Promise<void> {
    requireDurableWorkflowSourceContext();
    const run = await this.config.backend.getRun(runId);
    if (!run) throw RESOURCE_NOT_FOUND.create({ detail: `Run not found: ${runId}` });
    if (expectedWorkerId !== undefined && run.workerId !== expectedWorkerId) {
      throw ORCHESTRATION_ERROR.create({
        detail: "Cannot execute workflow run because execution ownership has changed",
      });
    }
    const executionWorkerId = expectedWorkerId ?? run.workerId;

    await runWithWorkflowSourceIntegrationPolicy(
      run,
      () => runWithConsoleRun(run.id, () => this.executeRun(run, startFromNode, executionWorkerId)),
    );
  }

  private async executeRun(
    run: WorkflowRun,
    startFromNode?: string,
    expectedWorkerId?: string,
  ): Promise<void> {
    const workflow = this.workflows.get(run.workflowId);
    if (!workflow) {
      throw RESOURCE_NOT_FOUND.create({ detail: `Workflow not found: ${run.workflowId}` });
    }
    const { output: selectOutput, outputSchema } = workflow;

    // One span per execution, always its own trace root.
    //
    // Rooting is deliberate. A workflow run is durable work that outlives whatever
    // started it: parked on an approval it can resume days later, so nesting it under
    // a request span would leave an open span inside a finished trace, and OTel's
    // parent-based sampler would let a sampled-out request silently drop the whole
    // run. The causal edges survive as links instead -- one to the caller, and one to
    // this run's previous execution, so a resumed run's traces form a chain.
    const links = [
      activeSpanLink({ "workflow.link.type": "caller" }),
      traceparentLink(run._traceContext, { "workflow.link.type": "previous_execution" }),
    ].filter((link) => link !== undefined);

    await withSpan("workflow.run", async () => {
      const lifecycle = Promise.withResolvers<void>();
      // The workflow timeout covers the nodes. A call that answers later counts too: it uses up
      // the time the nodes or a later call have left.
      const executionStart = performance.now();
      let executionController: AbortController | undefined;
      const timeLeft = () =>
        workflow.timeout === undefined ? undefined : Math.max(
          1,
          Math.ceil(parseDuration(workflow.timeout) - (performance.now() - executionStart)),
        );
      const limitCall = <T>(call: T | PendingProjectCall<Awaited<T>>) =>
        call instanceof PendingProjectCall && executionController
          ? new PendingProjectCall(
            this.executeWithTimeout(run.id, () => call.answer, timeLeft(), executionController),
          )
          : call;
      await executeWorkflowRunControl({
        backend: this.config.backend,
        run,
        expectedWorkerId,
        enableLocking: this.config.enableLocking,
        lockDuration: this.config.lockDuration ?? WorkflowExecutor.DEFAULT_LOCK_DURATION,
        heartbeatInterval: this.config.heartbeatInterval ?? WorkflowExecutor.HEARTBEAT_INTERVAL_MS,
        waitForCancellationUpdate: (runId) => this.waitForCancellationUpdate(runId),
        waitForCancellationGrace: (operation) => this.waitForCancellationGrace(operation),
        registerController: (runId, controller) => {
          this.activeRunControllers.set(runId, controller);
        },
        clearController: (runId, controller) => {
          if (this.activeRunControllers.get(runId) === controller) {
            this.activeRunControllers.delete(runId);
          }
        },
        isCurrentExecution: (runId, controller) => this.isCurrentExecution(runId, controller),
        execute: async ({ controller, signal, ownership }) => {
          // Admission establishes local ownership before any dynamic steps run.
          // Retain it through terminal hooks as well as the raw DAG operations.
          this.trackExecutionOperation(run.id, lifecycle.promise);
          executionController = controller;
          const nodesCall = limitCall(this.resolveNodes(workflow, run.context, { signal }));
          const waited = nodesCall instanceof PendingProjectCall;
          const nodes = waited ? await nodesCall.answer : nodesCall;
          const tenant = executionTenant(run._tenant);
          const runWithTenantContext: WorkflowRun = tenant
            ? {
              ...run,
              context: { ...run.context, _tenant: tenant },
            }
            : run;

          return await runWithWorkflowTenant(tenant, () =>
            this.executeWithTimeout(
              run.id,
              () =>
                this.dagExecutor.execute(
                  nodes,
                  runWithTenantContext,
                  startFromNode,
                  signal,
                  ownership,
                ),
              waited ? timeLeft() : workflow.timeout,
              controller,
            ));
        },
        onStart: (startedRun) => {
          this.config.onStart?.(startedRun);
        },
        // A declared selector picks the final output. The schema checks either
        // selected or default output before completion is persisted (#2175).
        ...(selectOutput
          ? {
            selectOutput: (context: WorkflowContext, signal?: AbortSignal) =>
              limitCall(startProjectCall(selectOutput, undefined, [context], { signal })),
          }
          : {}),
        ...(outputSchema
          ? {
            parseOutput: (output: unknown, signal?: AbortSignal) =>
              limitCall(mapProjectCall(
                parseWorkflowOutput(workflow, output, { signal }),
                (parsed) => selectOutput ? parsed : output,
              )),
          }
          : {}),
        onComplete: async (finalRun) => {
          await (workflow.onComplete &&
            callProjectFunction(workflow.onComplete, workflow, [
              finalRun.output,
              finalRun.context,
            ]));
          this.config.onComplete?.(finalRun);
        },
        onError: async (errorRun, error, context) => {
          // Run failures arrive through this callback rather than being thrown past the
          // span, so the span's own catch never sees them. Report a bounded
          // classification: the raw message is user-supplied and reaches the wire via
          // both the span status and the recorded exception.
          setActiveSpanErrorStatus(new Error(retryTelemetryErrorType(error)));
          await (workflow.onError &&
            callProjectFunction(workflow.onError, workflow, [error, context]));
          this.config.onError?.(errorRun, error);
        },
        onWaitingPersist: (waitingRun, nodeId, waitConfig) =>
          this.config.onWaitingPersist?.(waitingRun, nodeId, waitConfig),
        onWaiting: (waitingRun, nodeId, waitConfig) =>
          this.config.onWaiting?.(waitingRun, nodeId, waitConfig),
        onLiveWaiting: (waitingRun, nodeId, waitConfig) =>
          this.config.onLiveWaiting?.(waitingRun, nodeId, waitConfig),
        onWaitingBatchComplete: (waitingRun) => this.config.onWaitingBatchComplete?.(waitingRun),
      }).finally(() => lifecycle.resolve());
    }, {
      "workflow.id": run.workflowId,
      "workflow.run_id": run.id,
    }, {
      root: true,
      links,
      errorStatus: (error) => new Error(retryTelemetryErrorType(ensureError(error))),
    });
  }

  /**
   * Resolve workflow nodes from definition
   */
  private resolveNodes(
    workflow: WorkflowDefinition,
    context: WorkflowContext,
    options?: ProjectCallOptions,
  ): WorkflowNode[] | PendingProjectCall<WorkflowNode[]> {
    if (Array.isArray(workflow.steps)) {
      this.validateNodes(workflow.steps, workflow.id);
      return workflow.steps;
    }
    const builder: StepBuilderContext = {
      input: context.input,
      context,
      blobStorage: this.config.blobStorage,
      blob: this.blobResolver,
    };
    return mapProjectCall(
      startProjectCall(workflow.steps, workflow, [builder], options),
      (nodes: WorkflowNode[]) => {
        this.validateNodes(nodes, workflow.id);
        return captureWorkflowNodes(nodes, `Workflow "${workflow.id}"`, {
          emptyElementName: "step",
        });
      },
    );
  }

  /**
   * Validate workflow nodes
   */
  private validateNodes(nodes: WorkflowNode[], workflowId: string): void {
    if (!Array.isArray(nodes)) {
      throw INVALID_ARGUMENT.create({
        detail: `Workflow "${workflowId}" steps must resolve to an array`,
      });
    }

    if (nodes.length === 0) {
      throw INVALID_ARGUMENT.create({
        detail: `Workflow "${workflowId}" must have at least one step`,
      });
    }

    const seenIds = new Set<string>();

    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];

      if (!node) {
        throw INVALID_ARGUMENT.create({
          detail: `Workflow "${workflowId}" has undefined node at index ${i}`,
        });
      }

      if (!node.id || typeof node.id !== "string") {
        throw INVALID_ARGUMENT.create({
          detail: `Workflow "${workflowId}" node at index ${i} has invalid ID`,
        });
      }

      if (seenIds.has(node.id)) {
        throw INVALID_ARGUMENT.create({
          detail: `Workflow "${workflowId}" has duplicate node ID: "${node.id}"`,
        });
      }
      seenIds.add(node.id);

      if (!node.config || typeof node.config !== "object") {
        throw INVALID_ARGUMENT.create({
          detail: `Workflow "${workflowId}" node "${node.id}" has invalid config`,
        });
      }

      if (!node.config.type) {
        throw INVALID_ARGUMENT.create({
          detail: `Workflow "${workflowId}" node "${node.id}" config missing type`,
        });
      }
    }
  }

  /**
   * Execute with optional timeout
   *
   * Uses Promise.race() to properly handle timeout cleanup.
   * The timeout is always cleared in the finally block to prevent memory leaks.
   */
  private async executeWithTimeout<T>(
    runId: string,
    fn: () => Promise<T>,
    timeout: string | number | undefined,
    executionController: AbortController,
  ): Promise<T> {
    executionController.signal.throwIfAborted();
    const timeoutMs = timeout === undefined ? undefined : parseDuration(timeout);
    const operation = Promise.resolve().then(fn);
    this.trackExecutionOperation(runId, operation);
    const fencedOperation = operation.then((value) => {
      executionController.signal.throwIfAborted();
      return value;
    });
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    let rejectAbort: (() => void) | undefined;
    const abortPromise = new Promise<never>((_, reject) => {
      rejectAbort = () => reject(executionController.signal.reason);
      if (executionController.signal.aborted) rejectAbort();
      else executionController.signal.addEventListener("abort", rejectAbort, { once: true });
    });

    if (timeoutMs) {
      const timeoutError = TIMEOUT_ERROR.create({
        detail: `Workflow timed out after ${timeoutMs}ms`,
      });
      timeoutId = setTimeout(() => {
        if (!executionController.signal.aborted) executionController.abort(timeoutError);
      }, timeoutMs);
    }

    try {
      return await Promise.race([fencedOperation, abortPromise]);
    } catch (error) {
      if (executionController.signal.aborted) {
        await this.waitForCancellationGrace(fencedOperation);
      }
      throw error;
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
      if (rejectAbort) executionController.signal.removeEventListener("abort", rejectAbort);
    }
  }

  private trackExecutionOperation(runId: string, operation: Promise<unknown>): void {
    let operations = this.executionOperations.get(runId);
    if (!operations) {
      operations = new Set();
      this.executionOperations.set(runId, operations);
    }
    operations.add(operation);
    const settle = () => {
      operations.delete(operation);
      if (
        !this.config.retainExecutionStopEvidence && operations.size === 0 &&
        this.executionOperations.get(runId) === operations
      ) {
        this.executionOperations.delete(runId);
      }
    };
    void operation.then(settle, settle);
  }

  /**
   * Wait until every admitted lifecycle and raw operation for this run has settled.
   *
   * @internal
   */
  async waitForExecutionStopped(runId: string): Promise<boolean> {
    let operations = this.executionOperations.get(runId);
    if (!operations) return false;

    while (true) {
      while (operations.size > 0) {
        await Promise.allSettled([...operations]);
        operations = this.executionOperations.get(runId) ?? operations;
      }
      await this.stepExecutor.waitForExecutionStopped(runId);
      operations = this.executionOperations.get(runId) ?? operations;
      if (operations.size === 0) break;
    }
    // Ownership was established by the captured entry, before cleanup could retire it.
    return true;
  }

  /** @internal Retire lifecycle evidence after outstanding operations actually settle. */
  clearExecutionStopEvidence(): void {
    for (const [runId, operations] of this.executionOperations) {
      const retire = async () => {
        while (operations.size > 0) await Promise.allSettled([...operations]);
        if (this.executionOperations.get(runId) === operations) {
          this.executionOperations.delete(runId);
        }
      };
      void retire();
    }
    this.stepExecutor.clearExecutionStopEvidence();
  }

  private async waitForCancellationGrace(operation: Promise<unknown>): Promise<void> {
    const gracePeriod = Math.max(
      0,
      this.config.cancellationGracePeriod ?? DEFAULT_CANCELLATION_GRACE_PERIOD_MS,
    );
    let graceTimeoutId: ReturnType<typeof setTimeout> | undefined;
    const settled = operation.then(
      () => undefined,
      () => undefined,
    );
    const graceExpired = new Promise<void>((resolve) => {
      graceTimeoutId = setTimeout(resolve, gracePeriod);
    });

    try {
      await Promise.race([settled, graceExpired]);
    } finally {
      if (graceTimeoutId !== undefined) clearTimeout(graceTimeoutId);
    }
  }

  private isCurrentExecution(runId: string, controller: AbortController): boolean {
    return this.activeRunControllers.get(runId) === controller;
  }

  /**
   * Create a handle for a workflow run
   */
  private createHandle<TOutput>(runId: string, settled: Promise<void>): WorkflowHandle<TOutput> {
    return {
      runId,
      settled: () => settled,
      status: async () => {
        const run = await this.config.backend.getRun(runId);
        if (!run) throw RESOURCE_NOT_FOUND.create({ detail: `Run not found: ${runId}` });
        return projectRunPendingApprovals(run);
      },
      result: () => this.waitForResult<TOutput>(runId),
      cancel: () => this.cancel(runId),
    };
  }

  /**
   * Wait for workflow result
   */
  private async waitForResult<TOutput>(
    runId: string,
    pollInterval = DEFAULT_RESULT_POLL_INTERVAL_MS,
    timeoutMs = this.config.resultWaitTimeout ?? DEFAULT_RESULT_WAIT_TIMEOUT_MS,
  ): Promise<TOutput> {
    const deadline = Date.now() + timeoutMs;

    while (true) {
      const run = await this.config.backend.getRun(runId);
      if (!run) throw RESOURCE_NOT_FOUND.create({ detail: `Run not found: ${runId}` });

      if (run.status === "completed") return run.output as TOutput;
      if (run.status === "failed") {
        throw ORCHESTRATION_ERROR.create({ detail: run.error?.message || "Workflow failed" });
      }
      if (run.status === "cancelled") {
        throw ORCHESTRATION_ERROR.create({ detail: "Workflow was cancelled" });
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw TIMEOUT_ERROR.create({
          detail: `Timed out after ${timeoutMs}ms waiting for workflow run "${runId}" to reach a ` +
            `terminal state (last status: "${run.status}").`,
        });
      }

      await sleep(Math.min(pollInterval, remaining));
    }
  }

  /**
   * Cancel a workflow run
   */
  async cancel(runId: string): Promise<void> {
    const run = await this.config.backend.getRun(runId);
    if (!run) throw RESOURCE_NOT_FOUND.create({ detail: `Run not found: ${runId}` });

    const cancellableStatuses: WorkflowStatus[] = ["pending", "running", "waiting"];
    if (!cancellableStatuses.includes(run.status)) {
      throw ORCHESTRATION_ERROR.create({
        status: 409,
        detail: `Cannot cancel workflow run "${runId}": current status is "${run.status}". ` +
          `Only active runs (pending, running, waiting) can be cancelled.`,
      });
    }

    const cancellationUpdate = Promise.resolve().then(async () => {
      const cancelled = await updateRunIfStatus(
        this.config.backend,
        runId,
        cancellableStatuses,
        {
          status: "cancelled",
          completedAt: new Date(),
        },
      );
      if (cancelled) {
        await this.clearPendingEventWaits(runId);
        return;
      }

      const current = await this.config.backend.getRun(runId);
      if (!current) {
        throw RESOURCE_NOT_FOUND.create({ detail: `Run not found: ${runId}` });
      }
      throw ORCHESTRATION_ERROR.create({
        status: 409,
        detail: `Cannot cancel workflow run "${runId}": current status is "${current.status}". ` +
          `Only active runs (pending, running, waiting) can be cancelled.`,
      });
    });
    this.cancellationUpdates.set(runId, cancellationUpdate);

    this.activeRunControllers.get(runId)?.abort(
      ORCHESTRATION_ERROR.create({ detail: `Workflow run "${runId}" was cancelled` }),
    );

    try {
      await cancellationUpdate;
    } finally {
      if (this.cancellationUpdates.get(runId) === cancellationUpdate) {
        this.cancellationUpdates.delete(runId);
      }
    }
  }

  private async waitForCancellationUpdate(runId: string): Promise<void> {
    await this.cancellationUpdates.get(runId);
  }

  /**
   * Resolve the event waits of a run that was just cancelled.
   *
   * A cancelled run will never consume an event, so a wait left pending,
   * above all one without a deadline, would report the terminal run as
   * parked forever and be enumerated by every expiration sweep. Cleanup is
   * best-effort: the cancellation itself already committed. A bounded retry
   * keeps cleanup live even when the optional expiration sweep is disabled.
   */
  private async clearPendingEventWaits(runId: string): Promise<void> {
    const backend = this.config.backend;
    if (!hasEventWaitSupport(backend)) return;
    try {
      for (const wait of await backend.getPendingEventWaits(runId)) {
        const resolved = await backend.resolvePendingEventWait(runId, wait.id, "cancelled");
        if (resolved) await this.config.onEventWaitResolved?.(runId, wait.id);
      }
    } catch (error) {
      logger.warn(`Failed to clear pending event waits for cancelled run ${runId}:`, error);
      this.scheduleCancelledWaitCleanup(runId);
      return;
    }
    this.clearCancelledWaitCleanupRetry(runId);
  }

  private scheduleCancelledWaitCleanup(runId: string): void {
    if (this.cancelledWaitCleanupTimers.has(runId)) return;
    const attempt = (this.cancelledWaitCleanupAttempts.get(runId) ?? 0) + 1;
    if (attempt > MAX_CANCELLED_WAIT_CLEANUP_ATTEMPTS) {
      this.cancelledWaitCleanupAttempts.delete(runId);
      logger.error("Cancelled-run event wait cleanup exhausted its retry budget", { runId });
      return;
    }
    this.cancelledWaitCleanupAttempts.set(runId, attempt);
    const delay = Math.min(
      CANCELLED_WAIT_CLEANUP_RETRY_BASE_MS * 2 ** (attempt - 1),
      CANCELLED_WAIT_CLEANUP_RETRY_MAX_MS,
    );
    const timer = setTimeout(() => {
      this.cancelledWaitCleanupTimers.delete(runId);
      void this.clearPendingEventWaits(runId);
    }, delay);
    unrefTimer(timer);
    this.cancelledWaitCleanupTimers.set(runId, timer);
  }

  private clearCancelledWaitCleanupRetry(runId: string): void {
    const timer = this.cancelledWaitCleanupTimers.get(runId);
    if (timer !== undefined) clearTimeout(timer);
    this.cancelledWaitCleanupTimers.delete(runId);
    this.cancelledWaitCleanupAttempts.delete(runId);
  }

  /**
   * Get workflow run status
   */
  getStatus(runId: string): Promise<WorkflowRun | null> {
    return this.config.backend.getRun(runId);
  }

  /**
   * List workflow runs
   */
  listRuns(options?: {
    workflowId?: string;
    status?: WorkflowStatus | WorkflowStatus[];
    limit?: number;
  }): Promise<WorkflowRun[]> {
    return this.config.backend.listRuns({
      workflowId: options?.workflowId,
      status: options?.status,
      limit: options?.limit,
    });
  }
}
