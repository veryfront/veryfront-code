import "#veryfront/schemas/_test-setup.ts";
import { createEphemeralAgent } from "#veryfront/agent/factory.ts";
import { cacheMiddleware } from "#veryfront/agent/middleware/index.ts";
import { scriptedModel } from "#veryfront/agent/runtime/model-runtime.test-helpers.ts";
import type { Agent, AgentConfig, AgentOutputSchema } from "#veryfront/agent/types.ts";
import type { JsonSchema } from "#veryfront/extensions/schema/index.ts";
import { normalizeSourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { tool } from "#veryfront/tool";
import { step } from "../dsl/step.ts";
import { createHostWorkflowDefinition } from "../isolation/host-definition.ts";
import { WorkflowInvoker } from "../isolation/invoke-definition.ts";
import { messageDefinition, sendTo } from "../isolation/message-definition.test-helpers.ts";
import type { NodeState, WorkflowNode, WorkflowRun } from "../types.ts";
import { DAGExecutor } from "./dag/index.ts";
import { interruptionOfResult } from "./project-callback.ts";
import { StepExecutor, type StepExecutorConfig, type StepResult } from "./step-executor.ts";
import { captureWorkflowDefinition } from "./workflow-definition-snapshot.ts";

const getReportSchema = defineSchema((v) => v.object({ included: v.array(v.number()) }));
const REPORT_JSON_SCHEMA: JsonSchema & { required: string[] } = {
  type: "object",
  properties: { included: { type: "array", items: { type: "number" } } },
  required: ["included"],
  additionalProperties: false,
};
const MATCHING = '{"included":[12137,12136]}';
/** A placeholder where a number belongs, so the reply is not JSON. */
const MANGLED = '{"included":[12137,121_sentinel,12176]}';
const REPLY_PARTS = ["121", "sentinel"];

type Turns = Parameters<typeof scriptedModel>[0];

function writer(turns: Turns, config: Partial<AgentConfig> = {}) {
  const model = Object.assign(scriptedModel(turns, { only: "generate" }), {
    runtimeCapabilities: { structuredOutput: true },
  });
  const writerAgent = createEphemeralAgent({
    id: "writer",
    system: "Write the report.",
    model: "custom/step",
    resolveModelTransport: () => ({ model }),
    ...config,
  } as AgentConfig) as Agent;
  return { model, agent: writerAgent };
}

function run(node: WorkflowNode, config: StepExecutorConfig = {}): Promise<StepResult> {
  return new StepExecutor(config).execute(node, { input: {} });
}

const objectOf = (result: StepResult) =>
  (result.output as { object?: unknown } | undefined)?.object;

function assertRefused(result: StepResult, reason: string): void {
  assertEquals([result.success, result.output], [false, undefined]);
  assertEquals(
    result.error,
    `The reply of agent "writer" did not match the outputSchema of step "write": ${reason}`,
  );
  for (const part of REPLY_PARTS) assert(!result.error?.includes(part));
}

function workflowRun(nodeStates: Record<string, NodeState> = {}): WorkflowRun {
  return {
    id: "run",
    workflowId: "report",
    status: "running",
    input: {},
    context: { input: {} },
    nodeStates,
    currentNodes: [],
    checkpoints: [],
    pendingApprovals: [],
    createdAt: new Date(),
    sourceIntegrationPolicy: normalizeSourceIntegrationPolicy(undefined),
  };
}

/** A writer step and the step that posts what it wrote. */
function writeAndPost(writerAgent: Agent, outputSchema?: AgentOutputSchema) {
  const posted: unknown[] = [];
  const post = tool({
    id: "post",
    description: "Post the report",
    inputSchema: getReportSchema(),
    execute: (input) => {
      posted.push(input);
      return { ok: true };
    },
  });
  const nodes: WorkflowNode[] = [
    step("write", { agent: writerAgent, input: "Write", outputSchema }),
    {
      ...step("post", {
        tool: post,
        input: (context) => (context.write as { object: unknown }).object,
      }),
      dependsOn: ["write"],
    },
  ];
  return { nodes, posted };
}

describe("a workflow agent step with an outputSchema", () => {
  for (
    const [kind, outputSchema] of [
      ["Veryfront schema", getReportSchema()],
      ["JSON Schema", REPORT_JSON_SCHEMA],
    ] as const
  ) {
    it(`sends a ${kind} to the model and passes the checked value on`, async () => {
      const { model, agent } = writer([{ text: MATCHING }]);
      const { nodes, posted } = writeAndPost(agent, outputSchema);

      const outcome = await new DAGExecutor({ stepExecutor: new StepExecutor() })
        .execute(nodes, workflowRun());

      assertEquals(outcome.completed, true, outcome.error);
      assertEquals(posted, [{ included: [12137, 12136] }]);
      const format = model.calls[0]?.responseFormat as { type: string; schema: JsonSchema };
      assertEquals(format.type, "json_schema");
      assertEquals(format.schema.properties, REPORT_JSON_SCHEMA.properties);
    });
  }

  it("fails on a reply that is not JSON, and the next step does not run", async () => {
    const { agent } = writer([{ text: MANGLED }]);
    const { nodes, posted } = writeAndPost(agent, getReportSchema());

    const outcome = await new DAGExecutor({ stepExecutor: new StepExecutor() })
      .execute(nodes, workflowRun());

    assertEquals(outcome.completed, false);
    assertEquals(outcome.nodeStates.write?.status, "failed");
    assertEquals(posted, []);
    assertStringIncludes(outcome.error ?? "", 'outputSchema of step "write"');
    for (const part of REPLY_PARTS) assert(!outcome.error?.includes(part), outcome.error);
  });

  for (const outputSchema of [getReportSchema(), REPORT_JSON_SCHEMA]) {
    it("does not repeat a JSON reply that fails validation", async () => {
      const { agent } = writer([{ text: '{"included":["121_sentinel"],"121_sentinel":1}' }]);
      assertRefused(
        await run(step("write", { agent, outputSchema })),
        "the reply failed validation",
      );
    });
  }

  it("replaces the agent's own outputSchema and its answers", async () => {
    for (
      const config of [
        { outputSchema: defineSchema((v) => v.object({ other: v.string() }))() },
        { answers: ["Yes", "No"] },
      ]
    ) {
      const { agent } = writer([{ text: MATCHING }], config);
      const result = await run(step("write", { agent, outputSchema: getReportSchema() }));
      assertEquals(objectOf(result), { included: [12137, 12136] }, result.error);
    }
  });

  const draftTool = (calls: unknown[]) =>
    tool({
      id: "save_draft",
      description: "Save a draft",
      inputSchema: defineSchema((v) => v.object({}))(),
      execute: (input) => {
        calls.push(input);
        return { saved: true };
      },
    });
  const callDraft = { toolCalls: [{ id: "call-1", name: "save_draft", input: {} }] };

  it("lets the agent use its tools, and checks the last reply", async () => {
    const drafts: unknown[] = [];
    const { model, agent } = writer([callDraft, { text: MATCHING }], {
      tools: { save_draft: draftTool(drafts) },
    });

    const result = await run(step("write", { agent, outputSchema: getReportSchema() }));

    assertEquals(objectOf(result), { included: [12137, 12136] }, result.error);
    assertEquals(drafts.length, 1);
    for (const index of [0, 1]) {
      assertEquals(model.toolNames(index).includes("save_draft"), true);
      assertEquals((model.calls[index]?.responseFormat as { type?: string })?.type, "json_schema");
    }
  });

  it("fails when the step limit ends the agent with partial text", async () => {
    const { agent } = writer([{
      content: [
        { type: "text", text: "Saving 121_sentinel first." },
        { type: "tool-call", toolCallId: "call-1", toolName: "save_draft", input: "{}" },
      ],
      finishReason: "tool-calls",
    }], { tools: { save_draft: draftTool([]) }, maxSteps: 1 });

    assertRefused(
      await run(step("write", { agent, outputSchema: getReportSchema() })),
      "the agent reached its step limit before it gave a matching reply",
    );
  });

  it("fails when the schema returns no value", async () => {
    const { agent } = writer([{ text: MATCHING }]);
    const outputSchema = defineSchema((v) =>
      v.object({ included: v.array(v.number()) }).transform(() => undefined)
    )();
    assertRefused(
      await run(step("write", { agent, outputSchema })),
      "the schema returned no value",
    );
  });

  it("does not ask again without a retry, and does with one", async () => {
    const once = writer([{ text: MANGLED }, { text: MATCHING }]);
    assertRefused(
      await run(step("write", { agent: once.agent, outputSchema: getReportSchema() })),
      "the reply is not valid JSON",
    );
    assertEquals(once.model.callCount, 1);

    const twice = writer([{ text: MANGLED }, { text: MATCHING }]);
    const result = await run(step("write", {
      agent: twice.agent,
      outputSchema: getReportSchema(),
      retry: { maxAttempts: 2, initialDelay: 1 },
    }));
    assertEquals(objectOf(result), { included: [12137, 12136] }, result.error);
    assertEquals(twice.model.callCount, 2);
  });

  it("separates cached replies by outputSchema, including on retry", async () => {
    const cache = cacheMiddleware({ strategy: "memory" });
    const { model, agent: cachedAgent } = writer([
      { text: MATCHING },
      { text: MANGLED },
      { text: '{"title":"Ready"}' },
    ], { middleware: [cache] });
    const ask = (outputSchema: AgentOutputSchema, maxAttempts = 1) =>
      run(step("write", {
        agent: cachedAgent,
        input: "Write",
        outputSchema,
        retry: { maxAttempts, initialDelay: 1 },
      }));
    try {
      const report = getReportSchema();
      assertEquals((await ask(report)).success, true);
      assertEquals((await ask(report)).success, true);
      assertEquals(model.callCount, 1);
      const other = defineSchema((v) => v.object({ title: v.string() }))();
      const result = await ask(other, 2);
      assertEquals(objectOf(result), { title: "Ready" }, result.error);
      assertEquals(model.callCount, 3);
      assertEquals(objectOf(await ask(other)), { title: "Ready" });
      assertEquals(model.callCount, 3);
    } finally {
      cache.destroy();
    }
  });

  it("separates schema transforms and unconstrained replies with a custom cache key", async () => {
    const cache = cacheMiddleware({ strategy: "memory", keyGenerator: () => "same-prompt" });
    const { model, agent } = writer([
      { text: MATCHING },
      { text: MATCHING },
      { text: MATCHING },
    ], { middleware: [cache] });
    const first = defineSchema((v) =>
      v.object({ included: v.array(v.number()) }).transform(() => ({ label: "first" }))
    )();
    const second = defineSchema((v) =>
      v.object({ included: v.array(v.number()) }).transform(() => ({ label: "second" }))
    )();
    try {
      await agent.generate({ input: "Write" });
      assertEquals((await agent.generate({ input: "Write", outputSchema: first })).object, {
        label: "first",
      });
      assertEquals((await agent.generate({ input: "Write", outputSchema: second })).object, {
        label: "second",
      });
      assertEquals((await agent.generate({ input: "Write", outputSchema: first })).object, {
        label: "first",
      });
      assertEquals(model.callCount, 3);
    } finally {
      cache.destroy();
    }
  });

  it("separates mutated JSON Schema documents in the cache", async () => {
    const cache = cacheMiddleware({ strategy: "memory" });
    const { model, agent } = writer([
      { text: '{"label":"first"}' },
      { text: '{"label":"second"}' },
    ], { middleware: [cache] });
    const schema = {
      type: "object" as const,
      properties: { label: { type: "string" as const, const: "first" } },
      required: ["label"],
    };
    try {
      assertEquals((await agent.generate({ input: "Write", outputSchema: schema })).object, {
        label: "first",
      });
      schema.properties.label.const = "second";
      assertEquals((await agent.generate({ input: "Write", outputSchema: schema })).object, {
        label: "second",
      });
      assertEquals(model.callCount, 2);
    } finally {
      cache.destroy();
    }
  });

  it("checks the reply of an agent object that ignores the schema", async () => {
    const reply = (text: string) =>
      ({
        id: "writer",
        config: {},
        generate: () => Promise.resolve({ text, object: { unchecked: true }, status: "completed" }),
      }) as unknown as Agent;
    const outputSchema = getReportSchema();
    assertRefused(
      await run(step("write", { agent: reply(MANGLED), outputSchema })),
      "the reply is not valid JSON",
    );
    const result = await run(step("write", { agent: reply(MATCHING), outputSchema }));
    assertEquals(objectOf(result), { included: [12137, 12136] });
  });

  it("keeps another error of the agent as it is", async () => {
    const failing = {
      id: "writer",
      config: {},
      generate: () => Promise.reject(new Error("The provider is down")),
    } as unknown as Agent;
    const result = await run(step("write", { agent: failing, outputSchema: getReportSchema() }));
    assertEquals(result.error, "The provider is down");
  });

  it("does not run a completed step again, and its stored object stays the same", async () => {
    const { model, agent } = writer([{ text: MATCHING }]);
    const { nodes, posted } = writeAndPost(agent, getReportSchema());
    const execute = (workflow: WorkflowRun) =>
      new DAGExecutor({ stepExecutor: new StepExecutor() }).execute(nodes, workflow);
    const first = await execute(workflowRun());
    const write = JSON.parse(JSON.stringify(first.nodeStates.write)) as NodeState;
    assertEquals((write.output as { object: unknown }).object, { included: [12137, 12136] });

    const resumed = workflowRun({ write });
    resumed.context.write = write.output;
    const outcome = await execute(resumed);

    assertEquals(outcome.completed, true, outcome.error);
    assertEquals(model.callCount, 1);
    assertEquals(posted, [{ included: [12137, 12136] }, { included: [12137, 12136] }]);
    assertEquals(outcome.nodeStates.write?.output, write.output);
  });

  it("refuses an older excerpt from an agent with its own outputSchema", async () => {
    const { agent, model } = writer([{ text: MATCHING }], { outputSchema: getReportSchema() });
    const data = {
      captureStatus: "partial",
      reasons: ["array_truncated"],
      value: { included: [12137, "[truncated 89900 items]"] },
    };
    const replay = (output: unknown): StepExecutorConfig => ({
      agentRegistry: { get: () => agent },
      runAgentNode: () => Promise.resolve({ success: true, output, executionTime: 0 }),
    });
    for (const target of [agent, agent.id]) {
      const node = step("write", { agent: target });
      const result = await run(node, replay({ text: MATCHING, data, object: data }));
      assertEquals([result.success, result.output], [false, undefined]);
      assertStringIncludes(
        result.error ?? "",
        'The agent of step "write" finished before this run resumed, but the value its outputSchema accepted was not stored in full',
      );
      const whole = { text: MATCHING, data: { included: [12137, 12136] } };
      assertEquals((await run(node, replay(whole))).output, whole);
    }
    assertEquals(model.callCount, 0);
  });

  it("does not complete from a stored result without a value", async () => {
    const node = (outputSchema?: AgentOutputSchema) =>
      step("write", { agent: writer([{ text: MATCHING }]).agent, outputSchema });
    const stored = (output: unknown): StepExecutorConfig => ({
      runAgentNode: () => Promise.resolve({ success: true, output, executionTime: 0 }),
    });
    const textOnly = { text: MATCHING, status: "completed" };
    // A reply can have this shape too. A resume cannot tell the two apart, so it refuses both.
    const excerpt = { captureStatus: "partial", reasons: ["array_truncated"], value: {} };

    for (
      const output of [textOnly, { text: MATCHING, data: excerpt, object: excerpt }, { result: 42 }]
    ) {
      const result = await run(node(getReportSchema()), stored(output));
      assertEquals(result.success, false);
      assertStringIncludes(
        result.error ?? "",
        'The agent of step "write" finished before this run resumed, but the value its outputSchema accepted was not stored in full',
      );
    }

    assertEquals((await run(node(), stored(textOnly))).output, textOnly);
    const whole = { text: MATCHING, data: { included: [1] }, object: { included: [1] } };
    assertEquals((await run(node(getReportSchema()), stored(whole))).output, whole);
  });
});

describe("a step outputSchema whose project code runs in another process", () => {
  async function remoteStep(writerAgent: Agent, outputSchema: AgentOutputSchema) {
    const built = await messageDefinition({
      id: "report",
      steps: [step("write", { agent: writerAgent, outputSchema })],
    });
    assert(Array.isArray(built.steps));
    return built.steps[0]!;
  }

  it("reuses replies for the same remote declaration and checks each invocation", async () => {
    const cache = cacheMiddleware({ strategy: "memory" });
    const { model, agent } = writer([{ text: MATCHING }, { text: MATCHING }], {
      middleware: [cache],
    });
    let revision = 1;
    const versioned = defineSchema((v) =>
      v.object({ included: v.array(v.number()).transform(() => revision) })
    )();
    try {
      const node = await remoteStep(agent, versioned);
      assertEquals(objectOf(await run(node)), { included: 1 });
      revision = 2;
      assertEquals(objectOf(await run(node)), { included: 2 });
      assertEquals(model.callCount, 1);
      const other = await remoteStep(agent, getReportSchema());
      assertEquals(objectOf(await run(other)), { included: [12137, 12136] });
      assertEquals(model.callCount, 2);
    } finally {
      cache.destroy();
    }
  });

  it("sends its document to the model and returns what the schema returned", async () => {
    const { model, agent } = writer([{ text: MATCHING }]);
    const schema = defineSchema((v) =>
      v.object({ included: v.array(v.number()).transform((list) => list.toSorted()) })
    )();
    const result = await run(await remoteStep(agent, schema));
    assertEquals(objectOf(result), { included: [12136, 12137] }, result.error);
    assertEquals((model.calls[0]?.responseFormat as { type?: string })?.type, "json_schema");
  });

  for (const outputSchema of [getReportSchema(), REPORT_JSON_SCHEMA]) {
    it("accepts and refuses the same replies", async () => {
      const ask = async (text: string) =>
        await run(await remoteStep(writer([{ text }]).agent, outputSchema));
      assertEquals(objectOf(await ask(MATCHING)), { included: [12137, 12136] });
      assertRefused(await ask(MANGLED), "the reply is not valid JSON");
      assertRefused(
        await ask('{"included":["121_sentinel"]}'),
        "the reply failed validation",
      );
    });
  }

  it("does not repeat what a schema throws about a reply", async () => {
    const schema = defineSchema((v) =>
      v.object({ name: v.string() }).transform((value) => {
        throw new Error(`Unknown name ${value.name}`);
      })
    )();
    const reply = () => writer([{ text: '{"name":"121_sentinel"}' }]).agent;
    for (
      const node of [
        step("write", { agent: reply(), outputSchema: schema }),
        await remoteStep(reply(), schema),
      ]
    ) assertRefused(await run(node), "the reply failed validation");
  });

  it("refuses a JSON Schema that cannot be compiled before the agent runs", async () => {
    const outputSchema = {
      type: "object",
      properties: { a: { type: "nope" } },
    } as unknown as JsonSchema;
    const { model, agent } = writer([{ text: "{}" }]);
    const node = step("write", { agent, outputSchema });
    const result = await run(node);
    assertEquals(result.success, false);
    assertStringIncludes(result.error ?? "", 'Agent "writer"');
    assertStringIncludes(result.error ?? "", 'step "write"');
    assertEquals(model.callCount, 0);
    const error = await assertRejects(
      () =>
        WorkflowInvoker.create({
          id: "report",
          steps: [step("write", { agent: "writer", outputSchema })],
        }),
      Error,
    );
    assertStringIncludes(String(error), 'outputSchema" is a JSON Schema that cannot be compiled');
  });

  for (const maxSteps of [1, 3]) {
    it(`never repeats a check that got no answer, with a limit of ${maxSteps}`, async () => {
      const invoker = await WorkflowInvoker.create({
        id: "report",
        steps: [step("write", { agent: "writer", outputSchema: getReportSchema() })],
      });
      const built = await createHostWorkflowDefinition(
        invoker.description,
        () => Promise.reject(new Error("The process stopped")),
      );
      assert(Array.isArray(built.steps));
      const noop = tool({
        id: "noop",
        description: "Do nothing",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: () => ({ ok: true }),
      });
      const turn = maxSteps > 1 ? { text: MATCHING } : {
        content: [
          { type: "text", text: MATCHING },
          { type: "tool-call", toolCallId: "call-1", toolName: "noop", input: "{}" },
        ],
        finishReason: "tool-calls",
      };
      const { model, agent } = writer([turn], { tools: { noop }, maxSteps });
      const [node] = built.steps;
      const result = await run({
        ...node!,
        config: { ...node!.config, retry: { maxAttempts: 3, initialDelay: 1 } },
      } as WorkflowNode, { agentRegistry: { get: () => agent } });

      assertEquals(result.success, false);
      assertStringIncludes(result.error ?? "", "Project code stopped before it answered");
      assert(interruptionOfResult(result));
      assertEquals(model.callCount, 1);
    });
  }

  it("keeps the schema when a steps function builds the step", async () => {
    const invoker = await WorkflowInvoker.create({
      id: "report",
      steps: () => [step("write", { agent: "writer", outputSchema: REPORT_JSON_SCHEMA })],
    });
    const built = await createHostWorkflowDefinition(invoker.description, sendTo(invoker));
    const { startProjectCall, PendingProjectCall } = await import("./project-callback.ts");
    const pending = startProjectCall(
      built.steps as (input: unknown) => unknown,
      undefined,
      [{ input: {}, context: { input: {} } }],
    );
    assert(pending instanceof PendingProjectCall);
    const [node] = await pending.answer as WorkflowNode[];
    const { agent } = writer([{ text: MATCHING }]);
    const result = await run(node!, { agentRegistry: { get: () => agent } });
    assertEquals(objectOf(result), { included: [12137, 12136] }, result.error);
  });
});

describe("the definition of a step with an outputSchema", () => {
  const captured = (
    outputSchema: unknown,
    config: Record<string, unknown> = { agent: "writer" },
  ) => {
    const definition = captureWorkflowDefinition({
      id: "report",
      steps: [{ id: "write", config: { type: "step", ...config, outputSchema } } as WorkflowNode],
    });
    assert(Array.isArray(definition.steps));
    return (definition.steps[0]!.config as { outputSchema?: unknown }).outputSchema;
  };
  const refusal = (work: () => unknown): string => {
    try {
      work();
    } catch (error) {
      return (error as Error).message;
    }
    return "accepted";
  };

  it("keeps a schema, and its own copy of a JSON Schema", () => {
    const schema = getReportSchema();
    assertEquals(captured(schema) === schema, true);
    const document = structuredClone(REPORT_JSON_SCHEMA);
    const kept = captured(document);
    document.required.length = 0;
    assertEquals(kept, REPORT_JSON_SCHEMA);
  });

  it("refuses a value that is not a schema, and a schema on a tool step", () => {
    for (const value of [null, "schema", {}, { unrelated: true }, () => ({}), new Proxy({}, {})]) {
      assertStringIncludes(refusal(() => captured(value)), "outputSchema must be a schema");
    }
    assertStringIncludes(
      refusal(() => captured(REPORT_JSON_SCHEMA, { tool: "post" })),
      "outputSchema requires an agent step",
    );
  });
});
