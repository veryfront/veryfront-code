import "#veryfront/schemas/_test-setup.ts";
import { describe, it } from "#veryfront/testing/bdd";
import { assertEquals, assertThrows } from "#veryfront/testing/assert";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { list, role, tool, user } from "./index.ts";
import {
  combineToolApprovalPolicies,
  coverToolApprovalGate,
  describeToolApproval,
  readToolApprovalMetadata,
  resolveToolApproval,
  snapshotToolApprovalPolicy,
  type ToolApprovalPolicy,
  type ToolApprovalRequest,
} from "./approval.ts";
import { createInputRequestApprovalGate } from "./approval-input-request-gate.ts";
import { getRuntimeAgentMarkdownDefinitionSchema } from "#veryfront/agent/runtime/agent-definition.ts";
import {
  agentToolApprovalPolicy,
  describeAgentToolApprovalRules,
  snapshotAgentToolApprovalRules,
} from "#veryfront/agent/tool-approval-rules.ts";

type SentInit = { body?: string };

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

const escalated = (afterSeconds = 900, approvers: unknown = [role("admin")]) => ({
  approvers: [list("finance")],
  escalation: { afterSeconds, approvers },
});

describe("approval.escalation", () => {
  it("keeps a valid escalation, frozen, each approver once", () => {
    const policy = snapshotToolApprovalPolicy({
      approvers: [list("finance")],
      escalation: { afterSeconds: 1800, approvers: [role("admin"), role("admin"), user(U1)] },
      expiresInSeconds: 7200,
    }, "transfer")!;
    assertEquals(policy.escalation, {
      afterSeconds: 1800,
      approvers: [role("admin"), user(U1)],
    });
    assertEquals(Object.isFrozen(policy.escalation), true);
    assertEquals(Object.isFrozen(policy.escalation!.approvers), true);
    assertEquals(
      snapshotToolApprovalPolicy({ approvers: [role("admin")] }, "t")!.escalation,
      undefined,
    );
  });

  it("refuses an escalation without approvers named in code", () => {
    assertThrows(
      () =>
        snapshotToolApprovalPolicy(
          { escalation: { afterSeconds: 600, approvers: [role("admin")] } },
          "transfer",
        ),
      Error,
      'Tool "transfer" approval.escalation needs approvers',
    );
  });

  it("refuses afterSeconds outside 60 to 604800 or not a whole number", () => {
    for (const afterSeconds of [59, 0, -60, 604_801, 90.5, "600", null]) {
      assertThrows(
        () =>
          snapshotToolApprovalPolicy(
            { ...escalated(afterSeconds as number), expiresInSeconds: 604_800 },
            "t",
          ),
        Error,
        "approval.escalation.afterSeconds must be a whole number of seconds from 60 to 604800",
      );
    }
    assertEquals(snapshotToolApprovalPolicy(escalated(60), "t")!.escalation!.afterSeconds, 60);
  });

  it("refuses an escalation that comes at or after the request expires", () => {
    assertThrows(
      () => snapshotToolApprovalPolicy({ ...escalated(3600), expiresInSeconds: 3600 }, "t"),
      Error,
      "approval.escalation.afterSeconds must be less than approval.expiresInSeconds",
    );
    // Without expiresInSeconds the request waits 30 minutes.
    assertThrows(
      () => snapshotToolApprovalPolicy(escalated(1800), "t"),
      Error,
      "less than the default wait of 1800 seconds",
    );
    assertEquals(snapshotToolApprovalPolicy(escalated(1799), "t")!.escalation!.afterSeconds, 1799);
    assertEquals(
      snapshotToolApprovalPolicy({ ...escalated(604_799), expiresInSeconds: 604_800 }, "t")!
        .escalation!.afterSeconds,
      604_799,
    );
  });

  it("refuses escalation approvers that are empty, too many or not targets, and unknown keys", () => {
    const many = Array.from({ length: 21 }, (_, index) => list(`team-${index}`));
    for (const approvers of [[], many, ["admin"], null, "admin"]) {
      assertThrows(
        () => snapshotToolApprovalPolicy(escalated(600, approvers), "t"),
        Error,
        "approval.escalation.approvers",
      );
    }
    assertThrows(
      () =>
        snapshotToolApprovalPolicy({
          approvers: [role("admin")],
          escalation: { afterSeconds: 600, approvers: [role("owner")], notify: true },
        }, "t"),
      Error,
      'approval.escalation has unknown key "notify"',
    );
    assertThrows(
      () =>
        snapshotToolApprovalPolicy({
          approvers: [role("admin")],
          escalation: { afterSeconds: 600 },
        }, "t"),
      Error,
      "approval.escalation.approvers must list 1 to 20",
    );
    assertThrows(
      () => snapshotToolApprovalPolicy({ approvers: [role("admin")], escalation: 600 }, "t"),
      Error,
      "approval.escalation must be { afterSeconds, approvers }",
    );
  });

  it("is what a tool declares and publishes", () => {
    const transfer = tool({
      id: "transfer",
      description: "Transfer",
      inputSchema: defineSchema((v) => v.object({}))(),
      approval: {
        approvers: [list("finance")],
        escalation: { afterSeconds: 1800, approvers: [role("admin")] },
        expiresInSeconds: 7200,
      },
      execute: () => ({}),
    });
    assertEquals(transfer.approval?.escalation, {
      afterSeconds: 1800,
      approvers: [role("admin")],
    });
    const published = describeToolApproval(transfer.approval!);
    assertEquals(published, {
      approvers: [list("finance")],
      expiresInSeconds: 7200,
      escalation: { afterSeconds: 1800, approvers: [role("admin")] },
    });
    assertEquals(
      readToolApprovalMetadata(JSON.parse(JSON.stringify(published)), "transfer").escalation,
      { afterSeconds: 1800, approvers: [role("admin")] },
    );
  });

  it("is what an approval function may answer, checked as a static one is", async () => {
    const asked = await resolveToolApproval(
      () => ({
        approvers: [list("finance")],
        escalation: { afterSeconds: 600, approvers: [role("admin")] },
      }),
      "transfer",
      "transfer",
      {},
      undefined,
    );
    assertEquals(asked, {
      kind: "ask",
      policy: {
        approvers: [list("finance")],
        escalation: { afterSeconds: 600, approvers: [role("admin")] },
      },
    });
    const refused = await resolveToolApproval(
      () => ({
        approvers: [list("finance")],
        escalation: { afterSeconds: 30, approvers: [role("admin")] },
      }),
      "transfer",
      "transfer",
      {},
      undefined,
    );
    assertEquals(refused.kind, "refuse");
  });
});

