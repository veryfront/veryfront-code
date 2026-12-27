/**
 * Lets an approved call run only after its start is confirmed.
 *
 * @module tool/approval-start-gate
 */

import { PERMISSION_DENIED } from "#veryfront/errors";
import { joinPrivateAbortSignals } from "#veryfront/security/private-abort.ts";
import { chainPrivatePromise, createPrivateDeferred } from "#veryfront/security/private-promise.ts";
import { inheritAccountApprovalRules } from "./account-approval-rules.ts";
import type { ToolApprovalGate } from "./approval.ts";

/** One approved call that is about to run. */
export interface ApprovedToolStart {
  approvalId: string;
  /** Names this attempt of the run. The same attempt may ask again and gets the same answer. */
  attemptId: string;
  toolName: string;
  toolCallId?: string;
}

/**
 * Records the start with whoever keeps the approvals. Resolves to `"confirmed"`
 * when the call may run; any other answer, or a rejection, keeps it from running.
 *
 * It is asked as each approval is given. A call that needs two approvals thus
 * records the first one while it may still wait for the second.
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

/**
 * @internal A gate that answers as `gate` does, except that an approval stands
 * only once `confirm` confirmed the start of the call. The returned gate is one
 * attempt of one run, so each attempt needs its own.
 */
export function confirmApprovedToolStarts(
  gate: ToolApprovalGate,
  confirm: ConfirmApprovedToolStart,
  options: { timeoutMs?: number } = {},
): ToolApprovalGate {
  const attemptId = randomUUID();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const confirming: ToolApprovalGate = async (request, signal) => {
    const decision = await gate(request, signal);
    if (decision.approved !== true || decision.outcome !== "approved") return decision;
    const timeout = apply(signalTimeout, AbortSignal, [timeoutMs]) as AbortSignal;
    const waiting = signal ? joinPrivateAbortSignals(signal, timeout) : timeout;
    let answer: unknown;
    let cause: unknown;
    try {
      if (decision.approvalId !== undefined) {
        const start = freeze({
          approvalId: decision.approvalId,
          attemptId,
          toolName: request.toolName,
          toolCallId: request.toolCallId,
        });
        answer = await untilAborted(confirm(start, waiting), waiting);
      }
    } catch (error) {
      if (signal && apply(signalAborted, signal, [])) throw apply(signalReason, signal, []);
      cause = error;
    }
    if (answer === "confirmed") return decision;
    throw PERMISSION_DENIED.create({
      detail:
        `The approved ${request.toolName} call was not started, because its start was not confirmed. ` +
        "It may already have run.",
      cause,
    });
  };
  return inheritAccountApprovalRules(confirming, gate);
}
