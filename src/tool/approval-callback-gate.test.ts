import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { FakeTime } from "#std/testing/time";
import { VeryfrontError } from "#veryfront/errors";
import { list, requireToolApproval, role, type ToolApprovalRequest, user } from "./approval.ts";
import {
  assertFourEyes,
  type CallbackApprovalAnswer,
  type CallbackApprovalTicket,
  createCallbackApprovalGate,
} from "./index.ts";

const ALICE = "6f1c1d0e-6d3e-4a43-9b7e-6f5d0d1c2b3a";
const BOB = "0b7a8a2e-3c1f-4f5e-8d2a-1e9c7b6a5d4c";
const CAROL = "9c2d4e6f-8a1b-4c3d-9e5f-7a6b5c4d3e2f";

function call(policy: ToolApprovalRequest["policy"]): ToolApprovalRequest {
  return { toolName: "transfer_funds", toolCallId: "call-1", input: { amount: 10 }, policy };
}

/** A store that records tickets and answers each one with `answer`. */
function store(answer: (ticket: CallbackApprovalTicket) => Promise<CallbackApprovalAnswer>) {
  const tickets: CallbackApprovalTicket[] = [];
  const closed: string[] = [];
  return {
    tickets,
    closed,
    open: (ticket: CallbackApprovalTicket) => {
      tickets.push(ticket);
      return `apr-${tickets.length}`;
    },
    wait: (id: string) => answer(tickets[Number(id.slice(4)) - 1]!),
    close: (id: string, outcome: string) => {
      closed.push(`${id}:${outcome}`);
    },
  };
}

describe("assertFourEyes", () => {
  it("lets a different person approve", () => {
    assertFourEyes({ requester: "alice", responder: "bob" });
    assertFourEyes({ requester: "alice", responder: "bob", makers: ["carol"] });
  });

  it("refuses the requester, case-insensitively", () => {
    const error = assertThrows(
      () => assertFourEyes({ requester: "Alice@Example.com", responder: " alice@example.COM " }),
      VeryfrontError,
      "started the run",
    );
    assertEquals((error as VeryfrontError).slug, "permission-denied");
  });

  it("refuses any maker, case-insensitively", () => {
    assertThrows(
      () => assertFourEyes({ requester: "alice", responder: "CAROL", makers: ["bob", "carol"] }),
      VeryfrontError,
      "maker",
    );
  });

  it("refuses when the requester or responder is missing", () => {
    assertThrows(() => assertFourEyes({ requester: undefined, responder: "bob" }), VeryfrontError);
    assertThrows(() => assertFourEyes({ requester: "  ", responder: "bob" }), VeryfrontError);
    assertThrows(() => assertFourEyes({ requester: "alice", responder: "" }), VeryfrontError);
  });
});

