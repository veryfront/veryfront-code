import { assertProjectModulesRunHere } from "#veryfront/discovery/host-evaluation.ts";
import { serverLogger } from "#veryfront/utils";
import { isInterruptedProjectCall } from "#veryfront/workflow/executor/project-callback.ts";
import { captureWorkflowDefinition } from "#veryfront/workflow/executor/workflow-definition-snapshot.ts";
import { DiscoveryUnavailableError } from "#veryfront/discovery/types.ts";
import { isWorkflowIsolationEnabled } from "#veryfront/security/sandbox/worker-pool.ts";
import { assertProjectRunHasProcess } from "./project-process.ts";
import type {
  StepExecutorConfig,
  StepLifecycleInfo,
} from "#veryfront/workflow/executor/step-executor.ts";
import { captureRunSchemaValidation } from "#veryfront/schemas/schema-identity.ts";
import {
  createWorkflowAgentNodeRunner,
  workflowStepEventId,
  workflowStepFinishedEvent,
  type WorkflowStepOutcome,
} from "../workflow-agent-child.ts";
import { ORCHESTRATION_ERROR } from "#veryfront/errors";
import {
  INPUT_VALIDATION_FAILED_CODE,
  OUTPUT_VALIDATION_FAILED_CODE,
  readSchemaValidationErrors,
} from "#veryfront/schemas/validation-errors.ts";
import {
  addAbortSignalListenerOnce,
  isAbortSignalAborted,
  removeAbortSignalListener,
} from "#veryfront/platform/compat/abort-signal.ts";
import {
  primordialPromiseCatch,
  primordialPromiseThen,
} from "#veryfront/platform/compat/primordials/promise.ts";
import { telemetryErrorType } from "#veryfront/observability/telemetry-error.ts";
import { schemaIdentitySha256 } from "#veryfront/task/io-contract.ts";
import { type DiscoveredWorkflow } from "#veryfront/workflow/discovery";
import { withRuntimeStepRegistries, type WorkflowClientView } from "./workflow-client.ts";
import type { ControlPlaneWorkflowBackend } from "#veryfront/workflow/backends/control-plane/index.ts";
import { CONTROL_PLANE_OWNED_START } from "#veryfront/workflow/dsl/validation.ts";
import { AGENT_NOT_FOUND_CODE } from "#veryfront/workflow/runtime/workflow-run-control.ts";
import { MAX_WORKFLOW_CHILD_RUN_DEPENDENCIES } from "#veryfront/workflow/limits.ts";
import { createExecutionFailure, createInputValidationFailure } from "./execute-response.ts";
import {
  type ProjectRunExecuteRequest,
  type ProjectRunExecuteResponse,
  stripTargetPrefix,
} from "./contract.ts";
import {
  childRunDependencies,
  describeWorkflowWait,
  isManualPause,
  sameKeys,
  WAIT_ID_PREFIX,
  waitKeys,
  type WorkflowRunView,
} from "./workflow-wait.ts";
import { type HostSchemaCapture } from "./schema-capture.ts";
import type { HandlerContext } from "../../types.ts";
import { readActiveProjectRunStepEventWriter } from "./step-event-writers.ts";
import {
  isTerminalWorkflowStatus,
  readPendingWaits,
  waitForWorkflowResult,
} from "./workflow-polling.ts";
import {
  awaitRunPauseDecision,
  describeApprovalResponseSchemas,
  resumeWaitingWorkflowRun,
  wasLeftRunning,
} from "./workflow-resume.ts";
import type { ProjectRunExecuteHandlerDeps } from "../project-run-execute.handler.ts";

/** Captured before project code runs, which may replace the global. */
const TaskError = Error;
const TaskSetTimeout = globalThis.setTimeout;
const TaskClearTimeout = globalThis.clearTimeout;
const TaskAbortController = AbortController;
const TaskAbortControllerSignalGetter = Object.getOwnPropertyDescriptor(
  AbortController.prototype,
  "signal",
)!.get!;
const TaskAbort = AbortController.prototype.abort;
const ReflectApply = Reflect.apply;

// The API's request ceiling starts before runtime dispatch. Return a durable
// continuation with five minutes left for setup, transport and client cleanup.
const DEFAULT_WORKFLOW_RESUME_TIMEOUT_MS = 10 * 60 * 1_000;
/**
 * How long the response waits for the workflow client to release its backend.
 * Cleanup must never hold back a run's result.
 */
