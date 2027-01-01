import {
  PROJECT_TOOL_APPROVAL_DECISION,
  PROJECT_TOOL_APPROVAL_REQUEST,
} from "./project-tool-approval.ts";
import {
  type HostedPersonAction,
  PROJECT_PERSON_ACTION_DECLARATIONS,
  PROJECT_PERSON_ACTION_REQUEST,
  PROJECT_PERSON_ACTION_RESULT,
} from "./project-person-action.ts";
import { __subscribeLogRecordEmitter, type LogEntry } from "#veryfront/utils/logger/logger.ts";
import { PersonActionError } from "#veryfront/tool/as-person.ts";
import {
  type AdmitExecutorToolCall,
  bindToolCallAdmissionOwner,
} from "#veryfront/runtime/tool-call-admission-dispatch.ts";
import {
  registerHostedPersonActionCapability,
} from "#veryfront/agent/service/person-action-broker.ts";
import { createExecutorToolBroker } from "#veryfront/agent/hosted/executor-tool-bridge.ts";
import "#veryfront/schemas/_test-setup.ts";
import { getHostedPersonActionCapability } from "#veryfront/agent/hosted/person-action-capability.ts";
import { assert, assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { defineSchema, type JsonValue } from "#veryfront/schemas/index.ts";
import { tool } from "#veryfront/tool/factory.ts";
import type { Tool, ToolConfig, ToolExecutionContext } from "#veryfront/tool/types.ts";
import { list } from "#veryfront/tool/approval.ts";
import { executorToolBytes } from "./executor-tool-schema.ts";
import {
  createExecutorChannel,
  type ExecutorOperation,
} from "#veryfront/agent/executor/channel.ts";
import {
  createExecutorProjectToolOperations,
  createExecutorProjectToolSource,
  type ExecutorProjectToolContext,
} from "#veryfront/agent/hosted/executor-project-tools.ts";

const binding = {
  allocationId: "synthetic-allocation",
  generation: 1,
  invocationId: "synthetic-invocation",
};
const fixed = { agentId: "coder", runId: "synthetic-run", projectId: "synthetic-project" };
const projectContext: ExecutorProjectToolContext = {
  agentId: fixed.agentId,
  projectId: fixed.projectId,
  execution: { kind: "canonical", runId: fixed.runId },
};
const correlation = { toolCallId: "synthetic-call", progressToken: "synthetic-progress" };
const inputSchema = defineSchema((v) => v.object({ query: v.string() }))();

function pair(operations: ReadonlyMap<string, ExecutorOperation>) {
  const wire: string[] = [];
  const capture = () =>
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        wire.push(new TextDecoder().decode(chunk));
        controller.enqueue(chunk);
      },
    });
  const forward = capture();
  const backward = capture();
  const trusted = createExecutorChannel({
    binding,
    transport: { readable: backward.readable, writable: forward.writable },
  });
  const project = createExecutorChannel({
    binding,
    operations,
    transport: { readable: forward.readable, writable: backward.writable },
  });
  return {
    trusted,
    project,
    wire,
    async close() {
      trusted.close();
      await Promise.all([trusted.settled, project.settled]);
    },
  };
}

function fixture(
  execute: Tool["execute"] = (args) => Promise.resolve(args),
  overrides: Partial<Parameters<typeof createExecutorProjectToolOperations>[0]> = {},
) {
  const lifetime = new AbortController();
  let revoked = false;
  const assertActive = () => {
    if (revoked) throw new TypeError("Synthetic revoked scope");
  };
  const registered = tool({ id: "inspect", description: "Inspect a query", inputSchema, execute });
  const tools = new Map([["inspect", registered]]);
  const allowedToolNames = new Set(["inspect"]);
  const context = { ...projectContext };
  const operations = createExecutorProjectToolOperations({
    scope: { binding, signal: lifetime.signal, assertActive },
    context,
    tools,
    allowedToolNames,
    maxCalls: 32,
    maxConcurrent: 2,
    ...overrides,
  });
  const channels = pair(operations);
  return {
    ...channels,
    lifetime,
    context,
    tools,
    allowedToolNames,
    registered,
    operations,
    revoke() {
      revoked = true;
    },
    source(options: Partial<Parameters<typeof createExecutorProjectToolSource>[0]> = {}) {
      return createExecutorProjectToolSource({
        channel: channels.trusted,
        signal: lifetime.signal,
        context: { ...projectContext },
        allowedToolNames: new Set(["inspect"]),
        assertActive,
        ...options,
      });
    },
  };
}

/** An admission writer that records each call it admits and answers its receipt. */
function recordingAdmissionWriter(
  admitted: { occurrenceId: string; toolCallId: string }[],
  runId: string,
  projectId: string,
): AdmitExecutorToolCall {
  return (call) => {
    admitted.push(call);
    return Promise.resolve({
      occurrenceId: call.occurrenceId,
      admissionEventId: "41",
      startEventId: "40",
      toolCallId: call.toolCallId,
      publicToolCallId: "public-call-1",
      projectId,
      runId,
    });
  };
}

