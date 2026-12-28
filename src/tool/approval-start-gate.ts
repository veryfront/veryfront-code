/**
 * Lets an approved call run only after its start is confirmed.
 *
 * @module tool/approval-start-gate
 */

import {
  awaitTerminalRunControl,
  isTerminalRunWriter,
} from "#veryfront/agent/runtime/terminal-run-control.ts";
import {
  isPlatformApprovalGate,
  markPlatformApproval,
  markPlatformApprovalGate,
} from "./platform-approvals.ts";
import { PERMISSION_DENIED } from "#veryfront/errors";
import { recordToolDispatchNotStarted } from "./dispatch-attempt.ts";
import {
  getCurrentToolCallInvocation,
  wasApprovedInAnotherDispatch,
} from "#veryfront/runtime/tool-call-occurrence.ts";
import { pushPrivateArray } from "#veryfront/security/private-array.ts";
import { createPrivateAsyncLocalStorage } from "#veryfront/security/private-async-context.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";
import { readSignal } from "#veryfront/utils/legacy-signal.ts";
import { joinPrivateAbortSignals } from "#veryfront/security/private-abort.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import { chainPrivatePromise, createPrivateDeferred } from "#veryfront/security/private-promise.ts";
import { inheritAccountApprovalRules } from "./account-approval-rules.ts";
import type { ToolApprovalDecision, ToolApprovalGate } from "./approval.ts";
import type { RemoteToolSource, ToolExecutionContext } from "./types.ts";

/** One approved call that is about to run. */
export interface ApprovedToolStart {
  /** Every approval the call uses. They are marked as started together, or none is. */
  approvalIds: readonly string[];
  /** Names this dispatch of the call. Asking again with the same id gets the same answer. */
  attemptId: string;
  /** The name the call was first approved under. */
  toolName: string;
  toolCallId?: string;
}

/**
 * Records the start with whoever keeps the approvals. Resolves to `"confirmed"`
 * when the call may run; any other answer, or a rejection, keeps it from running.
 * It is asked once per call, after the call's last approval.
 */
export type ConfirmApprovedToolStart = (
  start: Readonly<ApprovedToolStart>,
  signal: AbortSignal,
) => Promise<"confirmed" | "refused">;

const DEFAULT_TIMEOUT_MS = 30_000;

// Captured before project code runs.
const apply = Reflect.apply;
const freeze = Object.freeze;
const signalTimeout = AbortSignal.timeout;
const signalAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")!
  .get as () => boolean;
const signalReason = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "reason")!
  .get as () => unknown;
const addListener = EventTarget.prototype.addEventListener;
const removeListener = EventTarget.prototype.removeEventListener;
const randomUUID = crypto.randomUUID.bind(crypto);

/** Settles with `answer`, or rejects once `signal` aborts, whether or not `answer` heeds it. */
function untilAborted<T>(answer: Promise<T>, signal: AbortSignal): Promise<T> {
  const outcome = createPrivateDeferred<T>();
  const abort = () => outcome.reject(apply(signalReason, signal, []));
  const settle = <V>(finish: (value: V) => void) => (value: V) => {
    apply(removeListener, signal, ["abort", abort]);
    finish(value);
  };
  if (apply(signalAborted, signal, [])) abort();
  else apply(addListener, signal, ["abort", abort, { once: true }]);
  void chainPrivatePromise(answer, settle(outcome.resolve), settle(outcome.reject));
  return outcome.promise;
}

/** The approvals of one attempt of a run, and the calls they let start. */
export interface ApprovedToolStarts {
  /** A gate that answers as `gate` does and remembers each approval for the start of its call. */
  gate(gate: ToolApprovalGate): ToolApprovalGate;
  /** Runs the attempt. Its approvals are only given, and its calls only start, in here. */
  run<T>(operation: () => T): T;
}

interface StartingCall {
  toolName: string;
  /** Whether the tool asked for an approval of its own, which was given. */
  approved: boolean;
  /** Whether the call had a gate, through which a rule may have had it approved too. */
  gated: boolean;
  /** The context the call runs with. An approval is recorded on it, too. */
  context?: {
    toolCallId?: string;
    signal?: AbortSignal;
  };
}

