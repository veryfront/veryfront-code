import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  APPROVAL_EXECUTION_WAIT_MS,
  APPROVAL_WAIT_ALLOWANCE_MS,
  APPROVAL_WAIT_GRACE_MS,
  APPROVAL_WAIT_MAX_MS,
  APPROVAL_WAIT_REPORT_MARGIN_MS,
  approvalWaitEndsBy,
  approvalWaitWindowEnd,
  createApprovalWaitBudget,
} from "./approval-wait-budget.ts";

const MINUTE = 60_000;
const BUDGET = 5 * MINUTE;

function budget(hardDeadlineAt = BUDGET + APPROVAL_WAIT_ALLOWANCE_MS) {
  let now = 0;
  let changes = 0;
  const value = createApprovalWaitBudget({
    budgetDeadlineAt: BUDGET,
    hardDeadlineAt,
    now: () => now,
    onChange: () => changes++,
  });
  return {
    value,
    advance(ms: number) {
      now += ms;
    },
    get changes() {
      return changes;
    },
  };
}

describe("approval wait budget", () => {
  it("ends a wait's window at the card's expiry, at most ten minutes away, plus the grace", () => {
    assertEquals(approvalWaitWindowEnd(1_000, 61_000), 61_000 + APPROVAL_WAIT_GRACE_MS);
    assertEquals(
      approvalWaitWindowEnd(1_000, 1_000 + 30 * MINUTE),
      1_000 + APPROVAL_WAIT_MAX_MS + APPROVAL_WAIT_GRACE_MS,
    );
    assertEquals(
      approvalWaitWindowEnd(1_000, undefined),
      1_000 + APPROVAL_WAIT_MAX_MS + APPROVAL_WAIT_GRACE_MS,
    );
    // An expiry already past still gets the grace, never a window in the past.
    assertEquals(approvalWaitWindowEnd(1_000, 0), 1_000 + APPROVAL_WAIT_GRACE_MS);
    assertEquals(approvalWaitWindowEnd(1_000, Number.NaN), approvalWaitWindowEnd(1_000, undefined));
  });

  it("keeps the budget's own end while nothing is held", () => {
    const b = budget();
    assertEquals(b.value.deadlineAt(), BUDGET);
  });

  it("does not count the time a wait was held", () => {
    const b = budget();
    b.advance(10_000);
    const release = b.value.hold(10_000 + APPROVAL_WAIT_MAX_MS);
    // While held, the end allows the whole window.
    assertEquals(b.value.deadlineAt(), BUDGET + APPROVAL_WAIT_MAX_MS + APPROVAL_WAIT_GRACE_MS);
    b.advance(6 * MINUTE);
    release();
    // Settled after six minutes: exactly those six minutes are given back.
    assertEquals(b.value.deadlineAt(), BUDGET + 6 * MINUTE);
    release();
    assertEquals(b.value.deadlineAt(), BUDGET + 6 * MINUTE);
    assertEquals(b.changes, 2);
  });

  it("resumes counting once a wait outlives its window", () => {
    const b = budget();
    const release = b.value.hold(2 * MINUTE);
    b.advance(9 * MINUTE);
    release();
    assertEquals(b.value.deadlineAt(), BUDGET + 2 * MINUTE + APPROVAL_WAIT_GRACE_MS);
  });

  it("pauses once for overlapping waits, until the last settles", () => {
    const b = budget();
    const first = b.value.hold(10 * MINUTE);
    b.advance(MINUTE);
    const second = b.value.hold(MINUTE + 3 * MINUTE);
    b.advance(MINUTE);
    first();
    b.advance(MINUTE);
    second();
    assertEquals(b.value.deadlineAt(), BUDGET + 3 * MINUTE);
  });

  it("lets a settled card end its own pause, whatever other cards still wait", () => {
    // Two cards open together; the longer one settles first.
    const b = budget();
    const long = b.value.hold(10 * MINUTE);
    const short = b.value.hold(MINUTE);
    b.advance(30_000);
    long();
    b.advance(3 * MINUTE + 30_000);
    short();
    // Only the short card's window (one minute and the grace) is given back.
    assertEquals(b.value.deadlineAt(), BUDGET + MINUTE + APPROVAL_WAIT_GRACE_MS);
  });

  it("covers the execution of an action the person approved late", () => {
    assertEquals(
      approvalWaitWindowEnd(0, 10 * MINUTE, { includesExecution: true }),
      10 * MINUTE + APPROVAL_WAIT_GRACE_MS + APPROVAL_EXECUTION_WAIT_MS,
    );
    // Five-minute budget; the card opens at 4:30, the person approves 9:50 later, and the
    // action takes a minute to run: the wait settles 655 s after the card opened.
    const b = budget();
    b.advance(4 * MINUTE + 30_000);
    const release = b.value.hold(4 * MINUTE + 30_000 + 10 * MINUTE, { includesExecution: true });
    b.advance(655_000);
    assertEquals(b.value.deadlineAt() > 4 * MINUTE + 30_000 + 655_000, true);
    release();
    // The thirty seconds of budget left remain for the run to finish.
    assertEquals(b.value.deadlineAt(), BUDGET + 655_000);
  });

  it("starts a fresh window for a wait opened after the held ones lapsed", () => {
    const b = budget(BUDGET + 60 * MINUTE);
    const stale = b.value.hold(MINUTE);
    b.advance(4 * MINUTE);
    const fresh = b.value.hold(4 * MINUTE + 10 * MINUTE);
    b.advance(2 * MINUTE);
    fresh();
    stale();
    // The stale wait's window, then the fresh wait's two minutes; never the gap between them.
    assertEquals(b.value.deadlineAt(), BUDGET + MINUTE + APPROVAL_WAIT_GRACE_MS + 2 * MINUTE);
  });

  it("never runs past the hard deadline, however many waits", () => {
    const b = budget();
    for (let wait = 0; wait < 3; wait++) {
      const release = b.value.hold(undefined, { includesExecution: true });
      b.advance(9 * MINUTE);
      release();
    }
    assertEquals(b.value.deadlineAt(), BUDGET + APPROVAL_WAIT_ALLOWANCE_MS);
  });

  it("pauses nothing once the budget ended", () => {
    const b = budget();
    b.advance(BUDGET);
    const release = b.value.hold(BUDGET + MINUTE);
    assertEquals(b.value.deadlineAt(), BUDGET);
    release();
    assertEquals(b.changes, 0);
  });

  it("refuses a budget past its hard deadline", () => {
    assertThrows(() =>
      createApprovalWaitBudget({
        budgetDeadlineAt: 2,
        hardDeadlineAt: 1,
        now: () => 0,
        onChange: () => {},
      }), TypeError);
  });
});

