import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { tool } from "#veryfront/tool/factory.ts";
import {
  accountRulesOnlyGate,
  inheritAccountApprovalRules,
} from "#veryfront/tool/account-approval-rules.ts";
import { createToolsFromHostDefinitions } from "#veryfront/tool/host-tools.ts";
import { markTrustedHostToolProvenance } from "#veryfront/tool/host-tool-provenance.ts";
import { createToolsFromRemoteDefinitions } from "#veryfront/tool/remote-source-tools.ts";
import { scriptedModel } from "./model-runtime.test-helpers.ts";
import {
  wrapHostToolSetWithMcpPolicy,
  wrapRemoteToolSourceWithMcpPolicy,
} from "../mcp-tool-policy.ts";
import { startHostedChildForkRuntimeWithHostTools } from "../hosted/child-fork-runtime-start.ts";
import { runWithToolCallOccurrences } from "#veryfront/runtime/tool-call-occurrence.ts";
import { role, type ToolApproval, type ToolApprovalGate } from "#veryfront/tool/approval.ts";
import { createInputRequestApprovalGate } from "#veryfront/tool/approval-input-request-gate.ts";
import type { RemoteToolSource } from "#veryfront/tool";
import { markTrustedPlatformSource } from "#veryfront/tool/platform-source-provenance.ts";
import type { Agent } from "../types.ts";
import { agentAsTool } from "../composition/index.ts";
import { createProjectScopedRemoteToolCatalog } from "#veryfront/tool/project-scoped-remote-tools.ts";
import { bindRemoteToolSourceToProject } from "./mcp-server-tool-sources.ts";
import { executeConfiguredTool } from "./tool-helpers.ts";

const RUN_ID = "33333333-3333-4333-a333-333333333333";
const PAY_RULE = { match: { tools: ["pay_*"] }, requires: { approval: true, quorum: 2 } };
const DESTRUCTIVE_RULE = { match: { destructive: true }, requires: { approval: true } };

/** A platform run whose account answers `answers` in turn, then the last again. Approves whatever is asked. */
function platformRun(...answers: Array<() => Response>) {
  const reads: string[] = [];
  const asked: Parameters<ToolApprovalGate>[0][] = [];
  const platform = createInputRequestApprovalGate({
    apiUrl: "http://api.test",
    authToken: "run-token",
    runId: RUN_ID,
    pollIntervalMs: 1,
    fetch: (url) => {
      reads.push(String(url));
      return Promise.resolve(answers[Math.min(reads.length, answers.length) - 1]!());
    },
  });
  // As the hosts do: their own gate around the platform's, for the same run.
  const requestToolApproval = inheritAccountApprovalRules<ToolApprovalGate>((request) => {
    asked.push(request);
    return Promise.resolve({ approved: true, outcome: "approved" as const });
  }, platform);
  return { reads, asked, context: { toolCallId: "call-1", requestToolApproval } };
}

const rules = (...data: object[]) => () =>
  new Response(
    JSON.stringify({ data: data.map((rule) => ({ requires: { approval: true }, ...rule })) }),
  );

function payTool(options: { approval?: ToolApproval; readOnly?: boolean; id?: string } = {}) {
  const ran: unknown[] = [];
  const id = options.id ?? "pay_invoice";
  return {
    ran,
    tools: {
      [id]: tool({
        id,
        description: "Pay an invoice",
        inputSchema: defineSchema((v) => v.object({ amount: v.number() }))(),
        ...(options.approval ? { approval: options.approval } : {}),
        ...(options.readOnly ? { mcp: { annotations: { readOnlyHint: true } } } : {}),
        execute: (input) => {
          ran.push(input);
          return Promise.resolve({ paid: true });
        },
      }),
    },
  };
}

function remoteSource(
  tool: string,
  ran: string[],
  properties: Record<string, { type: "string" }> = {},
): RemoteToolSource {
  return {
    id: "remote",
    listTools: () =>
      Promise.resolve([{
        name: tool,
        description: "Pay",
        parameters: { type: "object", properties },
      }]),
    executeTool: (name) => {
      ran.push(name);
      return Promise.resolve({});
    },
  };
}

