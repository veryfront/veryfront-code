import {
  addAbortSignalListenerOnce,
  isAbortSignalAborted,
  removeAbortSignalListener,
} from "#veryfront/platform/compat/abort-signal.ts";
import {
  IntrinsicPromise,
  primordialPromiseThen,
} from "#veryfront/platform/compat/primordials/promise.ts";
import { RESOURCE_NOT_FOUND, TIMEOUT_ERROR } from "#veryfront/errors";
import type { WorkflowClientView } from "./workflow-client.ts";
import {
  isManualPause,
  isParkedOnApproval,
  type PendingWorkflowWaits,
  sameKeys,
  waitKeys,
  type WorkflowRunView,
} from "./workflow-wait.ts";

export const DEFAULT_WORKFLOW_STATUS_POLL_INTERVAL_MS = 100;
const DEFAULT_WORKFLOW_STATUS_TIMEOUT_MS = 15 * 60 * 1_000;
/** How long a durable run may read `waiting` on no record before a backend without event waits is blamed. */
const WORKFLOW_UNPERSISTED_WAIT_GRACE_MS = 5_000;
const UNPERSISTED_EVENT_WAIT_ERROR =
  "The workflow backend cannot persist event waits, so this run cannot be resumed";

/** The host clock a workflow poll reads and sleeps on. */
export interface WorkflowPollingDeps {
  sleep(ms: number): Promise<void>;
  now(): number;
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
  deps: WorkflowPollingDeps,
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

interface WorkflowWaitControls {
  releasedKeys: string[] | undefined;
  pollingStopped: AbortSignal | undefined;
  cancelRun: (() => Promise<void>) | undefined;
}

async function inspectWaitingWorkflowRun(
  client: WorkflowClientView,
  runId: string,
  run: WorkflowRunView,
  deps: WorkflowPollingDeps,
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
  deps: WorkflowPollingDeps,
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
export async function waitForWorkflowResult(
  client: WorkflowClientView,
  runId: string,
  signal: AbortSignal,
  deps: WorkflowPollingDeps,
  releasedKeys?: string[],
  pollingStopped?: AbortSignal,
  cancelRun?: () => Promise<void>,
): Promise<WorkflowRunView> {
  const deadline = client.staysAttached
    ? Number.POSITIVE_INFINITY
    : deps.now() + DEFAULT_WORKFLOW_STATUS_TIMEOUT_MS;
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

function isPendingWait(entry: { status?: string }): boolean {
  return entry.status === undefined || entry.status === "pending";
}

/** The approvals and event waits (including `delay()`) a run is still parked on. */
export async function readPendingWaits(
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

/**
 * Sleep that ends early once any of the signals aborts. Project code may have
 * replaced the global Promise by the time a pause boundary waits, so the race
 * is built from host-captured Promise operations.
 */
export async function sleepUntilAborted(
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

export function isTerminalWorkflowStatus(status: string): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}