describe("approval wait end before the run stops", () => {
  it("ends the margin before the stop, or at once with less budget left than the margin", () => {
    const margin = APPROVAL_WAIT_REPORT_MARGIN_MS;
    // Two minutes of budget left; the hold moves the stop ten minutes on.
    assertEquals(approvalWaitEndsBy(0, 2 * MINUTE, 12 * MINUTE), 12 * MINUTE - margin);
    // Exactly the margin left still waits.
    assertEquals(approvalWaitEndsBy(0, margin, 10 * MINUTE), 10 * MINUTE - margin);
    // Ten seconds left: releasing the hold would leave only those ten seconds to report.
    assertEquals(approvalWaitEndsBy(0, 10_000, 10 * MINUTE), 0);
  });
});

describe("approval wait budget, certain end", () => {
  it("never lets a sibling wait's prospective pause move a wait's deadline past the real stop", () => {
    let now = 0;
    const value = createApprovalWaitBudget({
      budgetDeadlineAt: BUDGET,
      hardDeadlineAt: BUDGET + APPROVAL_WAIT_ALLOWANCE_MS,
      now: () => now,
      onChange: () => {},
    });
    // A person's card with its execution allowance, then a project tool's approval, both at 0.
    const person = value.hold(10 * MINUTE, { includesExecution: true });
    const ownEnd = approvalWaitWindowEnd(0, 30 * MINUTE);
    const certain = value.certainDeadlineAt(ownEnd);
    value.hold(30 * MINUTE);
    // The tool's wait counts only itself: the budget and its own window.
    assertEquals(certain, BUDGET + ownEnd);
    // The person's wait settles at 2:00: the real stop never comes before that certain end.
    now = 2 * MINUTE;
    person();
    assertEquals(value.deadlineAt() >= certain, true);
  });

  it("adds nothing once the budget is spent", () => {
    let now = 0;
    const value = createApprovalWaitBudget({
      budgetDeadlineAt: BUDGET,
      hardDeadlineAt: BUDGET + APPROVAL_WAIT_ALLOWANCE_MS,
      now: () => now,
      onChange: () => {},
    });
    now = BUDGET;
    assertEquals(value.certainDeadlineAt(BUDGET + 10 * MINUTE), BUDGET);
  });
});
