import "#veryfront/schemas/_test-setup.ts";
import {
  bindRemoteToolSourceToProject,
  bindRuntimeRemoteToolSourcesToCredentialOwner,
} from "#veryfront/agent/runtime/mcp-server-tool-sources.ts";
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
import { createToolsFromRemoteDefinitions } from "#veryfront/tool/remote-source-tools.ts";
import { createToolsFromHostDefinitions } from "#veryfront/tool/host-tools.ts";
import { MemoryBackend } from "#veryfront/workflow/backends/memory.ts";
import { createWorkflowApprovalGate } from "#veryfront/workflow/tool-approval-gate.ts";
import type { HostToolSet, RemoteToolSource, Tool, ToolExecutionContext } from "#veryfront/tool";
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

  describe("in layers that each may ask", () => {
    const owner = { approvers: [role("owner")] };
    const always = { approval: "always" as const, approvalPolicy: owner };
    const rules = snapshotAgentToolApprovalRules([{ tools: ["pay"], ...approval }], "a");

    interface Layered {
      tool?: Tool;
      source?: RemoteToolSource;
      rule?: boolean;
      context?: ToolExecutionContext;
      denied?: number;
      whileStarting?: () => Promise<void>;
    }

    /** Calls `pay` and tells, in order, which approvals were asked for and started, and whether it ran. */
    async function call(events: string[], layered: Layered) {
      let asked = 0;
      const starts = createApprovedToolStarts(async ({ approvalIds }) => {
        events.push(`start ${approvalIds.join()}`);
        await layered.whileStarting?.();
        return "confirmed";
      });
      const requestToolApproval = starts.gate(() => {
        events.push(`ask ${++asked}`);
        return Promise.resolve(
          asked === layered.denied
            ? { approved: false, outcome: "denied" }
            : { approved: true, outcome: "approved", approvalId: `${asked}` },
        );
      });
      const { source } = layered;
      const context = Object.assign(layered.context ?? {}, {
        toolCallId: "call-1",
        requestToolApproval,
      });
      await runWithToolCallOccurrences(() =>
        starts.run(() =>
          runWithToolCallOccurrenceDispatch({ id: "call-1" }, () =>
            executeConfiguredTool(
              "pay",
              {},
              { pay: source ? true : layered.tool! },
              context,
              source && ["pay"],
              source && [source],
              undefined,
              layered.rule ? { toolApprovalRules: rules } : undefined,
            ))
        )
      );
    }

    const gated = (execute: () => unknown, policy: unknown = owner) =>
      tool({ ...base, id: "pay", approval: policy, execute } as never) as Tool;
    const hosted = (definition: unknown) =>
      createToolsFromHostDefinitions({ pay: definition } as never).pay as Tool;
    const remote = (execute: () => unknown, perCall = false) => ({
      id: "remote",
      listTools: () =>
        Promise.resolve([{
          name: "pay",
          description: "Pay",
          parameters: { type: "object" },
          ...(perCall ? { approval: { perCall: true } } : {}),
        }]),
      executeTool: () => Promise.resolve(execute()),
    } as RemoteToolSource);

    const kinds: Record<string, (execute: () => unknown) => Layered> = {
      "a rule, over a host definition with its own schema, over a tool": (execute) => ({
        rule: true,
        tool: hosted({
          description: "Pay",
          inputSchemaJson: { type: "object" },
          execute: gated(execute).execute,
        }),
      }),
      "a rule, over a tool, over another tool": (execute) => ({
        rule: true,
        tool: tool({ ...base, id: "pay", execute: gated(execute).execute } as never) as Tool,
      }),
      "a server policy, over a tool that decides per call": (execute) => ({
        tool: hosted(
          wrapHostToolSetWithMcpPolicy(
            { pay: { ...gated(execute, () => approval) } } as never,
            always,
          ).pay,
        ),
      }),
      "two policies of one server": (execute) => ({
        source: wrapRemoteToolSourceWithMcpPolicy(
          wrapRemoteToolSourceWithMcpPolicy(remote(execute), always),
          { approval: "always", approvalPolicy: approval },
        ),
      }),
      "a rule, over an allow list, over a server policy": (execute) => ({
        rule: true,
        source: wrapRemoteToolSourceWithMcpPolicy(
          wrapRemoteToolSourceWithMcpPolicy(remote(execute, true), always),
          { allow: ["pay"] },
        ),
      }),
      "a rule, over a source bound to a project": (execute) => ({
        rule: true,
        source: bindRemoteToolSourceToProject(
          wrapRemoteToolSourceWithMcpPolicy(remote(execute, true), always),
          "project-1",
        ),
      }),
      "a rule, over the tool a source was turned into": (execute) => ({
        rule: true,
        tool: createToolsFromRemoteDefinitions(
          wrapRemoteToolSourceWithMcpPolicy(remote(execute, true), always),
          [{
            ...base,
            name: "pay",
            parameters: { type: "object" },
            approval: { perCall: true },
          }] as never,
        ).pay as Tool,
      }),
      "a rule, over a source bound to its credential owner": (execute) => ({
        rule: true,
        source: bindRuntimeRemoteToolSourcesToCredentialOwner(
          [wrapRemoteToolSourceWithMcpPolicy(remote(execute, true), always)],
          {},
        )![0],
      }),
    };
    for (const [name, layered] of Object.entries(kinds)) {
      it(`starts once, after the last approval: ${name}`, async () => {
        const events: string[] = [];
        await call(events, layered(() => events.push("ran")));
        assertEquals(events, ["ask 1", "ask 2", "start 1,2", "ran"]);
      });
      it(`starts nothing when the last approval is denied: ${name}`, async () => {
        const events: string[] = [];
        await call(events, { ...layered(() => events.push("ran")), denied: 2 });
        assertEquals(events, ["ask 1", "ask 2"]);
      });
    }

    const single: Record<string, (execute: () => unknown, policy?: never) => Layered> = {
      tool: (execute) => ({ tool: gated(execute) }),
      "host tool of a server": (execute, policy = always as never) => ({
        tool: hosted(
          wrapHostToolSetWithMcpPolicy({ pay: { ...base, execute } } as never, policy).pay,
        ),
      }),
      "tool of a source": (execute, policy = always as never) => ({
        source: wrapRemoteToolSourceWithMcpPolicy(remote(execute), policy),
      }),
    };
    for (const [name, layered] of Object.entries(single)) {
      it(`does not run once the run began to end during the confirmation: ${name}`, async () => {
        const events: string[] = [];
        const control = createTerminalRunControl({ runId: "run-1" });
        const written = Promise.withResolvers<unknown>();
        const finalize = control.bind({ runId: "run-1", toolCallId: "call-2" });
        admitTerminalDispatch(
          finalize,
          {
            callId: "call-2",
            callName: "finalize",
            agentId: "payer",
            turn: {},
            owner: [],
          } as never,
          () => Promise.resolve(),
        );
        let ending: Promise<unknown> | undefined;
        const whileStarting = async () => {
          const writing = Promise.withResolvers<void>();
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
        };
        const context = control.bind({ runId: "run-1" });
        await assertRejects(() =>
          call(events, { ...layered(() => events.push("ran")), whileStarting, context })
        );
        await ending;
        assertEquals(events, ["ask 1", "start 1", "ended"]);
      });
    }

    for (const name of ["host tool of a server", "tool of a source"]) {
      it(`starts a call that only a rule still has approved: ${name}`, async () => {
        const events: string[] = [];
        const policy: Record<string, unknown> = { ...always, approvalPolicy: approval };
        const layered = single[name]!(() => events.push("ran"), policy as never);
        policy.approval = "never";
        delete policy.approvalPolicy;
        await call(events, { ...layered, rule: true });
        assertEquals(events, ["ask 1", "start 1", "ran"]);
      });
    }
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

  for (const name of ["finalize", "finalize_run", "succeed_run", "fail_run"]) {
    for (const kind of ["project tool", "host MCP tool", "remote MCP tool"]) {
      it(`waits for the terminal writer after start confirmation: ${kind} named ${name}`, async () => {
        const events: string[] = [];
        const control = createTerminalRunControl({ runId: "run-1" });
        const writing = Promise.withResolvers<void>();
        const written = Promise.withResolvers<unknown>();
        const finalContext = control.bind({ runId: "run-1", toolCallId: "reused-call-id" });
        admitTerminalDispatch(finalContext, {
          callId: "reused-call-id",
          callName: "finalize",
          agentId: "payer",
          turn: {},
          owner: [],
        }, () => Promise.resolve());
        let ending: Promise<unknown> | undefined;
        const starts = createApprovedToolStarts(async () => {
          events.push("confirmed");
          ending = runWithToolCallOccurrenceDispatch(
            { id: "reused-call-id" },
            () =>
              executeTerminalRunTool(
                "finalize",
                { status: "completed", output: {} },
                finalContext,
                () => {
                  writing.resolve();
                  return written.promise;
                },
              ),
          ).catch(() => events.push("ended"));
          await writing.promise;
          written.resolve({ run: { run_id: "run-1", status: "completed", output: {} } });
          return "confirmed";
        });
        const requestToolApproval = starts.gate(() =>
          Promise.resolve({ approved: true, outcome: "approved", approvalId: "approval-1" })
        );
        const execute = () => {
          events.push("ran");
          return Promise.resolve("done");
        };
        const source = kind === "remote MCP tool"
          ? wrapRemoteToolSourceWithMcpPolicy({
            id: "project",
            listTools: () =>
              Promise.resolve([{
                name,
                description: "Project call",
                parameters: { type: "object" },
              }]),
            executeTool: execute,
          }, mcpPolicy)
          : undefined;
        const projectTool = kind === "host MCP tool"
          ? createToolsFromHostDefinitions(
            wrapHostToolSetWithMcpPolicy({ [name]: { ...base, execute } }, mcpPolicy),
          )[name] as Tool
          : tool({ ...base, id: name, approval, execute }) as Tool;
        const context = control.bind({
          runId: "run-1",
          toolCallId: "reused-call-id",
          requestToolApproval,
        });
        const result = runWithToolCallOccurrences(() =>
          starts.run(() =>
            runWithToolCallOccurrenceDispatch(
              { id: "reused-call-id" },
              () =>
                executeConfiguredTool(
                  name,
                  {},
                  { [name]: source ? true : projectTool },
                  context,
                  source && [name],
                  source && [source],
                ),
            )
          )
        );
        // Observe the result before asserting so the terminal response always settles.
        const outcome = await result.then(() => "ran", () => "stopped");
        await ending;
        assertEquals(outcome, "stopped");
        assertEquals(events, ["confirmed", "ended"]);
      });
    }
  }

  for (const scoped of [false, true]) {
    for (const projectBound of [false, true]) {
      it(`lets the terminal writer complete without self-wait, project-bound=${projectBound}, scoped=${scoped}`, async () => {
        const events: string[] = [];
        const starts = createApprovedToolStarts(() => {
          events.push("confirmed");
          return Promise.resolve("confirmed");
        });
        const approve = () =>
          Promise.resolve({
            approved: true,
            outcome: "approved" as const,
            approvalId: "approval-1",
          });
        const requestToolApproval = scoped ? starts.gate(approve) : approve;
        const policySource = markTrustedPlatformSource(wrapRemoteToolSourceWithMcpPolicy({
          id: "platform",
          listTools: () =>
            Promise.resolve([{
              name: "finalize",
              description: "Finish",
              parameters: { type: "object" },
            }]),
          executeTool: () => {
            events.push("written");
            return Promise.resolve({ run: { run_id: "run-1", status: "completed", output: {} } });
          },
        }, mcpPolicy));
        const source = projectBound
          ? bindRemoteToolSourceToProject(policySource, "project-1")
          : policySource;
        const control = createTerminalRunControl({ runId: "run-1" });
        const context = control.bind({
          runId: "run-1",
          toolCallId: "terminal",
          requestToolApproval,
        });
        admitTerminalDispatch(context, {
          callId: "terminal",
          callName: "finalize",
          agentId: "payer",
          turn: {},
          owner: [],
        }, () => Promise.resolve());
        const finalize = () =>
          executeConfiguredTool(
            "finalize",
            { status: "completed", output: {} },
            { finalize: true },
            context,
            ["finalize"],
            [source],
          );
        await assertRejects(
          () =>
            scoped
              ? runWithToolCallOccurrences(() =>
                starts.run(() => runWithToolCallOccurrenceDispatch({ id: "terminal" }, finalize))
              )
              : finalize(),
          Error,
          "Run is completed",
        );
        assertEquals(events, scoped ? ["confirmed", "written"] : ["written"]);
      });
    }
  }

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
