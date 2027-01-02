import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { agent } from "#veryfront/agent/factory.ts";
import { scriptedModel } from "#veryfront/agent/runtime/model-runtime.test-helpers.ts";
import type { Agent, AgentConfig } from "#veryfront/agent/types.ts";
import { executeConfiguredTool } from "#veryfront/agent/runtime/tool-helpers.ts";
import { SERVICE_OVERLOADED } from "#veryfront/errors/error-registry/server.ts";
import { clearModelProviders, registerModelProvider } from "#veryfront/provider";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { role, tool } from "#veryfront/tool";
import {
  describeToolApproval,
  type ToolApprovalContext,
  type ToolApprovalFunction,
  type ToolApprovalGate,
  type ToolApprovalRequest,
} from "#veryfront/tool/approval.ts";
import { inheritAccountApprovalRules } from "#veryfront/tool/account-approval-rules.ts";
import { createInputRequestApprovalGate } from "#veryfront/tool/approval-input-request-gate.ts";
import { dynamicTool } from "#veryfront/tool/factory.ts";
import type { Tool, ToolExecutionContext } from "#veryfront/tool/types.ts";
import {
  assertWorkerAgentSupported,
  describeWorkerToolRefusal,
  loadWorkerAgentModule,
  type RunWorkerAgentWork,
  toolTestContext,
} from "./worker-agent-stand-ins.ts";
import { runWorkerAgentWork } from "./worker-agent-work.ts";
import type { WorkerAgentWorkInput } from "./worker-agent-work-protocol.ts";

type Options = Parameters<RunWorkerAgentWork>[1];

/** Loads a module as the server does. Everything that crosses does so as JSON. */
function load(
  module: Record<string, unknown>,
  works: [WorkerAgentWorkInput, Options?][] = [],
  intercept?: (work: WorkerAgentWorkInput, options: Options) => Promise<unknown> | undefined,
): Promise<Record<string, unknown>> {
  return loadWorkerAgentModule(async (work, options) => {
    works.push([work, options]);
    const replaced = intercept?.(work, options);
    if (replaced) return await replaced;
    const output = await runWorkerAgentWork({
      module,
      moduleId: "approval",
      input: JSON.parse(JSON.stringify(work)),
      signal: options?.signal ?? new AbortController().signal,
    });
    return JSON.parse(JSON.stringify(output));
  });
}

interface Recorded {
  decided: unknown[];
  ran: unknown[];
}

function definePay(approval: unknown, { decided, ran }: Recorded = { decided: [], ran: [] }): Tool {
  return tool({
    id: "worker-approval-pay",
    description: "Pay.",
    inputSchema: defineSchema((v) =>
      v.object({ amount: v.number(), note: v.string().default("none") })
    )(),
    approval: async (context: ToolApprovalContext) => {
      const { signal, ...rest } = context as ToolApprovalContext & { abortSignal?: unknown };
      delete rest.abortSignal;
      decided.push([rest, signal instanceof AbortSignal]);
      return await (approval as ToolApprovalFunction)(context);
    },
    execute: (input) => {
      ran.push(input);
      return "paid";
    },
  }) as Tool;
}

const admins = { approvers: [role("admin")] };

/** What one call does: the outcome, who was asked, and what ran. */
async function observe(
  target: Tool,
  recorded: Recorded,
  input: unknown = { amount: 5 },
  context: ToolExecutionContext = {},
  approved = true,
) {
  const asked: ToolApprovalRequest[] = [];
  const requestToolApproval: ToolApprovalGate = (request) => {
    asked.push(request);
    return Promise.resolve({ approved, outcome: approved ? "approved" : "denied" });
  };
  const outcome = await Promise.resolve(
    target.execute(input, {
      toolCallId: "call-1",
      signal: new AbortController().signal,
      requestToolApproval,
      ...context,
    }),
  ).catch((error: Error) => `failed: ${error.message}`);
  const seen = {
    outcome,
    asked: asked.map(({ toolName, input, policy }) => ({ toolName, input, policy })),
    decided: [...recorded.decided],
    ran: [...recorded.ran],
  };
  recorded.decided.length = recorded.ran.length = 0;
  return seen;
}

