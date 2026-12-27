import "#veryfront/schemas/_test-setup.ts";
import { agent } from "#veryfront/agent/factory.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { createWorkflowClient } from "../api/workflow-client.ts";
import { MemoryBackend } from "../backends/memory.ts";
import { step, workflow } from "../dsl/index.ts";
import { createHostWorkflowDefinition } from "./host-definition.ts";
import type { WorkflowSkeletonMessage } from "./protocol.ts";
import { runWorkerWorkflowWork } from "./worker-workflow-work.ts";

const getAnySchema = defineSchema((v) => v.object({}).passthrough());
const signal = new AbortController().signal;

function work(module: Record<string, unknown>, input: unknown): Promise<unknown> {
  return runWorkerWorkflowWork({ module, moduleId: "module", input, signal });
}

describe("the workflow handler of a project worker", () => {
  it("lists the workflows of a module, also one that is not valid", async () => {
    const steps = [step("one", { tool: "registered" })];
    const described = await work({
      default: workflow({ id: "wrapped", steps }),
      plain: { id: "plain", steps },
      broken: { id: "broken", steps: 1 },
      helper: () => 1,
      settings: { id: "settings" },
    }, { op: "describe-module" }) as { workflows: Array<Record<string, string>> };
    assertEquals(
      described.workflows.map(({ exportName, id }) => [exportName, id]),
      [["default", "wrapped"], ["plain", "plain"], ["broken", undefined]],
    );
    assertStringIncludes(described.workflows[2]!.problem!, "steps must be an array");
  });

  it("describes a workflow and calls its functions, also those of a list it built", async () => {
    let calls = 0;
    let lists = 0;
    const module = {
      flow: workflow({
        id: "flow",
        steps: () => [
          step(`list${++lists}`, {
            tool: {
              id: "count",
              type: "function",
              description: "Counts",
              inputSchema: getAnySchema(),
              execute: () => Promise.resolve(++calls),
            },
          }),
        ],
      }),
    };
    const message = await work(module, { op: "describe", exportName: "flow" });
    const built = await createHostWorkflowDefinition(
      message,
      (request) => work(module, { op: "call", exportName: "flow", request }),
    );
    const client = createWorkflowClient({ backend: new MemoryBackend() });
    client.register(built);
    const handle = await client.start("flow", {});
    await handle.settled();
    const run = await client.getRun(handle.runId);
    await client.destroy();
    // Calling the tool did not build the list again.
    assertEquals([run?.status, run?.context.list1, calls, lists], ["completed", 1, 1, 1]);
  });

  it("passes the end of a request on to the function it calls", async () => {
    const reason = new Error("cancelled");
    let received: unknown;
    const module = {
      flow: workflow({
        id: "flow",
        steps: [
          step("one", {
            tool: {
              id: "waits",
              type: "function",
              description: "Waits",
              inputSchema: getAnySchema(),
              execute: (_input, context) =>
                new Promise((resolve) => {
                  const { abortSignal } = context!;
                  abortSignal!.addEventListener("abort", () => {
                    received = abortSignal!.reason;
                    resolve("stopped");
                  });
                  controller.abort(reason);
                }),
            },
          }),
        ],
      }),
    };
    const controller = new AbortController();
    const built = await createHostWorkflowDefinition(
      await work(module, { op: "describe", exportName: "flow" }),
      (request) =>
        runWorkerWorkflowWork({
          module,
          moduleId: "module",
          input: { op: "call", exportName: "flow", request },
          signal: controller.signal,
        }),
    );
    const client = createWorkflowClient({ backend: new MemoryBackend() });
    client.register(built);
    await (await client.start("flow", {})).settled();
    await client.destroy();
    assertEquals(received, reason);
  });

  it("names a registered agent by the id it declares, whichever module imported it last", async () => {
    const create = () => agent({ id: "workflow-work-writer", system: "Write." });
    const module = { flow: { id: "flow", steps: [step("one", { agent: create() })] } };
    create();
    const { skeleton } = await work(module, {
      op: "describe",
      exportName: "flow",
    }) as WorkflowSkeletonMessage;
    assertEquals(JSON.parse(skeleton).steps[0].config.agent, "workflow-work-writer");

    const unnamed = {
      flow: { id: "flow", steps: [step("one", { agent: agent({ system: "" }) })] },
    };
    await assertRejects(
      () => work(unnamed, { op: "describe", exportName: "flow" }),
      Error,
      "does not register",
    );
  });

  it("refuses a request it does not know", async () => {
    const module = { flow: { id: "flow", steps: [] } };
    for (
      const input of [
        undefined,
        { op: "run" },
        { op: "describe" },
        { op: "describe", exportName: "toString" },
        { op: "call", exportName: "other", request: {} },
      ]
    ) {
      await assertRejects(() => work(module, input), Error);
    }
  });
});
