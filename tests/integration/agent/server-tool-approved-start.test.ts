import "#veryfront/schemas/_test-setup.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createEphemeralAgentWithRuntimeOptions } from "#veryfront/agent/factory.ts";
import { scriptedModel } from "#veryfront/agent/runtime/model-runtime.test-helpers.ts";
import {
  admitTerminalDispatch,
  createTerminalRunControl,
  executeTerminalRunTool,
} from "#veryfront/agent/runtime/terminal-run-control.ts";
import { markTrustedPlatformSource } from "#veryfront/tool/platform-source-provenance.ts";
import { executeConfiguredTool } from "#veryfront/agent/runtime/tool-helpers.ts";
import { snapshotAgentToolApprovalRules } from "#veryfront/agent/tool-approval-rules.ts";
import {
  runWithToolCallOccurrenceDispatch,
  runWithToolCallOccurrences,
} from "#veryfront/runtime/tool-call-occurrence.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import {
  wrapHostToolSetWithMcpPolicy,
  wrapRemoteToolSourceWithMcpPolicy,
} from "#veryfront/agent/mcp-tool-policy.ts";
import { createToolsFromHostDefinitions } from "#veryfront/tool/host-tools.ts";
import { MemoryBackend } from "#veryfront/workflow/backends/memory.ts";
import { createWorkflowApprovalGate } from "#veryfront/workflow/tool-approval-gate.ts";
import type { HostToolSet, RemoteToolSource, Tool } from "#veryfront/tool";
import { role, type ToolApprovalGate } from "#veryfront/tool/approval.ts";
import { createInputRequestApprovalGate } from "#veryfront/tool/approval-input-request-gate.ts";
import { createCallbackApprovalGate } from "#veryfront/tool/approval-callback-gate.ts";
import { createApprovedToolStarts } from "#veryfront/tool/approval-start-gate.ts";
import { dynamicTool, tool } from "#veryfront/tool/factory.ts";

const approval = { approvers: [role("admin")] };
const inputSchema = defineSchema((v) => v.object({}))();
const base = { description: "Pay", inputSchema };

type Kind =
  | "tool"
  | "ruled tool"
  | "dynamic tool"
  | "plain tool"
  | "host definition"
  | "ruled host definition"
  | "host tool of an MCP server"
  | "remote tool"
  | "tool of an MCP server"
  | "ruled tool of an MCP server"
  | "free tool";

const mcpPolicy = { approval: "always" as const, approvalPolicy: approval };

/** Calls one tool of `kind` in a run and returns, in order, what happened. */
async function callTool(kind: Kind, answer: "confirmed" | "refused"): Promise<string[]> {
  const events: string[] = [];
  const execute = () => {
    events.push("ran");
    return Promise.resolve("done");
  };
  const starts = createApprovedToolStarts(({ approvalIds }) => {
    events.push(`start ${approvalIds.length}`);
    return Promise.resolve(answer);
  });
  const gate: ToolApprovalGate = starts.gate(() => {
    events.push("approved");
    return Promise.resolve({ approved: true, outcome: "approved", approvalId: "approval-1" });
  });
  const host = (definitions: HostToolSet) =>
    createToolsFromHostDefinitions(definitions).pay as Tool;
  const tools: Partial<Record<Kind, Tool>> = {
    "tool": tool({ ...base, id: "pay", approval, execute }) as Tool,
    "ruled tool": tool({ ...base, id: "pay", execute }) as Tool,
    "dynamic tool": dynamicTool({ ...base, id: "pay", approval, execute }) as Tool,
    "plain tool": { ...base, id: "pay", type: "function", execute } as Tool,
    "host definition": host({ pay: { ...base, approval, execute } }),
    "ruled host definition": host({ pay: { ...base, approval, execute } }),
    "host tool of an MCP server": host(
      wrapHostToolSetWithMcpPolicy({ pay: { ...base, execute } }, mcpPolicy),
    ),
    "free tool": tool({ ...base, id: "pay", execute }) as Tool,
  };
  const plainSource: RemoteToolSource = {
    id: "remote",
    listTools: () =>
      Promise.resolve([{ name: "pay", description: "Pay", parameters: { type: "object" } }]),
    executeTool: execute,
  };
  const remote = kind === "remote tool" || kind.endsWith("tool of an MCP server") &&
      !kind.startsWith("host");
  const source = kind === "remote tool"
    ? plainSource
    : wrapRemoteToolSourceWithMcpPolicy(plainSource, mcpPolicy);
  const ruled = kind.startsWith("ruled") || kind === "plain tool" || kind === "remote tool";
  const call = () =>
    executeConfiguredTool(
      "pay",
      {},
      { pay: remote ? true : tools[kind]! },
      { toolCallId: "call-1", requestToolApproval: gate },
      remote ? ["pay"] : undefined,
      remote ? [source] : undefined,
      undefined,
      ruled
        ? {
          toolApprovalRules: snapshotAgentToolApprovalRules([{ tools: ["pay"], ...approval }], "a"),
        }
        : undefined,
    );
  const running = runWithToolCallOccurrences(() =>
    starts.run(() => runWithToolCallOccurrenceDispatch({ id: "call-1" }, call))
  );
  if (answer === "refused" && kind !== "free tool") {
    await assertRejects(() => running, Error, "was not started");
  } else await running;
  return events;
}