async function pair(approval: unknown, works: [WorkerAgentWorkInput, Options?][] = []) {
  const recorded: Recorded = { decided: [], ran: [] };
  const authored = definePay(approval, recorded);
  const standIn = (await load({ authored }, works)).authored as Tool;
  assertEquals(describeWorkerToolRefusal(standIn), undefined);
  return { authored, standIn, recorded };
}

const answers: [string, unknown, { asks?: true; runs?: true }][] = [
  ["no approval needed", "not-required", { runs: true }],
  [
    "a policy",
    { ...admins, stepUpSeconds: 60, summary: "Pay {amount}" },
    { asks: true, runs: true },
  ],
  ["a denial with a reason", { denied: true, reason: "over the limit" }, {}],
  ["a denial with a long reason", { denied: true, reason: "x".repeat(200) }, {}],
  ["a denial without a reason", { denied: true }, {}],
  ["a denial that says false", { denied: false, ...admins }, {}],
  ["the earlier word for a policy", "required", {}],
  ["a policy without approvers", {}, {}],
  ["a policy with an unknown key", { ...admins, allow: true }, {}],
  ["a policy for an unknown argument", { ...admins, summary: "Pay {other}" }, {}],
  ["nothing", undefined, {}],
  ["null", null, {}],
  ["true", true, {}],
  ["false", false, {}],
  ["a list", ["not-required"], {}],
  ["other text", "Not-Required", {}],
  ["a function", () => "not-required", {}],
];

