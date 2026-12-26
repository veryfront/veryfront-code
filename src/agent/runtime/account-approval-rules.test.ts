import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { tool } from "#veryfront/tool/factory.ts";
import { inheritAccountApprovalRules } from "#veryfront/tool/account-approval-rules.ts";
import { role, type ToolApproval, type ToolApprovalGate } from "#veryfront/tool/approval.ts";
import { createInputRequestApprovalGate } from "#veryfront/tool/approval-input-request-gate.ts";
import type { RemoteToolSource } from "#veryfront/tool";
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
  const requestToolApproval = inheritAccountApprovalRules((request) => {
    asked.push(request);
    return Promise.resolve({ approved: true, outcome: "approved" as const });
  }, platform);
  return { reads, asked, context: { toolCallId: "call-1", requestToolApproval } };
}

const rules = (...data: unknown[]) => () => new Response(JSON.stringify({ data }));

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

const admins = { approvers: [role("admin")] };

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
    const source: RemoteToolSource = {
      id: "remote",
      listTools: () =>
        Promise.resolve([{ name: "pay_remote", description: "Pay", parameters: {} }]),
      executeTool: (name: string) => {
        ran.push(name);
        return Promise.resolve({});
      },
    } as unknown as RemoteToolSource;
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
});
