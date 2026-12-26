/**
 * The run budget of a managed executor session that may wait on a person's approval card.
 *
 * A session's allocation ends at a fixed budget (five minutes by default). A sensitive
 * `asPerson.request`, or a sensitive delegated request sent with `await_approval`, opens the
 * person's approval card and waits for the decision, for up to ten minutes. Time spent waiting
 * on a card does not count toward the budget: while a wait is held the budget pauses, and it
 * resumes when the wait settles or its window ends.
 *
 * Each wait's window ends at the card's `expires_at`, never later than ten minutes after the
 * wait began, plus a short grace for the expiry read. A wait that also covers the API running
 * the approved action (`asPerson.request`) adds the API's execution allowance. The allocation's
 * hard deadline, at most the budget plus one such window and never past the run's own deadline,
 * bounds the total.
 *
 * A wait never runs into the session's own stop: when the session would stop first (a run deadline
 * shorter than the budget plus a wait, or an allowance already spent), the wait ends
 * {@link APPROVAL_WAIT_REPORT_MARGIN_MS} before it, so the tool answers that the approval did not
 * settle in time and the run can say so, rather than being cut off mid-wait.
 *
 * These constants are the wait's own: `delegated-user-approval.ts` waits by them, so the wait
 * and its hold cannot drift apart.
 *
 * @module agent/hosted/approval-wait-budget
 */

/** The longest a card waits for the person's decision: the API's own card lifetime. */
export const APPROVAL_WAIT_MAX_MS = 10 * 60_000;
/** Reads past the card's expiry, so the API can write `expired` on read and clocks may differ. */
export const APPROVAL_WAIT_GRACE_MS = 15_000;
/**
 * Once the person approved an action, the API runs it. The API reports an execution it never
 * recorded as `unknown` after five minutes, so the wait for it ends after this.
 */
export const APPROVAL_EXECUTION_WAIT_MS = 6 * 60_000;
/**
 * The most a session's budget pauses in all, for every wait together: one card, its grace and
 * the execution of the approved action. A session that may wait on approvals asks its allocation
 * for this much beyond its budget, and no more.
 */
export const APPROVAL_WAIT_ALLOWANCE_MS = APPROVAL_WAIT_MAX_MS + APPROVAL_WAIT_GRACE_MS +
  APPROVAL_EXECUTION_WAIT_MS;

/**
 * How long before its session stops a wait gives up, so the run still has time to tell the
 * person the approval did not settle: one more model turn.
 */
export const APPROVAL_WAIT_REPORT_MARGIN_MS = 60_000;

/**
 * When the session running a wait stops for certain, in epoch milliseconds: every wait held now
 * counted as settling now (another wait settling can never bring the stop closer than this), plus,
 * given `ownWaitEndsAt`, the caller's own wait held from now until then.
 */
export type SessionStopsAt = (ownWaitEndsAt?: number) => number;

/**
 * The latest a wait that began at `at` may run. `stopsBefore` is when the session stops for certain
 * without the wait, `stopsAfter` with it held to its window's end (see {@link SessionStopsAt}).
 * Settling a wait shortens its pause, so the time the run has left to report is then the budget it
 * had left when the wait began: a wait begun with less than the margin left ends at once. Otherwise
 * it ends the margin before the session's stop.
 */
export function approvalWaitEndsBy(at: number, stopsBefore: number, stopsAfter: number): number {
  return stopsBefore - at < APPROVAL_WAIT_REPORT_MARGIN_MS
    ? at
    : stopsAfter - APPROVAL_WAIT_REPORT_MARGIN_MS;
}

/** What a held wait waits for, beyond the person's decision. */
export type ApprovalWaitScope = {
  /** The wait goes on while the API runs the approved action (`asPerson.request`). */
  includesExecution?: boolean;
};

/**
 * Pause the session's budget while one approval wait runs. Pass the card's `expires_at` in epoch
 * milliseconds, if the API named one. Call the returned function once when the wait settles.
 */
export type HoldApprovalWait = (
  expiresAtMs: number | undefined,
  scope?: ApprovalWaitScope,
) => () => void;

/**
 * Where one wait's window ends: the card's expiry, at most ten minutes away, plus the grace, and
 * the execution allowance when the wait covers it.
 */