interface StartScope {
  confirm(call: StartingCall): Promise<void>;
}

interface ApprovedCall {
  /** Its own for every dispatch, so an approval used before does not let another one start. */
  attemptId: string;
  toolName: string;
  approvalIds: string[];
  /** Set once the start was asked for. Every start of this call shares the one answer. */
  start?: Promise<void>;
}

const currentStarts = createPrivateAsyncLocalStorage<StartScope>();
/** Whether this process confirms starts. It holds where the context of a run is lost, too. */
let confirmsStarts = false;

function refuse(options: { detail: string; cause?: unknown }): never {
  throw PERMISSION_DENIED.create(options);
}

const unconfirmedStarts = createPrivateWeakStore<object, true>();

/** @internal Classifies a refused start without exposing its diagnostic across a tool channel. */
export function isUnconfirmedApprovedToolStart(error: unknown): boolean {
  return typeof error === "object" && error !== null && unconfirmedStarts.get(error) === true;
}

function refuseStart(toolName: string, cause?: unknown): never {
  const error = PERMISSION_DENIED.create({
    detail: `The approved ${toolName} call was not started, because its start was not confirmed. ` +
      "It may already have run.",
    cause,
  });
  unconfirmedStarts.set(error, true);
  throw error;
}

/** A call that may have been approved does not run on the guess that it was not. */
function refuseUntracked(toolName: string): never {
  refuse({
    detail: `The ${toolName} call was not started, because the server cannot tell whether it was ` +
      "approved. Its approval is no longer linked to the call.",
  });
}

