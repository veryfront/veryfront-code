import type { JsonSchema } from "#veryfront/extensions/schema/index.ts";
import { serverLogger } from "#veryfront/utils";
import { isInterruptedProjectCall } from "#veryfront/workflow/executor/project-callback.ts";
import { CONTROL_PLANE_DECISION } from "#veryfront/workflow/dsl/validation.ts";
import {
  type ApprovalAnswerError,
  approvalDataMismatchErrors,
  approvalDataMismatchReason,
  publishedApprovalResponseSchema,
} from "#veryfront/workflow/runtime/approval-manager.ts";
import { telemetryErrorType } from "#veryfront/observability/telemetry-error.ts";
import {
  addAbortSignalListenerOnce,
  isAbortSignalAborted,
  removeAbortSignalListener,
} from "#veryfront/platform/compat/abort-signal.ts";
import {
  IntrinsicPromise,
  primordialPromiseThen,
} from "#veryfront/platform/compat/primordials/promise.ts";
import type { WorkflowResumeSignal } from "./contract.ts";
import { readActiveProjectRunStepEventWriter } from "./step-event-writers.ts";
import type { WorkflowClientView } from "./workflow-client.ts";
import {
  DEFAULT_WORKFLOW_STATUS_POLL_INTERVAL_MS,
  readPendingWaits,
  sleepUntilAborted,
  waitForWorkflowResult,
  type WorkflowPollingDeps,
} from "./workflow-polling.ts";
import {
  hasDueWait,
  isManualPause,
  isParkedOnNothing,
  isStaleDecision,
  type PendingWorkflowWaits,
  waitKeys,
  type WorkflowRunView,
  type WorkflowWaitResumeSignal,
} from "./workflow-wait.ts";

/** Captured before project code runs, which may replace the global. */
const TaskSetTimeout = globalThis.setTimeout;
const TaskClearTimeout = globalThis.clearTimeout;
const TaskAbortController = AbortController;
const TaskAbortControllerSignalGetter = Object.getOwnPropertyDescriptor(
  AbortController.prototype,
  "signal",
)!.get!;
const TaskAbort = AbortController.prototype.abort;
const TaskAbortSignalAny = AbortSignal.any;
const ReflectApply = Reflect.apply;
const ArraySome = Array.prototype.some;
const ObjectValues = Object.values;

/** Backoff between unknown decision rounds while retaining the safe boundary. */
const WORKFLOW_PAUSE_CHECK_BACKOFF_MS = 30_000;
/** Overall decision deadline; unknown authority leaves a resumable hold. */
const DEFAULT_WORKFLOW_PAUSE_DECISION_TIMEOUT_MS = 60_000;
/**
 * How often a manual resume retries, 100ms apart, while the paused execution still holds the
 * run: about 35s, past the 30s workflow lock lease a parking execution that died may leave.
 */
const WORKFLOW_MANUAL_RESUME_ATTEMPTS = 350;

/** What a resume uses to stop polling, cancel the run and ask whether a paused run continues. */
export interface WorkflowResumeControls {
  pollingStopped: AbortSignal;
  cancelRun: () => Promise<void>;
  acknowledgePause?: (decisionStopped?: AbortSignal) => Promise<boolean | undefined>;
}

export interface WorkflowResumeDeps extends WorkflowPollingDeps {
  /** Overall pause decision deadline; defaults to 60 seconds. */
  workflowPauseDecisionTimeoutMs?: number;
}

/**
 * The `responseSchema` of each pending approval, keyed by node id, or undefined
 * when there is no approval or no way to read the schemas. A schema that cannot
 * be reported is withheld as `null` rather than left out: no entry tells the
 * control plane the node declares none, and it would refuse the node's answer.
 */
export async function describeApprovalResponseSchemas(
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
  if (resume.type === "deadline") return releaseDueWaits(client, runId, parked, nowMs);
  return applyApprovalDecision(client, runId, resume, parked);
}

async function releaseDueWaits(
  client: WorkflowClientView,
  runId: string,
  parked: PendingWorkflowWaits,
  nowMs: number,
): Promise<{ released: boolean } | { failure: string }> {
  if (!client.getApprovalManager || !client.getEventWaitManager) {
    return { failure: "Workflow client cannot release due waits" };
  }
  const released = hasDueWait(parked, nowMs);
  await client.getApprovalManager().checkExpiredApprovals(runId);
  await client.getEventWaitManager().checkExpiredEventWaits(runId);
  return { released };
}

