/**
 * The person-action capability a managed broker opened for one run, keyed by that run's
 * tool-call admission writer. The service layer opens it; the hosted runtime only reads it.
 *
 * @module agent/hosted/person-action-capability
 */
import type { AdmitExecutorToolCall } from "#veryfront/runtime/tool-call-admission-dispatch.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import type { HostedPersonAction } from "./project-person-action.ts";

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

/** The person-action capability of this admission writer, if the broker opened one. */
export function getHostedPersonActionCapability(
  admitToolCall: AdmitExecutorToolCall | undefined,
): HostedPersonAction | undefined {
  return admitToolCall ? capabilities.get(admitToolCall) : undefined;
}
