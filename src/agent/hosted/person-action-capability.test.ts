import { assertEquals, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { lendApprovalWaitHold } from "./person-action-capability.ts";
import type { HostedPersonAction, HostedPersonActionOptions } from "./project-person-action.ts";
import type { HoldApprovalWait } from "./approval-wait-budget.ts";

describe("person action capability", () => {
  it("lends each call the session's approval-wait hold and when the session stops", async () => {
    const seen: Array<HostedPersonActionOptions | undefined> = [];
    const act: HostedPersonAction = (_input, _signal, options) => {
      seen.push(options);
      return Promise.resolve({ ok: true, status: 200, body: null });
    };
    const hold: HoldApprovalWait = () => () => {};
    const stopsAt = () => 1_000;
    const lent = lendApprovalWaitHold(act, { holdApprovalWait: hold, stopsAt })!;
    await lent(
      {
        toolName: "t",
        toolCallId: "c",
        action: { capability: "projects.search", method: "GET", path: "/projects" },
      },
      new AbortController().signal,
    );
    assertEquals(seen.length, 1);
    assertStrictEquals(seen[0]?.holdApprovalWait, hold);
    assertStrictEquals(seen[0]?.sessionStopsAt, stopsAt);
  });

  it("leaves the capability as it is without a session, and lends nothing without a capability", () => {
    const act: HostedPersonAction = () => Promise.resolve({ ok: true, status: 200, body: null });
    assertStrictEquals(lendApprovalWaitHold(act, undefined), act);
    assertStrictEquals(lendApprovalWaitHold(act, {}), act);
    assertEquals(
      lendApprovalWaitHold(undefined, { holdApprovalWait: () => () => {} }),
      undefined,
    );
  });
});
