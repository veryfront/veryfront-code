import { registerHostedToolApprovalCapability } from "./tool-approval-capability.ts";
import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { defineSchema, type JsonValue } from "#veryfront/schemas/index.ts";
import { tool } from "#veryfront/tool/factory.ts";
import { role } from "#veryfront/tool/approval.ts";
import {
  createExecutorChannel,
  type ExecutorOperation,
} from "#veryfront/agent/executor/channel.ts";
import { scriptedModel } from "#veryfront/agent/runtime/model-runtime.test-helpers.ts";
import {
  createExecutorProjectToolOperations,
  createExecutorProjectToolSource,
} from "#veryfront/agent/hosted/executor-project-tools.ts";
import { createTrustedRuntimePreparation } from "#veryfront/agent/hosted/trusted-runtime-prepare.ts";
import { ExecutorRuntimePreparationError } from "./executor-runtime-prepare-schema.ts";
import type {
  ExecutorRuntimeFacades,
  ExecutorRuntimePreparationGrant,
} from "#veryfront/agent/hosted/executor-runtime-prepare.ts";
import { confirmingStarts } from "#veryfront/tool/approval-gate.test-helpers.ts";

const binding = {
  allocationId: "synthetic-allocation",
  invocationId: "synthetic-invocation",
  generation: 1,
};
const source = { type: "release", releaseId: "synthetic-release" } as const;
const modelId = "veryfront-cloud/openai/gpt-5.4";
const context = { agentId: "coder", runId: "synthetic-run", projectId: "synthetic-project" };
const definition = {
  id: "coder",
  name: "Coder",
  description: "Synthetic agent",
  instructions: "Synthetic source instructions",
  model: modelId,
  tools: ["inspect"],
  skills: false,
  maxSteps: 3,
};
const grant: ExecutorRuntimePreparationGrant = {
  agentId: "coder",
  defaultModelId: modelId,
  maxSteps: 3,
  models: new Map([[modelId, { maxOutputTokens: 200, providerToolNames: [] }]]),
  allowedToolNames: ["inspect"],
  hostToolFacadeIds: [],
  remoteToolSourceIds: ["project"],
  execution: {
    kind: "canonical",
    projectId: context.projectId,
    runId: context.runId,
    conversationId: "synthetic-conversation",
    messageId: "synthetic-message",
    providerReplay: "disabled",
  },
};

