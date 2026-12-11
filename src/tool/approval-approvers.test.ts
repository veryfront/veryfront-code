import "#veryfront/schemas/_test-setup.ts";
import { describe, it } from "#veryfront/testing/bdd";
import { assertEquals, assertThrows } from "#veryfront/testing/assert";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { list, role, tool, user } from "./index.ts";
import {
  combineToolApprovalPolicies,
  requireToolApproval,
  snapshotToolApprovalPolicy,
  type ToolApprovalRequest,
} from "./approval.ts";
import { createInputRequestApprovalGate } from "./approval-input-request-gate.ts";

type SentInit = { body?: string; method?: string };

/** A gate whose API answers each call with the next reply, recording what was sent. */
function recordingGate(replies: Array<{ body: unknown; status?: number }>) {
  const sent: Array<{ url: string; body?: Record<string, unknown> }> = [];
  const gate = createInputRequestApprovalGate({
    apiUrl: "http://api.test",
    authToken: "maker-token",
    runId: "run-1",
    pollIntervalMs: 1,
    fetch: (input, init) => {
      const raw = (init as SentInit | undefined)?.body;
      sent.push({ url: String(input), body: raw ? JSON.parse(raw) : undefined });
      const reply = replies.shift()!;
      return Promise.resolve(
        new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 }),
      );
    },
  });
  return { gate, sent };
}

const ASKED_WINDOW = {
  created_at: "2026-01-01T00:00:00.000Z",
  expires_at: "2026-01-01T00:30:00.000Z",
};

describe("approver targets", () => {
  it("build frozen, typed targets", () => {
    const targets = [user("u1"), role("admin"), list("finance")];
    assertEquals(targets, [
      { kind: "user", userId: "u1" },
      { kind: "role", role: "admin" },
      { kind: "list", name: "finance" },
    ]);
    assertEquals(targets.every((target) => Object.isFrozen(target)), true);
  });

  it("refuse an empty user id, an unknown role and a malformed list name", () => {
    assertThrows(() => user(""), Error, "non-empty user ID");
    assertThrows(() => user("  "), Error, "non-empty user ID");
    assertThrows(() => role("superuser" as "admin"), Error, "owner, admin, developer, member");
    assertThrows(() => list("Finance"), Error, "lowercase letters");
    assertThrows(() => list("1team"), Error, "lowercase letters");
    assertThrows(() => list(`a${"b".repeat(63)}`), Error, "lowercase letters");
    assertEquals(list(`a${"b".repeat(62)}`).kind, "list");
  });
});

describe("approval.approvers", () => {
  const policy = (approvers: unknown) =>
    snapshotToolApprovalPolicy({ approvers }, "transfer") as { approvers?: unknown };

  it("keeps the targets in order, each once", () => {
    const snapshot = policy([user("u1"), role("admin"), user("U1"), role("admin"), list("ops")]);
    assertEquals(snapshot.approvers, [
      { kind: "user", userId: "u1" },
      { kind: "role", role: "admin" },
      { kind: "list", name: "ops" },
    ]);
    assertEquals(Object.isFrozen(snapshot.approvers), true);
  });

  it("stays optional", () => {
    assertEquals(snapshotToolApprovalPolicy({ stepUpSeconds: 60 }, "transfer"), {
      stepUpSeconds: 60,
    });
  });

  it("refuses an empty list, more than 20 targets and bare strings", () => {
    assertThrows(() => policy([]), Error, "1 to 20 approvers");
    assertThrows(
      () => policy(Array.from({ length: 21 }, (_, index) => user(`u${index}`))),
      Error,
      "1 to 20 approvers",
    );
    assertThrows(() => policy(["usr_1"]), Error, "approvers[0] must come from");
    assertThrows(() => policy([{ kind: "role", role: "root" }]), Error, "approvers[0]");
    assertThrows(
      () => policy([user("u1"), { kind: "user", userId: "u2", extra: 1 }]),
      Error,
      "approvers[1]",
    );
  });

  it("asks only the approvers both gates name when two gates guard one call", () => {
    const combined = combineToolApprovalPolicies(
      { approvers: [user("u1"), role("admin"), user("u2")] },
      { approvers: [user("U2"), role("admin")] },
    );
    assertEquals(combined.approvers, [role("admin"), user("u2")]);
    assertEquals(
      combineToolApprovalPolicies({}, { approvers: [user("u1")] }).approvers,
      [user("u1")],
    );
    assertEquals(combineToolApprovalPolicies({}, {}).approvers, undefined);
  });

  it("refuses a call two gates name nobody in common for, without asking", async () => {
    const asked: ToolApprovalRequest[] = [];
    const refusal = await requireToolApproval(
      "transfer",
      combineToolApprovalPolicies({ approvers: [user("u1")] }, { approvers: [role("admin")] }),
      {},
      {
        requestToolApproval: (request) => {
          asked.push(request);
          return Promise.resolve({ approved: true, outcome: "approved" });
        },
      },
    );
    assertEquals(asked, []);
    assertEquals(refusal?.outcome, "denied");
    assertEquals(
      refusal?.message,
      "Nobody could be asked to approve the transfer call: No approver is named by every gate that guards this call. It did not run.",
    );
  });

  it("is what a tool declares", () => {
    const transfer = tool({
      id: "transfer",
      description: "Move money",
      approval: { approvers: [user("u1"), role("admin")] },
      inputSchema: defineSchema((v) => v.object({ amount: v.number() }))(),
      execute: () => ({ ok: true }),
    });
    assertEquals(transfer.approval?.approvers, [user("u1"), role("admin")]);
  });
});

