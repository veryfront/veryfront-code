import { assertEquals, assertRejects, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { ToolApprovalGate, ToolApprovalRequest } from "#veryfront/tool/approval.ts";
import { DEFAULT_TOOL_APPROVAL_EXPIRES_IN_SECONDS, role } from "#veryfront/tool/approval.ts";
import {
  bindAccountApprovalRules,
  readAccountApprovalRules,
} from "#veryfront/tool/account-approval-rules.ts";
import { APPROVAL_WAIT_REPORT_MARGIN_MS } from "./approval-wait-budget.ts";
import { holdToolApprovalWaits, type ToolApprovalWaitClock } from "./tool-approval-wait.ts";

const MINUTE = 60_000;
const START = 1_000_000;

function manualClock() {
  let now = START;
  const timers = new Map<number, { at: number; callback: () => void }>();
  let next = 0;
  const clock: ToolApprovalWaitClock = {
    now: () => now,
    setTimeout(callback, ms) {
      const id = ++next;
      timers.set(id, { at: now + ms, callback });
      return id;
    },
    clearTimeout(handle) {
      timers.delete(handle as number);
    },
  };
  return {
    clock,
    timers,
    /** Move to `at`, firing every timer due by then. */
    advanceTo(at: number) {
      now = at;
      for (const [id, timer] of timers) {
        if (timer.at <= now) {
          timers.delete(id);
          timer.callback();
        }
      }
    },
  };
}

function request(expiresInSeconds?: number): ToolApprovalRequest {
  return {
    toolName: "refund",
    toolCallId: "call-1",
    input: { amount: 10 },
    policy: {
      approvers: [role("admin")],
      ...(expiresInSeconds === undefined ? {} : { expiresInSeconds }),
    },
  };
}

/** A gate that waits until it is told to decide, or its signal ends. */
function pendingGate() {
  const seen: Array<AbortSignal | undefined> = [];
  let decide: ((approved: boolean) => void) | undefined;
  const gate: ToolApprovalGate = (_request, signal) => {
    seen.push(signal);
    return new Promise((resolve, reject) => {
      decide = (approved) =>
        resolve(
          approved
            ? { approved: true, outcome: "approved" }
            : { approved: false, outcome: "denied" },
        );
      signal?.addEventListener("abort", () => {
        const reason: Error = signal.reason instanceof Error ? signal.reason : new Error("aborted");
        reject(reason);
      }, { once: true });
    });
  };
  return { gate, seen, decide: (approved: boolean) => decide!(approved) };
}

describe("project tool approval waits", () => {
  it("applies the account rules of the gate it holds", async () => {
    const rules = [{ tools: ["refund"], policy: { quorum: 2 } }];
    const { gate } = pendingGate();
    bindAccountApprovalRules(gate, () => Promise.resolve(rules));
    const held = holdToolApprovalWaits(gate, { holdApprovalWait: () => () => {} });
    assertEquals(held === gate, false);
    assertEquals(await readAccountApprovalRules(held), rules);
  });

  it("pauses the session's budget until the checker decides, by the request's own expiry", async () => {
    for (
      const [expiresInSeconds, expiresInMs] of [
        [120, 120_000],
        [undefined, DEFAULT_TOOL_APPROVAL_EXPIRES_IN_SECONDS * 1000],
      ] as const
    ) {
      const time = manualClock();
      const events: string[] = [];
      const pending = pendingGate();
      const gate = holdToolApprovalWaits(pending.gate, {
        holdApprovalWait(expiresAtMs, scope) {
          events.push(`hold ${expiresAtMs! - START}${scope ? " scoped" : ""}`);
          return () => events.push("release");
        },
        stopsAt: () => START + 20 * MINUTE,
      }, time.clock);
      const decision = gate(request(expiresInSeconds));
      await Promise.resolve();
      assertEquals(events, [`hold ${expiresInMs}`]);
      pending.decide(true);
      assertEquals(await decision, { approved: true, outcome: "approved" });
      assertEquals(events, [`hold ${expiresInMs}`, "release"]);
      // The run-ending timer is cleared once the gate settles.
      assertEquals(time.timers.size, 0);
    }
  });

  it("stops waiting a minute before the session stops, withdraws the request, and says it expired", async () => {
    const time = manualClock();
    const events: string[] = [];
    const pending = pendingGate();
    const stopsAt = START + 3 * MINUTE;
    const gate = holdToolApprovalWaits(pending.gate, {
      holdApprovalWait() {
        events.push("hold");
        return () => events.push("release");
      },
      stopsAt: () => {
        // Read before the wait is held (the budget left to report) and once it is (the pause).
        events.push("stops at");
        return stopsAt;
      },
    }, time.clock);
    const decision = gate(request());
    await Promise.resolve();
    time.advanceTo(stopsAt - APPROVAL_WAIT_REPORT_MARGIN_MS - 1);
    assertEquals(pending.seen[0]!.aborted, false);
    time.advanceTo(stopsAt - APPROVAL_WAIT_REPORT_MARGIN_MS);
    // The gate's signal ended, which withdraws its request.
    assertEquals(pending.seen[0]!.aborted, true);
    assertEquals(await decision, { approved: false, outcome: "expired" });
    assertEquals(events, ["stops at", "hold", "stops at", "release"]);
  });

  it("answers at once when the run is ending, without waiting for the gate to withdraw", async () => {
    const time = manualClock();
    let withdrawn = false;
    // A gate whose withdrawal never finishes.
    const gate = holdToolApprovalWaits(
      (_request, signal) =>
        new Promise(() => {
          signal?.addEventListener("abort", () => {
            withdrawn = true;
          }, { once: true });
        }),
      { stopsAt: () => START + 3 * MINUTE },
      time.clock,
    );
    const decision = gate(request());
    await Promise.resolve();
    time.advanceTo(START + 3 * MINUTE - APPROVAL_WAIT_REPORT_MARGIN_MS);
    assertEquals(await decision, { approved: false, outcome: "expired" });
    assertEquals(withdrawn, true);
  });

  it("asks nobody when less budget is left than the run needs to report, however far a hold moves the stop", async () => {
    const time = manualClock();
    let asked = 0;
    let stop = START + 10_000;
    const gate = holdToolApprovalWaits(() => {
      asked += 1;
      return Promise.resolve({ approved: true, outcome: "approved" });
    }, {
      // Ten seconds of budget left; the hold moves the stop by its whole window.
      holdApprovalWait: () => {
        stop += 2 * MINUTE + 15_000;
        return () => {
          stop = START + 10_000;
        };
      },
      stopsAt: () => stop,
    }, time.clock);
    assertEquals(await gate(request(120)), { approved: false, outcome: "expired" });
    assertEquals(asked, 0);
  });

  it("asks nobody when the session stops too soon to wait", async () => {
    const time = manualClock();
    let asked = 0;
    let released = 0;
    const gate = holdToolApprovalWaits(() => {
      asked += 1;
      return Promise.resolve({ approved: true, outcome: "approved" });
    }, {
      holdApprovalWait: () => () => released++,
      stopsAt: () => START + APPROVAL_WAIT_REPORT_MARGIN_MS,
    }, time.clock);
    assertEquals(await gate(request()), { approved: false, outcome: "expired" });
    assertEquals([asked, released], [0, 1]);
  });

  it("passes a cancellation of the call through as the gate's own failure", async () => {
    const time = manualClock();
    const pending = pendingGate();
    let released = 0;
    const gate = holdToolApprovalWaits(pending.gate, {
      holdApprovalWait: () => () => released++,
      stopsAt: () => START + 20 * MINUTE,
    }, time.clock);
    const cancel = new AbortController();
    const decision = gate(request(), cancel.signal);
    await Promise.resolve();
    cancel.abort(new Error("cancelled"));
    await assertRejects(() => decision, Error, "cancelled");
    assertEquals(released, 1);
    assertEquals(time.timers.size, 0);
  });

  it("leaves the gate as it is without a session to lend", () => {
    const gate: ToolApprovalGate = () => Promise.resolve({ approved: true, outcome: "approved" });
    assertStrictEquals(holdToolApprovalWaits(gate, undefined), gate);
    assertStrictEquals(holdToolApprovalWaits(gate, {}), gate);
  });
});