/** @internal Track the approvals of one attempt of a run. Each attempt needs its own. */
export function createApprovedToolStarts(
  confirm: ConfirmApprovedToolStart,
  options: { timeoutMs?: number } = {},
): ApprovedToolStarts {
  confirmsStarts = true;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const calls = createPrivateMap<string, ApprovedCall>();

  const askToStart = async (
    { attemptId, toolName, approvalIds }: ApprovedCall,
    toolCallId: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<void> => {
    const timeout = apply(signalTimeout, AbortSignal, [timeoutMs]) as AbortSignal;
    const limit = signal ? joinPrivateAbortSignals(signal, timeout) : timeout;
    let answer: unknown;
    try {
      const start = freeze({ approvalIds: freeze(approvalIds), attemptId, toolName, toolCallId });
      answer = await untilAborted(confirm(start, limit), limit);
    } catch (error) {
      if (signal && apply(signalAborted, signal, [])) throw apply(signalReason, signal, []);
      refuseStart(toolName, error);
    }
    if (answer !== "confirmed") refuseStart(toolName);
  };

  const scope: StartScope = {
    confirm: async ({ toolName, approved, gated, context }) => {
      const toolCallId = context?.toolCallId;
      if (context && wasApprovedInAnotherDispatch(context)) refuseUntracked(toolName);
      const key = getCurrentToolCallInvocation(toolCallId);
      const call = key === undefined ? undefined : calls.get(key);
      if (call) {
        call.start ??= askToStart(call, toolCallId, readSignal(context));
        return await call.start;
      }
      // The call runs outside its own dispatch, so an approval of it could not be found.
      if (approved || (gated && key === undefined)) refuseUntracked(toolName);
      if (key !== undefined) return;
      // An approval that the running dispatch was given and has not used may be meant for this call.
      const running = getCurrentToolCallInvocation(undefined);
      const waiting = running === undefined ? undefined : calls.get(running);
      if (waiting && waiting.start === undefined) refuseUntracked(toolName);
    },
  };
  /** Forget the approvals of a call that will not start. */
  const forget = (key: string | undefined) => {
    if (key === undefined || calls.get(key)?.start !== undefined) return;
    calls.delete(key);
  };

  return {
    gate: (gate) =>
      markPlatformApprovalGate(inheritAccountApprovalRules(async (request, signal) => {
        // Not the call id: a provider may reuse it, also for calls that run side by side.
        const key = getCurrentToolCallInvocation(request.toolCallId);
        let decision: ToolApprovalDecision | undefined;
        try {
          decision = await gate(request, signal);
        } finally {
          if (decision?.approved !== true || decision.outcome !== "approved") {
            forget(key);
          }
        }
        if (decision.approved !== true || decision.outcome !== "approved") return decision;
        markPlatformApproval(decision);
        const { approvalId } = decision;
        // An approval that cannot be named at the start must not let the call run.
        if (approvalId === undefined || key === undefined || currentStarts.getStore() !== scope) {
          return refuseStart(request.toolName);
        }
        let known = calls.get(key);
        // An approval given again changes nothing, also once the start was asked for.
        for (let index = 0; known && index < known.approvalIds.length; index++) {
          if (known.approvalIds[index] === approvalId) return decision;
        }
        if (!known || known.start) {
          known = { attemptId: randomUUID(), toolName: request.toolName, approvalIds: [] };
        }
        pushPrivateArray(known.approvalIds, approvalId);
        calls.set(key, known);
        return decision;
      }, gate)),
    run: (operation) => currentStarts.run(scope, operation),
  };
}

/**
 * @internal Call directly before the code of a tool runs, after its last approval. Resolves
 * when the call used no approval or its start is confirmed, and rejects otherwise.
 */
export async function confirmApprovedToolStart(call: StartingCall): Promise<void> {
  try {
    const scope = currentStarts.getStore();
    if (scope) return await scope.confirm(call);
    if (!confirmsStarts) return;
    const approvedElsewhere = call.context && wasApprovedInAnotherDispatch(call.context);
    if (call.approved || call.gated || approvedElsewhere) refuseUntracked(call.toolName);
  } catch (error) {
    recordToolDispatchNotStarted(error, call.context);
    throw error;
  }
}

/**
 * @internal {@link confirmApprovedToolStart} for a call that runs with `context`. Undefined when nothing
 * has to be confirmed, so such a call runs without an added asynchronous step.
 */
export function confirmToolStart(
  toolName: string,
  approved: boolean,
  context: ToolExecutionContext | undefined,
): Promise<void> | undefined {
  if (!confirmsStarts) return undefined;
  // An app's own approval channel, as the local chat of `veryfront dev` has, keeps no starts.
  const gated = isPlatformApprovalGate(context?.requestToolApproval);
  return confirmApprovedToolStart({ toolName, approved: approved && gated, gated, context });
}

/**
 * @internal {@link confirmToolStart} for a tool that asks for its approval while it already runs. The run may have
 * begun to end during the confirmation, so the tool then also waits for that as any other call does. The tool that
 * ends the run does not wait for itself.
 */
export function confirmRunningToolStart(
  toolName: string,
  approved: boolean,
  context: ToolExecutionContext | undefined,
): Promise<void> | undefined {
  const starting = confirmToolStart(toolName, approved, context);
  if (!starting || isTerminalRunWriter(context)) return starting;
  return chainPrivatePromise(starting, () => awaitTerminalRunControl(context));
}

const confirmingExecutes = createPrivateWeakStore<object, true>();
const confirmingSources = createPrivateWeakStore<object, true>();

/** @internal Record that `execute` confirms every call it runs, after an approval it may still ask for. */
export function markConfirmingExecute<T extends object>(execute: T): T {
  confirmingExecutes.set(execute, true);
  return execute;
}

/** @internal Whether `execute` confirms its own calls. A layer around it leaves the start to it. */
export function isConfirmingExecute(execute: unknown): boolean {
  return typeof execute === "function" && confirmingExecutes.get(execute) === true;
}

/** @internal As {@link markConfirmingExecute}, for every tool of a source. */
export function markConfirmingSource<T extends RemoteToolSource>(source: T): T {
  confirmingSources.set(source, true);
  return source;
}

/** @internal Whether `source` confirms its own calls. */
export function isConfirmingSource(source: RemoteToolSource): boolean {
  return confirmingSources.get(source) === true;
}

/** @internal Keep the mark on a wrapper that sends every call to `source`. */
export function inheritConfirmingSource<T extends RemoteToolSource>(
  source: RemoteToolSource,
  wrapper: T,
): T {
  return isConfirmingSource(source) ? markConfirmingSource(wrapper) : wrapper;
}
