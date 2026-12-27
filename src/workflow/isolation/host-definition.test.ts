import "#veryfront/schemas/_test-setup.ts";
import { INVALID_ARGUMENT } from "#veryfront/errors";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { snapshotRunSchemaPair } from "#veryfront/schemas/schema-identity.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { Tool, ToolExecutionContext } from "#veryfront/tool/types.ts";
import { computeHash } from "#veryfront/utils/hash-utils.ts";
import { createWorkflowClient } from "../api/workflow-client.ts";
import { MemoryBackend } from "../backends/memory.ts";
import { loop, step, waitForApproval, when } from "../dsl/index.ts";
import { everyCallbackWorkflow } from "../executor/every-callback-workflow.test-helpers.ts";
import {
  isInterruptedProjectCall,
  PendingProjectCall,
  startProjectCall,
} from "../executor/project-callback.ts";
import { runWithWorkflowTenant } from "../executor/step-executor.ts";
import { captureWorkflowDefinition } from "../executor/workflow-definition-snapshot.ts";
import type { StepNodeConfig, WorkflowContext, WorkflowDefinition } from "../types.ts";
import {
  createHostWorkflowDefinition,
  type SendWorkflowCall,
  type WorkflowCallOptions,
} from "./host-definition.ts";
import { WorkflowInvoker } from "./invoke-definition.ts";
import { sendTo } from "./message-definition.test-helpers.ts";
import { WORKFLOW_CALL_PROTOCOL_VERSION, type WorkflowCallRequest } from "./protocol.ts";

const getChoiceSchema = defineSchema((v) => v.object({ choice: v.string() }));
const inline = (execute: Tool["execute"]): Tool => ({
  id: "inline",
  type: "function",
  description: "Inline tool",
  inputSchema: getChoiceSchema(),
  execute,
});

interface Sent {
  request: WorkflowCallRequest;
  options: WorkflowCallOptions;
}

/** Build the server's side of `definition` and record what it sends. */
async function host(definition: WorkflowDefinition, answer?: SendWorkflowCall) {
  const invoker = await WorkflowInvoker.create(definition, {
    registeredAgentId: (agent) => agent.id,
  });
  const sent: Sent[] = [];
  const send = answer ?? sendTo(invoker);
  const built = await createHostWorkflowDefinition(invoker.description, (request, options) => {
    sent.push({ request, options });
    return send(request, options);
  });
  return { built, sent, invoker };
}

async function describedAs(skeleton: unknown) {
  const text = JSON.stringify(skeleton);
  return {
    version: WORKFLOW_CALL_PROTOCOL_VERSION,
    skeleton: text,
    sha256: await computeHash(text),
  };
}

const neverSent: SendWorkflowCall = () => Promise.reject(new Error("must not be sent"));

function stepOf(definition: WorkflowDefinition, index = 0): StepNodeConfig {
  assert(Array.isArray(definition.steps));
  return definition.steps[index]!.config as StepNodeConfig;
}

/** Call a field the way the workflow executor does. */
async function call(fn: unknown, args: unknown[]): Promise<unknown> {
  // deno-lint-ignore no-explicit-any -- a field with any signature
  const pending = startProjectCall(fn as (...args: any[]) => unknown, undefined, args);
  assert(pending instanceof PendingProjectCall);
  return await pending.answer;
}

async function interrupted(work: Promise<unknown>): Promise<string> {
  const error: unknown = await assertRejects(() => work);
  assert(error instanceof Error && isInterruptedProjectCall(error), String(error));
  return error.message;
}

