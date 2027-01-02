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
import { createOpenAIResponsesRuntime } from "../../../extensions/ext-llm-openai/src/openai-provider.ts";
import { startAgentRuntimeFork } from "./fork-runtime-stream.ts";

const FINAL_ANSWER = "Answer built from the pages read so far.";

/**
 * A model that calls a tool whenever it may, as a fork reading page after page
 * does, and answers only when the request lets it call no tool. `answerOnCalls`
 * lists the 1-based calls on which it answers anyway.
 */
function createToolHungryModel(
  answerOnCalls: readonly number[] = [],
  toolTurnFinishReason: "tool-calls" | "stop" = "tool-calls",
  toolTurnText = "",
): {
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
      const parts: unknown[] = options.toolChoice === "none" || answerOnCalls.includes(call)
        ? [
          { type: "text-delta", text: FINAL_ANSWER },
          { type: "finish", finishReason: "stop", totalUsage: usage },
        ]
        : [
          ...(toolTurnText ? [{ type: "text-delta", text: toolTurnText }] : []),
          { type: "tool-call", toolCallId: `call-${call}`, toolName: "fetch_page", input: {} },
          { type: "finish", finishReason: toolTurnFinishReason, totalUsage: usage },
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

async function runFork(
  maxSteps: number,
  continuation?: { maxContinuationSteps: number; answerOnCalls: readonly number[] },
  toolTurn: { finishReason?: "tool-calls" | "stop"; text?: string } = {},
) {
  const { model, toolChoices } = createToolHungryModel(
    continuation?.answerOnCalls,
    toolTurn.finishReason,
    toolTurn.text,
  );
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
    ...(continuation
      ? {
        maxContinuationSteps: continuation.maxContinuationSteps,
        onBeforeStop: () => "Also read the changelog page.",
      }
      : {}),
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

  it("keeps tools on a last step the host asked for", async () => {
    // Step 1 calls a tool, step 2 answers, the host asks for one more step,
    // and that step, the last of the budget, may still call a tool. The fork
    // then ends on that tool call: the host gave up the guaranteed answer.
    const { toolChoices, executions, steps } = await runFork(2, {
      maxContinuationSteps: 1,
      answerOnCalls: [2],
    });

    assertEquals(toolChoices, [undefined, undefined, undefined]);
    assertEquals(executions, 2);
    assertEquals(steps.length, 3);
    assertEquals(extractFinalStepText(steps[1]), FINAL_ANSWER);
    assertEquals(extractFinalStepFinishReason(steps[2]), "tool-calls");
    assertEquals(extractFinalStepText(steps[2]), "");
  });

  it("keeps tools on the only step of a fork allowed one step", async () => {
    const { toolChoices, executions, steps } = await runFork(1);

    assertEquals(toolChoices, [undefined]);
    assertEquals(executions, 1);
    assertEquals(steps.length, 1);
  });

  // OpenAI Responses reports a turn that calls a tool as `completed`, which
  // maps to "stop". The fork must still give the model the tool's result.
  for (const text of ["", "Reading the page first."]) {
    it(`answers after a tool call the provider finished with stop${text ? " and text" : ""}`, async () => {
      const { toolChoices, executions, steps } = await runFork(3, undefined, {
        finishReason: "stop",
        text,
      });

      assertEquals(toolChoices, [undefined, undefined, "none"]);
      assertEquals(executions, 2);
      assertEquals(steps.length, 3);
      assertEquals(extractFinalStepText(steps[2]), FINAL_ANSWER);
    });
  }

  it("marks a last step that ends on a tool call, however the provider finished it", async () => {
    const { steps } = await runFork(1, undefined, { finishReason: "stop" });

    assertEquals(steps.length, 1);
    assertEquals(extractFinalStepFinishReason(steps[0]), "tool-calls");
  });

  it("answers after a reasoning model's tool call over OpenAI Responses", async () => {
    const event = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
    const completed = event({
      type: "response.completed",
      response: {
        status: "completed",
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    });
    const toolTurn = [
      event({ type: "response.output_item.added", item: { id: "rs_1", type: "reasoning" } }),
      event({
        type: "response.reasoning_summary_text.delta",
        item_id: "rs_1",
        delta: "Read the page",
      }),
      event({
        type: "response.output_item.done",
        item: {
          id: "rs_1",
          type: "reasoning",
          summary: [{ type: "summary_text", text: "Read the page" }],
        },
      }),
      event({
        type: "response.output_item.added",
        item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "fetch_page" },
      }),
      event({
        type: "response.output_item.done",
        item: {
          id: "fc_1",
          type: "function_call",
          call_id: "call_1",
          name: "fetch_page",
          arguments: "{}",
        },
      }),
      completed,
    ].join("");
    const answerTurn = [
      event({
        type: "response.output_item.added",
        item: { id: "msg_1", type: "message", role: "assistant", content: [] },
      }),
      event({ type: "response.output_text.delta", item_id: "msg_1", delta: FINAL_ANSWER }),
      event({
        type: "response.output_item.done",
        item: {
          id: "msg_1",
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: FINAL_ANSWER }],
        },
      }),
      completed,
    ].join("");
    const requestBodies: string[] = [];
    const model = createOpenAIResponsesRuntime({
      apiKey: "<API_KEY>",
      baseURL: "https://example.openai.test/v1",
      fetch: async (input, init) => {
        requestBodies.push(await new Request(input, init).text());
        return new Response(requestBodies.length === 1 ? toolTurn : answerTurn, {
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    }, "gpt-5.4-mini");
    const fork = startAgentRuntimeFork({
      createModelRuntimeResolver: () => () => model,
      apiUrl: "http://localhost",
      authToken: "<TOKEN>",
      projectId: null,
      model: "openai/gpt-5.4-mini",
      maxSteps: 3,
      prompt: "Read the docs.",
      forkToolNames: ["fetch_page"],
      runtimeTools: {
        fetch_page: tool({
          id: "fetch_page",
          description: "Reads one page",
          inputSchema: defineSchema((v) => v.object({}))(),
          execute: () => ({ page: "page 1" }),
        }),
      },
      reasoning: { enabled: true, effort: "medium" },
      buildInstructions: () => "You read pages and answer.",
    });
    for await (const _part of fork.fullStream) {
      // Drain the fork so every step runs.
    }
    const steps = await fork.steps;

    assertEquals(steps.length, 2);
    assertEquals(extractFinalStepText(steps[1]), FINAL_ANSWER);
    // The second request gives the model the result of the tool it called.
    assertEquals(requestBodies[1]?.includes("function_call_output"), true);
  });
});
