import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { defineSchema } from "#veryfront/schemas";
import { tool } from "#veryfront/tool";
import { agent } from "../index.ts";
import type { AgentConfig } from "../types.ts";
import { scriptedModel } from "./model-runtime.test-helpers.ts";
import { createRepeatedToolDiscoveryGuard, rediscoveredTool } from "./repeated-tool-discovery.ts";
import type { RuntimeToolFilterConfig } from "./runtime-tool-config.ts";

const target = "list_files";
const search = (id: string) => ({
  toolCalls: [{ id, name: "veryfront__tool_search", input: { schema: target } }],
});
const list = (id: string) => ({ toolCalls: [{ id, name: target, input: {} }] });

for (const loading of ["deferred", "proxy"] as const) {
  for (const mode of ["generate", "stream"] as const) {
    it(`${loading} ${mode} answers after repeatedly rediscovering the tool that just returned data`, async () => {
      let executions = 0;
      const model = scriptedModel([
        loading === "proxy"
          ? {
            toolCalls: [{ id: "find", name: "veryfront__tool_search", input: { names: [target] } }],
          }
          : search("find"),
        loading === "proxy"
          ? {
            toolCalls: [{
              id: "read",
              name: "veryfront__tool_call",
              input: { name: target, input: {} },
            }],
          }
          : list("read"),
        (options, call) => {
          if (options.toolChoice === "none") return { text: "0 files" };
          return loading === "proxy"
            ? {
              toolCalls: [{
                id: `loop-${call}`,
                name: "veryfront__tool_search",
                input: { names: [target] },
              }],
            }
            : search(`loop-${call}`);
        },
      ], { repeatLastTurn: true });
      const assistant = agent(
        {
          id: `repeated-discovery-${mode}`,
          model: model.modelId,
          system: "Use tools.",
          skills: false,
          tools: {
            // Keep discovery available after the first tool loads.
            read_file: tool({
              id: "read_file",
              description: "Read a file",
              inputSchema: defineSchema((v) => v.object({}))(),
              execute: () => "unused",
            }),
            [target]: tool({
              id: target,
              description: "List files",
              inputSchema: defineSchema((v) => v.object({}))(),
              execute: () => {
                executions++;
                return { data: [] };
              },
            }),
          },
          maxSteps: 12,
          resolveModelTransport: () => ({ model }),
          __vfToolLoadingMode: loading,
        } as AgentConfig & RuntimeToolFilterConfig,
      );
      const input = "List files once, then answer with the count.";
      const output = mode === "generate"
        ? (await assistant.generate({ input })).text
        : await (await assistant.stream({ input })).toDataStreamResponse().text();

      assertEquals(executions, 1);
      assertEquals(output.includes("0 files"), true);
      for (let call = 2; call < model.callCount - 1; call++) {
        assertEquals(model.toolNames(call).includes("veryfront__tool_search"), true);
        assertEquals(model.toolNames(call).includes(target), loading === "deferred");
      }
      assertEquals(model.callCount, 6);
      assertEquals(model.calls.slice(0, 5).every((call) => call.toolChoice === undefined), true);
      assertEquals(model.calls[5]?.toolChoice, "none");
    });
  }
}

it("does not count inventory, partial matches, or newly loaded tools as rediscovery", () => {
  const match = { name: target, description: "List files", status: "available" } as const;
  const found = { matches: [match], resultCount: 1, loadedCount: 0 as const, miss: false };
  assertEquals(rediscoveredTool(found), target);
  assertEquals(rediscoveredTool({ ...found, nextCursor: null, nextPageInput: null }), undefined);
  assertEquals(rediscoveredTool({ ...found, remaining: 1 }), undefined);
  assertEquals(rediscoveredTool({ ...found, notLoaded: ["read_file"] }), undefined);
  assertEquals(rediscoveredTool({ ...found, notFound: ["missing"], notLoaded: [] }), undefined);
  assertEquals(
    rediscoveredTool({
      ...found,
      matches: [match, { ...match, name: "read_file" }],
      resultCount: 2,
    }),
    undefined,
  );
  assertEquals(
    rediscoveredTool({ ...found, matches: [{ ...match, status: "loaded" }], loadedCount: 1 }),
    undefined,
  );
});

it("requires a successful execution and consecutive single-tool steps", () => {
  const guard = createRepeatedToolDiscoveryGuard();
  const read = { name: target, status: "completed" } as const;
  const lookup = { name: "veryfront__tool_search", status: "completed" } as const;
  guard.recordStep(0, { ...read, status: "error" });
  for (let step = 1; step <= 3; step++) guard.recordStep(step, lookup, target);
  assertEquals(guard.shouldAnswer(4), false);

  guard.recordStep(4, read);
  guard.recordStep(5, lookup, target);
  guard.recordStep(6, lookup, target);
  guard.recordStep(7, lookup, "read_file");
  assertEquals(guard.shouldAnswer(8), false);

  guard.recordStep(8, read);
  guard.recordStep(9, lookup, target);
  guard.recordStep(10, lookup, target);
  guard.recordStep(11, undefined, target);
  assertEquals(guard.shouldAnswer(12), false);

  guard.recordStep(12, read);
  guard.recordStep(13, lookup, target);
  guard.recordStep(14, lookup, target);
  guard.recordStep(16, lookup, target);
  assertEquals(guard.shouldAnswer(17), false);
});