describe("a workflow built from its description", () => {
  it("has the fields, order and data of the described one", async () => {
    const definition = everyCallbackWorkflow(() => {});
    const { built } = await host(definition);
    assert(Array.isArray(built.steps) && Array.isArray(definition.steps));
    assertEquals(built.id, definition.id);
    /** What a definition holds, with a name for each piece of project code. */
    const outline = (value: unknown): unknown => {
      if (typeof value === "function") return "function";
      if (typeof value !== "object" || value === null) return value;
      if (Array.isArray(value)) return value.map(outline);
      if ("safeParse" in value) return "schema";
      const { id } = value as { id?: unknown };
      if ("generate" in value) return id;
      if ("execute" in value) return ["tool", id];
      return Object.fromEntries(
        Object.entries(value).filter(([, item]) => item !== undefined)
          .map(([key, item]) => [key, outline(item)]),
      );
    };
    assertEquals(outline(built), outline(captureWorkflowDefinition(definition)));
  });

  it("reports the schemas of the described one", async () => {
    const definition: WorkflowDefinition = {
      id: "schemas",
      inputSchema: getChoiceSchema(),
      outputSchema: getChoiceSchema(),
      steps: [step("one", { tool: "registered" })],
    };
    const { built } = await host(definition);
    const expected = await snapshotRunSchemaPair(definition);
    assertEquals(expected.state, "captured");
    assertEquals(await snapshotRunSchemaPair(built), expected);
  });

  it("names each list it builds and sends how it was built", async () => {
    const { built, sent } = await host({
      id: "lists",
      steps: () => [
        loop("outer", {
          while: () => false,
          maxIterations: 1,
          steps: () => [step("inner", { tool: "registered", input: () => "input" })],
        }),
      ],
    });
    const context = { input: 1 };
    const build = () =>
      call(built.steps, [{ input: 1, context, blobStorage: undefined, blob: {} }]) as Promise<
        Array<{ config: Record<string, unknown> }>
      >;
    const [outer] = await build();
    await build();
    const [inner] = await call(outer!.config.steps, [context, {}]) as Array<
      { config: Record<string, unknown> }
    >;
    assertEquals(await call(inner!.config.input, [context]), "input");

    const requests = sent.map(({ request }) => request);
    assertEquals(new Set(requests.map(({ buildId }) => buildId)).size, 4);
    assertEquals(requests[2]?.within?.buildId, requests[0]?.buildId);
    assertEquals(requests[3]?.within?.buildId, requests[2]?.buildId);
    assertEquals(requests[3]?.within?.within?.buildId, requests[0]?.buildId);
  });

  it("never runs a tool to check its input", async () => {
    let runs = 0;
    const tool = inline(() => Promise.resolve(++runs));
    const { built, sent } = await host({ id: "check", steps: [step("one", { tool })] });
    await interrupted(call((stepOf(built).tool as Tool).inputSchema.safeParse, [{}]));
    assertEquals([runs, sent.length], [0, 0]);
  });

  it("does not offer to read a step list that is built elsewhere", async () => {
    const steps = [step("one", { tool: "registered" })];
    const { built } = await host({ id: "dynamic", introspect: true, steps: () => steps });
    assertEquals(built.introspect, undefined);
    assertEquals((await host({ id: "list", introspect: true, steps })).built.introspect, true);
  });

  it("keeps the credential of a run out of every message", async () => {
    let received: ToolExecutionContext | undefined;
    const definition: WorkflowDefinition = {
      id: "tenant",
      steps: [step("one", {
        input: (context: WorkflowContext) => Object.keys(context),
        tool: inline((_input, context) => {
          received = context;
          return Promise.resolve("done");
        }),
      })],
    };
    const { built, sent } = await host(definition);
    const client = createWorkflowClient({ backend: new MemoryBackend() });
    client.register(built);
    const handle = await runWithWorkflowTenant(
      { token: "run-credential", projectSlug: "slug", projectId: "p", productionMode: true },
      () => client.start("tenant", {}),
    );
    await handle.settled();
    assertEquals((await client.getRun(handle.runId))?.status, "completed");
    await client.destroy();

    assertEquals(sent.length, 2);
    assertEquals(JSON.stringify(sent.map(({ request }) => request)).includes("credential"), false);
    const credentialOf = (context: object | undefined) =>
      context && Reflect.get(context, "authToken");
    assertEquals([received?.projectSlug, credentialOf(received)], ["slug", undefined]);
    // Only the function that sends the call gets it, for requests the server makes for the tool.
    assertEquals(sent.map(({ options }) => credentialOf(options.toolContext)), [
      undefined,
      "run-credential",
    ]);
  });
});