describe("createCallbackApprovalGate", () => {
  it("approves when a named approver other than the requester approves", async () => {
    const backing = store(() => Promise.resolve({ approved: true, responder: BOB.toUpperCase() }));
    const gate = createCallbackApprovalGate({ requester: ALICE, ...backing });

    const decision = await gate(call({ approvers: [user(ALICE), user(BOB)] }));

    assertEquals(decision.approved, true);
    assertEquals(decision.outcome, "approved");
    assertEquals(decision.checker, { type: "user", id: BOB });
    // The requester is never asked.
    assertEquals(backing.tickets[0]!.approvers, [BOB]);
  });

  it("refuses an answer from the requester even if the store returns one", async () => {
    const backing = store(() => Promise.resolve({ approved: true, responder: ALICE }));
    const gate = createCallbackApprovalGate({ requester: ALICE, ...backing });

    const decision = await gate(call({ approvers: [user(ALICE), user(BOB)] }));

    assertEquals(decision.approved, false);
    assertEquals(decision.outcome, "denied");
  });

  it("refuses an answer from a maker", async () => {
    const backing = store(() => Promise.resolve({ approved: true, responder: CAROL }));
    const gate = createCallbackApprovalGate({
      requester: ALICE,
      makers: [CAROL],
      resolveApprovers: () => [BOB, CAROL],
      ...backing,
    });

    const decision = await gate(call({ approvers: [role("admin")] }));

    assertEquals(decision.approved, false);
    assertEquals(backing.tickets[0]!.approvers, [BOB]);
  });

  it("refuses an answer from someone the tool does not name", async () => {
    const backing = store(() => Promise.resolve({ approved: true, responder: CAROL }));
    const gate = createCallbackApprovalGate({ requester: ALICE, ...backing });

    const decision = await gate(call({ approvers: [user(BOB)] }));

    assertEquals(decision.approved, false);
    assertEquals(decision.reason, "the answer did not come from an approver the tool names.");
  });

  it("refuses without asking when the policy names nobody", async () => {
    const backing = store(() => Promise.resolve({ approved: true, responder: BOB }));
    const gate = createCallbackApprovalGate({ requester: ALICE, ...backing });

    for (const policy of [{}, { approvers: [] }]) {
      const decision = await gate(call(policy));
      assertEquals(decision.approved, false);
      assertEquals(decision.reason, "the tool names no approvers.");
    }
    assertEquals(backing.tickets.length, 0);
  });

  it("refuses without asking when only the requester and makers are named", async () => {
    const backing = store(() => Promise.resolve({ approved: true, responder: BOB }));
    const gate = createCallbackApprovalGate({ requester: ALICE, makers: [BOB], ...backing });

    const decision = await gate(call({ approvers: [user(ALICE), user(BOB)] }));

    assertEquals(decision.reason, "nobody the tool names may approve it.");
    assertEquals(backing.tickets.length, 0);
  });

  it("refuses role and list approvers it cannot resolve", async () => {
    const backing = store(() => Promise.resolve({ approved: true, responder: BOB }));
    const gate = createCallbackApprovalGate({ requester: ALICE, ...backing });

    const decision = await gate(call({ approvers: [role("admin"), list("treasury")] }));

    assertEquals(decision.reason, "nobody the tool names may approve it.");
  });

  it("refuses a quorum it cannot count", async () => {
    const backing = store(() => Promise.resolve({ approved: true, responder: BOB }));
    const gate = createCallbackApprovalGate({ requester: ALICE, ...backing });

    const decision = await gate(call({ approvers: [user(BOB), user(CAROL)], quorum: 2 }));

    assertEquals(decision.approved, false);
    assertEquals(backing.tickets.length, 0);
  });

  it("refuses when the run names no requester", async () => {
    const backing = store(() => Promise.resolve({ approved: true, responder: BOB }));
    const gate = createCallbackApprovalGate({ requester: " ", ...backing });

    const decision = await gate(call({ approvers: [user(BOB)] }));

    assertEquals(decision.approved, false);
    assertEquals(backing.tickets.length, 0);
  });

  it("passes a denial and its comment through", async () => {
    const backing = store(() =>
      Promise.resolve({ approved: false, responder: BOB, comment: "too much" })
    );
    const gate = createCallbackApprovalGate({ requester: ALICE, ...backing });

    const decision = await gate(call({ approvers: [user(BOB)] }));

    assertEquals(decision, {
      approved: false,
      outcome: "denied",
      approvalId: "apr-1",
      checker: { type: "user", id: BOB },
      comment: "too much",
    });
  });

  it("fails closed when the store throws on open or wait", async () => {
    const failingOpen = createCallbackApprovalGate({
      requester: ALICE,
      open: () => Promise.reject(new Error("store down")),
      wait: () => Promise.resolve({ approved: true, responder: BOB }),
    });
    assertEquals((await failingOpen(call({ approvers: [user(BOB)] }))).approved, false);

    const backing = store(() => Promise.reject(new Error("store down")));
    const failingWait = createCallbackApprovalGate({ requester: ALICE, ...backing });
    const decision = await failingWait(call({ approvers: [user(BOB)] }));
    assertEquals(decision.approved, false);
    assertEquals(decision.reason, "the approval channel failed.");
    assertEquals(backing.closed, ["apr-1:withdrawn"]);
  });

  it("fails closed when the store answers garbage", async () => {
    const backing = store(() => Promise.resolve("yes" as unknown as CallbackApprovalAnswer));
    const gate = createCallbackApprovalGate({ requester: ALICE, ...backing });

    assertEquals((await gate(call({ approvers: [user(BOB)] }))).approved, false);
  });

  it("expires when nobody answers in time, and closes the request", async () => {
    using time = new FakeTime();
    const backing = store(() => new Promise<never>(() => {}));
    const gate = createCallbackApprovalGate({ requester: ALICE, ...backing });

    const pending = gate(call({ approvers: [user(BOB)], expiresInSeconds: 60 }));
    await time.tickAsync(60_000);
    const decision = await pending;

    assertEquals(decision.approved, false);
    assertEquals(decision.outcome, "expired");
    assertEquals(backing.closed, ["apr-1:expired"]);
  });

  it("is withdrawn when the run is cancelled", async () => {
    const backing = store(() => new Promise<never>(() => {}));
    const gate = createCallbackApprovalGate({ requester: ALICE, ...backing });
    const controller = new AbortController();

    const pending = gate(call({ approvers: [user(BOB)] }), controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    const decision = await pending;

    assertEquals(decision.outcome, "withdrawn");
    assertEquals(backing.closed, ["apr-1:withdrawn"]);
  });

  it("closes a request the store records after the call was withdrawn", async () => {
    const closed: string[] = [];
    let record: (id: string) => void = () => {};
    const gate = createCallbackApprovalGate({
      requester: ALICE,
      open: () => new Promise<string>((resolve) => (record = resolve)),
      wait: () => new Promise<never>(() => {}),
      close: (id, outcome) => {
        closed.push(`${id}:${outcome}`);
      },
    });
    const controller = new AbortController();

    const pending = gate(call({ approvers: [user(BOB)] }), controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    assertEquals((await pending).outcome, "withdrawn");
    record("apr-late");
    await new Promise((resolve) => setTimeout(resolve, 0));

    assertEquals(closed, ["apr-late:withdrawn"]);
  });

  it("expires when resolving approvers never settles", async () => {
    using time = new FakeTime();
    const backing = store(() => Promise.resolve({ approved: true, responder: BOB }));
    const gate = createCallbackApprovalGate({
      requester: ALICE,
      resolveApprovers: () => new Promise<never>(() => {}),
      ...backing,
    });

    const pending = gate(call({ approvers: [role("admin")], expiresInSeconds: 30 }));
    await time.tickAsync(30_000);

    assertEquals((await pending).outcome, "expired");
    assertEquals(backing.tickets.length, 0);
  });

  it("returns without waiting for a store that never closes", async () => {
    const gate = createCallbackApprovalGate({
      requester: ALICE,
      open: () => "apr-1",
      wait: () => new Promise<never>(() => {}),
      close: () => new Promise<never>(() => {}),
    });
    const controller = new AbortController();

    const pending = gate(call({ approvers: [user(BOB)] }), controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();

    assertEquals((await pending).outcome, "withdrawn");
  });

  it("treats an id that spells an outcome as an id", async () => {
    const gate = createCallbackApprovalGate({
      requester: ALICE,
      open: () => "expired",
      wait: () => Promise.resolve({ approved: true, responder: BOB }),
    });

    const decision = await gate(call({ approvers: [user(BOB)] }));

    assertEquals(decision.approved, true);
    assertEquals(decision.approvalId, "expired");
  });

  it("requires a recent sign-in when the policy sets stepUpSeconds", async () => {
    const stale = store(() =>
      Promise.resolve({
        approved: true,
        responder: BOB,
        signedInAt: new Date(Date.now() - 600_000),
      })
    );
    const fresh = store(() =>
      Promise.resolve({ approved: true, responder: BOB, signedInAt: new Date() })
    );
    const future = store(() =>
      Promise.resolve({
        approved: true,
        responder: BOB,
        signedInAt: new Date(Date.now() + 600_000),
      })
    );
    const policy = { approvers: [user(BOB)], stepUpSeconds: 300 };
    const futureDecision = await createCallbackApprovalGate({ requester: ALICE, ...future })(
      call(policy),
    );
    assertEquals(futureDecision.approved, false);

    const staleDecision = await createCallbackApprovalGate({ requester: ALICE, ...stale })(
      call(policy),
    );
    const freshDecision = await createCallbackApprovalGate({ requester: ALICE, ...fresh })(
      call(policy),
    );

    assertEquals(staleDecision.approved, false);
    assertEquals(freshDecision.approved, true);
  });

  it("announces the call on its stream when it opens and when it settles", async () => {
    const events: { data?: unknown }[] = [];
    const backing = store(() => Promise.resolve({ approved: true, responder: BOB }));
    const gate = createCallbackApprovalGate({
      requester: ALICE,
      run: { runId: "run-1" },
      ...backing,
    });

    await gate({
      ...call({ approvers: [user(BOB)], summary: "Send {amount}" }),
      publishDataEvent: (event) => {
        events.push(event);
      },
    });

    const statuses = events.map((event) => {
      const inputRequest = (event.data as { inputRequest: Record<string, unknown> }).inputRequest;
      return [
        inputRequest.status,
        inputRequest.title,
        inputRequest.toolCallId,
        inputRequest.metadata,
      ];
    });
    assertEquals(statuses, [
      ["open", "Send 10", "call-1", null],
      ["submitted", "Send 10", "call-1", { decision: "approved" }],
    ]);
  });

  it("announces nothing without a run", async () => {
    const events: unknown[] = [];
    const backing = store(() => Promise.resolve({ approved: true, responder: BOB }));
    const gate = createCallbackApprovalGate({ requester: ALICE, ...backing });

    await gate({
      ...call({ approvers: [user(BOB)] }),
      publishDataEvent: (event) => {
        events.push(event);
      },
    });

    assertEquals(events, []);
  });

  it("drives requireToolApproval: approved runs, a self-approval is refused", async () => {
    const approvedBy = (responder: string) =>
      createCallbackApprovalGate({
        requester: ALICE,
        ...store(() => Promise.resolve({ approved: true, responder })),
      });
    const policy = { approvers: [user(ALICE), user(BOB)] };

    const runs = await requireToolApproval("transfer_funds", policy, { amount: 10 }, {
      requestToolApproval: approvedBy(BOB),
    });
    const refused = await requireToolApproval("transfer_funds", policy, { amount: 10 }, {
      requestToolApproval: approvedBy(ALICE),
    });

    assertEquals(runs, undefined);
    assert(refused !== undefined);
    assertEquals(refused.status, "not_approved");
  });
});
