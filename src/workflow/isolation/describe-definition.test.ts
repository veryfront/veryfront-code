import "#veryfront/schemas/_test-setup.ts";
import type { Agent } from "#veryfront/agent/types.ts";
import { schemaIdentitySha256 } from "#veryfront/schemas/schema-identity.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { computeHash } from "#veryfront/utils/hash-utils.ts";
import { map, step } from "../dsl/index.ts";
import {
  dynamicStepsWorkflow,
  everyCallbackWorkflow,
} from "../executor/every-callback-workflow.test-helpers.ts";
import type { WorkflowDefinition } from "../types.ts";
import { describeWorkflowDefinition } from "./describe-definition.ts";
import type { DefinitionSkeleton, NodeSkeleton } from "./protocol.ts";

const ignore = () => {};
const registeredAgentId = (agent: Agent) => agent.id;

async function skeletonOf(definition: WorkflowDefinition): Promise<DefinitionSkeleton> {
  const { message } = await describeWorkflowDefinition(definition, { registeredAgentId });
  return JSON.parse(message.skeleton);
}

function nodeOf(skeleton: DefinitionSkeleton, id: string): NodeSkeleton {
  assert(Array.isArray(skeleton.steps));
  const node = skeleton.steps.find((candidate) => candidate.id === id);
  assert(node, `no node ${id}`);
  return node;
}

/** Every reference in a skeleton, wherever it is. */
function referencesIn(value: unknown): string[] {
  if (typeof value !== "object" || value === null) return [];
  const { kind, ref } = value as { kind?: unknown; ref?: unknown };
  if (typeof ref === "string" && kind !== "data") return [ref];
  return Object.values(value).flatMap(referencesIn);
}

describe("describing a workflow", () => {
  it("refuses a description that is too large once it is part of a message", async () => {
    const input = { quotes: Array.from({ length: 50 }, () => '"'.repeat(60_000)) };
    await assertRejects(
      () => skeletonOf({ id: "large", steps: [step("one", { tool: "registered", input })] }),
      Error,
      "Workflow description exceeds",
    );
  });

  it("refers to every function, schema and tool, and to nothing else", async () => {
    for (const definition of [everyCallbackWorkflow(ignore), dynamicStepsWorkflow(ignore)]) {
      const { message, callables } = await describeWorkflowDefinition(definition, {
        registeredAgentId,
      });
      const references = referencesIn(JSON.parse(message.skeleton));
      assertEquals(new Set(references).size, references.length);
      assertEquals(new Set(references), new Set(callables.keys()));
    }
  });

  it("describes each node type as data", async () => {
    const skeleton = await skeletonOf(everyCallbackWorkflow(ignore));
    assertEquals([skeleton.id, skeleton.version], ["every-callback", "1"]);

    const flaky = nodeOf(skeleton, "flaky").config;
    assertEquals(flaky.fields, {
      skip: { kind: "function", ref: "steps/0/skip", call: "context" },
      input: { kind: "function", ref: "steps/0/input", call: "context" },
    });
    assertEquals(flaky.retry?.maxAttempts, 2);
    assertEquals(flaky.retry?.retryIf?.call, "retry");
    assert(typeof flaky.tool === "object" && flaky.tool.id === "flaky.tool");

    const ask = nodeOf(skeleton, "ask").config;
    assertEquals(ask.agent, "ask.agent");
    assertEquals(ask.fields.input, { kind: "data", value: "question" });
    assertEquals(ask.settings.checkpoint, false);

    assertEquals(
      nodeOf(skeleton, "together").config.lists.nodes?.[0]?.id,
      "together/together-only",
    );
    const choose = nodeOf(skeleton, "choose").config.lists;
    assertEquals([choose.then?.[0]?.id, choose.else?.[0]?.id], [
      "choose/then/chosen",
      "choose/else/other",
    ]);

    const processor = nodeOf(skeleton, "each").config.processor;
    assert(processor?.kind === "workflow");
    assertEquals(processor.workflow.steps, {
      kind: "function",
      ref: "steps/5/processor/steps",
      call: "builder",
    });
    const nested = nodeOf(skeleton, "nested").config;
    assert(typeof nested.workflow === "object");
    assertEquals(nested.workflow.id, "inner-workflow");
    assertEquals(nested.fields.output, {
      kind: "function",
      ref: "steps/6/output",
      call: "value",
    });

    assertEquals(nodeOf(skeleton, "repeat").config.fields.steps?.kind, "function");
    assertEquals(nodeOf(skeleton, "exhaust").config.lists.steps?.[0]?.id, "exhaust/once");
    assertEquals(nodeOf(skeleton, "event").config.settings.waitType, "event");
    assertEquals(nodeOf(skeleton, "pause").config.settings._waitKind, "delay");
    assertEquals(nodeOf(skeleton, "children").config.fields.runIds?.kind, "function");
  });

  it("describes the processor node of a map", async () => {
    const skeleton = await skeletonOf({
      id: "mapped",
      steps: [
        map("each", { items: [1, 2], processor: step("one", { tool: "registered", input: {} }) }),
      ],
    });
    const { fields, processor } = nodeOf(skeleton, "each").config;
    assertEquals(fields.items, { kind: "data", value: [1, 2] });
    assert(processor?.kind === "node");
    assertEquals([processor.node.id, processor.node.config.tool], ["one", "registered"]);
  });

  it("carries both JSON Schema documents and the identity of a schema", async () => {
    const definition = everyCallbackWorkflow(ignore);
    const { inputSchema } = await skeletonOf(definition);
    assert(inputSchema?.document && inputSchema.inputDocument);
    assertEquals(inputSchema.optional, false);
    assertEquals(inputSchema.sha256, await schemaIdentitySha256(definition.inputSchema));
    // A field with a default is optional to send and always present afterwards.
    assertEquals(inputSchema.inputDocument.required, ["items"]);
  });

  it("identifies the exact text it returns", async () => {
    const first = await describeWorkflowDefinition(dynamicStepsWorkflow(ignore));
    const second = await describeWorkflowDefinition(dynamicStepsWorkflow(ignore));
    assertEquals(first.message, second.message);
    assertEquals(first.message.sha256, await computeHash(first.message.skeleton));
  });

  it("refuses an agent object that the project does not register", async () => {
    await assertRejects(
      () => describeWorkflowDefinition(everyCallbackWorkflow(ignore)),
      Error,
      'Step "ask" holds an agent',
    );
  });

  it("refuses data that JSON would change", async () => {
    for (const value of [new Date(0), new Map(), Number.NaN, [undefined]]) {
      await assertRejects(
        () =>
          describeWorkflowDefinition({
            id: "dated",
            steps: [step("one", { tool: "registered", input: { value } })],
          }),
        Error,
        '"steps/0/input" holds data that is not JSON',
      );
    }
  });
});