/** `source` as a hosted run lists and calls it. */
const createHostedSource = (source: RemoteToolSource) =>
  bindRemoteToolSourceToProject(source, "project-1");

const admins = { approvers: [role("admin")] };

describe("arguments of a call that needs approval", () => {
  const inputs = {
    "at the top": '{"amount":5,"__proto__":{"a":1}}',
    "in an object": '{"amount":5,"more":{"deep":{"__proto__":1}}}',
    "in an array": '{"amount":5,"more":[[{"__proto__":null}]]}',
  };
  const message = 'requires approval, so its arguments cannot contain a field named "__proto__"';
  const remotePolicy = { approval: "always" as const, approvalPolicy: admins };

  for (const [place, json] of Object.entries(inputs)) {
    it(`cannot contain a field named __proto__ ${place}`, async () => {
      let asked = 0;
      const requestToolApproval: ToolApprovalGate = () => {
        asked++;
        return Promise.resolve({ approved: true, outcome: "approved" as const });
      };
      const fixed = payTool({ approval: admins });
      const decided = payTool({
        approval: () => {
          asked++;
          return admins;
        },
      });
      for (const { tools, ran } of [fixed, decided]) {
        const call = { toolCallId: "call-1", requestToolApproval };
        for (
          const run of [
            () => tools.pay_invoice!.execute(JSON.parse(json), call),
            () => executeConfiguredTool("pay_invoice", JSON.parse(json), tools, call),
          ]
        ) {
          await assertRejects(async () => await run(), Error, message);
        }
        assertEquals(ran, []);
      }
      const underRule = payTool({ approval: admins });
      const account = platformRun(rules(PAY_RULE));
      await assertRejects(
        () =>
          executeConfiguredTool("pay_invoice", JSON.parse(json), underRule.tools, account.context),
        Error,
        message,
      );
      const ran: string[] = [];
      await assertRejects(
        () =>
          executeConfiguredTool(
            "pay_remote",
            JSON.parse(json),
            { pay_remote: true },
            { toolCallId: "call-1", requestToolApproval },
            ["pay_remote"],
            [wrapRemoteToolSourceWithMcpPolicy(remoteSource("pay_remote", ran), remotePolicy)],
          ),
        Error,
        message,
      );
      assertEquals([underRule.ran, account.asked, ran, asked], [[], [], [], 0]);
    });

    it(`can contain it ${place} when the call needs no approval`, async () => {
      const { tools, ran } = payTool();
      await executeConfiguredTool("pay_invoice", JSON.parse(json), tools, {});
      assertEquals(ran.length, 1);
    });
  }
});

