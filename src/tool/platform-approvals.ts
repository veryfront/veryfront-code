/**
 * Which approvals the platform keeps, so that it can confirm the start of a call they approved.
 *
 * @module tool/platform-approvals
 */

import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";

/** Gates whose approvals the platform keeps, so it can confirm the start of a call they approved. */
const platformGates = createPrivateWeakStore<object, true>();

/** @internal Record that the platform keeps the approvals of `gate`. */
export function markPlatformApprovalGate<T extends object>(gate: T): T {
  platformGates.set(gate, true);
  return gate;
}

/** Approvals the platform keeps. They stay known as such when an app wraps the gate that gave them. */
const platformDecisions = createPrivateWeakStore<object, true>();

/** @internal Record that the platform keeps the approval `decision` tells of. */
export function markPlatformApproval<T extends object>(decision: T): T {
  platformDecisions.set(decision, true);
  return decision;
}

/** @internal Whether the platform keeps the approval `decision` tells of. */
export function isPlatformApproval(decision: { approved: boolean }): boolean {
  return platformDecisions.get(decision) === true;
}

/** @internal Whether the platform keeps the approvals of `gate`, or of the gate an object works for. */
export function isPlatformApprovalGate(gate: unknown): boolean {
  if (gate === null || (typeof gate !== "function" && typeof gate !== "object")) return false;
  return platformGates.get(gate) === true;
}

const startRefusals = createPrivateWeakStore<object, true>();

/** @internal Record that `error` kept an approved call from starting. */
export function markApprovedStartRefusal<T extends object>(error: T): T {
  startRefusals.set(error, true);
  return error;
}

/** @internal Whether `error` kept an approved call from starting, so this attempt sent nothing of it. */
export function isApprovedStartRefusal(error: unknown): boolean {
  return typeof error === "object" && error !== null && startRefusals.get(error) === true;
}
