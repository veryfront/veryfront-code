import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { tool } from "#veryfront/tool";
import { AgentRuntime, type AgentRuntimeRecoveryBoundary } from "./index.ts";
import type { AgentConfig, AgentResponse, Message } from "../types.ts";
import { scriptedModel } from "./model-runtime.test-helpers.ts";

const messages: Message[] = [{
  id: "request",
  role: "user",
  parts: [{ type: "text", text: "Open the other project" }],
}];

function createRun(shouldEndTurn: (() => boolean) | undefined) {
  const model = scriptedModel([
    {
      toolCalls: [
        { id: "open-1", name: "open_project", input: {} },
        { id: "note-1", name: "take_note", input: {} },
      ],
    },
    { text: "Opened." },
  ], { only: "stream" });
  const executed: string[] = [];
  const boundaries: AgentRuntimeRecoveryBoundary[] = [];
  const local = (id: string) =>
    tool({
      id,
      description: id,
      inputSchema: defineSchema((v) => v.object({}))(),
      execute: () => {
        executed.push(id);
        return { ok: true };
      },
    });
  const config = {
    model: model.modelId,
    system: "Open projects.",
    maxSteps: 5,
    skills: false,
    tools: { open_project: local("open_project"), take_note: local("take_note") },
    resolveModelTransport: () => ({ model }),
  } as AgentConfig;
  const runtime = new AgentRuntime("host-ended-turn", config, {
    ...(shouldEndTurn ? { shouldEndTurn } : {}),
    persistRecoveryBoundary: (boundary) => {
      boundaries.push(structuredClone(boundary));
      return Promise.resolve();
    },
  });
  return { model, runtime, executed, boundaries };
}

describe("host-ended turn", () => {
  it("completes the turn after the step's tools when the host ends it", async () => {
    let ended = false;
    let finished: AgentResponse | undefined;
    const run = createRun(() => ended);
    // The host decides while a tool of the step runs.
    const body = await new Response(
      await run.runtime.stream(messages, undefined, {
        onToolCall: (toolCall) => {
          if (toolCall.name === "open_project") ended = true;
        },
        onFinish: (response) => {
          finished = response;
        },
      }),
    ).text();

    // Every tool call of the step still runs, then the model is not called again.
    assertEquals(run.executed, ["open_project", "take_note"]);
    assertEquals(run.model.callCount, 1);
    assertEquals(body.includes("Opened."), false);
    assertEquals(body.includes("open-1"), true);
    assertEquals(finished?.status, "completed");
    assertEquals(finished?.metadata?.finishReason, "stop");
    assertEquals(finished?.metadata?.warning, undefined);
    assertEquals(finished?.toolCalls.map((toolCall) => toolCall.status), [
      "completed",
      "completed",
    ]);
    // A recovered execution must not call the model either.
    assertEquals(run.boundaries.at(-1)?.runtimeContinuation?.completed, true);
  });

  it("continues as before when the host does not end the turn", async () => {
    for (const shouldEndTurn of [undefined, () => false]) {
      const run = createRun(shouldEndTurn);
      const body = await new Response(await run.runtime.stream(messages)).text();
      assertEquals(run.executed, ["open_project", "take_note"]);
      assertEquals(run.model.callCount, 2);
      assertEquals(body.includes("Opened."), true);
    }
  });
});