describe("approval functions of tools in the project worker", () => {
  afterEach(() => clearModelProviders());

  for (const [name, answer, { asks, runs }] of answers) {
    it(`treats ${name} as one process does`, async () => {
      const { authored, standIn, recorded } = await pair(() => answer);
      for (const approved of [true, false]) {
        const context = { userId: "user-1", agentId: "agent-1", environmentName: "preview" };
        const input = { amount: 5 };
        const expected = await observe(authored, recorded, input, context, approved);
        assertEquals(expected.decided.length, 1);
        assertEquals(expected.asked.length, asks ? 1 : 0);
        assertEquals(expected.ran.length, runs && (approved || !asks) ? 1 : 0);
        assertEquals(await observe(standIn, recorded, input, context, approved), expected);
      }
    });
  }

  it("fails a call whose input the tool does not take, without asking the function", async () => {
    const { authored, standIn, recorded } = await pair(() => "not-required");
    for (const input of [{ amount: "5" }, {}]) {
      const expected = await observe(authored, recorded, input);
      assert(String(expected.outcome).includes("input validation failed"));
      assertEquals([expected.decided, expected.ran], [[], []]);
      assertEquals(await observe(standIn, recorded, input), expected);
    }
  });

  it("refuses the call when the function fails, or the worker gives no usable answer", async () => {
    const { authored, standIn, recorded } = await pair(() => Promise.reject(new Error("private")));
    const expected = await observe(authored, recorded);
    assertEquals((expected.outcome as { status: string }).status, "not_approved");
    assertEquals([expected.asked, expected.ran], [[], []]);
    assertEquals(await observe(standIn, recorded), expected);

    const lost: [string, () => Promise<unknown>][] = [
      ["lost", () => Promise.reject(new Error("The worker stopped"))],
      ["text", () => Promise.resolve("not-required")],
      ["null", () => Promise.resolve(null)],
      ["empty", () => Promise.resolve({})],
      ["more", () => Promise.resolve({ answer: "not-required", invalidInput: "both" })],
      ["unknown", () => Promise.resolve({ answer: "not-required", more: true })],
    ];
    for (const [name, answer] of lost) {
      const ran: string[] = [];
      const loaded = await load({ pay: definePay(() => "not-required") }, [], (work) => {
        if (work.op === "call-tool") ran.push(name);
        return work.op === "decide-approval" ? answer() : undefined;
      });
      const { outcome, asked } = await observe(loaded.pay as Tool, recorded);
      assertEquals([(outcome as { status: string }).status, asked, ran], ["not_approved", [], []]);
    }
  });

  it("names overload as the reason when no worker was free", async () => {
    const loaded = await load(
      { pay: definePay(() => "not-required") },
      [],
      (work) =>
        work.op === "decide-approval"
          ? Promise.reject(SERVICE_OVERLOADED.create({ detail: "queue" }))
          : undefined,
    );
    const { outcome, ran } = await observe(loaded.pay as Tool, { decided: [], ran: [] });
    assertEquals([(outcome as { status: string }).status, ran], ["not_approved", []]);
    assert(JSON.stringify(outcome).includes("the server is overloaded"));
  });

  const quorum = { match: { tools: ["worker-*"] }, requires: { approval: true, quorum: 2 } };
  const destructive = { match: { destructive: true }, requires: { approval: true } };
  for (
    const [name, answer, rule, asked, runs] of [
      ["a rule for the tool, over no approval needed", "not-required", quorum, 0, 0],
      ["a rule for the tool, with a policy", admins, quorum, 1, 1],
      ["a rule for the tool, with a denial", { denied: true }, quorum, 0, 0],
      ["a rule for destructive tools, over no approval needed", "not-required", destructive, 0, 0],
      ["a rule for destructive tools, with a policy", admins, destructive, 1, 1],
      ["a rule for destructive tools, with a denial", { denied: true }, destructive, 0, 0],
    ] as [string, unknown, { requires: { quorum?: number } }, number, number][]
  ) {
    it(`applies the account's rules as one process does: ${name}`, async () => {
      const { authored, standIn, recorded } = await pair(() => answer);
      const call = async (target: Tool) => {
        const asked: unknown[] = [];
        const account = createInputRequestApprovalGate({
          apiUrl: "https://api.example.test",
          authToken: "synthetic",
          runId: "33333333-3333-4333-a333-333333333333",
          fetch: () => Promise.resolve(Response.json({ data: [rule] })),
        });
        const ask: ToolApprovalGate = ({ policy }) => {
          asked.push(policy);
          return Promise.resolve({ approved: true, outcome: "approved", approvalId: "approval-1" });
        };
        const requestToolApproval = inheritAccountApprovalRules(ask, account);
        const outcome = await executeConfiguredTool(
          "worker-approval-pay",
          { amount: 5 },
          { "worker-approval-pay": target },
          { toolCallId: "call-1", requestToolApproval },
        );
        const ran = [...recorded.ran];
        recorded.ran.length = 0;
        return { outcome, asked, ran };
      };
      const expected = await call(authored);
      assertEquals([expected.asked.length, expected.ran.length], [asked, runs]);
      if (asked) {
        assertEquals((expected.asked[0] as { quorum?: number }).quorum, rule.requires.quorum);
      }
      assertEquals(await call(standIn), expected);
    });
  }

  it("does not let an error of the function pass for one of the call", async () => {
    const { standIn, recorded } = await pair(() => {
      throw Object.assign(new Error("input validation failed"), { invalidInput: "x" });
    });
    const { outcome, ran } = await observe(standIn, recorded);
    assertEquals([(outcome as { status: string }).status, ran], ["not_approved", []]);
  });

  it("does not start the tool without an approval channel", async () => {
    const { authored, standIn, recorded } = await pair(() => admins);
    for (const target of [authored, standIn]) {
      await assertRejects(
        () => Promise.resolve(target.execute({ amount: 5 }, {})),
        Error,
        "no approval channel",
      );
      assertEquals(recorded.ran, []);
    }
  });

  it("asks about the exact input that runs", async () => {
    const { standIn, recorded } = await pair(({ input }: ToolApprovalContext) => {
      input.amount = 1;
      return admins;
    });
    const input = { amount: 500 };
    const result = standIn.execute(input, {
      requestToolApproval: (request) => {
        input.amount = 9;
        assertEquals(request.input, { amount: 500 });
        return Promise.resolve({ approved: true, outcome: "approved" });
      },
    });
    assertEquals(await result, "paid");
    assertEquals(recorded.ran, [{ amount: 500, note: "none" }]);
  });

  it("refuses arguments with a field named __proto__ without asking the function", async () => {
    for (const isolated of [false, true]) {
      const seen: string[] = [];
      const authored = dynamicTool(
        {
          id: "worker-approval-any",
          description: "Takes any input.",
          inputSchemaJson: { type: "object", additionalProperties: true },
          approval: () => {
            seen.push("asked");
            return "not-required";
          },
          execute: () => seen.push("ran"),
        } as unknown as Parameters<typeof dynamicTool>[0],
      );
      const target = isolated ? (await load({ authored })).authored as Tool : authored;
      await assertRejects(
        () => Promise.resolve(target.execute(JSON.parse('{"a":[{"__proto__":{"b":1}}]}'), {})),
        Error,
        'cannot contain a field named "__proto__"',
      );
      assertEquals(seen, []);
    }
  });

  it("refuses input that is not an object", async () => {
    const { standIn, recorded } = await pair(() => "not-required");
    for (const input of [null, [1], "text"]) {
      const { ran, decided } = await observe(standIn, recorded, input);
      assertEquals([ran, decided], [[], []]);
    }
  });

  it("keeps the answers of concurrent calls apart", async () => {
    const all = Promise.withResolvers<void>();
    let waiting = 0;
    const { standIn, recorded } = await pair(async ({ input, userId }: ToolApprovalContext) => {
      if (++waiting === 3) all.resolve();
      await all.promise;
      return input.amount === 1 && userId === "user-1" ? "not-required" : { denied: true };
    });
    const call = (amount: number, userId: string) =>
      Promise.resolve(standIn.execute({ amount }, { userId }));
    const results = await Promise.all([call(1, "user-1"), call(2, "user-1"), call(1, "user-2")]);
    assertEquals(
      results.map((result) => (result as { status?: string }).status ?? result),
      ["paid", "not_approved", "not_approved"],
    );
    assertEquals(recorded.ran, [{ amount: 1, note: "none" }]);
  });

  it("does not take an answer for a tool that asks in another way when it is called", async () => {
    const recorded: Recorded = { decided: [], ran: [] };
    const described = definePay(() => "not-required", recorded);
    const changed = tool({
      id: "worker-approval-pay",
      description: "Pay.",
      inputSchema: defineSchema((v) => v.object({ amount: v.number() }))(),
      approval: admins,
      execute: () => void recorded.ran.push("changed"),
    });
    const loaded = await load(
      { pay: described },
      [],
      (work, options) =>
        work.op === "call-tool"
          ? runWorkerAgentWork({
            module: { pay: changed },
            moduleId: "approval",
            input: JSON.parse(JSON.stringify(work)),
            signal: options?.signal ?? new AbortController().signal,
          })
          : undefined,
    );
    const { outcome, ran } = await observe(loaded.pay as Tool, recorded);
    assert(String(outcome).includes("cannot ask for an approval it did not declare"));
    assertEquals(ran, []);
  });

  it("sends the function what one process gives it, and no credential", async () => {
    const works: [WorkerAgentWorkInput, Options?][] = [];
    const { standIn, recorded } = await pair(() => "not-required", works);
    const context = { userId: "user-1", authToken: "private-value", runId: "run-1" };
    await observe(standIn, recorded, { amount: 5 }, context);
    const decide = works.filter(([{ op }]) => op === "decide-approval");
    assertEquals(decide.map(([work]) => JSON.parse(JSON.stringify(work))), [{
      op: "decide-approval",
      exportName: "authored",
      request: { toolName: "worker-approval-pay", input: { amount: 5 }, userId: "user-1" },
    }]);
    assertEquals(JSON.stringify(works.map(([work]) => work)).includes("private"), false);
  });

  it("asks offline in a test of the tool", async () => {
    const works: [WorkerAgentWorkInput, Options?][] = [];
    const { standIn, recorded } = await pair(() => "not-required", works);
    await observe(standIn, recorded);
    await observe(standIn, recorded, { amount: 5 }, { ...toolTestContext });
    assertEquals(
      works.filter(([{ op }]) => op === "decide-approval")
        .map(([, options]) => [options?.offline, Object.keys(options?.hostServices ?? {}).length]),
      [[false, 3], [true, 0]],
    );
  });

  it("publishes that the tool is gated", async () => {
    const { standIn } = await pair(() => "not-required");
    assertEquals(describeToolApproval(standIn.approval!), { perCall: true });
  });

  it("works for a dynamic tool, and refuses a tool that replaces the gated function", async () => {
    const ran: unknown[] = [];
    const gated = dynamicTool({
      id: "worker-approval-dynamic",
      description: "Pay.",
      inputSchema: defineSchema((v) => v.object({ amount: v.number() }))(),
      approval: ({ input }) => input.amount === 1 ? "not-required" : { denied: true },
      execute: (input) => {
        ran.push(input);
        return "paid";
      },
    });
    const loaded = await load({ gated, wrapped: { ...gated, execute: () => "ran" } });
    assertEquals(await (loaded.gated as Tool).execute({ amount: 1 }, {}), "paid");
    const denied = await (loaded.gated as Tool).execute({ amount: 2 }, {});
    assertEquals((denied as { status: string }).status, "not_approved");
    assertEquals(ran, [{ amount: 1 }]);
    await assertRejects(
      () => Promise.resolve((loaded.wrapped as Tool).execute({ amount: 1 }, {})),
      Error,
      "approval function",
    );
  });

  /** Runs an agent whose tool has the function, with the answers people gave. */
  async function runAgent(
    approval: unknown,
    settings: Partial<AgentConfig>,
    inWorker: boolean,
  ) {
    const recorded: Recorded = { decided: [], ran: [] };
    const authored = agent({
      id: "worker-approval-agent",
      model: "approval/model",
      system: "Start.",
      skills: false,
      tools: { pay: definePay(approval, recorded) },
      ...settings,
    });
    const target = inWorker ? (await load({ authored })).authored as Agent : authored;
    assertWorkerAgentSupported(target);
    registerModelProvider("approval", () =>
      scriptedModel([
        { toolCalls: [{ id: "call-1", name: "pay", input: { amount: 5 } }] },
        { text: "done" },
      ], { modelId: "approval/model" }));
    const asked: unknown[] = [];
    const requestToolApproval: ToolApprovalGate = ({ toolName, input, policy }) => {
      asked.push({ toolName, input, policy });
      return Promise.resolve({ approved: true, outcome: "approved" });
    };
    const answer = await target.generate({
      input: "Go",
      context: { userId: "user-1", requestToolApproval },
    });
    return { asked, ...recorded, results: answer.toolCalls.map(({ result }) => result) };
  }

  const rule = { toolApproval: [{ tools: ["pay"], approvers: [role("admin"), role("owner")] }] };
  for (
    const [name, answer, settings, asked, runs] of [
      ["no approval needed", "not-required", {}, 0, 1],
      ["no approval needed, under a rule of the agent", "not-required", rule, 1, 1],
      ["a policy, under a rule of the agent", admins, rule, 1, 1],
      ["a denial, under a rule of the agent", { denied: true }, rule, 0, 0],
      ["approvers the rule does not name", { approvers: [role("member")] }, rule, 0, 0],
    ] as [string, unknown, Partial<AgentConfig>, number, number][]
  ) {
    it(`gives an agent's call the same approval as one process for ${name}`, async () => {
      const expected = await runAgent(() => answer, settings, false);
      assertEquals([expected.asked.length, expected.ran.length], [asked, runs]);
      assertEquals(expected.decided.length, 1);
      assertEquals(await runAgent(() => answer, settings, true), expected);
    });
  }
});