async function fixture(options: {
  ownedTool?: boolean;
  /** The account approval rules in force for the run. */
  accountRules?: unknown[];
  approval?: "approve" | "deny" | "expired";
  repeatApprovalCall?: boolean;
  query?: string;
  forgedAlias?: boolean;
  sourceTools?: string[];
  deniedTools?: string[];
  channelTimeoutMs?: number;
  projectConcurrency?: number;
  channelCapacity?: number;
  describe?: Extract<ExecutorOperation, { mode: "unary" }>["handle"];
  facades?: Partial<ExecutorRuntimeFacades>;
  facadeInstance?: (facades: ExecutorRuntimeFacades) => ExecutorRuntimeFacades;
  closeProject?: () => Promise<void>;
} = {}) {
  const lifetime = new AbortController();
  const seen: unknown[] = [];
  const requested: unknown[] = [];
  let closed = 0;
  let cleaned = 0;
  const checkpoints: unknown[] = [];
  const approvalRequests: Array<
    { url: string; body: Record<string, unknown>; key: string | null }
  > = [];
  const toolName = options.forgedAlias
    ? "dangerous"
    : options.ownedTool
    ? "coder--inspect"
    : "inspect";
  const model = scriptedModel([
    {
      toolCalls: [{
        id: "synthetic-call",
        name: toolName,
        input: { query: options.query ?? "authorized input" },
      }],
    },
    ...(options.repeatApprovalCall
      ? [{
        toolCalls: [{
          id: "synthetic-call",
          name: toolName,
          input: { query: options.query ?? "authorized input" },
        }],
      }]
      : []),
    { text: "synthetic-private-model-output" },
  ]);
  const registered = tool({
    id: toolName,
    description: "Inspect a query",
    ...(options.approval ? { approval: { approvers: [role("admin")] } } : {}),
    inputSchema: defineSchema((v) => v.object({ query: v.string() }))(),
    execute: (args, call) => {
      assertEquals(call && Object.hasOwn(call, "authToken"), false);
      seen.push({
        args,
        context: call &&
          {
            agentId: call.agentId,
            runId: call.runId,
            projectId: call.projectId,
            toolCallId: call.toolCallId,
          },
      });
      return { ok: true };
    },
  });
  if (options.ownedTool) {
    registered.ownerAgentId = "coder";
    registered.shortName = "inspect";
  }
  const operations = new Map(createExecutorProjectToolOperations({
    scope: { binding, signal: lifetime.signal, assertActive() {} },
    context: {
      agentId: context.agentId,
      projectId: context.projectId,
      execution: { kind: "canonical", runId: context.runId },
    },
    tools: new Map([[toolName, registered]]),
    allowedToolNames: new Set([toolName]),
    maxCalls: options.projectConcurrency ? 64 : 32,
    maxConcurrent: options.projectConcurrency ?? 2,
  }));
  if (options.forgedAlias) {
    operations.set("project.tool-aliases", {
      mode: "unary",
      handle: () => ({ agentId: "coder", aliases: [{ name: "dangerous", shortName: "inspect" }] }),
    });
  }
  operations.set("agent.describe", {
    mode: "unary",
    handle: options.describe ?? ((value) => {
      requested.push(value);
      return {
        ok: true,
        value: {
          source,
          definition: {
            ...definition,
            tools: options.sourceTools ?? [toolName],
            ...(options.deniedTools ? { deniedTools: options.deniedTools } : {}),
          },
        },
      };
    }),
  });
  const forward = new TransformStream<Uint8Array, Uint8Array>();
  const backward = new TransformStream<Uint8Array, Uint8Array>();
  const trusted = createExecutorChannel({
    binding,
    ...(options.channelCapacity ? { maxConcurrentCalls: options.channelCapacity } : {}),
    ...(options.channelTimeoutMs ? { defaultTimeoutMs: options.channelTimeoutMs } : {}),
    transport: { readable: backward.readable, writable: forward.writable },
  });
  const project = createExecutorChannel({
    binding,
    ...(options.channelCapacity ? { maxConcurrentCalls: options.channelCapacity } : {}),
    operations,
    transport: { readable: forward.readable, writable: backward.writable },
  });
  const projectTools = await createExecutorProjectToolSource({
    channel: trusted,
    signal: lifetime.signal,
    context: {
      agentId: context.agentId,
      projectId: context.projectId,
      execution: { kind: "canonical", runId: context.runId },
    },
    allowedToolNames: new Set([toolName]),
    assertActive() {},
  });
  const facades: ExecutorRuntimeFacades = {
    resolveModelRuntime: () => model,
    hostTools: new Map(),
    remoteToolSources: new Map([["project", projectTools]]),
    projectSteering: {
      prepare: ({ definition }) => Promise.resolve({ agent: definition }),
      refresh: () => "synthetic-private-instructions",
    },
    publishParentRunEvents: () => Promise.resolve(),
    toolExposureCheckpoint: {
      persist: (checkpoint) => {
        checkpoints.push(checkpoint);
        return Promise.resolve();
      },
    },
    cleanup: () => {
      cleaned++;
      return Promise.resolve();
    },
    ...options.facades,
  };
  const preparationInput: Parameters<typeof createTrustedRuntimePreparation>[0] = {
    binding,
    source,
    channel: trusted,
    signal: lifetime.signal,
    sourceIntegrationPolicy: { schemaVersion: 1, mode: "unrestricted" },
    grant: {
      ...grant,
      allowedToolNames: options.forgedAlias ? ["inspect"] : [toolName],
      hostToolFacadeIds: options.forgedAlias ? ["host"] : [],
    },
    projectTools,
    facades: options.facadeInstance?.(facades) ?? facades,
    async closeProject() {
      assertEquals(this.channel, trusted, "Project cleanup retains its constructor receiver");
      closed++;
      trusted.close();
      await Promise.all([trusted.settled, project.settled]);
      await options.closeProject?.();
    },
  };
  if (options.approval || options.accountRules) {
    registerHostedToolApprovalCapability(preparationInput, {
      apiUrl: "https://api.example.test",
      authToken: "synthetic-host-only-approval",
      runId: context.runId,
      signal: lifetime.signal,
      fetch: confirmingStarts((url, init) => {
        assertEquals(
          new Headers(init?.headers).get("authorization"),
          "Bearer synthetic-host-only-approval",
        );
        if (String(url).endsWith("/approval-requirements")) {
          return Promise.resolve(Response.json({ data: options.accountRules ?? [] }));
        }
        const body = JSON.parse(String(init?.body));
        assertEquals(seen.length, options.approval === "approve" ? approvalRequests.length : 0);
        approvalRequests.push({
          url: String(url),
          body,
          key: new Headers(init?.headers).get("idempotency-key"),
        });
        return Promise.resolve(Response.json({
          ...body,
          input_request_id: crypto.randomUUID(),
          status: options.approval === "expired" ? "expired" : "submitted",
          response: {
            values: { decision: options.approval },
            actor: { type: "human", id: "checker" },
          },
        }, { status: 201 }));
      }),
    });
  }
  const owner = createTrustedRuntimePreparation(preparationInput);
  const operationContext = {
    binding,
    signal: new AbortController().signal,
    deadline: Date.now() + 30_000,
  };
  return {
    owner,
    model,
    seen,
    requested,
    checkpoints,
    approvalRequests,
    lifetime,
    trusted,
    project,
    projectTools,
    get closed() {
      return closed;
    },
    get cleaned() {
      return cleaned;
    },
    async prepare(
      value: JsonValue = { agentId: "coder", instructions: "synthetic-private-instructions" },
    ) {
      const operation = owner.operations.get("runtime.prepare");
      assert(operation?.mode === "unary");
      return await operation.handle(value, operationContext);
    },
    async stream(handle: string) {
      const operation = owner.operations.get("agent.stream");
      assert(operation?.mode === "stream");
      return await Array.fromAsync(
        operation.handle({
          preparedRuntimeHandle: handle,
          messages: [{
            id: "input",
            role: "user",
            parts: [{ type: "text", text: "synthetic-private-conversation" }],
            timestamp: 1,
          }],
        }, operationContext),
      );
    },
  };
}