describe("a description that cannot be trusted", () => {
  const node = (config: Record<string, unknown>) => ({
    id: "w",
    steps: [{ id: "one", config: { settings: {}, fields: {}, lists: {}, ...config } }],
  });
  const fn = (call: string, ref: unknown = "ref") => ({ kind: "function", ref, call });
  const tool = { kind: "tool", ref: "ref", id: "t" };

  const refused: Record<string, unknown> = {
    "is not an object": [],
    "has an unknown field": { id: "w", steps: [], extra: 1 },
    "has an own prototype field": JSON.parse('{"id":"w","steps":[],"__proto__":{"output":1}}'),
    "has an unknown step type": node({ type: "constructor" }),
    "sets a field that holds project code as a setting": node({
      type: "step",
      settings: { tool: "other" },
      tool,
    }),
    "puts a field on a step that has none of it": node({
      type: "step",
      tool,
      fields: { items: fn("context") },
    }),
    "names another kind of call than the field has": node({
      type: "step",
      tool,
      fields: { input: fn("tool") },
    }),
    "gives data where only a function fits": node({
      type: "branch",
      fields: { condition: { kind: "data", value: true } },
      lists: JSON.parse('{"then":[]}'),
    }),
    "has an empty reference": node({ type: "step", tool, fields: { skip: fn("context", "") } }),
    "has an overlong reference": node({
      type: "step",
      tool,
      fields: { skip: fn("context", "r".repeat(5_000)) },
    }),
    "has a tool of another kind": node({ type: "step", tool: { ...tool, kind: "function" } }),
    "has an agent that is not an id": node({ type: "step", agent: { id: "a" } }),
    "has a schema that is not one": {
      id: "w",
      steps: [],
      inputSchema: { kind: "schema", ref: "r", optional: false, document: [] },
    },
    "gives a loop two step lists": node({
      type: "loop",
      settings: { maxIterations: 1 },
      fields: { while: fn("loop"), steps: fn("loop") },
      lists: { steps: [] },
    }),
    "breaks a rule of every definition": node({ type: "step", tool, settings: { timeout: -1 } }),
  };
  for (const [name, skeleton] of Object.entries(refused)) {
    it(`is refused when it ${name}`, async () => {
      const error = await assertRejects(
        async () => await createHostWorkflowDefinition(await describedAs(skeleton), neverSent),
        Error,
      );
      assertEquals((error as Error & { slug?: string }).slug, INVALID_ARGUMENT.slug, String(error));
    });
  }

  it("is refused by its depth before anything reads all of it", async () => {
    const levels = 50_000;
    const open =
      '[{"id":"p","config":{"type":"parallel","settings":{},"fields":{},"lists":{"nodes":';
    const text = `{"id":"w","steps":${open.repeat(levels)}[]${"}}}]".repeat(levels)}}`;
    const message = { version: WORKFLOW_CALL_PROTOCOL_VERSION, skeleton: text };
    await assertRejects(
      async () =>
        createHostWorkflowDefinition({ ...message, sha256: await computeHash(text) }, neverSent),
      Error,
      "nested too deeply",
    );
  });

  it("is refused when it is not the text its identity names", async () => {
    const message = await describedAs({ id: "w", steps: [] });
    for (
      const changed of [
        { ...message, skeleton: message.skeleton + " " },
        { ...message, version: 2 },
        { ...message, extra: true },
        undefined,
      ]
    ) {
      await assertRejects(() => createHostWorkflowDefinition(changed, neverSent), Error);
    }
  });
});

