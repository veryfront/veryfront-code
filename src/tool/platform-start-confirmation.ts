/**
 * Lets the platform that keeps a run's approvals confirm the start of its approved calls.
 *
 * @module tool/platform-start-confirmation
 */

import {
  getHostEnvBoolean,
  isAgentIsolationEnabled,
} from "#veryfront/security/sandbox/worker-pool.ts";
import { agentLogger } from "#veryfront/utils/logger/index.ts";
import type { ConfirmApprovedToolStart } from "./approval-start-gate.ts";
import { type ApprovedCallStartOptions, createApprovedCallStart } from "./approved-call-start.ts";

/** Shorter than the limit for the whole start, so that a request without an answer is sent again. */
const START_REQUEST_TIMEOUT_MS = 8_000;

/**
 * @internal Whether approved calls run only once the platform confirmed their start. Host-owned: a project cannot
 * switch it. Tools in the project worker always need it.
 */
export function confirmsApprovedStarts(): boolean {
  if (isAgentIsolationEnabled()) return true;
  return getHostEnvBoolean("CONFIRM_APPROVED_TOOL_STARTS");
}

/** @internal Lets an approved call start only on the platform's yes. A platform that cannot say so refuses it. */
export function confirmStartWithPlatform(
  options: ApprovedCallStartOptions,
): ConfirmApprovedToolStart {
  const ask = createApprovedCallStart({
    ...options,
    requestTimeoutMs: START_REQUEST_TIMEOUT_MS,
  });
  return async ({ approvalIds, attemptId, toolName }, signal) => {
    const answer = await ask({ approvalIds, attemptId }, signal);
    if (answer === "unsupported") {
      agentLogger.warn("The platform cannot confirm the start of approved tool calls", {
        toolName,
      });
    }
    return answer === "confirmed" ? "confirmed" : "refused";
  };
}
