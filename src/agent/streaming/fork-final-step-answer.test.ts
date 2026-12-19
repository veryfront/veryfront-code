import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import type { ModelRuntime, ModelRuntimeCallOptions } from "#veryfront/provider/types.ts";
import { tool } from "#veryfront/tool";
import {
  extractFinalStepFinishReason,
  extractFinalStepText,
} from "#veryfront/chat/final-step-fallback.ts";
import { startAgentRuntimeFork } from "./fork-runtime-stream.ts";

const FINAL_ANSWER = "Answer built from the pages read so far.";

/**
 * A model that calls a tool whenever it may, as a fork reading page after page
 * does, and answers only when the request lets it call no tool.
 */
function createToolHungryModel(): {
  model: ModelRuntime<ModelRuntimeCallOptions>;
  toolChoices: unknown[];
} {
  const toolChoices: unknown[] = [];
  let call = 0;
  const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
  const model: ModelRuntime<ModelRuntimeCallOptions> = {
    provider: "test",
    modelId: "test/fork-final-step-answer",
    executionMode: "remote",
    doGenerate() {
      return Promise.reject(new Error("unused doGenerate"));
    },
    doStream(options) {
      call++;
      toolChoices.push(options.toolChoice);
      const parts: unknown[] = options.toolChoice === "none"
        ? [
          { type: "text-delta", text: FINAL_ANSWER },
          { type: "finish", finishReason: "stop", totalUsage: usage },
        ]
        : [
          { type: "tool-call", toolCallId: `call-${call}`, toolName: "fetch_page", input: {} },
          { type: "finish", finishReason: "tool-calls", totalUsage: usage },
        ];
      return Promise.resolve({
        stream: new ReadableStream<unknown>({
          start(controller) {
            for (const part of parts) controller.enqueue(part);
            controller.close();
          },
        }),
      });
    },
  };
  return { model, toolChoices };
}

async function runFork(maxSteps: number) {
  const { model, toolChoices } = createToolHungryModel();
  const counter = { executions: 0 };
  const fetchPage = tool({
    id: "fetch_page",
    description: "Reads one page",
    inputSchema: defineSchema((v) => v.object({}))(),
    execute: () => {
      counter.executions++;
      return { page: `page ${counter.executions}` };
    },
  });
  const fork = startAgentRuntimeFork({
    createModelRuntimeResolver: () => () => model,
    apiUrl: "http://localhost",
    authToken: "<TOKEN>",
    projectId: null,
    model: model.modelId!,
    maxSteps,
    prompt: "Read the docs.",
    forkToolNames: ["fetch_page"],
    runtimeTools: { fetch_page: fetchPage },
    buildInstructions: () => "You read pages and answer.",
  });
  for await (const _part of fork.fullStream) {
    // Drain the fork so every step runs.
  }
  const steps = await fork.steps;
  return { toolChoices, executions: counter.executions, steps };
}

describe("fork final step answer", () => {
  it("answers on the last step the fork's budget allows", async () => {
    const { toolChoices, executions, steps } = await runFork(3);

    // Two steps call tools; the third and last may not.
    assertEquals(toolChoices, [undefined, undefined, "none"]);
    assertEquals(executions, 2);
    assertEquals(steps.length, 3);
    const lastStep = steps[steps.length - 1];
    assertEquals(extractFinalStepFinishReason(lastStep), "stop");
    assertEquals(extractFinalStepText(lastStep), FINAL_ANSWER);
  });

  it("keeps tools on the only step of a fork allowed one step", async () => {
    const { toolChoices, executions, steps } = await runFork(1);

    assertEquals(toolChoices, [undefined]);
    assertEquals(executions, 1);
    assertEquals(steps.length, 1);
  });
});