describe("executor project tools", () => {
  it("isolates console lines from overlapping runs across the executor channel", async () => {
    const lines: LogEntry[] = [];
    const unsubscribe = __subscribeLogRecordEmitter((line) => {
      if (line.event_kind === "route_console") lines.push(line);
    });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const other: ExecutorProjectToolContext = {
      ...projectContext,
      projectId: "other-project",
      execution: { kind: "canonical", runId: "other-run" },
    };
    const first = fixture(async () => {
      console.warn("first start");
      entered.resolve();
      await release.promise;
      console.error("first end");
      return 1;
    });
    const lookup = tool({
      id: "lookup",
      description: "Look up a query",
      inputSchema,
      execute() {
        console.error("second");
        return 2;
      },
    });
    const allowedToolNames = new Set(["lookup"]);
    const second = fixture(undefined, {
      tools: new Map([["lookup", lookup]]),
      allowedToolNames,
      context: other,
    });
    try {
      const a = await first.source();
      const b = await second.source({ context: other, allowedToolNames });
      const pending = a.executeTool("inspect", { query: "private input" }, correlation);
      await entered.promise;
      assertEquals(await b.executeTool("lookup", { query: "other input" }, correlation), 2);
      release.resolve();
      assertEquals(await pending, 1);
      assertEquals(
        lines.map((line) => [
          line.message,
          line.project_id,
          line.run_id,
          line.tool_name,
          line.level,
          line.user_visible,
        ]).sort(),
        [
          ["first end", fixed.projectId, fixed.runId, "inspect", "error", "true"],
          ["first start", fixed.projectId, fixed.runId, "inspect", "warn", "true"],
          ["second", "other-project", "other-run", "lookup", "error", "true"],
        ],
      );
      assert(!JSON.stringify(lines).includes("input"));
      assert(first.wire.join("").includes("first end"));
      assert(!second.wire.join("").includes("first end"));
    } finally {
      release.resolve();
      unsubscribe();
      await Promise.all([first.close(), second.close()]);
    }
  });

  it("delivers a throwing tool's last line without spending its progress budget", async () => {
    const lines: string[] = [];
    const progress: unknown[] = [];
    const unsubscribe = __subscribeLogRecordEmitter((line) => {
      if (line.event_kind === "route_console") lines.push(line.message);
    });
    const f = fixture(async (_args, context) => {
      console.info("starting");
      await context!.publishDataEvent!({ type: "step", data: { step: 1 } });
      console.error("failed", { password: "private-value" });
      throw new Error("tool error");
    }, { limits: { maxProgressEvents: 1 } });
    try {
      const source = await f.source({ limits: { maxProgressEvents: 1 } });
      await assertRejects(() =>
        source.executeTool("inspect", { query: "input" }, {
          ...correlation,
          publishDataEvent: (event) => {
            progress.push(event);
          },
        })
      );
      assertEquals(progress, [{ type: "step", data: { step: 1 } }]);
      assertEquals(lines, ["starting", 'failed {"password":[REDACTED]}']);
      assert(!f.wire.join("").includes("private-value"));
    } finally {
      unsubscribe();
      await f.close();
    }
  });

  it("shares host admission while project work is active and after cancellation until retirement", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const f = fixture(async () => {
      entered.resolve();
      await release.promise;
      return { ok: true };
    });
    let hostCalls = 0;
    const source = await f.source();
    const host = createExecutorToolBroker({
      scope: { binding, signal: f.lifetime.signal, assertActive() {} },
      maxCalls: 32,
      maxConcurrent: 1,
      sources: new Map([["host", {
        allowedToolNames: new Set(["host-probe"]),
        context: {},
        source: {
          id: "host",
          listTools: () => Promise.resolve([]),
          executeTool: () => {
            hostCalls++;
            return Promise.resolve({ ok: true });
          },
        },
      }], [source.id, {
        source,
        allowedToolNames: new Set(["inspect"]),
        context: { ...fixed, runIdBindsToolAuthorization: true },
        retired: f.project.settled,
      }]]),
    });
    const execute = host.get("tool.execute");
    assert(execute?.mode === "stream");
    const callHost = () =>
      Array.fromAsync(execute.handle({
        sourceId: "host",
        toolName: "host-probe",
        toolCallId: "host-call",
        args: {},
      }, { binding, signal: f.lifetime.signal, deadline: Date.now() + 10_000 }));
    let pending: Promise<unknown> | undefined;
    try {
      const cancellation = new AbortController();
      pending = Array.fromAsync(execute.handle({
        sourceId: source.id,
        toolName: "inspect",
        args: { query: "hello" },
        ...correlation,
      }, { binding, signal: cancellation.signal, deadline: Date.now() + 10_000 }));
      void pending.catch(() => {});
      await entered.promise;
      assertEquals(await callHost(), [{ type: "failure", code: "RESOURCE_LIMIT_EXCEEDED" }]);
      cancellation.abort();
      await assertRejects(() => pending!);
      assertEquals(await callHost(), [{ type: "failure", code: "RESOURCE_LIMIT_EXCEEDED" }]);
      assertEquals(hostCalls, 0);
      release.resolve();
      await f.close();
      assertEquals(await callHost(), [{ type: "result", result: { ok: true } }]);
      assertEquals(hostCalls, 1);
    } finally {
      release.resolve();
      await pending?.catch(() => {});
      await f.close();
    }
  });

  it("preserves fixed user and project scope and only the current call's skill data", async () => {
    const scope = {
      ...projectContext,
      userId: "synthetic-user",
      projectSlug: "synthetic-slug",
      branch: "synthetic-branch",
    };
    const observed: ToolExecutionContext[] = [];
    const f = fixture(async (_args, context) => {
      assert(context);
      observed.push(context);
      return null;
    }, { context: scope });
    try {
      const source = await f.source({ context: scope });
      // Neither adapter may keep reading mutable installation authority.
      scope.userId = "changed-user";
      scope.projectSlug = "changed-slug";
      scope.branch = "changed-branch";
      const active = {
        activeSkillId: "inspect-skill",
        activeSkillToolAvailability: {
          hasActiveSkill: true,
          references: ["references/guide.md", "resources/example.json", "assets/icon.svg"],
          scripts: ["scripts/inspect.ts"],
        },
      };
      const inactive = {
        activeSkillToolAvailability: { hasActiveSkill: false, references: [], scripts: [] },
      };
      const skillContexts: ToolExecutionContext[] = [active, inactive, {}];
      for (const current of skillContexts) {
        const context: ToolExecutionContext = { ...correlation, ...current };
        Object.defineProperty(context, "authToken", {
          enumerable: true,
          get() {
            throw new Error("Credentials must not be read");
          },
        });
        await source.executeTool("inspect", { query: "hello" }, context);
        const result = observed.at(-1)!;
        assertEquals(result.userId, "synthetic-user");
        assertEquals(result.projectSlug, "synthetic-slug");
        assertEquals(result.branch, "synthetic-branch");
        assertEquals(result.activeSkillId, current.activeSkillId);
        assertEquals(result.activeSkillToolAvailability, current.activeSkillToolAvailability);
        assert(!Object.hasOwn(result, "authToken"));
      }
      const before = f.wire.length;
      for (const key of ["userId", "projectSlug", "branch"]) {
        await assertRejects(() =>
          source.executeTool("inspect", { query: "hello" }, {
            ...correlation,
            [key]: "other",
          })
        );
        await assertRejects(() => source.listTools({ [key]: "other" }));
      }
      assertEquals(f.wire.length, before);
      assertEquals(observed.length, 3);
      assert(!f.wire.join("").includes("authToken"));
    } finally {
      await f.close();
    }
  });

  it("charges aliases, source frames and definitions to one metadata budget", async () => {
    for (const includeAliases of [false, true]) {
      const f = fixture();
      try {
        const list = f.operations.get("tool.list");
        assert(list?.mode === "stream");
        const frames = await Array.fromAsync(list.handle({ sourceId: "project" }, {
          binding,
          signal: f.lifetime.signal,
          deadline: Date.now() + 10_000,
        }));
        const definition = frames[0]!;
        const catalogBytes = executorToolBytes({ type: "source", sourceId: "project" }) +
          executorToolBytes(definition);
        const aliasBytes = executorToolBytes({ agentId: fixed.agentId, aliases: [] });
        const pending = f.source({
          limits: { maxMetadataBytes: catalogBytes + (includeAliases ? aliasBytes : 0) },
        });
        if (includeAliases) {
          const source = await pending;
          assertEquals(source.aliasMetadataBytes, aliasBytes);
          assert(Object.isFrozen(source));
          assertEquals((await source.listTools()).length, 1);
        } else await assertRejects(() => pending, TypeError);
      } finally {
        await f.close();
      }
    }
  });

  it("executes through the channel with only fixed identity and local call adapters", async () => {
    let executions = 0;
    const f = fixture(async (args, context) => {
      executions++;
      assert(context?.abortSignal instanceof AbortSignal);
      assertEquals(typeof context.publishDataEvent, "function");
      return {
        query: args.query,
        fields: Object.keys(context).sort(),
        agentId: context.agentId,
        runId: context.runId,
        runIdBindsToolAuthorization: context.runIdBindsToolAuthorization,
        projectId: context.projectId,
        toolCallId: context.toolCallId,
        progressToken: context.progressToken,
      };
    });
    try {
      assertEquals([...f.operations.keys()], [
        "tool.sources",
        "tool.list",
        "tool.execute",
        "project.tool-aliases",
        PROJECT_PERSON_ACTION_DECLARATIONS,
        "project.tool-console",
        PROJECT_TOOL_APPROVAL_DECISION,
        PROJECT_TOOL_APPROVAL_REQUEST,
        PROJECT_PERSON_ACTION_REQUEST,
        PROJECT_PERSON_ACTION_RESULT,
      ]);
      // The new receiver cannot authorize or execute anything without a live request nonce.
      await assertRejects(() =>
        f.trusted.request(PROJECT_TOOL_APPROVAL_DECISION, {
          approvalRequestId: crypto.randomUUID(),
          decision: { approved: true, outcome: "approved" },
        })
      );
      assertEquals(executions, 0);
      const source = await f.source();
      assertEquals(source.id, "project");
      assertEquals((await source.listTools()).map((item) => item.name), ["inspect"]);
      const context: ToolExecutionContext = {
        ...fixed,
        ...correlation,
        authToken: "<TOKEN>",
        unrelatedPrivateField: "<REDACTED>",
      };
      Object.defineProperty(context, "privateGetter", {
        enumerable: true,
        get() {
          throw new Error("Private context read");
        },
      });
      assertEquals(await source.executeTool("inspect", { query: "hello" }, context), {
        query: "hello",
        fields: [
          "abortSignal",
          "agentId",
          "progressToken",
          "projectId",
          "publishDataEvent",
          "runId",
          "runIdBindsToolAuthorization",
          "signal",
          "toolCallId",
        ],
        ...fixed,
        ...correlation,
        runIdBindsToolAuthorization: true,
      });
      assertEquals(executions, 1);
      for (
        const marker of [
          "<TOKEN>",
          "<REDACTED>",
          "authToken",
          "unrelatedPrivateField",
          "privateGetter",
        ]
      ) {
        assert(!f.wire.join("").includes(marker));
      }
      await assertRejects(() => source.executeTool("inspect", { query: 7 }, correlation));
      assertEquals(executions, 1);
    } finally {
      await f.close();
    }
  });

  it("gives asPerson only to a tool that declared actsForPerson, when the host opened person actions", async () => {
    const seen: Record<string, unknown> = {};
    const personTool = tool({
      id: "find-projects",
      description: "Find the person's projects",
      inputSchema,
      actsForPerson: ["projects.search"],
      async execute(args, context) {
        seen[args.query] = context?.asPerson?.capabilities;
        if (!context?.asPerson) return { asPerson: false };
        const answer = await context.asPerson.request({
          capability: "projects.search",
          method: "GET",
          path: "/projects",
        });
        const refused = await context.asPerson.request({
          capability: "schedules.pause" as never,
          method: "POST",
          path: "/schedules/s-1/pause",
        }).catch((error: PersonActionError) => error.code);
        return { answer, refused };
      },
    });
    const plainTool = tool({
      id: "plain",
      description: "Plain",
      inputSchema,
      execute: (_args, context) => ({ asPerson: context?.asPerson !== undefined }),
    });
    const acted: Parameters<HostedPersonAction>[0][] = [];
    const act: HostedPersonAction = (request) => {
      acted.push(request);
      return Promise.resolve({ ok: true, status: 200, body: { data: [] } });
    };
    const names = new Set(["find-projects", "plain"]);
    const f = fixture(undefined, {
      tools: new Map<string, Tool>([["find-projects", personTool], ["plain", plainTool]]),
      allowedToolNames: names,
    });
    try {
      const opened = await f.source({ allowedToolNames: names, personActions: act });
      assertEquals(
        await opened.executeTool("find-projects", { query: "opened" }, correlation),
        { answer: { status: 200, body: { data: [] } }, refused: "PERSON_ACTION_NOT_DECLARED" },
      );
      assertEquals(seen.opened, ["projects.search"]);
      assertEquals(acted, [{
        toolName: "find-projects",
        toolCallId: correlation.toolCallId,
        action: { capability: "projects.search", method: "GET", path: "/projects" },
      }]);
      assertEquals(await opened.executeTool("plain", { query: "x" }, correlation), {
        asPerson: false,
      });
    } finally {
      await f.close();
    }
    // A host that opened nothing gives the same tool nothing to act with.
    const closed = fixture(undefined, {
      tools: new Map<string, Tool>([["find-projects", personTool]]),
      allowedToolNames: new Set(["find-projects"]),
    });
    try {
      const source = await closed.source({ allowedToolNames: new Set(["find-projects"]) });
      assertEquals(
        await source.executeTool("find-projects", { query: "closed" }, correlation),
        { asPerson: false },
      );
      assertEquals(seen.closed, undefined);
      assertEquals(acted.length, 1);
    } finally {
      await closed.close();
    }
  });

  it("acts for the person inside the admitted tool call, from the broker's tool stream to the API", async () => {
    const canonicalRunId = "30000000-3000-4000-8000-300000000001";
    const receiptProjectId = "00000000-0000-4000-8000-000000000001";
    const occurrenceId = "40000000-4000-4000-8000-400000000001";
    const admitted: { occurrenceId: string; toolCallId: string }[] = [];
    const writer = recordingAdmissionWriter(admitted, canonicalRunId, receiptProjectId);
    bindToolCallAdmissionOwner(writer, {
      runId: fixed.runId,
      canonicalRunId,
      projectId: receiptProjectId,
    });
    const requests: { url: string; init: RequestInit }[] = [];
    const lifetime = new AbortController();
    registerHostedPersonActionCapability(writer, {
      apiUrl: "https://api.example.test",
      writerToken: "synthetic-writer-token",
      readBrokerCredential: () => Promise.resolve("broker.synthetic.credential"),
      signal: lifetime.signal,
      fetch: (url, init) => {
        requests.push({ url: String(url), init: init ?? {} });
        return Promise.resolve(Response.json({ status: 200, body: { data: [{ id: "p-1" }] } }));
      },
    });
    const personTool = tool({
      id: "find-projects",
      description: "Find the person's projects",
      inputSchema,
      actsForPerson: ["projects.search"],
      execute: (_args, context) =>
        context!.asPerson!.request({
          capability: "projects.search",
          method: "GET",
          path: "/projects",
        }),
    });
    const names = new Set(["find-projects"]);
    const f = fixture(undefined, {
      tools: new Map<string, Tool>([["find-projects", personTool]]),
      allowedToolNames: names,
    });
    try {
      const projectTools = await f.source({
        allowedToolNames: names,
        personActions: getHostedPersonActionCapability(writer),
      });
      // The broker's own tool gate: it admits the call and runs it under the receipt.
      const gate = createExecutorToolBroker({
        scope: { binding, signal: lifetime.signal, assertActive() {} },
        sources: new Map([["project", {
          source: projectTools,
          allowedToolNames: names,
          context: { ...fixed },
        }]]),
        maxCalls: 4,
        maxConcurrent: 2,
        admitToolCall: writer,
      });
      const execute = gate.get("tool.execute");
      if (execute?.mode !== "stream") throw new Error("Expected the tool stream");
      const frames = await Array.fromAsync(execute.handle({
        sourceId: "project",
        toolName: "find-projects",
        args: { query: "docs" },
        toolCallId: "call-1",
        occurrenceId,
      }, { binding, signal: lifetime.signal, deadline: Date.now() + 30_000 }));
      assertEquals(frames.at(-1), {
        type: "result",
        result: { status: 200, body: { data: [{ id: "p-1" }] } },
      });
      assertEquals(admitted, [{ occurrenceId, toolCallId: "call-1" }]);
      assertEquals(requests.length, 1);
      assertEquals(
        requests[0]!.url,
        `https://api.example.test/runs/${canonicalRunId}/delegated-actions`,
      );
      assertEquals(JSON.parse(String(requests[0]!.init.body)).tool_call_admission, {
        occurrence_id: occurrenceId,
        admission_event_id: "41",
        start_event_id: "40",
        tool_call_id: "call-1",
        public_tool_call_id: "public-call-1",
        run_id: canonicalRunId,
        project_id: receiptProjectId,
      });
      // Nothing the broker sends the API crosses the project channel.
      for (const secret of ["synthetic-writer-token", "broker.synthetic.credential"]) {
        assertEquals(f.wire.join("").includes(secret), false, secret);
      }
    } finally {
      lifetime.abort();
      await f.close();
    }
  });

  it("sends a delegated request inside the admitted tool call, from the broker's tool stream to the API", async () => {
    const canonicalRunId = "30000000-3000-4000-8000-300000000001";
    const receiptProjectId = "00000000-0000-4000-8000-000000000001";
    const occurrenceId = "40000000-4000-4000-8000-400000000001";
    const admitted: { occurrenceId: string; toolCallId: string }[] = [];
    const writer = recordingAdmissionWriter(admitted, canonicalRunId, receiptProjectId);
    bindToolCallAdmissionOwner(writer, {
      runId: fixed.runId,
      canonicalRunId,
      projectId: receiptProjectId,
    });
    const requests: { url: string; init: RequestInit }[] = [];
    const lifetime = new AbortController();
    registerHostedPersonActionCapability(writer, {
      apiUrl: "https://api.example.test",
      writerToken: "synthetic-writer-token",
      readBrokerCredential: () => Promise.resolve("broker.synthetic.credential"),
      signal: lifetime.signal,
      fetch: (url, init) => {
        requests.push({ url: String(url), init: init ?? {} });
        return Promise.resolve(
          Response.json({
            status: 200,
            headers: { "content-type": "application/json" },
            body: { orders: [{ id: "o-1" }] },
          }),
        );
      },
    });
    const audience = "https://orders.example.com";
    const personTool = tool({
      id: "list-orders",
      description: "List the person's orders",
      inputSchema,
      actsForPerson: [`${audience}#orders:read`],
      execute: (_args, context) =>
        context!.asPerson!.delegatedRequest({
          audience,
          scope: "orders:read",
          method: "GET",
          url: `${audience}/v1/orders?status=open`,
          headers: { accept: "application/json" },
        }),
    });
    const names = new Set(["list-orders"]);
    const f = fixture(undefined, {
      tools: new Map<string, Tool>([["list-orders", personTool]]),
      allowedToolNames: names,
    });
    try {
      const projectTools = await f.source({
        allowedToolNames: names,
        personActions: getHostedPersonActionCapability(writer),
      });
      // The broker's own tool gate: it admits the call and runs it under the receipt.
      const gate = createExecutorToolBroker({
        scope: { binding, signal: lifetime.signal, assertActive() {} },
        sources: new Map([["project", {
          source: projectTools,
          allowedToolNames: names,
          context: { ...fixed },
        }]]),
        maxCalls: 4,
        maxConcurrent: 2,
        admitToolCall: writer,
      });
      const execute = gate.get("tool.execute");
      if (execute?.mode !== "stream") throw new Error("Expected the tool stream");
      const frames = await Array.fromAsync(execute.handle({
        sourceId: "project",
        toolName: "list-orders",
        args: { query: "open" },
        toolCallId: "call-1",
        occurrenceId,
      }, { binding, signal: lifetime.signal, deadline: Date.now() + 30_000 }));
      assertEquals(frames.at(-1), {
        type: "result",
        result: {
          status: 200,
          headers: { "content-type": "application/json" },
          body: { orders: [{ id: "o-1" }] },
        },
      });
      assertEquals(admitted, [{ occurrenceId, toolCallId: "call-1" }]);
      assertEquals(requests.length, 1);
      assertEquals(
        requests[0]!.url,
        `https://api.example.test/runs/${canonicalRunId}/delegated-requests`,
      );
      const sent = JSON.parse(String(requests[0]!.init.body));
      assertEquals(
        [sent.audience, sent.scope, sent.method, sent.url, sent.headers],
        [audience, "orders:read", "GET", `${audience}/v1/orders?status=open`, {
          accept: "application/json",
        }],
      );
      assertEquals(sent.tool_call_admission, {
        occurrence_id: occurrenceId,
        admission_event_id: "41",
        start_event_id: "40",
        tool_call_id: "call-1",
        public_tool_call_id: "public-call-1",
        run_id: canonicalRunId,
        project_id: receiptProjectId,
      });
      // Nothing the broker sends the API crosses the project channel.
      for (const secret of ["synthetic-writer-token", "broker.synthetic.credential"]) {
        assertEquals(f.wire.join("").includes(secret), false, secret);
      }
    } finally {
      lifetime.abort();
      await f.close();
    }
  });

  it("leaves asPerson absent on a channel without room for it, or an executor without person actions", async () => {
    const personTool = tool({
      id: "find-projects",
      description: "Find the person's projects",
      inputSchema,
      actsForPerson: ["projects.search"],
      execute: (_args, context) => ({ asPerson: context?.asPerson !== undefined }),
    });
    const names = new Set(["find-projects"]);
    const act: HostedPersonAction = () => Promise.resolve({ ok: true, status: 200, body: null });
    const overrides = {
      tools: new Map<string, Tool>([["find-projects", personTool]]),
      allowedToolNames: names,
    };
    // One project channel can carry a single call: the tool's own stream.
    const narrowTools = fixture(undefined, overrides);
    const forward = new TransformStream<Uint8Array, Uint8Array>();
    const backward = new TransformStream<Uint8Array, Uint8Array>();
    const narrow = createExecutorChannel({
      binding,
      maxConcurrentCalls: 1,
      transport: { readable: backward.readable, writable: forward.writable },
    });
    const narrowProject = createExecutorChannel({
      binding,
      operations: narrowTools.operations,
      transport: { readable: forward.readable, writable: backward.writable },
    });
    // An executor from before person actions has no declarations operation.
    const olderTools = fixture(undefined, overrides);
    const older = pair(
      new Map(
        [...olderTools.operations].filter(([name]) => name !== PROJECT_PERSON_ACTION_DECLARATIONS),
      ),
    );
    try {
      for (const [f, channel] of [[narrowTools, narrow], [olderTools, older.trusted]] as const) {
        const source = await f.source({ channel, allowedToolNames: names, personActions: act });
        assertEquals(
          await source.executeTool("find-projects", { query: "x" }, correlation),
          { asPerson: false },
        );
      }
    } finally {
      narrow.close();
      await Promise.all([narrow.settled, narrowProject.settled]);
      await older.close();
      await narrowTools.close();
      await olderTools.close();
    }
  });

  it("keeps ephemeral project tools unbound to control-plane run authority", async () => {
    const context: ExecutorProjectToolContext = {
      agentId: fixed.agentId,
      projectId: fixed.projectId,
      execution: { kind: "ephemeral" },
    };
    let executions = 0;
    const f = fixture(async (_args, call) => {
      executions++;
      assert(call);
      return {
        hasRunId: Object.hasOwn(call, "runId"),
        runIdBindsToolAuthorization: call.runIdBindsToolAuthorization,
        projectId: call.projectId,
      };
    }, { context });
    try {
      const source = await f.source({ context });
      assertEquals(await source.executeTool("inspect", { query: "hello" }, correlation), {
        hasRunId: false,
        runIdBindsToolAuthorization: false,
        projectId: fixed.projectId,
      });
      await assertRejects(() =>
        source.executeTool("inspect", { query: "hello" }, { ...correlation, runId: fixed.runId })
      );
      await assertRejects(() =>
        source.executeTool("inspect", { query: "hello" }, {
          ...correlation,
          runIdBindsToolAuthorization: true,
        })
      );
      assertEquals(executions, 1);
    } finally {
      await f.close();
    }
  });

  it("rejects conflicting explicit identities and missing or malformed call correlation before dispatch", async () => {
    let executions = 0;
    const f = fixture(async () => ++executions);
    try {
      const source = await f.source();
      const before = f.wire.length;
      for (const key of ["agentId", "runId", "projectId", "userId", "projectSlug"]) {
        await assertRejects(() =>
          source.executeTool("inspect", { query: "hello" }, { ...correlation, [key]: "other" })
        );
        await assertRejects(() => source.listTools({ [key]: "other" }));
      }
      for (
        const context of [undefined, {}, { toolCallId: "" }, { toolCallId: 1 }, {
          ...correlation,
          progressToken: {},
        }]
      ) {
        await assertRejects(() =>
          source.executeTool("inspect", { query: "hello" }, context as ToolExecutionContext)
        );
      }
      await assertRejects(() => source.executeTool("unknown", { query: "hello" }, correlation));
      assertEquals(f.wire.length, before);
      assertEquals(executions, 0);
    } finally {
      await f.close();
    }
  });

  it("filters owner-invisible and skill infrastructure tools and uses registered names", async () => {
    const make = (id: string, ownerAgentId?: string): Tool => ({
      ...tool({ id, description: "Synthetic tool", inputSchema, execute: (args) => args }),
      ownerAgentId,
    });
    const tools = new Map([
      ["registered", make("internal", "coder")],
      ["hidden", make("hidden", "other")],
      ["load_skill", make("load_skill")],
    ]);
    const allowedToolNames = new Set(["registered", "hidden", "load_skill"]);
    const f = fixture(undefined, { tools, allowedToolNames });
    try {
      const source = await f.source({ allowedToolNames });
      assertEquals((await source.listTools()).map((item) => item.name), ["registered"]);
      assertEquals(await source.executeTool("registered", { query: "hello" }, correlation), {
        query: "hello",
      });
      for (const name of ["hidden", "load_skill", "internal"]) {
        await assertRejects(() => source.executeTool(name, { query: "hello" }, correlation));
      }
    } finally {
      await f.close();
    }
  });

  it("publishes each tool's own approval with its definition", async () => {
    const make = (id: string, approval?: ToolConfig["approval"]): Tool =>
      tool({
        id,
        description: "Synthetic tool",
        inputSchema,
        ...(approval ? { approval } : {}),
        execute: (args) => args,
      });
    const tools = new Map([
      ["plain", make("plain")],
      [
        "gated",
        make("gated", { approvers: [list("finance")], quorum: 2, summary: "Not published" }),
      ],
      ["decided", make("decided", () => "not-required")],
    ]);
    const allowedToolNames = new Set(["plain", "gated", "decided"]);
    const f = fixture(undefined, { tools, allowedToolNames });
    try {
      const source = await f.source({ allowedToolNames });
      const byName = new Map((await source.listTools()).map((item) => [item.name, item.approval]));
      assertEquals(byName.get("plain"), undefined);
      assertEquals(byName.get("gated"), {
        approvers: [{ kind: "list", name: "finance" }],
        quorum: 2,
      });
      assertEquals(byName.get("decided"), { perCall: true });
    } finally {
      await f.close();
    }
  });

  it("snapshots both construction contexts, grants, tool callbacks and detached descriptors", async () => {
    const f = fixture();
    const context = { ...projectContext };
    const allowedToolNames = new Set(["inspect"]);
    try {
      const pending = f.source({ context, allowedToolNames });
      context.agentId = "other";
      allowedToolNames.clear();
      allowedToolNames.add("ungranted");
      f.context.projectId = "other";
      f.allowedToolNames.clear();
      f.tools.clear();
      f.registered.execute = async () => "mutated";
      f.registered.description = "mutated";
      const source = await pending;
      const first = await source.listTools();
      first[0]!.name = "mutated";
      first[0]!.parameters.type = "string";
      first.push({ name: "ungranted", description: "", parameters: {} });
      assertEquals((await source.listTools()).map((item) => item.name), ["inspect"]);
      assertEquals((await source.listTools())[0]!.parameters.type, "object");
      assertEquals(
        await source.executeTool("inspect", { query: "hello" }, { ...fixed, ...correlation }),
        { query: "hello" },
      );
      await assertRejects(() => source.executeTool("ungranted", {}, correlation));
    } finally {
      await f.close();
    }
  });

  it("retains owner aliases when a global tool has the same short name", async () => {
    const globalTool = tool({
      id: "inspect",
      description: "Global inspection",
      inputSchema,
      execute: () => "global",
    });
    const owned = tool({
      id: "coder--inspect",
      description: "Owned inspection",
      inputSchema,
      execute: () => "owned",
    });
    owned.ownerAgentId = "coder";
    owned.shortName = "inspect";
    const allowedToolNames = new Set(["inspect", "coder--inspect"]);
    const f = fixture(undefined, {
      tools: new Map([["inspect", globalTool], ["coder--inspect", owned]]),
      allowedToolNames,
    });
    try {
      const source = await f.source({ allowedToolNames });
      assertEquals(source.aliases, [{ name: "coder--inspect", shortName: "inspect" }]);
      assertEquals(
        await source.executeTool("coder--inspect", { query: "hello" }, correlation),
        "owned",
      );
      assertEquals(await source.executeTool("inspect", { query: "hello" }, correlation), "global");
    } finally {
      await f.close();
    }
  });

  it("rejects extra or malformed construction context on either adapter", async () => {
    const f = fixture();
    try {
      for (
        const context of [
          { ...projectContext, authToken: "<TOKEN>" },
          { ...projectContext, optionalRequirement: true },
          { ...projectContext, agentId: "" },
          { ...projectContext, execution: { kind: "canonical", runId: 1 } },
          { ...projectContext, execution: { kind: "canonical" } },
          { ...projectContext, execution: { kind: "ephemeral", runId: fixed.runId } },
          { ...projectContext, projectId: "x".repeat(257) },
          { agentId: "coder", runId: "synthetic-run" },
        ]
      ) {
        assertThrows(() =>
          createExecutorProjectToolOperations({
            scope: { binding, signal: f.lifetime.signal, assertActive() {} },
            context: context as ExecutorProjectToolContext,
            tools: f.tools,
            allowedToolNames: f.allowedToolNames,
            maxCalls: 8,
            maxConcurrent: 1,
          })
        );
        await assertRejects(() => f.source({ context: context as ExecutorProjectToolContext }));
      }
    } finally {
      await f.close();
    }
  });

  it("bounds peer alias metadata with the tightened tool ceiling", async () => {
    const f = fixture();
    try {
      const operation = f.operations.get("project.tool-aliases");
      assert(operation?.mode === "unary");
      operation.handle = () => ({
        agentId: fixed.agentId,
        aliases: [{ name: "inspect", shortName: "one" }, { name: "inspect", shortName: "two" }],
      });
      await assertRejects(
        () => f.source({ limits: { maxToolsPerSource: 1 } }),
        TypeError,
        "metadata",
      );
    } finally {
      await f.close();
    }
  });

  it("rejects revoked authority before dispatch and before accepting a late result", async () => {
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let active = true;
    let executions = 0;
    const f = fixture(async () => {
      executions++;
      started.resolve();
      await finish.promise;
      return "late";
    });
    try {
      const source = await f.source({
        assertActive() {
          if (!active) throw new TypeError("Revoked");
        },
      });
      const result = source.executeTool("inspect", { query: "hello" }, correlation);
      await started.promise;
      active = false;
      finish.resolve();
      await assertRejects(() => result);
      await assertRejects(() => source.executeTool("inspect", { query: "hello" }, correlation));
      await assertRejects(() => source.listTools());
      f.revoke();
      await assertRejects(() => f.source());
      assertEquals(executions, 1);
    } finally {
      finish.resolve();
      await f.close();
    }
  });

  it("does not expose privileged operations to the project peer", async () => {
    const f = fixture();
    try {
      await f.source();
      await assertRejects(() => f.project.request("model.prepare", {}));
      await assertRejects(() => f.project.request("runtime.prepare", {}));
    } finally {
      await f.close();
    }
  });

  for (
    const problem of ["extra source", "duplicate source", "malformed descriptor", "duplicate tool"]
  ) {
    it(`rejects ${problem} from a project peer`, async () => {
      const descriptor = {
        name: "inspect",
        description: "Synthetic",
        parameters: { type: "object" },
      };
      const stream = (frames: JsonValue[]): ExecutorOperation => ({
        mode: "stream",
        async *handle() {
          yield* frames;
        },
      });
      const sources: JsonValue[] = [{ type: "source", sourceId: "project" }];
      if (problem.endsWith("source")) {
        sources.push({
          type: "source",
          sourceId: problem === "extra source" ? "other" : "project",
        });
      }
      const tools: JsonValue[] = [{
        type: "tool",
        definition: problem === "malformed descriptor"
          ? { ...descriptor, parameters: [] }
          : descriptor,
      }];
      if (problem === "duplicate tool") tools.push(tools[0]!);
      const f = pair(
        new Map<string, ExecutorOperation>([
          ["tool.sources", stream([...sources, { type: "complete" }])],
          ["tool.list", stream([...tools, { type: "complete" }])],
          ["project.tool-aliases", {
            mode: "unary",
            handle: () => ({ agentId: fixed.agentId, aliases: [] }),
          }],
        ]),
      );
      try {
        await assertRejects(() =>
          createExecutorProjectToolSource({
            channel: f.trusted,
            signal: new AbortController().signal,
            context: projectContext,
            allowedToolNames: new Set(["inspect"]),
            assertActive() {},
          })
        );
      } finally {
        await f.close();
      }
    });
  }

  it("bounds progress and results without retrying a tool side effect", async () => {
    const progress: unknown[] = [];
    let executions = 0;
    const f = fixture(async (_args, context) => {
      executions++;
      await context!.publishDataEvent!({ type: "synthetic-progress", data: { percent: 50 } });
      return { oversized: "x".repeat(100) };
    }, { limits: { maxResultBytes: 32 } });
    try {
      const source = await f.source();
      await assertRejects(() =>
        source.executeTool("inspect", { query: "hello" }, {
          ...correlation,
          publishDataEvent: (event) => {
            progress.push(event);
          },
        })
      );
      assertEquals(progress, [{ type: "synthetic-progress", data: { percent: 50 } }]);
      assertEquals(executions, 1);
    } finally {
      await f.close();
    }
  });

  it("retains original tool work after cancellation until it actually settles", async () => {
    const started = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let executions = 0;
    const f = fixture(async (_args, context) => {
      executions++;
      context!.signal!.addEventListener("abort", () => aborted.resolve(), { once: true });
      started.resolve();
      await finish.promise;
      return "late";
    });
    try {
      const source = await f.source();
      const controller = new AbortController();
      const result = source.executeTool("inspect", { query: "hello" }, {
        ...correlation,
        abortSignal: controller.signal,
      });
      const rejected = assertRejects(() => result);
      await started.promise;
      controller.abort();
      await aborted.promise;
      let retired = false;
      void f.project.settled.then(() => {
        retired = true;
      });
      f.trusted.close();
      await f.trusted.closed;
      assertEquals(retired, false, "A closed channel does not release the original project work");
      finish.resolve();
      await rejected;
      await Promise.all([f.trusted.settled, f.project.settled]);
      assertEquals(retired, true);
      assertEquals(executions, 1);
    } finally {
      finish.resolve();
      await f.close();
    }
  });
});
