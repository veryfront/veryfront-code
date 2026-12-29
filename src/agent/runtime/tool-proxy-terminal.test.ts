import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { defineSchema } from "#veryfront/schemas";
import { tool } from "#veryfront/tool";
import type { AgentConfig, Message } from "../types.ts";
import { AgentRuntime } from "./index.ts";
import { scriptedModel } from "./model-runtime.test-helpers.ts";
import { executeTerminalRunTool } from "./terminal-run-control.ts";

for (const mode of ["generate", "stream"] as const) {
  it(`proxy ${mode} settles its terminal envelope without executing a later sibling`, async () => {
    const model = scriptedModel([
      {
        toolCalls: [{
          id: "discover",
          name: "veryfront__tool_search",
          input: { names: ["finish_run", "later_effect"] },
        }],
      },
      {
        toolCalls: [
          {
            id: "finish-envelope",
            name: "veryfront__tool_call",
            input: { name: "finish_run", input: {} },
          },
          {
            id: "later-envelope",
            name: "veryfront__tool_call",
            input: { name: "later_effect", input: {} },
          },
        ],
      },
      { text: "This model step must not run" },
    ], { modelId: "hosted/proxy-terminal", only: mode });
    let writes = 0;
    let siblings = 0;
    const runtime = new AgentRuntime("proxy-terminal", {
      model: model.modelId,
      system: "Finish the current run.",
      skills: false,
      toolLoading: "proxy",
      maxSteps: 4,
      tools: {
        finish_run: tool({
          id: "finish_run",
          description: "Finish the current run",
          inputSchema: defineSchema((v) => v.object({}))(),
          execute: (_input, context) =>
            executeTerminalRunTool(
              "finalize",
              { status: "completed", output: "finished" },
              context,
              () => {
                writes++;
                return Promise.resolve({
                  run: { run_id: "run-current", status: "completed", output: "finished" },
                });
              },
            ),
        }),
        later_effect: tool({
          id: "later_effect",
          description: "Perform another effect",
          inputSchema: defineSchema((v) => v.object({}))(),
          execute: () => {
            siblings++;
            return {};
          },
        }),
      },
      resolveModelTransport: () => ({ model }),
    } as AgentConfig);
    const messages: Message[] = [{
      id: "request",
      role: "user",
      parts: [{ type: "text", text: "Finish" }],
    }];
    if (mode === "generate") {
      const response = await runtime.generate(messages, { runId: "run-current" });
      assertEquals(response.object, "finished");
      const results = response.messages.flatMap((message) => message.parts).filter((part) =>
        part.type === "tool-result"
      );
      assert(
        results.some((part) =>
          "toolCallId" in part && "toolName" in part &&
          part.toolCallId === "finish-envelope" && part.toolName === "veryfront__tool_call"
        ),
      );
      assert(
        !results.some((part) =>
          "toolCallId" in part && "toolName" in part &&
          part.toolCallId === "later-envelope" && part.toolName === "later_effect"
        ),
      );
    } else {
      const stream = await new Response(await runtime.stream(messages, { runId: "run-current" }))
        .text();
      assert(stream.includes('"toolCallId":"finish-envelope"'));
      assert(!stream.includes("This model step must not run"));
    }
    assertEquals(writes, 1);
    assertEquals(siblings, 0);
    assertEquals(model.calls.length, 2);
  });
}
