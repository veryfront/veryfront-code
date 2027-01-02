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

describe("OpenAI Responses tool recovery", () => {
  for (const mode of ["legacy", "shadow", "active"] as const) {
    for (const args of ['{"id":', '{}{"id":1}', "[]"]) {
      it(`${mode} reports ${args} to the model without executing the tool`, async () => {
        const call = { id: "fc_1", type: "function_call", call_id: "call_1", name: "lookup" };
        const message = { id: "msg_1", type: "message", role: "assistant" };
        const requests: Record<string, unknown>[][] = [];
        const model = createOpenAIResponsesRuntime({
          apiKey: "test",
          fetch: (_url, init) => {
            requests.push(JSON.parse(String(init?.body)).input);
            return Promise.resolve(
              requests.length === 1
                ? completedStream(
                  { type: "response.output_item.added", item: call },
                  { type: "response.function_call_arguments.delta", item_id: call.id, delta: args },
                  {
                    type: "response.function_call_arguments.done",
                    item_id: call.id,
                    arguments: args,
                  },
                  {
                    type: "response.output_item.done",
                    item: { ...call, status: "completed", arguments: args },
                  },
                )
                : completedStream(
                  { type: "response.output_item.added", item: message },
                  {
                    type: "response.output_item.done",
                    item: { ...message, content: [{ type: "output_text", text: "Recovered." }] },
                  },
                ),
            );
          },
        }, "gpt-5");
        let executions = 0;
        const lookup = tool({
          id: "lookup",
          description: "Look up a record",
          inputSchema: defineSchema((v) => v.object({}))(),
          execute: () => ++executions,
        });
        const assistant = agent({
          id: "responses-tool-recovery",
          system: "Look up records.",
          tools: { lookup },
          maxSteps: 3,
          resolveModelTransport: () => Promise.resolve({ model }),
        });
        const runtime = new AgentRuntime(assistant.id, assistant.config, {
          streamLifecycleMode: mode,
        });
        const body = await new Response(await runtime.stream([], {})).text();

        assertEquals(body.includes('"type":"error"'), false);
        assertEquals(body.includes('"type":"tool-input-available"'), false);
        assert(body.includes('"type":"tool-input-error"'));
        assertEquals(executions, 0);
        assertEquals(requests.length, 2);
        const replay = requests[1]!.find((item) => item.type === "function_call");
        assertEquals(replay?.call_id, call.call_id);
        assertEquals(replay?.arguments, "{}");
        const output = requests[1]!.find((item) => item.type === "function_call_output");
        assertEquals(output?.call_id, call.call_id);
        assert(String(output?.output).includes("JSON object"));
        assert(body.includes("Recovered."));
      });
    }
  }
});