describe("createInputRequestApprovalGate with named approvers", () => {
  it("sends the named approvers and no required capability", async () => {
    const { gate, sent } = recordingGate([
      { body: { input_request_id: "ir-1", status: "expired" } },
    ]);
    await gate({
      toolName: "transfer",
      toolCallId: "call-1",
      input: { amount: 9 },
      policy: { approvers: [user("u1"), role("admin")], stepUpSeconds: 300 },
    });
    assertEquals(sent[0]!.body!.responder_rules, {
      exclude_run_starters: true,
      approvers: [{ type: "user", user_id: "u1" }, { type: "role", role: "admin" }],
      step_up_seconds: 300,
    });
  });

  it("waits on an earlier request asked of the same approvers", async () => {
    const stored = {
      input_request_id: "ir-1",
      tool_call_id: "call-1",
      tool_call: { name: "transfer", arguments: {} },
      // As the API stores it: user IDs in lowercase, its default capability beside them.
      responder_rules: {
        exclude_run_starters: true,
        required_capability: "project.approvals.decide",
        excluded_user_ids: ["maker"],
        approvers: [{ type: "user", user_id: "u1" }, { type: "role", role: "admin" }],
        approvers_from: "code",
      },
      ...ASKED_WINDOW,
      status: "submitted",
      response: { values: { decision: "approve" } },
    };
    const ask = (approvers: ReturnType<typeof user>[]) => {
      const { gate } = recordingGate([
        { body: { detail: "conflict" }, status: 409 },
        { body: { data: [stored] } },
      ]);
      return gate({ toolName: "transfer", toolCallId: "call-1", input: {}, policy: { approvers } });
    };
    assertEquals((await ask([user("U1"), role("admin")])).outcome, "approved");
    // A request asked of other approvers never stands in for this one.
    await ask([user("u1")]).then(
      () => {
        throw new Error("expected the other approvers' request not to count");
      },
      (error: Error) => assertEquals(error.message.includes("HTTP 409"), true),
    );
  });

  for (
    const [status, code, detail] of [
      [403, "approval_no_eligible_approvers", "Nobody the tool names may approve this call."],
      [422, "approval_groups_unsupported", "Approver lists are not supported yet."],
    ] as const
  ) {
    it(`denies the call with the API's reason on ${code}`, async () => {
      const { gate, sent } = recordingGate([{ body: { status, code, detail }, status }]);
      const decision = await gate({
        toolName: "transfer",
        toolCallId: "call-1",
        input: {},
        policy: { approvers: [list("finance")] },
      });
      assertEquals(decision, { approved: false, outcome: "denied", reason: detail });
      // Refused outright: never retried, never recovered.
      assertEquals(sent.length, 1);
      const refusal = await requireToolApproval("transfer", { approvers: [list("finance")] }, {}, {
        requestToolApproval: () => Promise.resolve(decision),
      });
      assertEquals(
        refusal?.message,
        `Nobody could be asked to approve the transfer call: ${detail} It did not run.`,
      );
    });
  }
});
