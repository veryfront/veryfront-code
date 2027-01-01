/**
 * The person-action capability a managed broker opened for one run, keyed by that run's
 * tool-call admission writer. The service layer opens it; the hosted runtime only reads it.
 *
 * @module agent/hosted/person-action-capability
 */
import type { AdmitExecutorToolCall } from "#veryfront/runtime/tool-call-admission-dispatch.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import type { HostedPersonAction } from "./project-person-action.ts";
import type { HoldApprovalWait, SessionStopsAt } from "./approval-wait-budget.ts";

const capabilities = createPrivateWeakStore<AdmitExecutorToolCall, HostedPersonAction>();
const freeze = Object.freeze;

/** Record the capability once per admission writer. */
export function bindHostedPersonActionCapability(
  admitToolCall: AdmitExecutorToolCall,
  act: HostedPersonAction,
): void {
  if (capabilities.get(admitToolCall)) throw new TypeError("Person actions are already bound");
  capabilities.set(admitToolCall, freeze(act));
}

/** Whether this admission writer already has a capability. */
export function hasHostedPersonActionCapability(admitToolCall: AdmitExecutorToolCall): boolean {
  return capabilities.get(admitToolCall) !== undefined;
}

/**
 * The capability as one session runs it: each call may pause the session's run budget while it
 * waits on the person's approval card, and ends that wait before the session stops. Without a
 * session to lend, the capability as it is.
 */
export function lendApprovalWaitHold(
  act: HostedPersonAction | undefined,
  session: { holdApprovalWait?: HoldApprovalWait; stopsAt?: SessionStopsAt } | undefined,
): HostedPersonAction | undefined {
  const holdApprovalWait = session?.holdApprovalWait;
  const sessionStopsAt = session?.stopsAt;
  if (!act || (!holdApprovalWait && !sessionStopsAt)) return act;
  const options = freeze({
    ...(holdApprovalWait ? { holdApprovalWait } : {}),
    ...(sessionStopsAt ? { sessionStopsAt } : {}),
  });
  const action: HostedPersonAction = (input, signal) => act(input, signal, options);
  return freeze(action);
}

/** The person-action capability of this admission writer, if the broker opened one. */
export function getHostedPersonActionCapability(
  admitToolCall: AdmitExecutorToolCall | undefined,
): HostedPersonAction | undefined {
  return admitToolCall ? capabilities.get(admitToolCall) : undefined;
}