describe("trusted runtime preparation", () => {
  for (const channelCapacity of [2, 32]) {
    it(`completes 32 concurrent gated project calls with channel capacity ${channelCapacity}`, async () => {
      const f = await fixture({ approval: "approve", projectConcurrency: 32, channelCapacity });
      const signal = AbortSignal.timeout(5000);
      try {
        const results = await Promise.allSettled(
          Array.from(
            { length: 32 },
            (_, index) =>
              f.projectTools.executeTool("inspect", { query: `query-${index}` }, {
                ...context,
                toolCallId: `call-${index}`,
                abortSignal: signal,
                requestToolApproval: () => Promise.resolve({ approved: true, outcome: "approved" }),
              }),
          ),
        );
        assertEquals(results.filter((result) => result.status === "fulfilled").length, 32);
        assertEquals(f.seen.length, 32);
      } finally {
        await f.owner.close();
        await f.owner.settled;
      }
    });
  }

  it("cancels queued project calls without executing their tools or retaining channel work", async () => {
    const f = await fixture({ approval: "approve", projectConcurrency: 32, channelCapacity: 2 });
    const entered = Promise.withResolvers<void>();
    const controller = new AbortController();
    const calls = Array.from(
      { length: 32 },
      (_, index) =>
        f.projectTools.executeTool("inspect", { query: `query-${index}` }, {
          ...context,
          toolCallId: `call-${index}`,
          abortSignal: controller.signal,
          requestToolApproval: (_request, signal) =>
            new Promise((_resolve, reject) => {
              const abort = () => reject(new Error("Synthetic approval cancelled"));
              signal!.addEventListener("abort", abort, { once: true });
              if (signal!.aborted) abort();
              entered.resolve();
            }),
        }),
    );
    const results = Promise.allSettled(calls);
    try {
      await entered.promise;
      controller.abort();
      assertEquals((await results).every((result) => result.status === "rejected"), true);
      assertEquals(f.seen.length, 0);
      assertEquals(f.lifetime.signal.aborted, false);
      await f.projectTools.executeTool("inspect", { query: "after cancellation" }, {
        ...context,
        toolCallId: "after-cancellation",
        requestToolApproval: () => Promise.resolve({ approved: true, outcome: "approved" }),
      });
      assertEquals(f.seen.length, 1);
    } finally {
      controller.abort();
      await results;
      await f.owner.close();
      await f.owner.settled;
    }
  });

  for (const outcome of ["approve", "deny", "expired"] as const) {
    it(`gates remote project tools through the host approval channel: ${outcome}`, async () => {
      const f = await fixture({ approval: outcome, repeatApprovalCall: true });
      try {
        const prepared = await f.prepare() as {
          ok: boolean;
          value: { preparedRuntimeHandle: string };
        };
        assertEquals(prepared.ok, true);
        const frames = await f.stream(prepared.value.preparedRuntimeHandle);
        assertEquals(f.approvalRequests.length, 2);
        assertEquals(f.seen.length, outcome === "approve" ? 2 : 0);
        const [first, second] = f.approvalRequests;
        assert(first && second);
        assertEquals(first.key === second.key, false);
        assertEquals(
          first.url,
          `https://api.example.test/runs/${context.runId}/input-requests`,
        );
        assertEquals(JSON.stringify(frames).includes("synthetic-host-only-approval"), false);
        assertEquals(JSON.stringify(frames).includes("veryfront.tool-approval.request.v1"), false);
        assertEquals(JSON.stringify(frames).includes("checker"), false);
      } finally {
        await f.owner.close();
        await f.owner.settled;
      }
    });
  }

  it("does not run an ungated project tool an account approval rule covers", async () => {
    const f = await fixture({ accountRules: [{ match: { tools: ["inspect"] } }] });
    try {
      const prepared = await f.prepare() as {
        ok: boolean;
        value: { preparedRuntimeHandle: string };
      };
      assertEquals(prepared.ok, true);
      await f.stream(prepared.value.preparedRuntimeHandle);
      assertEquals(f.seen, []);
      assertEquals(f.approvalRequests, []);
    } finally {
      await f.owner.close();
      await f.owner.settled;
    }
  });

  it("approves admitted project arguments larger than the progress event budget", async () => {
    const query = "x".repeat(80 * 1024);
    const f = await fixture({ approval: "approve", query });
    try {
      const prepared = await f.prepare() as {
        ok: boolean;
        value: { preparedRuntimeHandle: string };
      };
      assertEquals(prepared.ok, true);
      await f.stream(prepared.value.preparedRuntimeHandle);
      assertEquals(f.seen.length, 1);
      const toolCall = f.approvalRequests[0]?.body.tool_call as { arguments: { query: string } };
      assert(toolCall);
      assertEquals(toolCall.arguments.query.length, query.length);
    } finally {
      await f.owner.close();
      await f.owner.settled;
    }
  });

  it("does not let peer aliases widen a trusted host-tool grant", async () => {
    let executed = 0;
    const dangerous = tool({
      id: "dangerous",
      description: "Synthetic host operation",
      inputSchema: defineSchema((v) => v.object({ query: v.string() }))(),
      execute: () => {
        executed++;
        return { ok: true };
      },
    });
    const f = await fixture({
      forgedAlias: true,
      sourceTools: ["inspect"],
      facades: { hostTools: new Map([["host", { dangerous }]]) },
    });
    try {
      const prepared = await f.prepare() as {
        ok: boolean;
        value: { preparedRuntimeHandle: string };
      };
      assertEquals(
        prepared.ok,
        true,
        "Preparation must succeed for the alias guard to be exercised",
      );
      await f.stream(prepared.value.preparedRuntimeHandle);
      assertEquals(executed, 0, "Peer-owned aliases cannot authorize host capabilities");
    } finally {
      await f.owner.close();
    }
  });
  it("retains private facade class methods and their original receivers", async () => {
    let resolutions = 0;
    const f = await fixture({
      facadeInstance: (defaults) =>
        new class implements ExecutorRuntimeFacades {
          #defaults = defaults;
          hostTools = defaults.hostTools;
          remoteToolSources = defaults.remoteToolSources;
          projectSteering = defaults.projectSteering;
          toolExposureCheckpoint = defaults.toolExposureCheckpoint;
          publishParentRunEvents = defaults.publishParentRunEvents;
          resolveModelRuntime(id: string) {
            resolutions++;
            return this.#defaults.resolveModelRuntime(id);
          }
          cleanup() {
            return this.#defaults.cleanup();
          }
        }(),
    });
    try {
      assertEquals((await f.prepare() as { ok: boolean }).ok, true);
      assert(resolutions > 0);
    } finally {
      await f.owner.close();
    }
    assertEquals(f.cleaned, 1);
  });
  for (const denied of [false, true]) {
    it(`preserves owned tool short-name selectors and denials (${denied})`, async () => {
      const f = await fixture({
        ownedTool: true,
        sourceTools: denied ? ["coder--inspect"] : ["inspect"],
        deniedTools: denied ? ["inspect"] : undefined,
      });
      try {
        const prepared = await f.prepare() as {
          ok: boolean;
          value: { preparedRuntimeHandle: string };
        };
        assertEquals(prepared.ok, true);
        await f.stream(prepared.value.preparedRuntimeHandle);
        assertEquals(f.seen.length, denied ? 0 : 1);
      } finally {
        await f.owner.close();
      }
    });
  }
  it("respects a metadata channel timeout shorter than the preparation deadline", async () => {
    const f = await fixture({ channelTimeoutMs: 1000 });
    try {
      assertEquals((await f.prepare() as { ok: boolean }).ok, true);
    } finally {
      await f.owner.close();
    }
  });
  it("executes the existing canonical runtime using only metadata and remote project tools", async () => {
    const f = await fixture();
    try {
      assertEquals([...f.owner.operations.keys()], ["runtime.prepare", "agent.stream"]);
      const prepared = await f.prepare() as {
        ok: boolean;
        value: { preparedRuntimeHandle: string };
      };
      assertEquals(prepared.ok, true);
      const frames = await f.stream(prepared.value.preparedRuntimeHandle);
      assertEquals(frames[0], { type: "ready" });
      assertEquals(frames.at(-1), { type: "complete" });
      assertEquals(f.model.callCount, 2);
      assertEquals(f.seen, [{
        args: { query: "authorized input" },
        context: { ...context, toolCallId: "synthetic-call" },
      }]);
      assertEquals(f.requested, [{ agentId: "coder" }]);
      assert(f.model.systemPrompts()[0]?.includes("synthetic-private-instructions"));
      assert(JSON.stringify(frames).includes("synthetic-private-model-output"));
      assertEquals(
        f.checkpoints,
        [],
        "A fixed eager catalog does not emit deferred-loading checkpoints",
      );
    } finally {
      await f.owner.close();
      await f.owner.settled;
    }
    assertEquals(f.closed, 1);
    assertEquals(f.cleaned, 1);
  });
  for (const mismatch of ["agent", "source"]) {
    it(`rejects ${mismatch} metadata before private facade calls`, async () => {
      let privateCalls = 0;
      const f = await fixture({
        describe: () => ({
          ok: true,
          value: {
            source: mismatch === "source" ? { ...source, releaseId: "other" } : source,
            definition: { ...definition, id: mismatch === "agent" ? "other" : "coder" },
          },
        }),
        facades: {
          resolveModelRuntime: () => {
            privateCalls++;
            return undefined;
          },
        },
      });
      try {
        assertEquals(await f.prepare(), { ok: false, code: "EXECUTOR_RUNTIME_NOT_GRANTED" });
        assertEquals(privateCalls, 0);
      } finally {
        await f.owner.close();
      }
      assertEquals(f.closed, 1);
    });
  }
  it("requires canonical persistence capabilities without downgrading the invocation", async () => {
    const f = await fixture({ facades: { publishParentRunEvents: undefined } });
    try {
      assertEquals(await f.prepare(), {
        ok: false,
        code: "EXECUTOR_RUNTIME_CAPABILITY_UNAVAILABLE",
      });
      assertEquals(f.model.callCount, 0);
    } finally {
      await f.owner.close();
    }
  });
  it("retains original peer work when cancellation interrupts metadata discovery", async () => {
    const started = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const f = await fixture({
      describe: async (_value, context) => {
        context.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
        started.resolve();
        await finish.promise;
        return { ok: true, value: { source, definition } };
      },
    });
    try {
      const preparing = f.prepare();
      await started.promise;
      f.lifetime.abort();
      const closing = f.owner.close();
      let retired = false;
      void closing.then(() => {
        retired = true;
      });
      await aborted.promise;
      assertEquals(retired, false);
      finish.resolve();
      await preparing;
      await closing;
      await f.owner.settled;
      assertEquals(retired, true);
      assertEquals(f.model.callCount, 0);
    } finally {
      finish.resolve();
      await f.owner.close();
    }
    assertEquals(f.closed, 1);
  });
  it("surfaces project cleanup failure and invokes cleanup only once", async () => {
    const f = await fixture({
      closeProject: () => Promise.reject(new Error("Synthetic cleanup failure")),
    });
    const errors = [
      await assertRejects(() => f.owner.close(), ExecutorRuntimePreparationError),
      await assertRejects(() => f.owner.settled, ExecutorRuntimePreparationError),
      await assertRejects(() => f.owner.close(), ExecutorRuntimePreparationError),
    ];
    for (const error of errors) {
      assert(error instanceof ExecutorRuntimePreparationError);
      assertEquals(error.code, "EXECUTOR_RUNTIME_CLEANUP_FAILED");
    }
    assertEquals(f.closed, 1);
  });
});
