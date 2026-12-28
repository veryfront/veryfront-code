/**
 * Refuses an agent whose settings a project worker cannot provide, for callers
 * that start a copy of the agent rather than the agent itself.
 *
 * @module agent/hosted/worker-agent-refusal
 */

import type { Agent } from "../types.ts";

const refusals = new WeakSet<object>();
const startChecks = new WeakMap<object, () => void>();

/** Mark `error` as such a refusal, and return it. */
export function markWorkerAgentRefusal<T extends Error>(error: T): T {
  refusals.add(error);
  return error;
}

/** Whether an agent did not start because a project worker cannot provide its settings. */
export function isWorkerAgentRefusal(error: unknown): error is Error {
  return typeof error === "object" && error !== null && refusals.has(error);
}

/** Set the check that throws a refusal for `agent`. */
export function setAgentStartCheck(agent: Agent, check: () => void): void {
  startChecks.set(agent, check);
}

/** Throw the refusal of an agent that cannot start. Agents without a check can. */
export function checkAgentCanStart(agent: Agent): void {
  startChecks.get(agent)?.();
}