async function applyApprovalDecision(
  client: WorkflowClientView,
  runId: string,
  resume: Extract<WorkflowWaitResumeSignal, { type: "approval" }>,
  parked: PendingWorkflowWaits,
): Promise<{ released: boolean } | { failure: string }> {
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
    return await recordUnappliedApprovalDecision(client, runId, resume.node_id, approval.id, error);
  }
  return { released: true };
}

/** Keeps the approval open when its answer was not applied; rethrows any other failure. */
async function recordUnappliedApprovalDecision(
  client: WorkflowClientView,
  runId: string,
  nodeId: string,
  approvalId: string,
  error: unknown,
): Promise<{ released: false }> {
  if (isInterruptedProjectCall(error)) {
    const run = await client.getRun(runId);
    const pending = run ? (await readPendingWaits(client, runId, run)).approvals : [];
    if (!pending.some(({ id }) => id === approvalId)) throw error;
    // Nothing checked the answer, so it was not applied: the approver can send it again.
    await recordRefusedApprovalAnswer(runId, nodeId, "not_checked", []);
    return { released: false };
  }
  const reason = approvalDataMismatchReason(error);
  if (reason === undefined) throw error;
  // A bad answer does not end the run (veryfront-issue-inbox#5586): nothing was applied, so the
  // approval stays open and the run reports the same wait for the approver to answer again.
  await recordRefusedApprovalAnswer(
    runId,
    nodeId,
    reason,
    approvalDataMismatchErrors(error),
  );
  return { released: false };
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
  const write = readActiveProjectRunStepEventWriter();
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
 * Continue a durable run the control plane re-dispatched under the same run
 * id: apply the approval or event decision (#2102), or release the waits whose
 * deadline passed (#2110), then poll to the next boundary. The decision is
 * applied through the workflow client, exactly as the runtime's own approval
 * route would, so the resumed execution is the same.
 */
export async function resumeWaitingWorkflowRun(
  client: WorkflowClientView,
  runId: string,
  resume: WorkflowResumeSignal,
  signal: AbortSignal,
  deps: WorkflowResumeDeps,
  controls: WorkflowResumeControls,
): Promise<{ run: WorkflowRunView } | { failure: string }> {
  const { pollingStopped, cancelRun } = controls;
  const resumeManually = () => resumeManuallyPausedRun(client, runId, signal, deps, controls);
  if (client.statePersistence !== "durable") {
    return { failure: "Cannot resume a workflow run without durable workflow persistence" };
  }
  if (resume.type === "manual") {
    return await resumeManually();
  }
  const current = await client.getRun(runId);
  if (!current) return { failure: `Workflow run not found: ${runId}` };

  // A re-dispatch that repeats a decision already applied (the previous
  // attempt died after applying it) just reports where the run is now. An
  // older attempt the control plane told to stop may park it meanwhile; that
  // pause continues like a manual resume, which asks the control plane first.
  if (current.status !== "waiting") {
    return await resumeManually();
  }

  const parked = await readPendingWaits(client, runId, current);
  // A pause the control plane did not keep (it told a stale attempt to stop) parks the run
  // with no wait. It continues like a manual resume, which asks the control plane first.
  if (isManualPause(current, parked)) {
    return await resumeManually();
  }
  if (await isStaleDecision(resume, parked)) {
    return await resumeManually();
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
export async function awaitRunPauseDecision(
  acknowledge: (decisionStopped?: AbortSignal) => Promise<boolean | undefined>,
  signal: AbortSignal,
  deps: Pick<WorkflowResumeDeps, "sleep" | "workflowPauseDecisionTimeoutMs">,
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

function isRecoverableManualPauseBoundary(
  run: WorkflowRunView,
  parked: PendingWorkflowWaits,
): boolean {
  return run.status === "running" && run.currentNodes?.length === 0 &&
    isParkedOnNothing(parked) &&
    ReflectApply(ArraySome, ObjectValues(run.nodeStates ?? {}), [
        (state: NonNullable<WorkflowRunView["nodeStates"]>[string]) =>
          state?.status === "completed" || state?.status === "skipped",
      ]) === true;
}

/**
 * Whether a run whose progress the control plane keeps was left in the middle of a step. No other
 * execution can still be working on it: this one owns the run now. Only a manual pause may leave it
 * `running`, between two steps.
 */
export async function wasLeftRunning(
  client: WorkflowClientView,
  runId: string,
  resume: WorkflowResumeSignal,
): Promise<boolean> {
  const run = await client.getRun(runId);
  if (run?.status !== "running" && run?.status !== "pending") return false;
  return resume.type !== "manual" ||
    !isRecoverableManualPauseBoundary(run, await readPendingWaits(client, runId, run));
}

async function resumeManuallyPausedRun(
  client: WorkflowClientView,
  runId: string,
  signal: AbortSignal,
  deps: WorkflowResumeDeps,
  controls: WorkflowResumeControls,
): Promise<{ run: WorkflowRunView } | { failure: string }> {
  const settle = () =>
    waitForWorkflowResult(
      client,
      runId,
      signal,
      deps,
      undefined,
      controls.pollingStopped,
      controls.cancelRun,
    );
  let current = await client.getRun(runId);
  if (!current) return { failure: "Workflow run was not found" };
  const context: ManualResumeContext = { client, runId, signal, deps, controls, settle };
  const attempts = { count: 1 };
  for (;;) {
    const step = await manualResumeStep(context, current, attempts);
    if ("done" in step) return step.done;
    if ("resumed" in step) break;
    current = step.next;
  }
  return { run: await settle() };
}

interface ManualResumeContext {
  client: WorkflowClientView;
  runId: string;
  signal: AbortSignal;
  deps: WorkflowResumeDeps;
  controls: WorkflowResumeControls;
  settle: () => Promise<WorkflowRunView>;
}

/** One pass of a manual resume: a result, the run to look at next, or a resumed run to settle. */
type ManualResumeStep =
  | { done: { run: WorkflowRunView } | { failure: string } }
  | { next: WorkflowRunView }
  | { resumed: true };

async function manualResumeStep(
  context: ManualResumeContext,
  current: WorkflowRunView,
  attempts: { count: number },
): Promise<ManualResumeStep> {
  const { client, runId, signal, deps, controls, settle } = context;
  const { pollingStopped } = controls;
  if (isAbortSignalAborted(signal) || isAbortSignalAborted(pollingStopped)) {
    return { done: { run: await settle() } };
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
    return await rereadManuallyPausedRun(client, runId);
  }
  if (!isManualPause(current, parked) && !isRecoverableManualPauseBoundary(current, parked)) {
    const settled = await settle();
    if (!isManualPause(settled, await readPendingWaits(client, runId, settled))) {
      return { done: { run: settled } };
    }
    return { next: settled };
  }
  return await decideManualResume(context, current, attempts);
}

async function rereadManuallyPausedRun(
  client: WorkflowClientView,
  runId: string,
): Promise<ManualResumeStep> {
  const run = await client.getRun(runId);
  return run ? { next: run } : { done: { failure: "Workflow run was not found" } };
}

/** Ask the control plane whether the paused run continues, then resume it. */
async function decideManualResume(
  context: ManualResumeContext,
  current: WorkflowRunView,
  attempts: { count: number },
): Promise<ManualResumeStep> {
  const { client, runId, signal, deps, controls } = context;
  const { acknowledgePause, pollingStopped, cancelRun } = controls;
  if (!acknowledgePause) {
    return { done: { failure: "Manual resume requires a run stop capability" } };
  }
  const stop = await awaitRunPauseDecision(
    acknowledgePause,
    signal,
    deps,
    runId,
    pollingStopped,
  );
  if (isAbortSignalAborted(signal)) {
    await cancelRun();
    return { done: { run: { status: "cancelled", error: { message: "Workflow run cancelled" } } } };
  }
  if (stop) return { done: { run: { ...current, status: "waiting", currentNodes: [] } } };
  if (!client.resume) return { done: { failure: "Workflow client cannot resume paused runs" } };
  try {
    await client.resume(runId);
    return { resumed: true };
  } catch (error) {
    if (attempts.count++ >= WORKFLOW_MANUAL_RESUME_ATTEMPTS) throw error;
    await deps.sleep(DEFAULT_WORKFLOW_STATUS_POLL_INTERVAL_MS);
    return await rereadManuallyPausedRun(client, runId);
  }
}