export function approvalWaitWindowEnd(
  now: number,
  expiresAtMs: number | undefined,
  scope?: ApprovalWaitScope,
): number {
  const latest = now + APPROVAL_WAIT_MAX_MS;
  const expiry = typeof expiresAtMs === "number" && Number.isFinite(expiresAtMs)
    ? Math.max(now, Math.min(expiresAtMs, latest))
    : latest;
  return expiry + APPROVAL_WAIT_GRACE_MS +
    (scope?.includesExecution ? APPROVAL_EXECUTION_WAIT_MS : 0);
}

/** A session budget that pauses while approval waits are held. */
export interface ApprovalWaitBudget {
  /** When the budget ends as things stand, in epoch milliseconds; never past the hard deadline. */
  deadlineAt(): number;
  /**
   * When the budget ends for certain, whatever the waits held now do: each counted as settling
   * now, plus, given `ownWaitEndsAt`, one more wait held from now until then. A held wait can only
   * move the budget's end past this, never before it.
   */
  certainDeadlineAt(ownWaitEndsAt?: number): number;
  hold: HoldApprovalWait;
}

type Interval = { start: number; end: number };
type Pause = Interval & { held: boolean };

/** The time an interval list covers, overlaps counted once. */
function coveredMs(intervals: readonly Interval[]): number {
  const sorted = [...intervals].sort((a, b) => a.start - b.start);
  let total = 0;
  let start = 0;
  let end = -Infinity;
  for (const interval of sorted) {
    if (interval.start > end) {
      if (end > start) total += end - start;
      start = interval.start;
      end = interval.end;
    } else if (interval.end > end) {
      end = interval.end;
    }
  }
  if (end > start) total += end - start;
  return total;
}

/**
 * Track a session's budget. `onChange` runs whenever the deadline may have moved, so the owner
 * can re-arm its timer. Each wait pauses the budget from when it was held until it settles or
 * its own window ends; overlapping waits pause it once.
 */
export function createApprovalWaitBudget(input: {
  /** The budget's end with no waits, in epoch milliseconds. */
  budgetDeadlineAt: number;
  /** The allocation's hard deadline; the budget never runs past it. */
  hardDeadlineAt: number;
  now(): number;
  onChange(): void;
}): ApprovalWaitBudget {
  const { budgetDeadlineAt, hardDeadlineAt, now, onChange } = input;
  if (
    !Number.isSafeInteger(budgetDeadlineAt) || !Number.isSafeInteger(hardDeadlineAt) ||
    budgetDeadlineAt > hardDeadlineAt
  ) {
    throw new TypeError("Invalid approval wait budget");
  }
  /**
   * Every wait's pause: a held wait's runs to its window's end, a settled wait's to when it
   * settled, if sooner. Never longer than the allowance, since the hard deadline caps the total.
   */
  const pauses: Pause[] = [];

  const deadlineAt = () => Math.min(hardDeadlineAt, budgetDeadlineAt + coveredMs(pauses));

  const certainDeadlineAt = (ownWaitEndsAt?: number) => {
    const at = now();
    const settledNow = pauses.map((pause) =>
      pause.held
        ? { start: pause.start, end: Math.max(pause.start, Math.min(pause.end, at)) }
        : pause
    );
    const end = budgetDeadlineAt + coveredMs(settledNow);
    // A budget already spent leaves no wait to add.
    if (end <= at) return Math.min(hardDeadlineAt, end);
    const own = ownWaitEndsAt !== undefined && Number.isFinite(ownWaitEndsAt)
      ? Math.max(0, ownWaitEndsAt - at)
      : 0;
    return Math.min(hardDeadlineAt, end + own);
  };

  const hold: HoldApprovalWait = (expiresAtMs, scope) => {
    const at = now();
    // The budget already ended: the session stops on its own, and nothing pauses it now.
    if (at >= deadlineAt()) return () => {};
    const pause: Pause = {
      start: at,
      end: approvalWaitWindowEnd(at, expiresAtMs, scope),
      held: true,
    };
    pauses.push(pause);
    onChange();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      pause.held = false;
      const settledAt = now();
      if (settledAt < pause.end) {
        pause.end = Math.max(pause.start, settledAt);
        onChange();
      }
    };
  };

  return Object.freeze({ deadlineAt, certainDeadlineAt, hold });
}
