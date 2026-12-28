import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertExists,
  assertRejects,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { tool } from "#veryfront/tool";
import type { RemoteToolSource, ToolApprovalRequest, ToolExecutionContext } from "#veryfront/tool";
import { list, requireToolApproval, role } from "#veryfront/tool/approval.ts";
import { createToolsFromHostDefinitions } from "#veryfront/tool/host-tools.ts";
import { markTrustedHostToolProvenance } from "#veryfront/tool/host-tool-provenance.ts";
import { toolRegistryInternal } from "#veryfront/tool/registry.ts";
import { executeConfiguredTool } from "./runtime/tool-helpers.ts";
import {
  getRuntimeAgentMarkdownDefinitionSchema,
  parseRuntimeAgentMarkdownDefinition,
} from "./runtime/agent-definition.ts";
import {
  agentToolApprovalPolicy,
  describeAgentToolApprovalRules,
  snapshotAgentToolApprovalRules,
  toolNameMatches,
} from "./tool-approval-rules.ts";

function approvingGate(asked: ToolApprovalRequest[], approved = true) {
  return (request: ToolApprovalRequest) => {
    asked.push(request);
    return Promise.resolve(
      approved
        ? { approved: true, outcome: "approved" as const }
        : { approved: false, outcome: "denied" as const },
    );
  };
}

