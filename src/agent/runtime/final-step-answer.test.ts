import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import type { ModelRuntime, ModelRuntimeCallOptions } from "#veryfront/provider/types.ts";
import { tool } from "#veryfront/tool";
import { agent } from "../factory.ts";
import { isFinalAnswerStep } from "./agent-runtime-step.ts";

const FINAL_ANSWER = "Answer built from the pages read so far.";

/**
 * A model that calls a tool whenever it may, as an agent reading page after
 * page does, and answers only when the request lets it call no tool.
 */
function createToolHungryModel(): {
  model: ModelRuntime<ModelRuntimeCallOptions>;
  toolChoices: unknown[];
} {
  const toolChoices: unknown[] = [];
  let call = 0;
  const respond = (options: ModelRuntimeCallOptions) => {
    call++;
    toolChoices.push(options.toolChoice);
    return options.toolChoice === "none"
      ? { kind: "text" as const }
      : { kind: "tool" as const, toolCallId: `call-${call}` };
  };
  const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
  const model: ModelRuntime<ModelRuntimeCallOptions> = {
    provider: "test",
    modelId: "test/final-step-answer",
    executionMode: "remote",
    doGenerate(options) {
      const turn = respond(options);
      return Promise.resolve(
        turn.kind === "text"
          ? {
            content: [{ type: "text", text: FINAL_ANSWER }],
            finishReason: "stop" as const,
            usage,
          }
          : {
            content: [{
              type: "tool-call",
              toolCallId: turn.toolCallId,
              toolName: "fetch_page",
              input: "{}",
            }],
            finishReason: "tool-calls" as const,
            usage,
          },
      );
    },
    doStream(options) {
      const turn = respond(options);
      const parts: unknown[] = turn.kind === "text"
        ? [
          { type: "text-delta", text: FINAL_ANSWER },
          { type: "finish", finishReason: "stop", totalUsage: usage },
        ]
        : [
          { type: "tool-call", toolCallId: turn.toolCallId, toolName: "fetch_page", input: {} },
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

function createCountingTool() {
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
  return { fetchPage, counter };
}

describe("agent final step answer", () => {
  it("answers on the last allowed step of a generate run that keeps calling tools", async () => {
    const { model, toolChoices } = createToolHungryModel();
    const { fetchPage, counter } = createCountingTool();
    const assistant = agent({
      id: "final-step-answer-generate",
      system: "You read pages and answer.",
      tools: { fetch_page: fetchPage },
      maxSteps: 4,
      resolveModelTransport: () => Promise.resolve({ model }),
    });

    const response = await assistant.generate({ input: "Read the docs." });

    assertEquals(response.text, FINAL_ANSWER);
    assertEquals(response.metadata?.warning, undefined);
    // Three steps call tools; the fourth and last may not.
    assertEquals(counter.executions, 3);
    assertEquals(toolChoices, [undefined, undefined, undefined, "none"]);
  });

  it("answers on the last allowed step of a streamed run that keeps calling tools", async () => {
    const { model, toolChoices } = createToolHungryModel();
    const { fetchPage, counter } = createCountingTool();
    const assistant = agent({
      id: "final-step-answer-stream",
      system: "You read pages and answer.",
      tools: { fetch_page: fetchPage },
      maxSteps: 4,
      resolveModelTransport: () => Promise.resolve({ model }),
    });
    let finished: Record<string, unknown> | undefined;

    const result = await assistant.stream({
      input: "Read the docs.",
      onFinish: (response) => {
        finished = response as unknown as Record<string, unknown>;
      },
    });
    const body = await result.toDataStreamResponse().text();

    assertEquals(body.includes('"type":"error"'), false);
    assertEquals(body.includes(FINAL_ANSWER), true);
    assertEquals(finished?.text, FINAL_ANSWER);
    const metadata = finished?.metadata as Record<string, unknown> | undefined;
    assertEquals(metadata?.maxStepsReached, undefined);
    assertEquals(counter.executions, 3);
    assertEquals(toolChoices, [undefined, undefined, undefined, "none"]);
  });

  it("keeps tools on the only step of a run allowed one step", async () => {
    const { model, toolChoices } = createToolHungryModel();
    const { fetchPage, counter } = createCountingTool();
    const assistant = agent({
      id: "final-step-answer-single-step",
      system: "You read pages and answer.",
      tools: { fetch_page: fetchPage },
      maxSteps: 1,
      resolveModelTransport: () => Promise.resolve({ model }),
    });

    const response = await assistant.generate({ input: "Read the docs." });

    assertEquals(toolChoices, [undefined]);
    assertEquals(counter.executions, 1);
    assertEquals(response.metadata?.warning, "Max steps (1) reached");
  });

  it("answers on the only step of a runtime that runs the last step of a larger run", () => {
    const lastStep = { runMaxSteps: 1, step: 0, maxSteps: 1 };
    assertEquals(isFinalAnswerStep(lastStep), false);
    assertEquals(isFinalAnswerStep({ ...lastStep, lastStepOfRun: true }), true);
    assertEquals(
      isFinalAnswerStep({ runMaxSteps: 2, step: 0, maxSteps: 2, lastStepOfRun: true }),
      false,
    );
  });
});