describe("createInputRequestApprovalGate with an escalation", () => {
  it("posts responder_rules.escalation in snake case, encoding targets as approvers are", async () => {
    const { gate, sent } = recordingGate([
      { body: { input_request_id: "ir-1", status: "expired" } },
    ]);
    await gate({
      toolName: "transfer",
      toolCallId: "call-1",
      input: {},
      policy: {
        approvers: [list("finance")],
        escalation: { afterSeconds: 1800, approvers: [user(U1), role("admin"), list("leads")] },
        expiresInSeconds: 7200,
      },
    });
    const body = sent[0]!.body!;
    assertEquals(body.responder_rules, {
      exclude_run_starters: true,
      approvers: [{ type: "list", name: "finance" }],
      escalation: {
        after_seconds: 1800,
        approvers: [
          { type: "user", user_id: U1 },
          { type: "role", role: "admin" },
          { type: "list", name: "leads" },
        ],
      },
    });
  });

  it("sends no escalation when the policy has none", async () => {
    const { gate, sent } = recordingGate([
      { body: { input_request_id: "ir-1", status: "expired" } },
    ]);
    await gate({
      toolName: "transfer",
      toolCallId: "call-1",
      input: {},
      policy: { approvers: [list("finance")] },
    });
    const rules = sent[0]!.body!.responder_rules as Record<string, unknown>;
    assertEquals("escalation" in rules, false);
  });

  it("recovers only a request asked under the same escalation", async () => {
    const policy: ToolApprovalPolicy = {
      approvers: [role("admin")],
      escalation: { afterSeconds: 600, approvers: [role("owner")] },
    };
    const stored = (escalation: unknown) => ({
      input_request_id: "ir-1",
      tool_call_id: "call-1",
      tool_call: { name: "transfer", arguments: {} },
      responder_rules: {
        exclude_run_starters: true,
        approvers: [{ type: "role", role: "admin" }],
        approvers_from: "code",
        ...(escalation === undefined ? {} : { escalation }),
      },
      created_at: "2026-01-01T00:00:00.000Z",
      expires_at: "2026-01-01T00:30:00.000Z",
      status: "submitted",
      response: { values: { decision: "approve" } },
    });
    const ask = (escalation: unknown) => {
      const { gate } = recordingGate([
        { body: { detail: "conflict" }, status: 409 },
        { body: { data: [stored(escalation)] } },
      ]);
      return gate({ toolName: "transfer", toolCallId: "call-1", input: {}, policy });
    };
    const same = { after_seconds: 600, approvers: [{ type: "role", role: "owner" }] };
    assertEquals((await ask(same)).outcome, "approved");
    for (const other of [undefined, { ...same, after_seconds: 900 }, { ...same, approvers: [] }]) {
      await ask(other).then(
        () => {
          throw new Error("expected a request under another escalation not to count");
        },
        (error: Error) => assertEquals(error.message.includes("HTTP 409"), true),
      );
    }
  });
});

