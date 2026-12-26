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
 * wait began, plus a short grace for the expiry read. The allocation's hard deadline, at most the
 * budget plus one such window and never past the run's own deadline, bounds the total.
 *
 * @module agent/hosted/approval-wait-budget
 */

/** The longest a card waits for the person's decision: the API's own card lifetime. */
export const APPROVAL_WAIT_MAX_MS = 10 * 60_000;
/** Reads past the card's expiry, so the API can write `expired` on read and clocks may differ. */
export const APPROVAL_WAIT_GRACE_MS = 15_000;
/**
 * The most a session's budget pauses in all, for every wait together. A session that may wait
 * on approvals asks its allocation for this much beyond its budget, and no more.
 */
export const APPROVAL_WAIT_ALLOWANCE_MS = APPROVAL_WAIT_MAX_MS + APPROVAL_WAIT_GRACE_MS;

/**
 * Pause the session's budget while one approval wait runs. Pass the card's `expires_at` in epoch
 * milliseconds, if the API named one. Call the returned function once when the wait settles.
 */
export type HoldApprovalWait = (expiresAtMs: number | undefined) => () => void;

/** Where one wait's window ends: the card's expiry, at most ten minutes away, plus the grace. */
export function approvalWaitWindowEnd(now: number, expiresAtMs: number | undefined): number {
  const latest = now + APPROVAL_WAIT_MAX_MS;
  const expiry = typeof expiresAtMs === "number" && Number.isFinite(expiresAtMs)
    ? Math.max(now, Math.min(expiresAtMs, latest))
    : latest;
  return expiry + APPROVAL_WAIT_GRACE_MS;
}

/** A session budget that pauses while approval waits are held. */
export interface ApprovalWaitBudget {
  /** When the budget ends as things stand, in epoch milliseconds; never past the hard deadline. */
  deadlineAt(): number;
  hold: HoldApprovalWait;
}

/**
 * Track a session's budget. `onChange` runs whenever the deadline may have moved, so the owner
 * can re-arm its timer. Overlapping waits pause the budget once, until the last one settles or
 * the latest window ends.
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
  /** Paused time of settled waits. */
  let credit = 0;
  let held = 0;
  let since = 0;
  let until = 0;

  const deadlineAt = () => {
    const paused = credit + (held > 0 ? until - since : 0);
    return Math.min(hardDeadlineAt, budgetDeadlineAt + paused);
  };

  const hold: HoldApprovalWait = (expiresAtMs) => {
    const at = now();
    // The budget already ended: the session stops on its own, and nothing pauses it now.
    if (at >= deadlineAt()) return () => {};
    const end = approvalWaitWindowEnd(at, expiresAtMs);
    if (held > 0 && at > until) {
      // The waits still held ran past their windows: their pause ended, and counting resumed.
      credit += until - since;
      since = at;
      until = end;
    } else if (held === 0) {
      since = at;
      until = end;
    } else {
      until = Math.max(until, end);
    }
    held++;
    onChange();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      held--;
      if (held === 0) {
        credit += Math.max(0, Math.min(now(), until) - since);
        onChange();
      }
    };
  };

  return Object.freeze({ deadlineAt, hold });
}