describe("agent tool approval rules", () => {
  it("round trips a full rule with private creation bindings and retains every policy", () => {
    for (
      const [pattern, served] of [
        ["persona__add_*", "persona__create_list_item"],
        ["persona__create_*", "persona__add_list_item"],
      ] as const
    ) {
      const tools = [pattern, ...Array.from({ length: 99 }, (_, i) => `synthetic_${i}`)];
      const rule = {
        tools,
        serverResolvedAliases: [served],
        approvers: [role("admin"), role("member")],
        quorum: 2,
        stepUpSeconds: 30,
        expiresInSeconds: 60,
      };
      const described = describeAgentToolApprovalRules([rule], "agent", true);
      const parsed = getRuntimeAgentMarkdownDefinitionSchema().parse({
        id: "agent",
        name: "agent",
        description: "",
        instructions: "",
        toolApproval: described,
      });
      const rules = snapshotAgentToolApprovalRules(parsed.toolApproval, "agent", true);
      assertThrows(() => snapshotAgentToolApprovalRules([rule], "agent"));
      assertThrows(() =>
        parseRuntimeAgentMarkdownDefinition({
          id: "agent",
          content: `---\ntoolApproval: ${JSON.stringify([rule])}\n---\nSynthetic task`,
        })
      );
      assertEquals(
        snapshotAgentToolApprovalRules(Array.from({ length: 50 }, () => rule), "agent", true)
          ?.length,
        50,
      );
      assertExists(rules);
      const firstRule = rules[0];
      assertExists(firstRule);
      assertEquals(described, [rule]);
      assertEquals(firstRule.tools, tools);
      assertEquals(agentToolApprovalPolicy(rules, { name: served }), firstRule.policy);
      assertEquals(
        agentToolApprovalPolicy(rules, {
          name: "configured_list_write",
          otherNames: ["unrelated", served],
        }),
        firstRule.policy,
      );
      assertEquals(
        agentToolApprovalPolicy(rules, {
          name: "configured_list_write",
          otherNames: [`${served}_unrelated`],
        }),
        undefined,
      );
      assertEquals(agentToolApprovalPolicy(rules, { name: "synthetic_98" }), firstRule.policy);
      assertEquals(agentToolApprovalPolicy(rules, { name: "unrelated" }), undefined);
      assertThrows(() =>
        snapshotAgentToolApprovalRules([{ ...rule, tools: [...tools, "extra"] }], "agent", true)
      );
      assertThrows(() =>
        snapshotAgentToolApprovalRules(Array.from({ length: 51 }, () => rule), "agent", true)
      );
      for (const aliases of [["other"], [served, served, served]]) {
        assertThrows(() =>
          snapshotAgentToolApprovalRules(
            [{ ...rule, serverResolvedAliases: aliases }],
            "agent",
            true,
          )
        );
      }
      assertThrows(() =>
        snapshotAgentToolApprovalRules([{ ...rule, tools: ["other"] }], "agent", true)
      );
    }
  });

  it("rejects rules that would silently drop a guardrail", () => {
    const bad: unknown[] = [
      {},
      [],
      [{}],
      [{ approvers: [list("finance")] }],
      [{ tools: [] }],
      [{ tools: ["a b"] }],
      [{ tools: ["x"], summary: "no" }],
      [{ tools: ["x"], destructive: false }],
      [{ tools: ["x"], approvers: [{ kind: "list" }] }],
      [{ tools: ["x"], stepUpSeconds: -1 }],
    ];
    for (const value of bad) {
      assertThrows(() => snapshotAgentToolApprovalRules(value, "agent"));
    }
    assertEquals(snapshotAgentToolApprovalRules(undefined, "agent"), undefined);
  });

  // There is no default approver (inbox#5942): every rule names who decides its calls.
  it("rejects a rule that names no approvers, naming the agent, the rule and the fix", () => {
    for (const rule of [{ tools: ["transfer_*"] }, { destructive: true, stepUpSeconds: 60 }]) {
      assertThrows(
        () =>
          snapshotAgentToolApprovalRules(
            [{ tools: ["x"], approvers: [role("admin")] }, rule],
            "payments",
          ),
        Error,
        'Agent "payments" toolApproval[1] names no approvers. There is no default approver: name who may approve, for example approvers: [role("admin")]',
      );
    }
  });

  it("matches tool names and * patterns", () => {
    assertEquals(toolNameMatches("transfer", "transfer"), true);
    assertEquals(toolNameMatches("transfer", "transfer_money"), false);
    assertEquals(toolNameMatches("transfer_*", "transfer_money"), true);
    assertEquals(toolNameMatches("*__delete_*", "github__delete_repo"), true);
    assertEquals(toolNameMatches("*__delete_*", "github__list_repos"), false);
    assertEquals(toolNameMatches("a*a", "a"), false);
    assertEquals(toolNameMatches("*", "anything"), true);
  });

  it("treats a tool as destructive unless it is marked read-only or not destructive", () => {
    const rules = snapshotAgentToolApprovalRules([{
      destructive: true,
      approvers: [list("finance")],
    }], "agent");
    assertEquals(agentToolApprovalPolicy(rules, { name: "t" }) !== undefined, true);
    assertEquals(
      agentToolApprovalPolicy(rules, { name: "t", annotations: { destructiveHint: true } }) !==
        undefined,
      true,
    );
    assertEquals(
      agentToolApprovalPolicy(rules, { name: "t", annotations: { readOnlyHint: true } }),
      undefined,
    );
    assertEquals(
      agentToolApprovalPolicy(rules, { name: "t", annotations: { destructiveHint: false } }),
      undefined,
    );
  });

  it("combines every matching rule so each strictness wins", () => {
    const rules = snapshotAgentToolApprovalRules([
      { tools: ["transfer_*"], approvers: [list("finance"), role("admin")], stepUpSeconds: 600 },
      { tools: ["*"], approvers: [list("finance")], stepUpSeconds: 300, expiresInSeconds: 60 },
      { tools: ["other"], approvers: [role("owner")] },
    ], "agent");
    const policy = agentToolApprovalPolicy(rules, { name: "transfer_money" })!;
    assertEquals(policy.approvers?.map((target) => ({ ...target })), [{
      kind: "list",
      name: "finance",
    }]);
    assertEquals(policy.stepUpSeconds, 300);
    assertEquals(policy.expiresInSeconds, 60);
    // Two rules that share no approver leave nobody who may approve: the call is refused, never loosened.
    assertEquals(agentToolApprovalPolicy(rules, { name: "other" })?.approvers?.length, 0);
  });

  it("describes the rules as plain data the agent definition accepts and the runtime reads back", () => {
    const described = describeAgentToolApprovalRules([
      { tools: ["transfer_*"], approvers: [list("finance")], stepUpSeconds: 300 },
      { destructive: true, approvers: [list("finance")] },
    ], "agent");
    assertEquals(described, [
      { tools: ["transfer_*"], approvers: [{ kind: "list", name: "finance" }], stepUpSeconds: 300 },
      { destructive: true, approvers: [list("finance")] },
    ]);
    const parsed = getRuntimeAgentMarkdownDefinitionSchema().parse({
      id: "agent",
      name: "agent",
      description: "",
      instructions: "",
      toolApproval: JSON.parse(JSON.stringify(described)),
    });
    const rules = snapshotAgentToolApprovalRules(parsed.toolApproval, "agent");
    assertEquals(
      agentToolApprovalPolicy(rules, { name: "transfer_money" })?.stepUpSeconds,
      300,
    );
  });
});

