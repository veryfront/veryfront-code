/**
 * A project tool's own `approval` gate, as one managed executor session runs it.
 *
 * A gated call waits for a checker's decision before it runs. Like a wait on the person's approval
 * card, that wait does not count toward the session's run budget: the budget pauses while the
 * gate waits, up to the request's expiry (at most ten minutes) plus a read grace, within the
 * allocation's hard deadline. A gate the session cannot outlast stops waiting a minute before
 * the session stops (`APPROVAL_WAIT_REPORT_MARGIN_MS`): the request is withdrawn, so
 * nobody can approve a call that no longer runs, and the call answers that nobody approved it in
 * time, so the run can say so rather than being cut off mid-wait.
 *
 * @module agent/hosted/tool-approval-wait
 */

import {
  DEFAULT_TOOL_APPROVAL_EXPIRES_IN_SECONDS,
  type ToolApprovalGate,
} from "#veryfront/tool/approval.ts";
import { inheritAccountApprovalRules } from "#veryfront/tool/account-approval-rules.ts";
import { joinPrivateAbortSignals } from "#veryfront/security/private-abort.ts";
import {
  approvalWaitEndsBy,
  approvalWaitWindowEnd,
  type HoldApprovalWait,
  type SessionStopsAt,
} from "./approval-wait-budget.ts";

const RUN_ENDING: unique symbol = Symbol("run ending");

/** What a session lends a gate: a hold on its budget, and when it stops. */
export type ToolApprovalWaitSession = {
  holdApprovalWait?: HoldApprovalWait;
  stopsAt?: SessionStopsAt;
};

/** Timers of the wrapper; tests replace them. */
export type ToolApprovalWaitClock = {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

const DEFAULT_CLOCK: ToolApprovalWaitClock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as number),
};

/**
 * The gate with the session's budget paused while each call waits, and each wait ended before
 * the session stops. It applies the same account rules as `gate`. Without a session to lend, the
 * gate as it is.
 */
export function holdToolApprovalWaits(
  gate: ToolApprovalGate,
  session: ToolApprovalWaitSession | undefined,
  clock: ToolApprovalWaitClock = DEFAULT_CLOCK,
): ToolApprovalGate {
  const hold = session?.holdApprovalWait;
  const stopsAt = session?.stopsAt;
  if (!hold && !stopsAt) return gate;
  const held: ToolApprovalGate = async (request, signal) => {
    signal?.throwIfAborted();
    const at = clock.now();
    // The request expires this long after it opens; the gate reads its own expiry the same way.
    const expiresInSeconds = request.policy.expiresInSeconds ??
      DEFAULT_TOOL_APPROVAL_EXPIRES_IN_SECONDS;
    const stopsBefore = stopsAt?.();
    const expiresAtMs = at + expiresInSeconds * 1000;
    const release = hold?.(expiresAtMs);
    try {
      // Read again once the hold moved the session's stop: the wait never runs into it, and the
      // run keeps time to report once it settles.
      const endsBy = stopsAt && stopsBefore !== undefined
        ? approvalWaitEndsBy(at, stopsBefore, stopsAt(approvalWaitWindowEnd(at, expiresAtMs)))
        : Infinity;
      if (!Number.isFinite(endsBy)) return await gate(request, signal);
      // Too close to the session's stop to wait at all: nobody is asked.
      if (endsBy <= at) return { approved: false, outcome: "expired" };
      const runEnding = new AbortController();
      const timer = clock.setTimeout(
        () => runEnding.abort(new DOMException("The run is about to stop", "TimeoutError")),
        endsBy - at,
      );
      const ended = new Promise<typeof RUN_ENDING>((resolve) =>
        runEnding.signal.addEventListener("abort", () => resolve(RUN_ENDING), { once: true })
      );
      let asked: ReturnType<ToolApprovalGate> | undefined;
      try {
        asked = gate(
          request,
          signal ? joinPrivateAbortSignals(signal, runEnding.signal) : runEnding.signal,
        );
        const settled = await Promise.race([asked, ended]);
        if (settled !== RUN_ENDING) return settled;
        // The gate withdraws its request in the background; the run's report does not wait on it.
        asked.catch(() => {});
        return { approved: false, outcome: "expired" };
      } catch (error) {
        // The gate withdrew the request when its signal ended; the call did not run.
        if (runEnding.signal.aborted && !signal?.aborted) {
          return { approved: false, outcome: "expired" };
        }
        throw error;
      } finally {
        clock.clearTimeout(timer);
      }
    } finally {
      release?.();
    }
  };
  return inheritAccountApprovalRules(held, gate);
}
