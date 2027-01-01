import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { ToolDefinition } from "#veryfront/tool";
import { executeFrameworkToolSearch, readToolSearchArg } from "./framework-tool-search.ts";
import { createToolExposurePlan, createToolExposureState } from "./tool-exposure.ts";

function definition(name: string, description: string): ToolDefinition {
  return {
    name,
    description,
    parameters: {
      type: "object",
      properties: { value: { type: "string", description: `${name} value` } },
      required: ["value"],
    },
  } as ToolDefinition;
}

function deferredPlan() {
  const state = createToolExposureState();
  const plan = createToolExposurePlan({
    authorized: [
      definition("get_release", "Read the current deployment release"),
      definition("create_release", "Publish a deployment release"),
    ],
    mode: "deferred",
    state,
  });
  return { plan, state };
}

describe("framework tool search", () => {
  it("reads only own data properties", () => {
    assertEquals(readToolSearchArg({ query: "release" }, "query"), "release");
    assertEquals(readToolSearchArg({}, "query"), undefined);
    const accessor = {
      get query() {
        return "release";
      },
    };
    assertThrows(
      () => readToolSearchArg(accessor, "query"),
      Error,
      "veryfront__tool_search requires data properties",
    );
  });

  it("requires exactly one mode", () => {
    const { plan, state } = deferredPlan();
    assertThrows(
      () => executeFrameworkToolSearch({ args: {}, plan, state }),
      Error,
      "received none",
    );
    assertThrows(
      () => executeFrameworkToolSearch({ args: { query: "a", search: "b" }, plan, state }),
      Error,
      "received search, query",
    );
  });

  it("rejects inventory options outside inventory mode", () => {
    const { plan, state } = deferredPlan();
    assertThrows(
      () => executeFrameworkToolSearch({ args: { query: "release", limit: 5 }, plan, state }),
      Error,
      "limit applies only with inventory",
    );
  });

  it("names the loaded tools in the next step", () => {
    const { plan, state } = deferredPlan();
    const { result } = executeFrameworkToolSearch({
      args: { names: ["get_release"] },
      plan,
      state,
    });
    assertEquals(
      result.nextStep,
      'Loaded tools: "get_release". Use the tool definitions supplied on the next model call. Call the matching loaded tool directly; no separate schema lookup is needed.',
    );
  });

  it("explains a schema miss without loading anything", () => {
    const { plan, state } = deferredPlan();
    const { result } = executeFrameworkToolSearch({
      args: { schema: "missing_tool" },
      plan,
      state,
    });
    assertEquals(result.matches, []);
    assertEquals(
      result.nextStep,
      "No authorized executable tool has that exact name. Use search or inventory to find one, then use schema with an exact returned name.",
    );
  });
});
