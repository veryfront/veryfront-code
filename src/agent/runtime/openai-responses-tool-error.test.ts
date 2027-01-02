import "#veryfront/schemas/_test-setup.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { tool } from "#veryfront/tool";
import { createOpenAIResponsesRuntime } from "../../../extensions/ext-llm-openai/src/openai-provider.ts";
import { AgentRuntime } from "./index.ts";
import { agent } from "../factory.ts";

function eventStream(...events: unknown[]): Response {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

function completedStream(...events: unknown[]): Response {
  return eventStream(...events, { type: "response.completed", response: { status: "completed" } });
}

const call = { id: "fc_1", type: "function_call", call_id: "call_1", name: "lookup" };
const sibling = { ...call, id: "fc_2", call_id: "call_2" };

function recoveryFixture(args: string, options: {
  mode?: "legacy" | "shadow" | "active";
  sibling?: boolean;
  deltas?: boolean;
  limit?: number;
  first?: () => Response;
  onRead?: () => void;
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
        requests.length === 1 ? options.first?.() ?? completedStream(...events) : completedStream(
          { type: "response.output_item.added", item: message },
          {
            type: "response.output_item.done",
            item: { ...message, content: [{ type: "output_text", text: "Recovered." }] },
          },
        ),
      );
    },
  }, "gpt-5");
  if (options.onRead) {
    const open = model.doStream.bind(model);
    model.doStream = async (input) => {
      const result = await open(input);
      if (requests.length !== 1) return result;
      const reader = result.stream.getReader();
      return {
        stream: new ReadableStream({
          async pull(controller) {
            options.onRead?.();
            const next = await reader.read();
            if (next.done) controller.close();
            else controller.enqueue(next.value);
          },
          cancel: () => reader.cancel(),
        }, { highWaterMark: 0 }),
      };
    };
  }
  const executions: (string | undefined)[] = [];
  const writes: string[] = [];
  const lookup = tool({
    id: "lookup",
    description: "Look up a record",
    inputSchema: defineSchema((v) => v.object({ content: v.string().optional() }))(),
    execute: (input, context) => {
      if (input.content) writes.push(input.content);
      return executions.push(context?.toolCallId);
    },
  });
  const assistant = agent({
    id: "responses-tool-recovery",
    system: "Look up records.",
    tools: { lookup },
    maxSteps: 3,
    maxStepOutputTokens: options.limit,
    resolveModelTransport: () =>
      Promise.resolve({ model: options.mode ? model : { ...model, _generateViaStream: true } }),
  });
  const runtime = new AgentRuntime(assistant.id, assistant.config, {
    streamLifecycleMode: options.mode,
  });
  function assertReplay(message = "JSON object") {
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
    assert(String(output?.output).includes(message), String(output?.output));
    if (options.sibling) {
      assert(
        requests[1]!.some((item) =>
          item.type === "function_call_output" && item.call_id === sibling.call_id &&
          !String(item.output).includes("JSON object")
        ),
      );
    }
  }
  return { runtime, lookup, assertReplay, writes };
}

function assertActivity(body: string) {
  const events = body.split("\n").filter((line) =>
    line.includes("data-veryfront.tool_input_activity")
  );
  assertEquals(events.map((line) => JSON.parse(line.slice(6))), [
    { type: "data-veryfront.tool_input_activity", data: { active: true } },
    { type: "data-veryfront.tool_input_activity", data: { active: false } },
  ]);
  assert(body.indexOf(events[0]!) < body.indexOf('"type":"tool-input-start"'));
  assert(body.indexOf(events[1]!) < body.indexOf("Recovered."));
}

describe("OpenAI Responses tool recovery", () => {
  for (const mode of ["legacy", "shadow", "active"] as const) {
    it(`${mode} recovers from length-truncated arguments and keeps usage`, async () => {
      const args = '{"secret":"never replay';
      const { runtime, assertReplay } = recoveryFixture(args, {
        mode,
        limit: 16384,
        first: () =>
          eventStream(
            { type: "response.output_item.added", item: call },
            { type: "response.function_call_arguments.delta", item_id: call.id, delta: args },
            {
              type: "response.output_item.done",
              item: { ...call, status: "incomplete", arguments: args },
            },
            {
              type: "response.incomplete",
              response: {
                status: "incomplete",
                incomplete_details: { reason: "max_output_tokens" },
                usage: { input_tokens: 123, output_tokens: 16384, total_tokens: 16507 },
              },
            },
          ),
      });
      const usage: (number | undefined)[] = [];
      const body = await new Response(
        await runtime.stream([], {}, { onUsage: (u) => usage.push(u.completionTokens) }),
      ).text();
      assert(body.includes("Recovered."), body.slice(-600));
      assertEquals(usage[0], 16384);
      assert(!body.includes("never replay"));
      assertReplay("smaller");
      assertActivity(body);
    });

    it(`${mode} cancels a runaway argument without aborting the next step`, async () => {
      let pulls = 0;
      let networkReads = 0;
      let canceled = false;
      const { runtime, assertReplay } = recoveryFixture("", {
        mode,
        limit: 16384,
        onRead: () => pulls++,
        first: () =>
          new Response(
            new ReadableStream({
              pull(controller) {
                if (++networkReads > 100) throw new Error("provider ran past the input bound");
                const part = networkReads === 1
                  ? { type: "response.output_item.added", item: call }
                  : {
                    type: "response.function_call_arguments.delta",
                    item_id: call.id,
                    delta: "x".repeat(1024),
                  };
                controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(part)}\n\n`));
              },
              cancel() {
                canceled = true;
              },
            }, { highWaterMark: 0 }),
            { headers: { "content-type": "text/event-stream" } },
          ),
      });
      const body = await new Response(await runtime.stream([], {})).text();
      assertEquals(pulls, 65);
      // The HTTP idle watchdog reads one network chunk ahead of the model stream.
      assertEquals(networkReads, 66);
      assert(canceled);
      assert(body.includes("Recovered."), body.slice(-600));
      assert(!body.includes("xxxxxxxx"));
      assertReplay("smaller");
      assertActivity(body);
    });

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
  for (const [limit, size] of [[16384, 48 * 1024], [undefined, 80 * 1024]] as const) {
    it(`writes ${size} bytes intact with step ceiling ${limit ?? "omitted"}`, async () => {
      const content = "const color = 'green';\n".repeat(Math.ceil(size / 23)).slice(0, size);
      const { runtime, writes } = recoveryFixture(JSON.stringify({ content }), {
        mode: "active",
        deltas: true,
        limit,
      });
      const body = await new Response(await runtime.stream([], {})).text();
      assertEquals(writes.map((write) => write.length), [size]);
      assertEquals(writes, [content]);
      if (limit) assertActivity(body);
      else assert(!body.includes("tool_input_activity"));
      assert(body.includes("Recovered."));
    });
  }
  it("generate via stream rejects oversized arguments and requests a smaller input", async () => {
    const { runtime, assertReplay } = recoveryFixture(
      JSON.stringify({ content: "x".repeat(65536) }),
      { limit: 16384, deltas: true },
    );
    const result = await runtime.generate("Look up records.");
    assertEquals(result.text, "Recovered.");
    assertReplay("smaller");
  });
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