describe("an answer that cannot be trusted", () => {
  const definition: WorkflowDefinition = {
    id: "answers",
    inputSchema: getChoiceSchema(),
    steps: [
      step("one", { tool: "registered", input: () => null }),
      when("two", () => true, [step("three", { tool: "registered" })]),
    ],
  };
  const answering = async (reply: unknown) => {
    const { built } = await host(definition, () => Promise.resolve(reply));
    return built;
  };

  it("never counts as an answer when it is incomplete or malformed", async () => {
    for (
      const reply of [
        undefined,
        null,
        {},
        { status: "returned", value: 1 },
        { status: "returned", value: "{" },
        { status: "returned", extra: 1 },
        { status: "threw" },
        { status: "threw", error: { name: "Error" } },
        { status: "unanswered", error: { name: "Error", message: "lost" } },
        { status: "returned", contextWrites: '{"set":[["_tenant",1]],"delete":[]}' },
        { status: "returned", contextWrites: '{"set":[["a",1],["__proto__",{}]],"delete":[]}' },
        { status: "returned", contextWrites: '{"set":[],"delete":["_tenant"]}' },
        { status: "returned", contextWrites: '{"set":{}}' },
      ]
    ) {
      const context = { input: 1, _tenant: "kept" };
      const input = stepOf(await answering(reply)).input;
      await interrupted(call(input, [context]));
      assertEquals(context, { input: 1, _tenant: "kept" });
    }
  });

  it("never counts as a schema's decision when it is not one", async () => {
    for (
      const value of [undefined, true, { success: "yes" }, { success: false }, {
        success: false,
        issues: [{ message: "no path" }],
      }]
    ) {
      const reply = value === undefined
        ? { status: "returned" }
        : { status: "returned", value: JSON.stringify(value) };
      const { inputSchema } = await answering(reply);
      await interrupted(call(inputSchema?.safeParse, [{}]));
    }
  });

  it("is refused when a list is not the one its identity names", async () => {
    const list = JSON.stringify([]);
    for (const stepListSha256 of [undefined, "0".repeat(64)]) {
      const { built } = await host(
        { id: "builder", steps: () => [] },
        () => Promise.resolve({ status: "returned", value: list, stepListSha256 }),
      );
      await interrupted(call(built.steps, [{ input: 1, context: { input: 1 } }]));
    }
  });

  it("is refused when a list it built breaks a rule of every definition", async () => {
    const node = (id: string, config: Record<string, unknown>) => ({
      id,
      config: { settings: {}, fields: {}, lists: {}, ...config },
    });
    const tool = { type: "step", tool: "registered" };
    const refused = {
      'reserved workflow context namespace "_tenant"': [node("_tenant", tool)],
      "checkpoint": [node("one", { ...tool, settings: { checkpoint: "no" } })],
      "maxIterations": [node("loop", {
        type: "loop",
        settings: { maxIterations: 250 },
        fields: { while: { kind: "function", ref: "r", call: "loop" } },
        lists: { steps: [] },
      })],
    };
    const nested = loop("outer", { while: () => true, maxIterations: 1, steps: () => [] });
    for (const [reason, list] of Object.entries(refused)) {
      const value = JSON.stringify(list);
      const reply = { status: "returned", value, stepListSha256: await computeHash(value) };
      const { built } = await host({ id: "lists", steps: [nested] }, () => Promise.resolve(reply));
      const { steps } = stepOf(built) as unknown as { steps: unknown };
      const message = await interrupted(call(steps, [{ input: 1 }, {}]));
      assert(message.includes(reason), message);
    }
  });

  it("never replaces the tenant with what a loop returns", async () => {
    const ends = loop("loop", {
      while: () => false,
      maxIterations: 1,
      steps: [step("one", { tool: "registered" })],
      onComplete: () => ({}),
      onMaxIterations: () => ({}),
    });
    for (const value of ['{"_tenant":{"projectId":"other"}}', '{"__proto__":{"a":1}}']) {
      const reply = { status: "returned", value };
      const { built } = await host({ id: "ends", steps: [ends] }, () => Promise.resolve(reply));
      const config = stepOf(built) as unknown as Record<string, unknown>;
      for (const name of ["onComplete", "onMaxIterations"]) {
        await interrupted(call(config[name], [{ input: 1 }, {}]));
      }
    }
  });

  it("says why there is none when the message does not fit", async () => {
    const { built } = await host(definition, neverSent);
    const message = await interrupted(
      call(stepOf(built).input, [{ input: "x".repeat(11 * 1024 * 1024) }]),
    );
    assert(message.includes("exceeds"), message);
  });
});

describe("a schema whose check runs in another process", () => {
  it("returns the value and the issues of the check", async () => {
    const { built } = await host({
      id: "checks",
      inputSchema: getChoiceSchema(),
      steps: [waitForApproval("ask", { message: "?", responseSchema: getChoiceSchema() })],
    });
    const safeParse = built.inputSchema?.safeParse;
    assertEquals(await call(safeParse, [{ choice: "yes", other: 1 }]), {
      success: true,
      data: { choice: "yes" },
    });
    const refused = await call(safeParse, [{ choice: 1 }]) as {
      success: boolean;
      issues: Array<{ path: unknown }>;
      error: unknown;
    };
    assertEquals([refused.success, refused.issues.map(({ path }) => path)], [false, [["choice"]]]);
    assert(refused.error instanceof Error);
  });
});