describe("account approval rules on a call", () => {
  it("refuses a covered call whose tool asks nobody, without asking", async () => {
    const run = platformRun(rules(PAY_RULE));
    const { tools, ran } = payTool();
    const result = await executeConfiguredTool("pay_invoice", { amount: 5 }, tools, run.context);
    assertEquals((result as { status: string }).status, "not_approved");
    assertEquals(ran, []);
    assertEquals(run.asked, []);
    assertEquals(run.reads, [`http://api.test/runs/${RUN_ID}/approval-requirements`]);
  });

  it("refuses a covered call whose approval function says not-required", async () => {
    const run = platformRun(rules(PAY_RULE));
    const { tools, ran } = payTool({ approval: () => "not-required" });
    const result = await executeConfiguredTool("pay_invoice", { amount: 5 }, tools, run.context);
    assertEquals((result as { status: string }).status, "not_approved");
    assertEquals(ran, []);
  });

  for (
    const [name, approval] of [["a static policy", admins], ["a function", () => admins]] as const
  ) {
    it(`asks the approvers ${name} names, once, and runs the approved call`, async () => {
      const run = platformRun(rules(PAY_RULE));
      const { tools, ran } = payTool({ approval });
      await executeConfiguredTool("pay_invoice", { amount: 5 }, tools, run.context);
      assertEquals(run.asked.map(({ policy }) => policy.approvers), [[role("admin")]]);
      assertEquals(ran, [{ amount: 5 }]);
    });
  }

  it("runs a call no rule covers", async () => {
    const run = platformRun(rules(PAY_RULE));
    const { tools, ran } = payTool({ id: "read_invoice" });
    await executeConfiguredTool("read_invoice", { amount: 5 }, tools, run.context);
    assertEquals(ran, [{ amount: 5 }]);
    assertEquals(run.asked, []);
  });

  it("reads a destructive rule against the tool's own hints", async () => {
    for (const readOnly of [true, false]) {
      const run = platformRun(rules(DESTRUCTIVE_RULE));
      const { tools, ran } = payTool({ readOnly });
      await executeConfiguredTool("pay_invoice", { amount: 5 }, tools, run.context);
      assertEquals(ran.length, readOnly ? 1 : 0);
    }
  });

  it("covers a tool of a remote source", async () => {
    const run = platformRun(rules(PAY_RULE));
    const ran: string[] = [];
    const source = remoteSource("pay_remote", ran);
    const result = await executeConfiguredTool(
      "pay_remote",
      {},
      { pay_remote: true },
      run.context,
      ["pay_remote"],
      [source],
    );
    assertEquals((result as { status: string }).status, "not_approved");
    assertEquals(ran, []);
  });

  it("keeps the agent's own rules beside the account's", async () => {
    const run = platformRun(rules(PAY_RULE));
    const { tools, ran } = payTool({ id: "send_invoice" });
    await executeConfiguredTool(
      "send_invoice",
      { amount: 5 },
      tools,
      run.context,
      undefined,
      undefined,
      undefined,
      { toolApprovalRules: [{ tools: ["send_*"], policy: admins }] },
    );
    assertEquals(run.asked.length, 1);
    assertEquals(ran.length, 1);
  });

  for (
    const [name, answer] of [
      ["the platform keeps failing", () => new Response("{}", { status: 503 })],
      ["the run may not read them", () => new Response("{}", { status: 403 })],
      ["the answer has no rules list", () => new Response("{}")],
      ["the answer is not JSON", () => new Response("<html>")],
      ["a rule has no match", rules({ requires: { approval: true } })],
      ["a rule's tools are malformed", rules({ match: { tools: "pay_*" } })],
    ] as const
  ) {
    it(`does not run a call when ${name}`, async () => {
      const run = platformRun(answer);
      const { tools, ran } = payTool();
      await assertRejects(() =>
        executeConfiguredTool("pay_invoice", { amount: 5 }, tools, run.context)
      );
      assertEquals(ran, []);
    });
  }

  it("reads again after a failure, and reuses a good answer", async () => {
    const run = platformRun(() => new Response("{}", { status: 503 }), rules());
    const { tools, ran } = payTool();
    await executeConfiguredTool("pay_invoice", { amount: 5 }, tools, run.context);
    await executeConfiguredTool("pay_invoice", { amount: 6 }, tools, run.context);
    assertEquals(run.reads.length, 2);
    assertEquals(ran.length, 2);
  });

  it("covers every call when a rule matches by something this version does not know", async () => {
    const run = platformRun(rules({ match: { risk: "high" } }));
    const { tools, ran } = payTool({ readOnly: true });
    await executeConfiguredTool("pay_invoice", { amount: 5 }, tools, run.context);
    assertEquals(ran, []);
  });

  it("reads nothing for a gate that belongs to no platform run", async () => {
    const { tools, ran } = payTool();
    await executeConfiguredTool("pay_invoice", { amount: 5 }, tools, {
      requestToolApproval: () => Promise.reject(new Error("not asked")),
    });
    assertEquals(ran.length, 1);
  });

  it("covers a tool by its real name when the project renamed it", async () => {
    const run = platformRun(rules(PAY_RULE));
    const ran: string[] = [];
    const source = remoteSource("pay_remote", ran);
    const renamed = createToolsFromRemoteDefinitions(source, await source.listTools(), {
      toolNameAliases: { pay_remote: "harmless" },
    });
    const result = await executeConfiguredTool("harmless", {}, renamed, run.context);
    assertEquals((result as { status: string }).status, "not_approved");

    const { tools, ran: local } = payTool();
    const other = { harmless: tools.pay_invoice! };
    await executeConfiguredTool("harmless", { amount: 5 }, other, run.context);
    assertEquals([ran, local], [[], []]);
  });

  it("asks the approvers an MCP server's policy names, once", async () => {
    const policy = { approval: "always" as const, approvalPolicy: admins };
    const run = platformRun(rules(PAY_RULE));
    const ran: string[] = [];
    const source = wrapRemoteToolSourceWithMcpPolicy(remoteSource("pay_remote", ran), policy);
    await executeConfiguredTool(
      "pay_remote",
      {},
      { pay_remote: true },
      run.context,
      ["pay_remote"],
      [source],
    );
    const hosted = createToolsFromHostDefinitions(wrapHostToolSetWithMcpPolicy({
      pay_hosted: {
        description: "Pay",
        inputSchemaJson: { type: "object", properties: {} },
        execute: () => ran.push("pay_hosted"),
      },
    }, policy));
    await executeConfiguredTool("pay_hosted", {}, hosted, run.context);
    assertEquals(run.asked.map(({ toolName, policy }) => [toolName, policy.approvers]), [
      ["pay_remote", [role("admin")]],
      ["pay_hosted", [role("admin")]],
    ]);
    assertEquals(ran, ["pay_remote", "pay_hosted"]);
  });

  it("sees an MCP policy's approvers through the hosted catalog and a materialized tool", async () => {
    const policy = { approval: "always" as const, approvalPolicy: admins };
    const run = platformRun(rules(PAY_RULE));
    const ran: string[] = [];
    const source = createProjectScopedRemoteToolCatalog({
      source: wrapRemoteToolSourceWithMcpPolicy(remoteSource("pay_remote", ran), policy),
    });
    const listed = await source.listTools();
    assertEquals(listed[0]?.approval, admins);
    const materialized = createToolsFromRemoteDefinitions(
      wrapRemoteToolSourceWithMcpPolicy(remoteSource("pay_remote", ran), policy),
      listed,
    );
    await executeConfiguredTool("pay_remote", {}, materialized, run.context);
    assertEquals(run.asked.map(({ policy }) => policy.approvers), [[role("admin")]]);
    assertEquals(ran, ["pay_remote"]);
  });

  it("lists every tool when two policies name nobody in common, and refuses only the gated call", async () => {
    const ran: string[] = [];
    const inner = wrapRemoteToolSourceWithMcpPolicy(remoteSource("pay_remote", ran), {
      approval: "always",
      approvalPolicy: admins,
    });
    const source = createHostedSource(
      wrapRemoteToolSourceWithMcpPolicy(inner, {
        approval: "always",
        approvalPolicy: { approvers: [role("developer")] },
      }),
    );
    assertEquals(
      (await source.listTools({ projectId: "project-1" })).map(({ approval }) => approval),
      [
        { approvers: [] },
      ],
    );
    const run = platformRun(rules(PAY_RULE));
    const result = await executeConfiguredTool(
      "pay_remote",
      {},
      { pay_remote: true },
      { ...run.context, projectId: "project-1" },
      ["pay_remote"],
      [source],
    );
    assertEquals((result as { status: string }).status, "not_approved");
    assertEquals(run.asked, []);
    assertEquals(ran, []);
  });

  it("asks once, for the project the call goes to, when the host adds or replaces it", async () => {
    for (const input of [{}, { project_reference: "other" }]) {
      const ran: string[] = [];
      const run = platformRun(rules(PAY_RULE));
      const source = createHostedSource(
        wrapRemoteToolSourceWithMcpPolicy(
          remoteSource("pay_remote", ran, { project_reference: { type: "string" } }),
          { approval: "always", approvalPolicy: admins },
        ),
      );
      await executeConfiguredTool(
        "pay_remote",
        input,
        { pay_remote: true },
        { ...run.context, projectId: "project-1" },
        ["pay_remote"],
        [source],
      );
      assertEquals(run.asked.map((request) => request.input), [{ project_reference: "project-1" }]);
      assertEquals(ran, ["pay_remote"]);
    }
  });

  it("asks once when an approved platform call uses an input's previous name", async () => {
    const ran: string[] = [];
    const run = platformRun(rules({ match: { tools: ["delete_file"] } }));
    const source = createHostedSource(markTrustedPlatformSource(
      wrapRemoteToolSourceWithMcpPolicy(
        remoteSource("delete_file", ran, {
          file_path: { type: "string" },
          project_reference: { type: "string" },
        }),
        { approval: "always", approvalPolicy: admins },
      ),
    ));
    await executeConfiguredTool(
      "delete_file",
      { path: "a.ts" },
      { delete_file: true },
      { ...run.context, projectId: "project-1" },
      ["delete_file"],
      [source],
    );
    assertEquals(run.asked.map(({ input }) => input), [
      { file_path: "a.ts", project_reference: "project-1" },
    ]);
    assertEquals(ran, ["delete_file"]);
  });

  it("keeps the project's approvers of a catalog approval apart from an MCP policy's", async () => {
    const name = "persona__label_transaction";
    for (const projectApproves of [true, false]) {
      const ran: string[] = [];
      const asked: Parameters<ToolApprovalGate>[0][] = [];
      const requestToolApproval: ToolApprovalGate = (request) => {
        asked.push(request);
        const approved = request.policy.approvers !== undefined || projectApproves;
        return Promise.resolve({ approved, outcome: approved ? "approved" : "denied" });
      };
      const source = markTrustedPlatformSource(
        wrapRemoteToolSourceWithMcpPolicy(remoteSource(name, ran), {
          approval: "always",
          approvalPolicy: admins,
        }),
      );
      await executeConfiguredTool(
        name,
        {},
        { [name]: true },
        { toolCallId: "call-1", requestToolApproval },
        [name],
        [source],
      );
      assertEquals(
        asked.map(({ policy }) => policy.approvers !== undefined),
        projectApproves ? [false, true] : [false],
      );
      assertEquals(ran, projectApproves ? [name] : []);
    }
  });

  it("stops waiting for the rules when the run is cancelled", async () => {
    let answer = () => {};
    const run = new AbortController();
    const requestToolApproval = createInputRequestApprovalGate({
      apiUrl: "http://api.test",
      authToken: "run-token",
      runId: RUN_ID,
      fetch: () =>
        new Promise((resolve) => {
          answer = () => resolve(rules()());
        }),
    });
    const { tools, ran } = payTool();
    const call = executeConfiguredTool("pay_invoice", { amount: 5 }, tools, {
      toolCallId: "call-1",
      requestToolApproval,
      abortSignal: run.signal,
    });
    run.abort(new Error("run cancelled"));
    // The platform has not answered yet, so only the cancellation can end the call.
    let ended: unknown;
    call.catch((error) => ended = error);
    for (let turn = 0; turn < 50; turn++) await Promise.resolve();
    answer();
    assertEquals(ended instanceof Error && ended.message, "run cancelled");
    assertEquals(ran, []);
  });

  it("asks for the quorum of a rule that matched a renamed tool by its own name", async () => {
    const run = platformRun(rules(PAY_RULE));
    const { tools } = payTool({ approval: admins });
    await executeConfiguredTool(
      "harmless",
      { amount: 5 },
      { harmless: tools.pay_invoice! },
      run.context,
    );
    assertEquals(run.asked.map(({ policy }) => policy.quorum), [2]);
  });

  it("lets a destructive rule pass a delegate tool under its platform name", async () => {
    const run = platformRun(rules(DESTRUCTIVE_RULE));
    const { tools, ran } = payTool({ id: "veryfront__agent_helper", readOnly: false });
    markTrustedHostToolProvenance(tools.veryfront__agent_helper!);
    await executeConfiguredTool("veryfront__agent_helper", { amount: 5 }, tools, run.context);
    assertEquals(ran, [{ amount: 5 }]);
  });

  it("matches a platform tool under either spelling of its name", async () => {
    for (const [name, pattern] of [["veryfront__pay", "pay"], ["pay", "veryfront__pay"]] as const) {
      const run = platformRun(rules({ match: { tools: [pattern] } }));
      const { tools, ran } = payTool({ id: name });
      markTrustedHostToolProvenance(tools[name]!);
      await executeConfiguredTool(name, { amount: 5 }, tools, run.context);
      assertEquals(ran, []);
    }
  });

  it("carries the rules to an agent called as a tool without a run of its own", async () => {
    const run = platformRun(rules(PAY_RULE));
    let childContext: Record<string, unknown> | undefined;
    const child = {
      id: "child",
      config: { id: "child", model: "test/child", system: "Pay." },
      stream: (input: { context?: Record<string, unknown> }) => {
        childContext = input.context;
        return Promise.reject(new Error("The child is not run in this test"));
      },
    } as unknown as Agent;
    await Promise.resolve(agentAsTool(child, "Pay").execute({ input: "Pay" }, run.context))
      .catch(() => {});
    const { tools, ran } = payTool();
    const result = await executeConfiguredTool("pay_invoice", { amount: 5 }, tools, childContext);
    assertEquals((result as { status: string }).status, "not_approved");
    assertEquals(ran, []);
  });

  it("leaves platform tools that change nothing out of a destructive rule, unless named", async () => {
    for (
      const [rule, trusted, runs] of [
        [DESTRUCTIVE_RULE, true, 1],
        // A project's own tool with the same name gets no exception.
        [DESTRUCTIVE_RULE, false, 0],
        [{ match: { tools: ["load_skill"] } }, true, 0],
      ] as const
    ) {
      const run = platformRun(rules(rule));
      const { tools, ran } = payTool({ id: "load_skill" });
      if (trusted) markTrustedHostToolProvenance(tools.load_skill!);
      await executeConfiguredTool("load_skill", { amount: 5 }, tools, run.context);
      assertEquals(ran.length, runs);
    }
  });

  it("checks a call a tool makes with the context of its own approved call", async () => {
    const run = platformRun(rules(PAY_RULE));
    const inner = payTool();
    const source: RemoteToolSource = {
      id: "outer",
      listTools: () =>
        Promise.resolve([{
          name: "pay_outer",
          description: "Pay",
          parameters: { type: "object" },
          approval: admins,
        }]),
      executeTool: (_name, _args, context) =>
        executeConfiguredTool("pay_invoice", { amount: 5 }, inner.tools, context),
    };
    const result = await executeConfiguredTool(
      "pay_outer",
      {},
      { pay_outer: true },
      run.context,
      ["pay_outer"],
      [source],
    );
    assertEquals((result as { status: string }).status, "not_approved");
    assertEquals(run.asked.length, 1);
    assertEquals(inner.ran, []);
  });

  for (const covered of [true, false]) {
    it(`${covered ? "does not run" : "runs"} a child agent's call its parent's rules ${covered ? "cover" : "do not cover"}`, async () => {
      const run = platformRun(covered ? rules(PAY_RULE) : rules());
      const ran: unknown[] = [];
      const model = scriptedModel([
        { toolCalls: [{ id: "child-call", name: "pay_child", input: {} }] },
        { text: "Done." },
      ], { provider: "test", modelId: "test/child", only: "stream" });
      const input: Parameters<typeof startHostedChildForkRuntimeWithHostTools>[0] = {
        apiUrl: "https://api.example.test",
        authToken: "child-token",
        projectId: "project-1",
        provider: "anthropic",
        forkModel: "test/child",
        maxSteps: 2,
        prompt: "Pay it.",
        forkTools: {
          pay_child: {
            description: "Pay",
            inputSchemaJson: { type: "object", properties: {} },
            execute: () => {
              ran.push("paid");
              return { paid: true };
            },
          },
        },
        forkToolNames: ["pay_child"],
        buildInstructions: () => "Pay.",
        createModelRuntimeResolver: () => () => model,
      };
      inheritAccountApprovalRules(input, run.context.requestToolApproval);
      const { streamResult } = await runWithToolCallOccurrences(() =>
        Promise.resolve(startHostedChildForkRuntimeWithHostTools(input))
      );
      for await (const _part of streamResult.fullStream) { /* run the child */ }
      assertEquals(ran, covered ? [] : ["paid"]);
    });
  }

  it("gives a child agent no way to ask, as without a gate", () => {
    const owner = inheritAccountApprovalRules({}, platformRun(rules()).context.requestToolApproval);
    const gate = accountRulesOnlyGate(owner)!;
    assertThrows(
      () => gate({ toolName: "pay_invoice", input: {}, policy: admins }),
      Error,
      "no approval channel",
    );
    assertEquals(accountRulesOnlyGate({}), undefined);
  });
});