describe("combined escalations", () => {
  it("keeps one gate's escalation to people the other gate lets decide", () => {
    const combined = combineToolApprovalPolicies(
      { approvers: [role("admin"), role("owner")] },
      {
        approvers: [role("admin")],
        escalation: { afterSeconds: 600, approvers: [role("owner"), list("leads")] },
      },
    );
    assertEquals(combined.approvers, [role("admin")]);
    assertEquals(combined.escalation, { afterSeconds: 600, approvers: [role("owner")] });
  });

  it("keeps a gate's escalation when the other names nobody, and none when it adds nobody", () => {
    const tool = {
      approvers: [list("finance")],
      escalation: { afterSeconds: 600, approvers: [role("admin")] },
    };
    assertEquals(combineToolApprovalPolicies({}, tool).escalation, tool.escalation);
    assertEquals(
      combineToolApprovalPolicies({ approvers: [list("finance")] }, tool).escalation,
      undefined,
    );
  });

  it("comes at the later time, and not at all once the shorter wait is over", () => {
    const outer = {
      approvers: [role("admin")],
      escalation: { afterSeconds: 600, approvers: [role("owner")] },
    };
    const inner = {
      approvers: [role("admin")],
      escalation: { afterSeconds: 1200, approvers: [role("owner")] },
    };
    assertEquals(combineToolApprovalPolicies(outer, inner).escalation?.afterSeconds, 1200);
    assertEquals(
      combineToolApprovalPolicies({ ...outer, expiresInSeconds: 900 }, inner).escalation,
      undefined,
    );
  });

  it("combines an agent rule's escalation with the tool's", () => {
    const rules = snapshotAgentToolApprovalRules([
      {
        tools: ["transfer_*"],
        approvers: [role("admin"), list("finance")],
        escalation: { afterSeconds: 900, approvers: [role("owner")] },
      },
    ], "treasury");
    const rulePolicy = agentToolApprovalPolicy(rules, { name: "transfer_money" })!;
    assertEquals(rulePolicy.escalation, { afterSeconds: 900, approvers: [role("owner")] });
    const combined = combineToolApprovalPolicies(rulePolicy, {
      approvers: [list("finance")],
      escalation: { afterSeconds: 600, approvers: [role("owner"), role("admin")] },
    });
    assertEquals(combined.approvers, [list("finance")]);
    assertEquals(combined.escalation, {
      afterSeconds: 900,
      approvers: [role("admin"), role("owner")],
    });
  });
});

describe("agent rules with an escalation", () => {
  it("are checked as a tool's escalation is", () => {
    assertThrows(
      () =>
        snapshotAgentToolApprovalRules([
          {
            tools: ["x"],
            approvers: [role("admin")],
            escalation: { afterSeconds: 10, approvers: [role("owner")] },
          },
        ], "agent"),
      Error,
      "approval.escalation.afterSeconds",
    );
  });

  it("survive the agent description round trip", () => {
    const described = describeAgentToolApprovalRules([
      {
        tools: ["transfer_*"],
        approvers: [list("finance")],
        escalation: { afterSeconds: 900, approvers: [role("admin")] },
      },
    ], "agent");
    assertEquals(described, [{
      tools: ["transfer_*"],
      approvers: [list("finance")],
      escalation: { afterSeconds: 900, approvers: [{ kind: "role", role: "admin" }] },
    }]);
    const parsed = getRuntimeAgentMarkdownDefinitionSchema().parse({
      id: "agent",
      name: "agent",
      description: "",
      instructions: "",
      toolApproval: JSON.parse(JSON.stringify(described)),
    });
    const rules = snapshotAgentToolApprovalRules(parsed.toolApproval, "agent");
    assertEquals(agentToolApprovalPolicy(rules, { name: "transfer_money" })?.escalation, {
      afterSeconds: 900,
      approvers: [role("admin")],
    });
  });
});

describe("an approval granted under an escalation", () => {
  const approved = () => Promise.resolve({ approved: true, outcome: "approved" as const });

  it("covers the same call asked again under the same policy", async () => {
    const policy = snapshotToolApprovalPolicy(escalated(600), "t")!;
    const asked: ToolApprovalRequest[] = [];
    const gate = coverToolApprovalGate(
      (request) => {
        asked.push(request);
        return approved();
      },
      "transfer",
      policy,
      {},
    );
    await gate({ toolName: "transfer", input: {}, policy });
    assertEquals(asked.length, 0);
  });

  it("does not cover a call whose policy lets fewer people decide", async () => {
    const granted = snapshotToolApprovalPolicy(escalated(600), "t")!;
    const wanted: ToolApprovalPolicy[] = [
      { approvers: [list("finance")] },
      {
        approvers: [list("finance")],
        escalation: { afterSeconds: 900, approvers: [role("admin")] },
      },
    ];
    for (const policy of wanted) {
      const asked: ToolApprovalRequest[] = [];
      const gate = coverToolApprovalGate(
        (request) => {
          asked.push(request);
          return approved();
        },
        "transfer",
        granted,
        {},
      );
      await gate({ toolName: "transfer", input: {}, policy });
      assertEquals(asked.length, 1);
    }
  });
});
