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

const U1 = "3f2c8a4e-1b7d-4c0e-9a6f-2d5e8b1c7a90";
const U2 = "8d1e6b2a-5c3f-4a7d-b0e9-6f4c2a1d8e53";

const ASKED_WINDOW = {
  created_at: "2026-01-01T00:00:00.000Z",
  expires_at: "2026-01-01T00:30:00.000Z",
};

describe("approver targets", () => {
  it("build frozen, typed targets", () => {
    const targets = [user(` ${U1} `), role("admin"), list("finance")];
    assertEquals(targets, [
      { kind: "user", userId: U1 },
      { kind: "role", role: "admin" },
      { kind: "list", name: "finance" },
    ]);
    assertEquals(targets.every((target) => Object.isFrozen(target)), true);
  });

  it("refuse a user id that is not a UUID, an unknown role and a malformed list name", () => {
    for (const id of ["", "  ", "u1", "usr_123", `${U1}x`, U1.replaceAll("-", "")]) {
      assertThrows(() => user(id), Error, "user() needs a Veryfront user ID, a UUID");
    }
    assertEquals(user(U1.toUpperCase()), { kind: "user", userId: U1.toUpperCase() });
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
    const snapshot = policy([
      user(U1),
      role("admin"),
      user(U1.toUpperCase()),
      role("admin"),
      list("ops"),
    ]);
    assertEquals(snapshot.approvers, [
      { kind: "user", userId: U1 },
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
      () =>
        policy(Array.from(
          { length: 21 },
          (_, index) => user(`${U1.slice(0, -2)}${String(index).padStart(2, "0")}`),
        )),
      Error,
      "1 to 20 approvers",
    );
    assertThrows(() => policy(["usr_1"]), Error, "approvers[0] must come from");
    assertThrows(() => policy([{ kind: "role", role: "root" }]), Error, "approvers[0]");
    assertThrows(
      () => policy([user(U1), { kind: "user", userId: U2, extra: 1 }]),
      Error,
      "approvers[1]",
    );
  });

  it("asks only the approvers both gates name when two gates guard one call", () => {
    const combined = combineToolApprovalPolicies(
      { approvers: [user(U1), role("admin"), user(U2)] },
      { approvers: [user(U2.toUpperCase()), role("admin")] },
    );
    assertEquals(combined.approvers, [role("admin"), user(U2)]);
    assertEquals(
      combineToolApprovalPolicies({}, { approvers: [user(U1)] }).approvers,
      [user(U1)],
    );
    assertEquals(combineToolApprovalPolicies({}, {}).approvers, undefined);
  });

  it("refuses a call two gates name nobody in common for, without asking", async () => {
    const asked: ToolApprovalRequest[] = [];
    const refusal = await requireToolApproval(
      "transfer",
      combineToolApprovalPolicies({ approvers: [user(U1)] }, { approvers: [role("admin")] }),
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

  it("keeps refusing a combined policy that names nobody when it is snapshotted again", async () => {
    const combined = combineToolApprovalPolicies(
      { approvers: [user(U1)] },
      { approvers: [role("admin")] },
    );
    assertEquals(combined.approvers, []);
    // A host definition built from the combined tool snapshots its policy again.
    const again = snapshotToolApprovalPolicy(combined, "transfer")!;
    assertEquals(again.approvers, []);
    const twice = combineToolApprovalPolicies(again, combined);
    assertEquals(snapshotToolApprovalPolicy(twice, "transfer")!.approvers, []);
    const asked: ToolApprovalRequest[] = [];
    const refusal = await requireToolApproval("transfer", again, {}, {
      requestToolApproval: (request) => {
        asked.push(request);
        return Promise.resolve({ approved: true, outcome: "approved" });
      },
    });
    assertEquals(asked, []);
    assertEquals(refusal?.outcome, "denied");
    // Only the combine path may name nobody: a declared empty list is still a definition error.
    assertThrows(() => snapshotToolApprovalPolicy({ approvers: [] }, "transfer"), Error, "1 to 20");
  });

  it("is what a tool declares", () => {
    const transfer = tool({
      id: "transfer",
      description: "Move money",
      approval: { approvers: [user(U1), role("admin")] },
      inputSchema: defineSchema((v) => v.object({ amount: v.number() }))(),
      execute: () => ({ ok: true }),
    });
    assertEquals(transfer.approval?.approvers, [user(U1), role("admin")]);
  });
});

// There is no default approver (inbox#5942): a tool that asks for approval names who decides.
describe("a tool's approval without approvers", () => {
  const define = (approval: unknown) => () =>
    tool({
      id: "transfer",
      description: "Move money",
      approval: approval as { approvers: [] },
      inputSchema: defineSchema((v) => v.object({ amount: v.number() }))(),
      execute: () => ({ ok: true }),
    });

  it("fails when the tool is defined, naming the tool and the fix", () => {
    for (const approval of [{}, { stepUpSeconds: 60 }, { expiresInSeconds: 600 }]) {
      assertThrows(
        define(approval),
        Error,
        'Tool "transfer" approval names no approvers. There is no default approver: name who may approve, for example approvers: [role("admin")]',
      );
    }
  });

  it("lets admins approve only when the tool names them", () => {
    const transfer = define({ approvers: [role("admin")] })();
    assertEquals(transfer.approval?.approvers, [role("admin")]);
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
      policy: { approvers: [user(U1), role("admin")], stepUpSeconds: 300 },
    });
    assertEquals(sent[0]!.body!.responder_rules, {
      exclude_run_starters: true,
      approvers: [{ type: "user", user_id: U1 }, { type: "role", role: "admin" }],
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
        approvers: [{ type: "user", user_id: U1 }, { type: "role", role: "admin" }],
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
    assertEquals((await ask([user(U1.toUpperCase()), role("admin")])).outcome, "approved");
    // A request asked of other approvers never stands in for this one.
    await ask([user(U1)]).then(
      () => {
        throw new Error("expected the other approvers' request not to count");
      },
      (error: Error) => assertEquals(error.message.includes("HTTP 409"), true),
    );
  });

  it("posts an upper-case user id as written and recovers the request the API stored in lowercase", async () => {
    const stored = {
      input_request_id: "ir-1",
      tool_call_id: "call-1",
      tool_call: { name: "transfer", arguments: {} },
      responder_rules: {
        exclude_run_starters: true,
        required_capability: "project.approvals.decide",
        excluded_user_ids: ["maker"],
        approvers: [{ type: "user", user_id: U1 }],
        approvers_from: "code",
      },
      ...ASKED_WINDOW,
      status: "submitted",
      response: { values: { decision: "approve" } },
    };
    const { gate, sent } = recordingGate([
      { body: { detail: "conflict" }, status: 409 },
      { body: { data: [stored] } },
    ]);
    const decision = await gate({
      toolName: "transfer",
      toolCallId: "call-1",
      input: {},
      policy: { approvers: [user(U1.toUpperCase())] },
    });
    assertEquals(
      (sent[0]!.body!.responder_rules as { approvers: unknown }).approvers,
      [{ type: "user", user_id: U1.toUpperCase() }],
    );
    assertEquals(decision.outcome, "approved");
  });

  // The API's problem body names the contract's slug in `type` and `slug`, and the same refusal in snake case in `code`.
  for (
    const [status, slug, detail] of [
      [403, "approval-no-eligible-approvers", "Nobody the tool names may approve this call."],
      [422, "approval-too-many-approvers", "The tool's approvers resolve to 51 people."],
      [422, "approval-groups-unsupported", "Approver lists are not supported yet."],
    ] as const
  ) {
    const code = slug.replaceAll("-", "_");
    for (
      const [shape, body] of [
        ["problem body", {
          type: `https://api.veryfront.com/errors/${slug}`,
          slug,
          code,
          status,
          detail,
        }],
        ["slug only", { slug, status, detail }],
        ["code only", { code, status, detail }],
      ] as const
    ) {
      it(`denies the call with the API's reason on ${slug} (${shape})`, async () => {
        const { gate, sent } = recordingGate([{ body, status }]);
        const decision = await gate({
          toolName: "transfer",
          toolCallId: "call-1",
          input: {},
          policy: { approvers: [list("finance")] },
        });
        assertEquals(decision, { approved: false, outcome: "denied", reason: detail });
        // Refused outright: never retried, never recovered.
        assertEquals(sent.length, 1);
        const refusal = await requireToolApproval(
          "transfer",
          { approvers: [list("finance")] },
          {},
          {
            requestToolApproval: () => Promise.resolve(decision),
          },
        );
        assertEquals(
          refusal?.message,
          `Nobody could be asked to approve the transfer call: ${detail} It did not run.`,
        );
      });
    }
  }
});

describe("quorum", () => {
  it("keeps a quorum above 1 and drops the default", () => {
    assertEquals(
      snapshotToolApprovalPolicy({ approvers: [role("admin")], quorum: 2 }, "t")!.quorum,
      2,
    );
    assertEquals(
      snapshotToolApprovalPolicy({ approvers: [role("admin")], quorum: 1 }, "t")!.quorum,
      undefined,
    );
  });

  it("refuses a quorum without approvers or out of range", () => {
    assertThrows(() => snapshotToolApprovalPolicy({ quorum: 2 }, "t"), Error, "needs approvers");
    for (const quorum of [0, 11, 1.5, "2"]) {
      assertThrows(
        () => snapshotToolApprovalPolicy({ approvers: [role("admin")], quorum }, "t"),
        Error,
        "1 to 10",
      );
    }
  });

  it("combines to the larger quorum", () => {
    const combined = combineToolApprovalPolicies(
      { approvers: [role("admin")], quorum: 2 },
      { approvers: [role("admin")], quorum: 3 },
    );
    assertEquals(combined.quorum, 3);
    assertEquals(combineToolApprovalPolicies({}, { approvers: [role("admin")] }).quorum, undefined);
  });

  it("posts the quorum with the approvers and recovers only a request asked under it", async () => {
    const { gate, sent } = recordingGate([
      { body: { input_request_id: "ir-1", status: "expired" } },
    ]);
    await gate({
      toolName: "transfer",
      toolCallId: "call-1",
      input: {},
      policy: { approvers: [role("admin")], quorum: 2 },
    });
    assertEquals(sent[0]!.body!.responder_rules, {
      exclude_run_starters: true,
      approvers: [{ type: "role", role: "admin" }],
      quorum: 2,
    });

    const stored = {
      input_request_id: "ir-1",
      tool_call_id: "call-1",
      tool_call: { name: "transfer", arguments: {} },
      responder_rules: {
        exclude_run_starters: true,
        approvers: [{ type: "role", role: "admin" }],
        approvers_from: "code",
      },
      ...ASKED_WINDOW,
      status: "submitted",
      response: { values: { decision: "approve" } },
    };
    const { gate: again } = recordingGate([
      { body: { detail: "conflict" }, status: 409 },
      { body: { data: [stored] } },
    ]);
    // A request one approver could settle never stands in for one that needs two.
    await again({
      toolName: "transfer",
      toolCallId: "call-1",
      input: {},
      policy: { approvers: [role("admin")], quorum: 2 },
    }).then(
      () => {
        throw new Error("expected the single-approver request not to count");
      },
      (error: Error) => assertEquals(error.message.includes("HTTP 409"), true),
    );
  });

  it("recovers a request the platform opened under stricter rules, never a looser one", async () => {
    const stored = (rules: Record<string, unknown>) => ({
      input_request_id: "ir-1",
      tool_call_id: "call-1",
      tool_call: { name: "transfer", arguments: {} },
      responder_rules: {
        exclude_run_starters: true,
        approvers: [{ type: "role", role: "admin" }],
        ...rules,
      },
      ...ASKED_WINDOW,
      status: "submitted",
      response: { values: { decision: "approve" } },
    });
    for (
      const [rules, stepUpSeconds, recovers] of [
        [{ quorum: 2 }, undefined, true],
        [{ step_up_seconds: 60 }, undefined, true],
        [{ step_up_seconds: 60 }, 300, true],
        [{ step_up_seconds: 600 }, 300, false],
        [{}, 300, false],
      ] as const
    ) {
      const { gate } = recordingGate([
        { body: { detail: "conflict" }, status: 409 },
        { body: { data: [stored(rules)] } },
      ]);
      const outcome = await gate({
        toolName: "transfer",
        toolCallId: "call-1",
        input: {},
        policy: { approvers: [role("admin")], ...(stepUpSeconds ? { stepUpSeconds } : {}) },
      }).then((decision) => decision.approved, () => false);
      assertEquals(outcome, recovers, JSON.stringify({ rules, stepUpSeconds }));
    }
  });
});