const DEFAULT_WORKFLOW_CLIENT_DESTROY_TIMEOUT_MS = 5_000;
/** When the control plane re-dispatches a resume whose request timed out, to report where the run got to. */
const WORKFLOW_RESUME_RECHECK_MS = 30_000;
/** At most one pause acknowledgement per run in this window; a boundary inside it skips the call. */
const WORKFLOW_PAUSE_CHECK_INTERVAL_MS = 1_000;
const WORKFLOW_PERSISTENCE_REQUIRED_ERROR =
  "Workflow paused but runtime workflow persistence is not configured";

/**
 * Step lifecycle hooks that put a workflow's code steps on its run as STEP_STARTED
 * and STEP_FINISHED. Agent nodes are left to their own runner, which must commit the
 * start before it may admit the child run. The events are evidence, not control: a
 * write that fails is logged and the step settles exactly as it would have.
 */
function createWorkflowCodeStepEventHooks(
  runId: string,
): Pick<StepExecutorConfig, "onStepStart" | "onStepComplete" | "onStepError"> {
  const write = readActiveProjectRunStepEventWriter();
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

/** Load the run's workflow, or describe it in the project worker. */
async function findRunWorkflow(
  workflowId: string,
  request: ProjectRunExecuteRequest,
  ctx: HandlerContext,
  signal: AbortSignal,
  deps: ProjectRunExecuteHandlerDeps,
): Promise<DiscoveredWorkflow | null> {
  // A run with a captured configuration keeps its own modules, which no project worker has.
  if (!isWorkflowIsolationEnabled() || request.runtimeConfiguration) {
    assertProjectModulesRunHere("Workflows");
    await deps.ensureProjectDiscovery(ctx);
    return await deps.findWorkflowById(workflowId, {
      projectDir: ctx.projectDir,
      adapter: ctx.adapter,
      config: ctx.config,
      debug: ctx.debug,
      allowHostProjectCodeExecution: ctx.allowHostProjectCodeExecution,
    });
  }
  assertProjectRunHasProcess(ctx, "workflow-run");
  const { findWorkerWorkflow } = await import("./project-run/worker-workflow-execution.ts");
  try {
    return await findWorkerWorkflow(ctx, workflowId, {
      projectId: request.projectId,
      signal,
      keepsWaiting: request.resume !== undefined,
      discover: () => deps.ensureProjectDiscovery(ctx),
    });
  } catch (error) {
    if (!request.resume || !isAbortSignalAborted(signal)) throw error;
    // Cancelling the stored run does not need its steps.
    return {
      id: workflowId,
      filePath: "",
      exportName: "",
      definition: {
        id: workflowId,
        steps: () => {
          throw ORCHESTRATION_ERROR.create({ detail: "The workflow run was cancelled" });
        },
      },
    };
  }
}

async function wasInputCheckNeverStarted(error: unknown): Promise<boolean> {
  if (!isInterruptedProjectCall(error)) return false;
  const { wasCallNeverStarted } = await import("./project-run/worker-workflow-execution.ts");
  return wasCallNeverStarted((error as Error).cause);
}

export async function executeWorkflowRun( // NOSONAR: schema capture and stop settlement share one owned-execution flag.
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
  openProgressBackend?: () => Promise<ControlPlaneWorkflowBackend>,
): Promise<ProjectRunExecuteResponse> {
  let executionEntered = false;
  try {
    const startedAt = deps.now();
    const workflowId = stripTargetPrefix(request.target, "workflow:");
    let workflow: DiscoveredWorkflow | null;
    try {
      workflow = await findRunWorkflow(workflowId, request, ctx, signal, deps);
    } catch (error) {
      if (!(error instanceof DiscoveryUnavailableError)) throw error;
      const failure = createExecutionFailure(error, Math.max(0, deps.now() - startedAt));
      // Nothing of a new run has started. A resumed run must not start again.
      return request.resume ? failure : { ...failure, retryable: true };
    }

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
        openProgressBackend,
      );
    } catch (error) {
      // A failure after discovery still ran against the declared schemas; keep their identity.
      response = createExecutionFailure(error, Math.max(0, deps.now() - startedAt));
      // The check of the input comes before the run is stored, so nothing of it has started.
      if (!request.resume && await wasInputCheckNeverStarted(error)) response.retryable = true;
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

async function runDiscoveredWorkflow( // NOSONAR: one client, stop and pause state span the run; splitting it would thread that state through every step.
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
  openProgressBackend?: () => Promise<ControlPlaneWorkflowBackend>,
): Promise<ProjectRunExecuteResponse> {
  // Only a durable run can pause: an ephemeral one has nothing to resume from.
  let pauseChecksEnabled = false;
  let lastPauseCheckAt: number | undefined;
  // An attached run cannot be handed over in the middle of a step, so it stops between two steps
  // while the control plane still waits for this request, and continues in the next dispatch.
  const continueInNextDispatchAfter = startedAt +
    (deps.workflowResumeTimeoutMs ?? DEFAULT_WORKFLOW_RESUME_TIMEOUT_MS);
  let continuesInNextDispatch = false;
  const pauseCheckDue = () =>
    lastPauseCheckAt === undefined ||
    deps.now() - lastPauseCheckAt >= WORKFLOW_PAUSE_CHECK_INTERVAL_MS;
  const pauseRequested = async (
    acknowledge: NonNullable<typeof acknowledgePause>,
    runId: string,
  ): Promise<boolean> => {
    if (!pauseCheckDue()) return false;
    const answer = await awaitRunPauseDecision(acknowledge, signal, deps, runId);
    lastPauseCheckAt = deps.now();
    return answer;
  };
  const shouldPause = async (runId: string): Promise<boolean> => {
    // Continuing from a boundary needs the same capability, so without it the run never stops at one.
    if (!acknowledgePause || !pauseChecksEnabled || runId !== request.runId) return false;
    if (isAbortSignalAborted(signal)) return false;
    // A person's pause comes first: only a manual resume may continue that one.
    if (await pauseRequested(acknowledgePause, runId)) return true;
    continuesInNextDispatch = openProgressBackend !== undefined &&
      deps.now() >= continueInNextDispatchAfter;
    return continuesInNextDispatch;
  };
  // In the control plane every save is a request. Between two pause checks the run cannot stop at a
  // boundary, so the end of one step and the start of the next go into one save.
  const canJoinSettledSave = (runId: string): boolean =>
    pauseChecksEnabled && runId === request.runId && !pauseCheckDue() &&
    deps.now() < continueInNextDispatchAfter;
  const openJoiningBackend = openProgressBackend && (async () => {
    const backend = await openProgressBackend();
    if (acknowledgePause) backend.canJoinSettledSave = canJoinSettledSave;
    return backend;
  });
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
        ...(openJoiningBackend ? { openProgressBackend: openJoiningBackend } : {}),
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
      if (openProgressBackend && await wasLeftRunning(client, request.runId, request.resume)) {
        return {
          success: false,
          error: "The workflow stopped before it saved a pause, so it cannot be continued",
          logs: null,
          duration_ms: Math.max(0, deps.now() - startedAt),
        };
      }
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
        {
          pollingStopped: ReflectApply(
            TaskAbortControllerSignalGetter,
            pollingStopped,
            [],
          ) as AbortSignal,
          cancelRun,
          acknowledgePause,
        },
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
          // Another dispatch would take the run away from this execution, so it stays attached
          // until the workflow settles or the control plane ends the request.
          if (client.staysAttached) return;
          timer = setTimeout(() => {
            signal.removeEventListener("abort", forwardCancellation);
            ReflectApply(TaskAbort, pollingStopped, []);
            resolve({ timedOut: true });
          }, deps.workflowResumeTimeoutMs ?? DEFAULT_WORKFLOW_RESUME_TIMEOUT_MS);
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
      preserveClientUntilStopped = true; // NOSONAR: read by the finally block when polling throws.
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
      if (continuesInNextDispatch && isManualPause(run, parked)) {
        // Due at once. The next dispatch finds the run between two steps and continues it.
        return {
          success: true,
          status: "waiting",
          waiting_reason: "event",
          waiting: { wait_id: WAIT_ID_PREFIX, resume_at: new Date(deps.now()).toISOString() },
          logs: null,
          duration_ms: durationMs,
        };
      }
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
