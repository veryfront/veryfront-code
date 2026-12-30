import "#veryfront/schemas/_test-setup.ts";
import type { Agent } from "#veryfront/agent/types.ts";
import { AGENT_NOT_FOUND, isVeryfrontError, VeryfrontError } from "#veryfront/errors";
import { defineSchema } from "#veryfront/schemas/index.ts";
import {
  OutputSchemaValidationError,
  UncompilableOutputSchemaValidationError,
} from "#veryfront/schemas/validation-errors.ts";
import { assert, assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { Tool, ToolExecutionContext } from "#veryfront/tool/types.ts";
import { loop, step, subWorkflow } from "../dsl/index.ts";
import { createWorkflowClient } from "../api/workflow-client.ts";
import { MemoryBackend } from "../backends/memory.ts";
import { runWithWorkflowTenant } from "../executor/step-executor.ts";
import { everyCallbackWorkflow } from "../executor/every-callback-workflow.test-helpers.ts";
import type { WorkflowContext, WorkflowDefinition, WorkflowNode } from "../types.ts";
import { WorkflowInvoker, type WorkflowInvokerOptions } from "./invoke-definition.ts";
import { messageDefinition } from "./message-definition.test-helpers.ts";
import {
  type ContextWrites,
  decodeProjectError,
  encodeCallArguments,
  encodeProjectError,
  MAX_WORKFLOW_CALL_JSON_BYTES,
  type SchemaAnswer,
  type StepListRecipe,
  WORKFLOW_CALL_PROTOCOL_VERSION,
  type WorkflowCallKind,
  type WorkflowCallReply,
} from "./protocol.ts";

const getAnySchema = defineSchema((v) => v.object({}).passthrough());

function toolOf(execute: (input: unknown, context?: ToolExecutionContext) => unknown): Tool {
  return {
    id: "inline",
    type: "function",
    description: "Inline tool",
    inputSchema: getAnySchema(),
    execute: (input, context) => Promise.resolve(execute(input, context)),
  };
}

function overTheWire<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

/** Calls references the way another process does: every message is JSON. */
class Caller {
  constructor(readonly invoker: WorkflowInvoker) {}

  static async create(
    definition: WorkflowDefinition,
    options?: WorkflowInvokerOptions,
  ): Promise<Caller> {
    return new Caller(await WorkflowInvoker.create(definition, options));
  }

  async call(
    ref: string,
    kind: WorkflowCallKind,
    args: unknown[],
    extra: { within?: StepListRecipe; signal?: AbortSignal; buildId?: string } = {},
  ): Promise<WorkflowCallReply> {
    const { within, signal, buildId } = extra;
    return overTheWire(
      await this.invoker.invoke(
        overTheWire({
          version: WORKFLOW_CALL_PROTOCOL_VERSION,
          definitionSha256: this.invoker.description.sha256,
          ref,
          buildId,
          within,
          args: encodeCallArguments(kind, args),
        }),
        { signal },
      ),
    );
  }

  /** Call a steps function and return the recipe of the list it built. */
  async build(
    ref: string,
    kind: WorkflowCallKind,
    args: unknown[],
    within?: StepListRecipe,
  ): Promise<StepListRecipe> {
    const buildId = crypto.randomUUID();
    const reply = await this.call(ref, kind, args, { within, buildId });
    assert(reply.status === "returned" && reply.stepListSha256, JSON.stringify(reply));
    return {
      buildId,
      ref,
      within,
      args: encodeCallArguments(kind, args),
      sha256: reply.stepListSha256,
    };
  }
}

function valueOf(reply: WorkflowCallReply): unknown {
  assert(reply.status === "returned", JSON.stringify(reply));
  return reply.value === undefined ? undefined : JSON.parse(reply.value);
}

function writesOf(reply: WorkflowCallReply): ContextWrites | undefined {
  assert(reply.status !== "unanswered");
  return reply.contextWrites === undefined ? undefined : JSON.parse(reply.contextWrites);
}

function unanswered(reply: WorkflowCallReply): string {
  assert(reply.status === "unanswered", JSON.stringify(reply));
  return reply.error.message;
}

const oneStep = (tool: Tool): WorkflowDefinition => ({
  id: "one-step",
  steps: [step("one", { tool })],
});

describe("calling a described workflow", () => {
  it("runs the functions of a definition with their documented arguments", async () => {
    const calls: Array<[string, readonly unknown[]]> = [];
    const caller = await Caller.create(
      everyCallbackWorkflow((name, args) => calls.push([name, args])),
      { registeredAgentId: (agent: Agent) => agent.id },
    );
    const context = { input: { items: ["a"], label: "x" } };
    const iteration = { iteration: 0, totalIterations: 0, previousResults: [] };

    assertEquals(valueOf(await caller.call("steps/1/skip", "context", [context])), true);
    assertEquals(valueOf(await caller.call("steps/5/items", "context", [context])), [
      { value: "a" },
    ]);
    assertEquals(valueOf(await caller.call("steps/6/output", "value", ["done"])), {
      wrapped: "done",
    });
    assertEquals(
      valueOf(await caller.call("steps/8/onMaxIterations", "loop", [context, iteration])),
      { exhausted: 0 },
    );
    assertEquals(
      valueOf(
        await caller.call("steps/0/retry/retryIf", "retry", [new Error("first attempt fails")]),
      ),
      true,
    );
    assertEquals(
      valueOf(await caller.call("onComplete", "completion", [{ total: 1 }, context])),
      undefined,
    );
    await caller.call("onError", "failure", [new Error("failed"), context]);

    assertEquals(calls.map(([name]) => name), [
      "skipped.skip",
      "each.items",
      "nested.output",
      "exhaust.onMaxIterations",
      "flaky.retryIf",
      "onComplete",
      "onError",
    ]);
    assertEquals(calls[3]?.[1], [context, iteration]);
    assertEquals(calls[5]?.[1], [{ total: 1 }, context]);
    const [error] = calls[6]?.[1] ?? [];
    assert(error instanceof Error && error.message === "failed");
  });

  it("gives an output selector the same receiver as a run in this process", async () => {
    const receivers: unknown[] = [];
    const define = (id: string, steps: WorkflowNode[]): WorkflowDefinition => ({
      id,
      steps,
      output(this: WorkflowDefinition | undefined) {
        receivers.push(this?.id);
        return {};
      },
    });
    const inner = define("inner", [step("one", { tool: toolOf(() => ({})) })]);
    const definition = define("outer", [subWorkflow("nested", { workflow: inner })]);
    for (const used of [definition, await messageDefinition(definition)]) {
      const client = createWorkflowClient({ backend: new MemoryBackend() });
      client.register(used);
      const handle = await client.start("outer", {});
      await handle.settled();
      await client.destroy();
    }
    assertEquals(receivers, ["inner", undefined, "inner", undefined]);
  });

  it("reports what a function changed in the context, also when it throws", async () => {
    const caller = await Caller.create({
      id: "writes",
      steps: [step("one", {
        tool: "registered",
        skip: (context: WorkflowContext) => {
          (context.nested as { list: number[] }).list.push(2);
          context.added = true;
          delete context.removed;
          return false;
        },
        input: (context: WorkflowContext) => {
          context.added = "before the error";
          throw new Error("no input");
        },
      })],
    });
    const context = { input: {}, nested: { list: [1] }, removed: 1, same: { a: 1 } };
    const reply = await caller.call("steps/0/skip", "context", [context]);
    assertEquals(writesOf(reply), {
      set: [["nested", { list: [1, 2] }], ["added", true]],
      delete: ["removed"],
    });

    const threw = await caller.call("steps/0/input", "context", [context]);
    assert(threw.status === "threw" && threw.error.message === "no input");
    assertEquals(writesOf(threw)?.set, [["added", "before the error"]]);
  });

  it("does not send the tenant of a run and leaves it out of the changes", async () => {
    let received: unknown;
    const caller = await Caller.create({
      id: "tenant",
      steps: [step("one", {
        tool: "registered",
        input: (context: WorkflowContext) => {
          received = { ...context };
          Object.assign(context, { _tenant: { token: "other" } });
          return {};
        },
      })],
    });
    const context = { input: {}, _tenant: { projectId: "p", token: "secret-token" } };
    assert(!encodeCallArguments("context", [context]).includes("secret-token"));
    const reply = await caller.call("steps/0/input", "context", [context]);
    assertEquals(received, { input: {} });
    assertEquals(writesOf(reply), undefined);
  });

  it("leaves out the tenant of the contexts that a loop passes on, and only that", async () => {
    const received: unknown[] = [];
    const backend = new MemoryBackend();
    const client = createWorkflowClient({ backend });
    const definition = await messageDefinition({
      id: "tenant-loop",
      steps: [
        loop("repeat", {
          maxIterations: 2,
          while: (context, iteration) => {
            received.push(structuredClone([context, iteration]));
            return true;
          },
          steps: [step("inner", { tool: toolOf(() => ({ done: true })) })],
        }),
        step("after", {
          tool: toolOf(() => ({})),
          input: (context) => void received.push(structuredClone(context)),
        }),
      ],
    });
    client.register(definition);
    const tenant = { projectSlug: "slug", token: "secret-token", productionMode: false };
    try {
      const handle = await runWithWorkflowTenant(
        tenant,
        () => client.start("tenant-loop", { _tenant: "project data" }),
      );
      await handle.settled();
      assertEquals((await backend.getRun(handle.runId))?.status, "completed");
    } finally {
      await client.destroy();
    }
    assertEquals(received.length, 3);
    const [, second] = received as Array<[unknown, { previousResults: unknown[] }]>;
    assertEquals(second?.[1].previousResults.length, 1);
    assert(!JSON.stringify(received).includes("secret-token"));
    assert(JSON.stringify(received).includes("project data"));
  });

  it("carries a context that is nested deeper than a structured message may be", async () => {
    let nested: unknown = "bottom";
    for (let depth = 0; depth < 900; depth++) nested = { nested };
    const caller = await Caller.create({
      id: "deep",
      steps: [step("one", { tool: "registered", input: (context) => context.deep })],
    });
    const reply = await caller.call("steps/0/input", "context", [{ input: {}, deep: nested }]);
    assertEquals(valueOf(reply), nested);
  });

  it("validates with a schema and returns its issues", async () => {
    const caller = await Caller.create(everyCallbackWorkflow(() => {}), {
      registeredAgentId: (agent) => agent.id,
    });
    const accepted = valueOf(
      await caller.call("inputSchema", "value", [{ items: ["a"] }]),
    ) as SchemaAnswer;
    assertEquals(accepted, { success: true, data: { items: ["a"], label: "defaulted" } });

    const refused = valueOf(
      await caller.call("inputSchema", "value", [{ items: [1] }]),
    ) as SchemaAnswer;
    assert(!refused.success);
    assertEquals(refused.issues.map(({ path }) => path), [["items", 0]]);

    const many = valueOf(
      await caller.call("inputSchema", "value", [{ items: Array(1_000).fill(1) }]),
    ) as SchemaAnswer;
    assert(!many.success && many.issues.length === 20);
  });
});

describe("calling an inline tool", () => {
  it("gives it the project fields, an abort signal and no credential", async () => {
    let received: ToolExecutionContext | undefined;
    const caller = await Caller.create(oneStep(toolOf((input, context) => {
      received = context;
      return { input };
    })));
    const signal = new AbortController().signal;
    const context = {
      agentId: "workflow",
      projectId: "p",
      projectSlug: "slug",
      authToken: "secret-token",
      blobStorage: undefined,
    };
    assert(!encodeCallArguments("tool", [{}, context]).includes("secret-token"));
    const reply = await caller.call("steps/0/tool", "tool", [{ a: 1 }, context], { signal });
    assertEquals(valueOf(reply), { input: { a: 1 } });
    assertEquals([received?.agentId, received?.projectId, received?.projectSlug], [
      "workflow",
      "p",
      "slug",
    ]);
    assert(received);
    // The field is there without a value.
    assertEquals(Object.entries(received).filter(([name]) => name === "authToken"), [
      ["authToken", undefined],
    ]);
    assert(received.abortSignal === signal);
  });

  it("refuses to send blob storage", () => {
    assertThrows(
      () => encodeCallArguments("tool", [{}, { blobStorage: {} }]),
      Error,
      "Blob storage is not available",
    );
    assertThrows(
      () => encodeCallArguments("builder", [{ input: {}, context: {}, blobStorage: {} }]),
      Error,
      "Blob storage is not available",
    );
  });
});

describe("calling into a step list that a function built", () => {
  function counting(builds: { count: number }, name = (_count: number) => "work") {
    return {
      id: "dynamic",
      steps: ({ input }) => {
        builds.count++;
        const { greeting } = input as { greeting: string };
        return [
          step(name(builds.count), { tool: toolOf(() => greeting) }),
          loop("again", {
            maxIterations: 2,
            while: () => true,
            steps: (_context, iteration): WorkflowNode[] => [
              step("inner", { tool: toolOf(() => `${greeting} ${iteration.iteration}`) }),
            ],
          }),
        ];
      },
    } satisfies WorkflowDefinition;
  }
  const builder = (greeting: string) => [{ input: { greeting }, context: { input: {} } }];
  const secondIteration = [{ input: {} }, { iteration: 1, totalIterations: 1 }];

  it("keeps lists built with different arguments apart", async () => {
    const builds = { count: 0 };
    const caller = await Caller.create(counting(builds));
    const hello = await caller.build("steps", "builder", builder("hello"));
    const bye = await caller.build("steps", "builder", builder("bye"));
    // The lists look the same as data. Only the functions in them differ.
    assertEquals(hello.sha256, bye.sha256);
    const answers = [];
    for (const within of [hello, bye]) {
      answers.push(valueOf(await caller.call("steps/0/tool", "tool", [{}, {}], { within })));
    }
    assertEquals(answers, ["hello", "bye"]);
    assertEquals(builds.count, 2);
  });

  it("keeps the functions of two runs with the same input apart", async () => {
    let builds = 0;
    const caller = await Caller.create({
      id: "stateful",
      steps: () => {
        const id = ++builds;
        return [step("work", { tool: toolOf(() => id) })];
      },
    });
    const first = await caller.build("steps", "builder", builder("same"));
    const second = await caller.build("steps", "builder", builder("same"));
    const answers = [];
    for (const within of [first, second, first]) {
      answers.push(valueOf(await caller.call("steps/0/tool", "tool", [{}, {}], { within })));
    }
    assertEquals(answers, [1, 2, 1]);
  });

  it("passes one object as the input and the input of the context", async () => {
    const caller = await Caller.create({
      id: "shared",
      steps: ({ input, context }) => {
        (input as { changed?: boolean }).changed = true;
        return [step("work", { tool: "registered", input: { same: context.input === input } })];
      },
    });
    const input = { greeting: "hello" };
    const reply = await caller.call("steps", "builder", [{ input, context: { input } }], {
      buildId: "1",
    });
    assert(JSON.stringify(valueOf(reply)).includes('"same":true'));
    assertEquals(writesOf(reply)?.set, [["input", { greeting: "hello", changed: true }]]);
  });

  it("does not report a list that cannot be described as an error of the project", async () => {
    const caller = await Caller.create({
      id: "dated",
      steps: () => [step("work", { tool: "registered", input: { at: new Date(0) } })],
    });
    const reply = await caller.call("steps", "builder", builder("hello"), { buildId: "1" });
    assert(unanswered(reply).includes("not JSON"));
    const unnamed = await caller.call("steps", "builder", builder("hello"));
    assert(unanswered(unnamed).includes("needs a build id"));
  });

  it("builds a list again in a new process, also inside another list", async () => {
    const builds = { count: 0 };
    const caller = await Caller.create(counting(builds));
    const root = await caller.build("steps", "builder", builder("hello"));
    const inner = await caller.build("steps/1/steps", "loop", secondIteration, root);

    caller.invoker.clearStepLists();
    const call = () => caller.call("steps/0/tool", "tool", [{}, {}], { within: inner });
    assertEquals((await Promise.all([call(), call()])).map(valueOf), ["hello 1", "hello 1"]);
    assertEquals(builds.count, 2);
  });

  it("builds an evicted list again", async () => {
    const builds = { count: 0 };
    const caller = await Caller.create(counting(builds), { maxCachedStepLists: 1 });
    const first = await caller.build("steps", "builder", builder("hello"));
    await caller.build("steps", "builder", builder("bye"));
    const reply = await caller.call("steps/0/tool", "tool", [{}, {}], { within: first });
    assertEquals(valueOf(reply), "hello");
    assertEquals(builds.count, 3);
  });

  it("does not run a step of a list that came out differently", async () => {
    const caller = await Caller.create(counting({ count: 0 }, (count) => `work-${count}`));
    const within = await caller.build("steps", "builder", builder("hello"));
    caller.invoker.clearStepLists();
    const reply = await caller.call("steps/0/tool", "tool", [{}, {}], { within });
    assert(unanswered(reply).includes("returned different steps"));
    assert(reply.status === "unanswered" && reply.error.registered?.status === 409);
  });

  it("reports a list no workflow can run as an error of the project", async () => {
    const steps = (() => Promise.resolve([])) as unknown as () => WorkflowNode[];
    const caller = await Caller.create({
      id: "parent",
      steps: [subWorkflow("child", { workflow: { id: "child", steps } })],
    });
    const reply = await caller.call("steps/0/workflow/steps", "builder", [{
      input: {},
      context: {},
    }], { buildId: "1" });
    assertEquals(reply.status, "threw");
  });
});

describe("a call that gets no answer from project code", () => {
  it("is refused for another description, an unknown reference or malformed arguments", async () => {
    const caller = await Caller.create(oneStep(toolOf(() => 1)));
    const request = {
      version: WORKFLOW_CALL_PROTOCOL_VERSION,
      definitionSha256: caller.invoker.description.sha256,
      ref: "steps/0/tool",
      args: "[[],[]]",
    } as const;
    const refused = async (change: Record<string, unknown>) =>
      unanswered(await caller.invoker.invoke({ ...request, ...change }));

    assert((await refused({ definitionSha256: "0" })).includes("another workflow description"));
    assert((await refused({ ref: "steps/1/tool" })).includes("no such reference"));
    assert((await refused({ ref: "constructor" })).includes("no such reference"));
    for (const args of ["", "{}", "[]", "[[],[1,2]]", "[[],[1]]"]) {
      assert((await refused({ args })).includes("malformed"), args);
    }
    const within = { buildId: "1", ref: "steps/0/tool", args: "[[],[]]", sha256: "0" };
    assert((await refused({ within })).includes("does not build a step list"));
  });

  it("does not start for an aborted signal, also not to build a list", async () => {
    let calls = 0;
    const caller = await Caller.create({
      id: "aborted",
      steps: () => [step("one", { tool: toolOf(() => ++calls), input: { calls: ++calls } })],
    });
    const within = { buildId: "1", ref: "steps", args: '[[{"context":{}}]]', sha256: "0" };
    const reply = await caller.call("steps/0/tool", "tool", [{}, {}], {
      within,
      signal: AbortSignal.abort(new Error("stopped")),
    });
    assertEquals(unanswered(reply), "stopped");
    assertEquals(calls, 0);
  });

  it("is refused above the size limit, in both directions", async () => {
    const large = "x".repeat(MAX_WORKFLOW_CALL_JSON_BYTES);
    assertThrows(() => encodeCallArguments("value", [large]), Error, "exceeds");
    const caller = await Caller.create(oneStep(toolOf(() => large)));
    const reply = await caller.call("steps/0/tool", "tool", [{}, {}]);
    assert(unanswered(reply).includes("exceeds"));
  });

  it("is refused when the parts fit alone but not together", async () => {
    let calls = 0;
    const part = "x".repeat(MAX_WORKFLOW_CALL_JSON_BYTES * 0.6);
    const caller = await Caller.create({
      id: "parts",
      steps: [step("one", {
        tool: "registered",
        input: (context: WorkflowContext) => {
          calls++;
          context.added = part;
          return { part };
        },
      })],
    });
    const reply = await caller.call("steps/0/input", "context", [{ input: {} }]);
    assert(unanswered(reply).includes("exceeds"));
    assertEquals(calls, 1);

    // Two bytes for each character, so counting characters would not find it.
    const wide = "é".repeat(MAX_WORKFLOW_CALL_JSON_BYTES * 0.3);
    const within = { buildId: "1", ref: "steps", args: JSON.stringify([[wide]]), sha256: "0" };
    const request = await caller.call("steps/0/input", "context", [{ input: { wide } }], {
      within,
    });
    assert(unanswered(request).includes("A workflow call exceeds"));
    assertEquals(calls, 1);
  });

  it("does not build a list for a call that is cancelled first", async () => {
    let onOuterBuild = () => {};
    const builds = { outer: 0, inner: 0 };
    const caller = await Caller.create({
      id: "nested",
      steps: () => {
        builds.outer++;
        onOuterBuild();
        return [loop("again", {
          maxIterations: 1,
          while: () => true,
          steps: () => {
            builds.inner++;
            return [step("work", { tool: toolOf(() => "done") })];
          },
        })];
      },
    });
    const outer = await caller.build("steps", "builder", [{ input: {}, context: { input: {} } }]);
    const iteration = { iteration: 0, totalIterations: 0, previousResults: [] };
    const within = await caller.build("steps/0/steps", "loop", [{ input: {} }, iteration], outer);
    const call = (signal?: AbortSignal) =>
      caller.call("steps/0/tool", "tool", [{}, {}], { within, signal });

    caller.invoker.clearStepLists();
    const early = new AbortController();
    const cancelled = call(early.signal);
    early.abort(new Error("stopped early"));
    assertEquals(unanswered(await cancelled), "stopped early");
    assertEquals(builds, { outer: 1, inner: 1 });

    // Another call waits for the same lists and still gets them.
    const late = new AbortController();
    onOuterBuild = () => late.abort(new Error("stopped late"));
    const [first, second] = await Promise.all([call(late.signal), call()]);
    assertEquals(unanswered(first), "stopped late");
    assertEquals(valueOf(second), "done");
    assertEquals(builds, { outer: 2, inner: 2 });
  });

  it("is reported when JSON cannot hold the result", async () => {
    let result: unknown;
    const caller = await Caller.create(oneStep(toolOf(() => result)));
    const call = () => caller.call("steps/0/tool", "tool", [{}, {}]);
    for (
      result of [
        1n,
        () => 1,
        { nested: new Map([[1, 2]]) },
        new Error("no"),
        Number.NaN,
        new Uint8Array(1),
        new Blob(["text"]),
        [new SharedArrayBuffer(1)],
        { nested: new WeakMap() },
      ]
    ) {
      assert(unanswered(await call()).includes("cannot be sent as JSON"));
    }
    // As a stored run reads it back.
    result = { at: new Date(0), absent: undefined, empty: {}, bare: Object.create(null) };
    assertEquals(valueOf(await call()), { at: "1970-01-01T00:00:00.000Z", empty: {}, bare: {} });
  });

  it("reports a promise from a function that must answer at once as an error", async () => {
    const caller = await Caller.create({
      id: "asynchronous",
      steps: [step("one", { tool: "registered" })],
      output: () => Promise.reject(new Error("not awaited")),
    });
    const reply = await caller.call("output", "context", [{ input: {} }]);
    assert(reply.status === "threw" && reply.error.message.includes("asynchronous"));
  });

  it("reports an error of the project even when its changes cannot be sent", async () => {
    const caller = await Caller.create({
      id: "unsendable",
      steps: [step("one", {
        tool: "registered",
        input: (context: WorkflowContext) => {
          context.big = 1n;
          throw new Error("the reason");
        },
      })],
    });
    const reply = await caller.call("steps/0/input", "context", [{ input: {} }]);
    assert(reply.status === "threw" && reply.error.message === "the reason");
  });
});

describe("errors in messages", () => {
  const roundTrip = (error: unknown) => decodeProjectError(overTheWire(encodeProjectError(error)));

  it("keeps the identity of a registered error", () => {
    const original = AGENT_NOT_FOUND.create({ detail: "no agent", context: { id: "a" } });
    const error = roundTrip(original);
    assert(isVeryfrontError(error) && error instanceof VeryfrontError);
    assertEquals(
      [error.slug, error.status, error.message, error.detail, error.context],
      [original.slug, original.status, original.message, "no agent", { id: "a" }],
    );
  });

  it("keeps the cause of every error, also one that is not an error", () => {
    const socket = Object.assign(new Error("socket"), { code: "ECONNRESET" });
    const nested = AGENT_NOT_FOUND.create({ detail: "nested", cause: socket });
    for (
      const outer of [AGENT_NOT_FOUND.create({ cause: nested }), new Error("x", { cause: nested })]
    ) {
      const { cause } = roundTrip(outer);
      assert(isVeryfrontError(cause) && cause.detail === "nested");
      assert(cause.cause instanceof Error);
      assertEquals({ ...cause.cause }, { name: "Error", code: "ECONNRESET" });
    }
    assertEquals(roundTrip(AGENT_NOT_FOUND.create({ cause: "a text" })).cause, "a text");
    assertEquals(roundTrip(new Error("x", { cause: { code: 7 } })).cause, { code: 7 });
    assertEquals("cause" in roundTrip(new Error("x")), false);
  });

  it("keeps the exit code of a registered error", () => {
    const { slug, category, status, title } = AGENT_NOT_FOUND.create();
    const error = roundTrip(
      new VeryfrontError("x", { slug, category, status, title, exitCode: 3 }),
    );
    assert(isVeryfrontError(error) && error.exitCode === 3);
  });

  it("keeps the name, message, stack, fields and cause of another error", () => {
    const cause = Object.assign(new Error("socket"), { code: "ECONNRESET" });
    const original = Object.assign(new TypeError("reset", { cause }), {
      status: 429,
      callback: () => {},
    });
    const error = roundTrip(original);
    assertEquals([error.name, error.message, error.stack], [
      "TypeError",
      "reset",
      original.stack,
    ]);
    assertEquals({ ...error }, { name: "TypeError", status: 429 });
    assert(error.cause instanceof Error);
    assertEquals(error.cause.stack, cause.stack);
    assertEquals({ ...error.cause }, { name: "Error", code: "ECONNRESET" });
    assertEquals(roundTrip("just text").message, "just text");
  });

  it("keeps the validation errors of an output", () => {
    const errors = [{ path: "/total", message: "Required" }];
    const error = roundTrip(new OutputSchemaValidationError("bad output", errors));
    assert(error instanceof OutputSchemaValidationError);
    assertEquals(error.detail.errors, errors);
  });

  it("keeps an uncompilable output schema failure across a worker boundary", () => {
    const error = roundTrip(
      new UncompilableOutputSchemaValidationError("cannot compile", {
        cause: new Error("unsupported keyword"),
      }),
    );
    assert(error instanceof OutputSchemaValidationError);
    assertEquals(error.code, "OUTPUT_VALIDATION_FAILED");
    assert(error.cause instanceof Error);
    assertEquals(error.cause.message, "unsupported keyword");
    assertEquals(Reflect.get(error.detail, "reason"), "schema_uncompilable");
    assertEquals(error.detail.errors, []);
  });

  it("keeps small fields beside one that is too large", () => {
    const large = { first: "x".repeat(200_000), second: "x".repeat(200_000) };
    const error = roundTrip(Object.assign(new Error("busy"), large, { status: 429 }));
    assertEquals([Reflect.get(error, "status"), Reflect.has(error, "second")], [429, false]);
  });

  it("does not let fields replace the message", () => {
    const encoded = { ...encodeProjectError(new Error("text")), fields: { message: {}, name: 5 } };
    const error = decodeProjectError(encoded);
    assertEquals([error.name, error.message], ["Error", "text"]);
  });

  it("reports an error that cannot be read", () => {
    const hostile = Object.defineProperty(new Error(), "message", {
      get() {
        throw hostile;
      },
    });
    assert(roundTrip(hostile) instanceof Error);
  });

  it("drops error context that cannot be sent", () => {
    const context: Record<string, unknown> = {};
    context.self = context;
    const error = roundTrip(AGENT_NOT_FOUND.create({ detail: "no agent", context }));
    assertEquals((error as VeryfrontError).context, undefined);
  });
});
