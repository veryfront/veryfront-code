import { MASKED_ARGUMENT } from "#veryfront/tool/sensitive-arguments.ts";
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

for (const mode of ["generate", "stream"] as const) {
  it(`proxy ${mode} accepts coercion and applies transforms once`, async () => {
    let transforms = 0;
    const received: number[] = [];
    const model = scriptedModel([
      {
        toolCalls: [{
          id: "search",
          name: "veryfront__tool_search",
          input: { names: ["read_count"] },
        }],
      },
      {
        toolCalls: [{
          id: "read",
          name: "veryfront__tool_call",
          input: { name: "read_count", input: { count: "12", "x-veryfront-coerce": "literal" } },
        }],
      },
      { text: "done" },
    ], { only: mode });
    const runtime = new AgentRuntime("proxy-coercion", {
      system: "Use tools.",
      model: model.modelId,
      skills: false,
      toolLoading: "proxy",
      maxSteps: 4,
      tools: {
        read_count: tool({
          id: "read_count",
          description: "Read count",
          inputSchema: defineSchema((v) =>
            v.object({
              "x-veryfront-coerce": v.literal("literal"),
              count: v.coerce.number().transform((value) => {
                transforms++;
                return value + 1;
              }),
            })
          )(),
          execute: (input) => {
            received.push(input.count);
            return {};
          },
        }),
      },
      resolveModelTransport: () => ({ model }),
    } as AgentConfig);
    const messages: Message[] = [{
      id: "request",
      role: "user",
      parts: [{ type: "text", text: "Read count" }],
    }];
    if (mode === "generate") await runtime.generate(messages);
    else await new Response(await runtime.stream(messages)).text();
    assertEquals(received, [13]);
    assertEquals(transforms, 1);
  });
}

for (const mode of ["generate", "stream"] as const) {
  it(`proxy ${mode} requires rediscovery after a bootstrap agent write`, async () => {
    let writes = 0;
    const invoke = (id: string) => ({
      toolCalls: [{ id, name: "veryfront__tool_call", input: { name: "create_agent", input: {} } }],
    });
    const model = scriptedModel([
      invoke("first"),
      invoke("blocked"),
      {
        toolCalls: [{
          id: "discover",
          name: "veryfront__tool_search",
          input: { names: ["create_agent"] },
        }],
      },
      invoke("reloaded"),
      { text: "done" },
    ], { only: mode });
    const runtime = new AgentRuntime("proxy-write", {
      system: "Use tools.",
      model: model.modelId,
      skills: false,
      toolLoading: "proxy",
      bootstrapTools: ["create_agent"],
      maxSteps: 6,
      tools: {
        create_agent: tool({
          id: "create_agent",
          description: "Create agent",
          inputSchema: defineSchema((v) => v.object({}))(),
          execute: () => {
            writes++;
            return { id: "created" };
          },
        }),
      },
      resolveModelTransport: () => ({ model }),
    } as AgentConfig);
    const messages: Message[] = [{
      id: "request",
      role: "user",
      parts: [{ type: "text", text: "Create agents" }],
    }];
    if (mode === "generate") await runtime.generate(messages);
    else await new Response(await runtime.stream(messages)).text();
    assertEquals(writes, 2);
  });
}

for (const mode of ["generate", "stream"] as const) {
  it(`proxy ${mode} asks for a copied sensitive placeholder again without executing`, async () => {
    let executions = 0;
    const model = scriptedModel([
      {
        toolCalls: [{
          id: "discover",
          name: "veryfront__tool_search",
          input: { names: ["read_private"] },
        }],
      },
      {
        toolCalls: [{
          id: "masked",
          name: "veryfront__tool_call",
          input: { name: "read_private", input: { secret: MASKED_ARGUMENT } },
        }],
      },
      { text: "Please provide the value again" },
    ], { only: mode });
    const runtime = new AgentRuntime("proxy-placeholder", {
      system: "Use tools.",
      model: model.modelId,
      skills: false,
      toolLoading: "proxy",
      maxSteps: 4,
      tools: {
        read_private: tool({
          id: "read_private",
          description: "Read private input",
          sensitiveArguments: ["secret"],
          inputSchema: defineSchema((v) => v.object({ secret: v.string() }))(),
          execute: () => {
            executions++;
            return {};
          },
        }),
      },
      resolveModelTransport: () => ({ model }),
    } as AgentConfig);
    const messages: Message[] = [{
      id: "request",
      role: "user",
      parts: [{ type: "text", text: "Read private input" }],
    }];
    const output = mode === "generate"
      ? JSON.stringify(await runtime.generate(messages))
      : await new Response(await runtime.stream(messages)).text();
    assertEquals(executions, 0);
    assert(output.includes("Ask for the value again"));
    assertEquals(output.includes("is not available in the current model step"), false);
  });
}