describe("an approved tool that runs in the server", () => {
  const kinds: Kind[] = [
    "tool",
    "ruled tool",
    "dynamic tool",
    "plain tool",
    "host definition",
    "ruled host definition",
    "host tool of an MCP server",
    "remote tool",
    "tool of an MCP server",
    "ruled tool of an MCP server",
  ];
  for (const kind of kinds) {
    it(`starts once its start is confirmed: ${kind}`, async () => {
      assertEquals(await callTool(kind, "confirmed"), ["approved", "start 1", "ran"]);
    });

    it(`does not start without the confirmation: ${kind}`, async () => {
      assertEquals(await callTool(kind, "refused"), ["approved", "start 1"]);
    });
  }

  it("asks nothing for a call nobody had to approve", async () => {
    assertEquals(await callTool("free tool", "refused"), ["ran"]);
  });

  describe("whose approvals the app keeps", () => {
    const callback = () =>
      createCallbackApprovalGate({
        requester: "maker@example.com",
        resolveApprovers: () => ["checker@example.com"],
        open: () => "ticket-1",
        wait: () => Promise.resolve({ approved: true, responder: "checker@example.com" }),
      });
    const gates: [string, () => ToolApprovalGate][] = [
      ["a callback gate", callback],
      [
        "the app's own function",
        () => () => Promise.resolve({ approved: true, outcome: "approved" }),
      ],
    ];
    const run = async (gate: ToolApprovalGate, gated: "tool" | "rule" | "none") => {
      // The process confirms the starts of other runs by now.
      createApprovedToolStarts(() => Promise.resolve("refused"));
      const ran: string[] = [];
      const execute = () => ran.push("ran");
      const pay = gated === "tool"
        ? tool({ ...base, id: "pay", approval, execute })
        : tool({ ...base, id: "pay", execute });
      await executeConfiguredTool(
        "pay",
        {},
        { pay: pay as Tool },
        { toolCallId: "call-1", requestToolApproval: gate },
        undefined,
        undefined,
        undefined,
        gated === "rule"
          ? {
            toolApprovalRules: snapshotAgentToolApprovalRules(
              [{ tools: ["pay"], ...approval }],
              "a",
            ),
          }
          : undefined,
      );
      return ran;
    };
    for (const [name, gate] of gates) {
      for (const gated of ["tool", "rule", "none"] as const) {
        it(`runs as before with ${name}, approval of: ${gated}`, async () => {
          assertEquals(await run(gate(), gated), ["ran"]);
        });
      }
      it(`runs inside a run that confirms its own starts, with ${name}`, async () => {
        const starts = createApprovedToolStarts(() => Promise.resolve("refused"));
        const nested = () =>
          runWithToolCallOccurrenceDispatch({ id: "call-1" }, () => run(gate(), "tool"));
        assertEquals(await runWithToolCallOccurrences(() => starts.run(nested)), ["ran"]);
      });
    }

    it("runs a free tool of a workflow step", async () => {
      const gate = createWorkflowApprovalGate({ backend: new MemoryBackend() });
      assertEquals(await run(gate.forRun({ requester: "maker@example.com" }), "none"), ["ran"]);
    });
  });

  describe("with two approvals that do not cover each other", () => {
    const owner = { approvers: [role("owner")] };
    const remote = (execute: () => Promise<unknown>) =>
      wrapRemoteToolSourceWithMcpPolicy({
        id: "remote",
        // An approval decided per call is asked by the source itself.
        listTools: () =>
          Promise.resolve([{
            name: "pay",
            description: "Pay",
            parameters: { type: "object" },
            approval: { perCall: true },
          }]),
        executeTool: execute,
      } as RemoteToolSource, { approval: "always", approvalPolicy: owner });
    const definition = (execute: () => Promise<unknown>) =>
      wrapHostToolSetWithMcpPolicy(
        { pay: { ...base, approval, execute } },
        { approval: "always", approvalPolicy: owner },
      );
    for (const kind of ["source", "host definition"] as const) {
      for (const second of ["approved", "denied"] as const) {
        it(`starts once, after the last one was ${second}: ${kind}`, async () => {
          const events: string[] = [];
          const execute = () => Promise.resolve(events.push("ran"));
          const starts = createApprovedToolStarts(({ approvalIds }) => {
            events.push(`start ${approvalIds.join()}`);
            return Promise.resolve("confirmed");
          });
          let asked = 0;
          const requestToolApproval = starts.gate(() =>
            Promise.resolve(
              ++asked === 1 || second === "approved"
                ? { approved: true, outcome: "approved", approvalId: `approval-${asked}` }
                : { approved: false, outcome: "denied" },
            )
          );
          const local = kind === "host definition";
          await runWithToolCallOccurrences(() =>
            starts.run(() =>
              runWithToolCallOccurrenceDispatch({ id: "call-1" }, () =>
                executeConfiguredTool(
                  "pay",
                  {},
                  {
                    pay: local
                      ? createToolsFromHostDefinitions(definition(execute)).pay as Tool
                      : true,
                  },
                  { toolCallId: "call-1", requestToolApproval },
                  local ? undefined : ["pay"],
                  local ? undefined : [remote(execute)],
                  undefined,
                  local ? undefined : {
                    toolApprovalRules: snapshotAgentToolApprovalRules(
                      [{ tools: ["pay"], ...approval }],
                      "a",
                    ),
                  },
                ))
            )
          );
          assertEquals(asked, 2);
          assertEquals(events, second === "approved" ? ["start approval-1,approval-2", "ran"] : []);
        });
      }
    }
  });

  it("does not run once the run began to end during the confirmation", async () => {
    const events: string[] = [];
    const control = createTerminalRunControl({ runId: "run-1" });
    const written = Promise.withResolvers<unknown>();
    const writing = Promise.withResolvers<void>();
    const finalize = control.bind({ runId: "run-1", toolCallId: "call-2" });
    admitTerminalDispatch(
      finalize,
      { callId: "call-2", callName: "finalize", agentId: "payer", turn: {}, owner: [] } as never,
      () => Promise.resolve(),
    );
    let ending: Promise<unknown> | undefined;
    const starts = createApprovedToolStarts(async () => {
      ending = executeTerminalRunTool(
        "finalize",
        { status: "completed", output: {} },
        finalize,
        () => {
          writing.resolve();
          return written.promise;
        },
      ).catch(() => events.push("ended"));
      await writing.promise;
      setTimeout(() => written.resolve({ unrecognized: true }), 5);
      return "confirmed";
    });
    const requestToolApproval = starts.gate(() =>
      Promise.resolve({ approved: true, outcome: "approved", approvalId: "approval-1" })
    );
    const pay = tool({ ...base, id: "pay", approval, execute: () => events.push("ran") }) as Tool;
    const context = control.bind({ runId: "run-1", toolCallId: "call-1", requestToolApproval });
    await assertRejects(() =>
      runWithToolCallOccurrences(() =>
        starts.run(() =>
          runWithToolCallOccurrenceDispatch(
            { id: "call-1" },
            () => executeConfiguredTool("pay", {}, { pay }, context),
          )
        )
      )
    );
    await ending;
    assertEquals(events, ["ended"]);
  });

  it("starts a call of an agent that another tool generates with", async () => {
    const events: string[] = [];
    const starts = createApprovedToolStarts(({ approvalIds }) => {
      events.push(`start ${approvalIds.join()}`);
      return Promise.resolve("confirmed");
    });
    const requestToolApproval = starts.gate(() =>
      Promise.resolve({ approved: true, outcome: "approved", approvalId: "approval-1" })
    );
    const pay = tool({ ...base, id: "pay", approval, execute: () => events.push("ran") });
    const model = scriptedModel([
      { toolCalls: [{ id: "inner-call", name: "pay", input: {} }] },
      { text: "paid" },
    ], { only: "generate" });
    const assistant = createEphemeralAgentWithRuntimeOptions({
      id: "payer",
      model: "anthropic/claude-sonnet-4-5",
      system: "Pay.",
      skills: false,
      tools: { pay },
      resolveModelTransport: () => Promise.resolve({ model }),
    }, {});
    await runWithToolCallOccurrences(() =>
      starts.run(() =>
        runWithToolCallOccurrenceDispatch(
          { id: "outer-call" },
          () => assistant.generate({ input: "pay", context: { requestToolApproval } }),
        )
      )
    );
    assertEquals(events, ["start approval-1", "ran"]);
  });

  it("does not run outside its run when the app wrapped the gate", async () => {
    const ran: string[] = [];
    const starts = createApprovedToolStarts(() => Promise.resolve("confirmed"));
    const gate = starts.gate(() =>
      Promise.resolve({ approved: true, outcome: "approved", approvalId: "approval-1" })
    );
    const requestToolApproval = await runWithToolCallOccurrences(() =>
      starts.run(() =>
        runWithToolCallOccurrenceDispatch(
          { id: "call-1" },
          () =>
            AsyncLocalStorage.bind((...request: Parameters<ToolApprovalGate>) => gate(...request)),
        )
      )
    );
    const pay = tool({ ...base, id: "pay", approval, execute: () => ran.push("ran") }) as Tool;
    await assertRejects(
      () =>
        executeConfiguredTool("pay", {}, { pay }, { toolCallId: "call-1", requestToolApproval }),
      Error,
      "cannot tell whether it was approved",
    );
    assertEquals(ran, []);
  });

  it("does not run under another call id on a copy of the approval", async () => {
    const ran: string[] = [];
    const starts = createApprovedToolStarts(() => Promise.resolve("confirmed"));
    const gate = starts.gate(() =>
      Promise.resolve({ approved: true, outcome: "approved", approvalId: "approval-1" })
    );
    const pay = tool({ ...base, id: "pay", approval, execute: () => ran.push("ran") }) as Tool;
    const nested = () =>
      pay.execute({}, {
        toolCallId: "the-app's-own-id",
        requestToolApproval: async (request, signal) => ({
          ...await gate({ ...request, toolCallId: "call-1" }, signal),
        }),
      });
    await assertRejects(
      () =>
        runWithToolCallOccurrences(() =>
          starts.run(() => runWithToolCallOccurrenceDispatch({ id: "call-1" }, nested))
        ),
      Error,
      "cannot tell whether it was approved",
    );
    assertEquals(ran, []);
  });

  it("runs a tool the app calls itself under its own gate, inside a run", async () => {
    const ran: string[] = [];
    const starts = createApprovedToolStarts(() => Promise.resolve("refused"));
    const pay = tool({ ...base, id: "pay", approval, execute: () => ran.push("ran") }) as Tool;
    await runWithToolCallOccurrences(() =>
      starts.run(() =>
        runWithToolCallOccurrenceDispatch({ id: "call-1" }, () =>
          pay.execute({}, {
            toolCallId: "the-app's-own-id",
            requestToolApproval: () => Promise.resolve({ approved: true, outcome: "approved" }),
          }))
      )
    );
    assertEquals(ran, ["ran"]);
  });

  it("tells a refused start of finalize apart from an unknown outcome", async () => {
    let sent = 0;
    const starts = createApprovedToolStarts(() => Promise.resolve("refused"));
    const requestToolApproval = starts.gate(() =>
      Promise.resolve({ approved: true, outcome: "approved", approvalId: "approval-1" })
    );
    const source = markTrustedPlatformSource(wrapRemoteToolSourceWithMcpPolicy({
      id: "platform",
      listTools: () =>
        Promise.resolve([{
          name: "finalize",
          description: "Finish",
          parameters: { type: "object" },
        }]),
      executeTool: () => Promise.resolve(++sent),
    }, mcpPolicy));
    const control = createTerminalRunControl({ runId: "run-1" });
    const context = control.bind({ runId: "run-1", toolCallId: "call-1", requestToolApproval });
    admitTerminalDispatch(
      context,
      { callId: "call-1", callName: "finalize", agentId: "payer", turn: {}, owner: [] } as never,
      () => Promise.resolve(),
    );
    await assertRejects(
      () =>
        runWithToolCallOccurrences(() =>
          starts.run(() =>
            runWithToolCallOccurrenceDispatch({ id: "call-1" }, () =>
              executeConfiguredTool(
                "finalize",
                { status: "completed", output: {} },
                { finalize: true },
                context,
                ["finalize"],
                [source],
              ))
          )
        ),
      Error,
      "was not started",
    );
    assertEquals([sent, control.signal.aborted], [0, false]);
  });

  it("does not run with a platform approval that is not tracked", async () => {
    createApprovedToolStarts(() => Promise.resolve("confirmed"));
    const pay = tool({ ...base, id: "pay", execute: () => "done" }) as Tool;
    const requestToolApproval = createInputRequestApprovalGate({
      apiUrl: "https://api.example.com",
      runId: "11111111-1111-4111-8111-111111111111",
      authToken: "run-token",
      fetch: () => Promise.resolve(Response.json({ data: [] })),
    });
    await assertRejects(
      () =>
        executeConfiguredTool("pay", {}, { pay }, { toolCallId: "call-1", requestToolApproval }),
      Error,
      "cannot tell whether it was approved",
    );
  });
});