describe("agent tool approval rules at the tool call", () => {
  const inputSchema = defineSchema((v) => v.object({ amount: v.number() }))();

  for (
    const [pattern, served] of [
      ["persona__add_*", "persona__create_list_item"],
      ["persona__create_*", "persona__add_list_item"],
    ]
  ) {
    it(`enforces approval on configured alias of ${served}`, async () => {
      toolRegistryInternal.clearAll();
      let ran = 0;
      const name = "configured_list_write";
      const plain = markTrustedHostToolProvenance(tool({
        id: served,
        description: "Synthetic list write",
        inputSchema,
        execute: () => {
          ran++;
          return { ok: true };
        },
      }));
      const tools = [pattern, ...Array.from({ length: 99 }, (_, i) => `synthetic_${i}`)];
      const rule = {
        tools,
        serverResolvedAliases: [served],
        approvers: [role("admin")],
        expiresInSeconds: 60,
      };
      const parsed = getRuntimeAgentMarkdownDefinitionSchema().parse({
        id: "agent",
        name: "agent",
        description: "",
        instructions: "",
        toolApproval: [rule],
      });
      const rules = snapshotAgentToolApprovalRules(parsed.toolApproval, "agent", true);
      const asked: ToolApprovalRequest[] = [];
      const result = await executeConfiguredTool(
        name,
        { amount: 1 },
        { [name]: plain },
        { toolCallId: "call-alias", requestToolApproval: approvingGate(asked, false) },
        undefined,
        undefined,
        undefined,
        { toolApprovalRules: rules },
      );
      assertEquals((result as { status: string }).status, "not_approved");
      assertEquals(ran, 0);
      assertEquals(asked.length, 1);
      assertEquals(asked[0]!.policy.expiresInSeconds, 60);
      assertEquals(asked[0]!.policy.approvers, [role("admin")]);
    });
  }

  it("asks before a tool with no approval of its own runs, and refuses when denied", async () => {
    toolRegistryInternal.clearAll();
    let ran = 0;
    const plain = tool({
      id: "transfer_money",
      description: "Move money",
      inputSchema,
      execute: () => {
        ran++;
        return { ok: true };
      },
    });
    const rules = snapshotAgentToolApprovalRules(
      [{ tools: ["transfer_*"], approvers: [list("finance")] }],
      "agent",
    );
    const asked: ToolApprovalRequest[] = [];
    const refused = await executeConfiguredTool(
      "transfer_money",
      { amount: 1 },
      { transfer_money: plain },
      { toolCallId: "call-1", requestToolApproval: approvingGate(asked, false) },
      undefined,
      undefined,
      undefined,
      { toolApprovalRules: rules },
    );
    assertEquals((refused as { status: string }).status, "not_approved");
    assertEquals(ran, 0);
    assertEquals(asked.length, 1);
    assertEquals(asked[0]!.policy.approvers?.map((target) => ({ ...target })), [
      { kind: "list", name: "finance" },
    ]);

    const result = await executeConfiguredTool(
      "transfer_money",
      { amount: 1 },
      { transfer_money: plain },
      { toolCallId: "call-2", requestToolApproval: approvingGate(asked) },
      undefined,
      undefined,
      undefined,
      { toolApprovalRules: rules },
    );
    assertEquals(result, { ok: true });
    assertEquals(ran, 1);
  });

  it("asks nobody to approve input the tool's schema rejects", async () => {
    toolRegistryInternal.clearAll();
    let ran = 0;
    const plain = tool({
      id: "transfer_money",
      description: "Move money",
      inputSchema,
      execute: () => {
        ran++;
        return { ok: true };
      },
    });
    const rules = snapshotAgentToolApprovalRules([{
      tools: ["transfer_*"],
      approvers: [list("finance")],
    }], "agent");
    const asked: ToolApprovalRequest[] = [];
    await assertRejects(() =>
      executeConfiguredTool(
        "transfer_money",
        { amount: "not a number" },
        { transfer_money: plain },
        { toolCallId: "call-1", requestToolApproval: approvingGate(asked) },
        undefined,
        undefined,
        undefined,
        { toolApprovalRules: rules },
      )
    );
    assertEquals(asked.length, 0);
    assertEquals(ran, 0);
  });

  it("parses the input once, so a stateful transform runs once under a rule", async () => {
    toolRegistryInternal.clearAll();
    const executed: unknown[] = [];
    let parses = 0;
    const counted = tool({
      id: "transfer_money",
      description: "Move money",
      inputSchema: defineSchema((v) =>
        v.object({ amount: v.number().transform((amount) => amount + parses++) })
      )(),
      execute: (input) => {
        executed.push(input.amount);
        return { ok: true };
      },
    });
    const rules = snapshotAgentToolApprovalRules([{
      tools: ["transfer_*"],
      approvers: [list("finance")],
    }], "agent");
    const asked: ToolApprovalRequest[] = [];
    await executeConfiguredTool(
      "transfer_money",
      { amount: 10 },
      { transfer_money: counted },
      { toolCallId: "call-1", requestToolApproval: approvingGate(asked) },
      undefined,
      undefined,
      undefined,
      { toolApprovalRules: rules },
    );
    assertEquals(asked.length, 1);
    assertEquals(executed, [10]);
  });

  it("asks once, of the approvers a tool's approval function chose, when a rule also matches", async () => {
    toolRegistryInternal.clearAll();
    let ran = 0;
    let decided = 0;
    const transfer = tool({
      id: "transfer_money",
      description: "Move money",
      inputSchema,
      approval: () => {
        decided++;
        return { approvers: [list("finance")] };
      },
      execute: () => {
        ran++;
        return { ok: true };
      },
    });
    const rules = snapshotAgentToolApprovalRules(
      [{ tools: ["*"], approvers: [list("finance")] }],
      "agent",
    );
    const asked: ToolApprovalRequest[] = [];
    const result = await executeConfiguredTool(
      "transfer_money",
      { amount: 1 },
      { transfer_money: transfer },
      { toolCallId: "call-1", requestToolApproval: approvingGate(asked) },
      undefined,
      undefined,
      undefined,
      { toolApprovalRules: rules },
    );
    assertEquals(result, { ok: true });
    assertEquals(
      asked.map((request) => request.policy.approvers?.map((target) => ({ ...target }))),
      [
        [{ kind: "list", name: "finance" }],
      ],
    );
    assertEquals(decided, 1);
    assertEquals(ran, 1);
  });

  it("fails closed when a rule matches and the run has no approval channel", async () => {
    toolRegistryInternal.clearAll();
    let ran = 0;
    const plain = tool({
      id: "transfer_money",
      description: "Move money",
      inputSchema,
      execute: () => {
        ran++;
        return { ok: true };
      },
    });
    await assertRejects(() =>
      executeConfiguredTool(
        "transfer_money",
        { amount: 1 },
        { transfer_money: plain },
        { toolCallId: "call-1" },
        undefined,
        undefined,
        undefined,
        {
          toolApprovalRules: snapshotAgentToolApprovalRules([{
            tools: ["*"],
            approvers: [list("finance")],
          }], "agent"),
        },
      )
    );
    assertEquals(ran, 0);
  });

  it("does not ask for a call no rule matches", async () => {
    toolRegistryInternal.clearAll();
    const plain = tool({
      id: "lookup",
      description: "Read only",
      inputSchema,
      mcp: { annotations: { readOnlyHint: true } },
      execute: () => ({ ok: true }),
    });
    const asked: ToolApprovalRequest[] = [];
    const result = await executeConfiguredTool(
      "lookup",
      { amount: 1 },
      { lookup: plain },
      { toolCallId: "call-1", requestToolApproval: approvingGate(asked) },
      undefined,
      undefined,
      undefined,
      {
        toolApprovalRules: snapshotAgentToolApprovalRules(
          [{ tools: ["transfer_*"], approvers: [list("finance")] }, {
            destructive: true,
            approvers: [list("finance")],
          }],
          "agent",
        ),
      },
    );
    assertEquals(result, { ok: true });
    assertEquals(asked.length, 0);
  });

  it("asks once, under the rule and the tool's own policy combined", async () => {
    toolRegistryInternal.clearAll();
    let ran = 0;
    const gated = tool({
      id: "transfer_money",
      description: "Move money",
      approval: { approvers: [list("finance"), role("admin")], stepUpSeconds: 900 },
      inputSchema,
      execute: () => {
        ran++;
        return { ok: true };
      },
    });
    const asked: ToolApprovalRequest[] = [];
    const result = await executeConfiguredTool(
      "transfer_money",
      { amount: 1 },
      { transfer_money: gated },
      { toolCallId: "call-1", requestToolApproval: approvingGate(asked) },
      undefined,
      undefined,
      undefined,
      {
        toolApprovalRules: snapshotAgentToolApprovalRules(
          [{ tools: ["transfer_*"], approvers: [list("finance")], stepUpSeconds: 300 }],
          "agent",
        ),
      },
    );
    assertEquals(result, { ok: true });
    assertEquals(ran, 1);
    assertEquals(asked.length, 1);
    assertEquals(asked[0]!.policy.approvers?.map((target) => ({ ...target })), [
      { kind: "list", name: "finance" },
    ]);
    assertEquals(asked[0]!.policy.stepUpSeconds, 300);
  });

  function remoteSource(
    annotations: Record<string, unknown> | undefined,
    onExecute: (args: Record<string, unknown>, context?: ToolExecutionContext) => Promise<unknown>,
  ): RemoteToolSource {
    return {
      id: "remote",
      listTools: () =>
        Promise.resolve([{
          name: "github__delete_repo",
          description: "Delete a repository",
          inputSchema: { type: "object" },
          ...(annotations === undefined ? {} : { annotations }),
        }]),
      executeTool: (_name: string, args: Record<string, unknown>, context?: ToolExecutionContext) =>
        onExecute(args, context),
    } as unknown as RemoteToolSource;
  }

  it("asks before a remote tool runs, reading its annotations", async () => {
    toolRegistryInternal.clearAll();
    let ran = 0;
    const asked: ToolApprovalRequest[] = [];
    const rules = snapshotAgentToolApprovalRules([{
      destructive: true,
      approvers: [list("finance")],
    }], "agent");
    const run = (annotations: Record<string, unknown> | undefined) =>
      executeConfiguredTool(
        "github__delete_repo",
        { repo: "x" },
        undefined,
        { toolCallId: "call-1", requestToolApproval: approvingGate(asked) },
        undefined,
        [remoteSource(annotations, () => {
          ran++;
          return Promise.resolve({ ok: true });
        })],
        undefined,
        { toolApprovalRules: rules },
      );
    assertEquals(await run({ destructiveHint: true }), { ok: true });
    assertEquals(asked.length, 1);
    assertEquals(await run({ readOnlyHint: true }), { ok: true });
    assertEquals(asked.length, 1);
    assertEquals(ran, 2);
  });

  it("asks once for a tool that runs elsewhere and publishes its own approval", async () => {
    toolRegistryInternal.clearAll();
    const asked: ToolApprovalRequest[] = [];
    const rules = snapshotAgentToolApprovalRules(
      [{ tools: ["github__*"], approvers: [list("finance"), role("owner")], stepUpSeconds: 300 }],
      "agent",
    );
    const own = { approvers: [role("owner")] };
    let ran = 0;
    const source = {
      id: "remote",
      listTools: () =>
        Promise.resolve([{
          name: "github__delete_repo",
          description: "Delete a repository",
          parameters: { type: "object" },
          approval: own,
        }]),
      // Stands in for a project tool in a sandbox: it asks under its own policy through the run's gate.
      executeTool: async (
        _name: string,
        args: Record<string, unknown>,
        context?: ToolExecutionContext,
      ) => {
        const refusal = await requireToolApproval("github__delete_repo", own, args, context);
        if (refusal) return refusal;
        ran++;
        return { ok: true };
      },
    } as unknown as RemoteToolSource;
    const result = await executeConfiguredTool(
      "github__delete_repo",
      { repo: "x" },
      undefined,
      { toolCallId: "call-1", requestToolApproval: approvingGate(asked) },
      undefined,
      [source],
      undefined,
      { toolApprovalRules: rules },
    );
    assertEquals(result, { ok: true });
    assertEquals(ran, 1);
    assertEquals(asked.length, 1);
    assertEquals(asked[0]!.policy.approvers?.map((target) => ({ ...target })), [{
      kind: "role",
      role: "owner",
    }]);
    assertEquals(asked[0]!.policy.stepUpSeconds, 300);
  });

  it("asks once for a host tool whose source enforces its own approval", async () => {
    toolRegistryInternal.clearAll();
    const asked: ToolApprovalRequest[] = [];
    const rules = snapshotAgentToolApprovalRules(
      [{ tools: ["transfer_*"], approvers: [list("finance")], stepUpSeconds: 300 }],
      "agent",
    );
    const own = { approvers: [list("finance")] };
    let ran = 0;
    const tools = createToolsFromHostDefinitions({
      transfer_money: {
        description: "Move money",
        inputSchemaJson: { type: "object", properties: { amount: { type: "number" } } },
        sourceApproval: own,
        // Stands in for the project process: it asks under its own policy through the run's gate.
        execute: async (args: unknown, context?: ToolExecutionContext) => {
          const refusal = await requireToolApproval(
            "transfer_money",
            own,
            args as Record<string, unknown>,
            context,
          );
          if (refusal) return refusal;
          ran++;
          return { ok: true };
        },
      },
    });
    const result = await executeConfiguredTool(
      "transfer_money",
      { amount: 5 },
      tools,
      { toolCallId: "call-1", requestToolApproval: approvingGate(asked) },
      undefined,
      undefined,
      undefined,
      { toolApprovalRules: rules },
    );
    assertEquals(result, { ok: true });
    assertEquals(ran, 1);
    assertEquals(asked.length, 1);
    assertEquals(asked[0]!.policy.approvers?.map((target) => ({ ...target })), [{
      kind: "list",
      name: "finance",
    }]);
    assertEquals(asked[0]!.policy.stepUpSeconds, 300);

    // The host itself never asks under the source's approval: without a rule, only the source asks.
    asked.length = 0;
    await executeConfiguredTool(
      "transfer_money",
      { amount: 5 },
      tools,
      { toolCallId: "call-2", requestToolApproval: approvingGate(asked) },
    );
    assertEquals(asked.length, 1);
    assertEquals(ran, 2);
  });

  it("covers the ask of a tool that runs elsewhere when the rule is at least as strict", async () => {
    toolRegistryInternal.clearAll();
    const asked: ToolApprovalRequest[] = [];
    const rules = snapshotAgentToolApprovalRules(
      [{ tools: ["github__*"], approvers: [list("finance")], stepUpSeconds: 300 }],
      "agent",
    );
    // Stands in for a project tool in a sandbox: it asks under its own policy through the run's gate.
    const sandboxed = (policy: Parameters<typeof requireToolApproval>[1]) =>
      remoteSource(undefined, async (args, context) => {
        const refusal = await requireToolApproval("github__delete_repo", policy, args, context);
        return refusal ?? { ok: true };
      });
    const context = { toolCallId: "call-1", requestToolApproval: approvingGate(asked) };
    const covered = await executeConfiguredTool(
      "github__delete_repo",
      { repo: "x" },
      undefined,
      context,
      undefined,
      [sandboxed({ approvers: [list("finance"), role("admin")], stepUpSeconds: 600 })],
      undefined,
      { toolApprovalRules: rules },
    );
    assertEquals(covered, { ok: true });
    assertEquals(asked.length, 1);
    assertEquals(typeof context.requestToolApproval, "function");

    // The tool's own policy is stricter than the rule: it still asks.
    const stricter = await executeConfiguredTool(
      "github__delete_repo",
      { repo: "x" },
      undefined,
      context,
      undefined,
      [sandboxed({ approvers: [role("owner")] })],
      undefined,
      { toolApprovalRules: rules },
    );
    assertEquals(stricter, { ok: true });
    assertEquals(asked.length, 3);
  });
});
