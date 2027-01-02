import "#veryfront/schemas/_test-setup.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { tool } from "#veryfront/tool";
import { createOpenAIResponsesRuntime } from "../../../extensions/ext-llm-openai/src/openai-provider.ts";
import { AgentRuntime } from "./index.ts";
import { agent } from "../factory.ts";

function completedStream(...events: unknown[]): Response {
  events.push({ type: "response.completed", response: { status: "completed" } });
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

const call = { id: "fc_1", type: "function_call", call_id: "call_1", name: "lookup" };
const sibling = { ...call, id: "fc_2", call_id: "call_2" };

function recoveryFixture(args: string, options: {
  mode?: "legacy" | "shadow" | "active";
  sibling?: boolean;
  deltas?: boolean;
}) {
  const events: unknown[] = [{ type: "response.output_item.added", item: call }];
  if (options.deltas) {
    events.push(
      { type: "response.function_call_arguments.delta", item_id: call.id, delta: args },
      { type: "response.function_call_arguments.done", item_id: call.id, arguments: args },
    );
  }
  events.push({
    type: "response.output_item.done",
    item: { ...call, status: "completed", arguments: args },
  });
  if (options.sibling) {
    events.push(
      { type: "response.output_item.added", item: sibling },
      {
        type: "response.output_item.done",
        item: { ...sibling, status: "completed", arguments: "{}" },
      },
    );
  }
  const message = { id: "msg_1", type: "message", role: "assistant" };
  const requests: Record<string, unknown>[][] = [];
  const model = createOpenAIResponsesRuntime({
    apiKey: "test",
    fetch: (_url, init) => {
      requests.push(JSON.parse(String(init?.body)).input);
      return Promise.resolve(
        requests.length === 1 ? completedStream(...events) : completedStream(
          { type: "response.output_item.added", item: message },
          {
            type: "response.output_item.done",
            item: { ...message, content: [{ type: "output_text", text: "Recovered." }] },
          },
        ),
      );
    },
  }, "gpt-5");
  const executions: (string | undefined)[] = [];
  const lookup = tool({
    id: "lookup",
    description: "Look up a record",
    inputSchema: defineSchema((v) => v.object({}))(),
    execute: (_input, context) => executions.push(context?.toolCallId),
  });
  const assistant = agent({
    id: "responses-tool-recovery",
    system: "Look up records.",
    tools: { lookup },
    maxSteps: 3,
    resolveModelTransport: () =>
      Promise.resolve({ model: options.mode ? model : { ...model, _generateViaStream: true } }),
  });
  const runtime = new AgentRuntime(assistant.id, assistant.config, {
    streamLifecycleMode: options.mode,
  });
  function assertReplay() {
    assertEquals(executions, options.sibling ? [sibling.call_id] : []);
    assertEquals(requests.length, 2);
    const replay = requests[1]!.find((item) =>
      item.type === "function_call" && item.call_id === call.call_id
    );
    assertEquals(replay?.call_id, call.call_id);
    assertEquals(replay?.arguments, "{}");
    const output = requests[1]!.find((item) =>
      item.type === "function_call_output" && item.call_id === call.call_id
    );
    assertEquals(output?.call_id, call.call_id);
    assert(String(output?.output).includes("JSON object"));
    if (options.sibling) {
      assert(
        requests[1]!.some((item) =>
          item.type === "function_call_output" && item.call_id === sibling.call_id &&
          !String(item.output).includes("JSON object")
        ),
      );
    }
  }
  return { runtime, lookup, assertReplay };
}

describe("OpenAI Responses tool recovery", () => {
  for (const mode of ["legacy", "shadow", "active"] as const) {
    for (const args of ['{"id":', '{}{"id":1}', "[]", ""]) {
      it(`${mode} reports ${args || "empty arguments"} to the model without executing the tool`, async () => {
        const { runtime, assertReplay } = recoveryFixture(args, { mode, deltas: args !== "" });
        const body = await new Response(await runtime.stream([], {})).text();
        assertEquals(body.includes('"type":"error"'), false);
        assertEquals(body.includes('"type":"tool-input-available"'), false);
        assert(body.includes('"type":"tool-input-error"'));
        assertEquals(body.match(/"type":"tool-input-(start|error)"/g), [
          '"type":"tool-input-start"',
          '"type":"tool-input-error"',
        ]);
        assertReplay();
        assert(body.includes("Recovered."));
      });
    }
    it(`${mode} executes only the valid sibling when arguments arrive at completion`, async () => {
      const { runtime, assertReplay } = recoveryFixture('{"id":', { mode, sibling: true });
      const body = await new Response(await runtime.stream([], {})).text();
      assertReplay();
      assert(body.includes("Recovered."));
    });
  }
  for (const scenario of ["alone", "with sibling", "with replacement"] as const) {
    it(`generate via stream recovers a rejected call ${scenario}`, async () => {
      const { runtime, lookup, assertReplay } = recoveryFixture('{"id":', {
        sibling: scenario === "with sibling",
        deltas: scenario === "alone",
      });
      const response = scenario === "with replacement"
        ? await runtime.generate("Look up records.", {}, undefined, undefined, undefined, {
          toolReplacements: { lookup },
        })
        : await runtime.generate("Look up records.");
      assertReplay();
      assertEquals(response.text, "Recovered.");
    });
  }
});
