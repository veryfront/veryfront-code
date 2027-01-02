import { assertEquals, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  applyAgentWriteFinalResponseGuard,
  didReloadProjectAgentWriteTool,
} from "./agent-write-response-guard.ts";
import { TOOL_SEARCH_TOOL_NAME, type ToolExposurePlan } from "./tool-exposure.ts";
import type { FrameworkToolSearchResult } from "./framework-tool-search.ts";

function plan(): ToolExposurePlan {
  const tools = ["update_agent", "read_file", "create_agent"].map((name) => ({
    name,
    description: name,
    parameters: { type: "object" as const, properties: {} },
  }));
  return {
    authorized: tools,
    visible: [...tools],
    deferred: [tools[2]!],
    bootstrapToolNames: new Set(["create_agent", "read_file"]),
    loadedToolNames: new Set(["create_agent", "update_agent", "read_file"]),
  };
}

function search(loadedCount: number, name: string, status = "loaded"): FrameworkToolSearchResult {
  return { loadedCount, matches: [{ name, status }] } as FrameworkToolSearchResult;
}

describe("agent write response guard", () => {
  it("removes write tools from every exposure list when they cannot reload", () => {
    const source = plan();
    const guarded = applyAgentWriteFinalResponseGuard(source, { reloadable: false });
    for (const list of [guarded.authorized, guarded.visible]) {
      assertEquals(list.map((tool) => tool.name), ["read_file"]);
    }
    assertEquals(guarded.deferred, []);
    assertEquals([...source.loadedToolNames], ["read_file"]);
    assertEquals(source.authorized.length, 3);
    assertEquals(source.visible.length, 3);
  });

  it("defers reloadable writes once and adds a sorted discovery tool", () => {
    const source = plan();
    const guarded = applyAgentWriteFinalResponseGuard(source, { reloadable: true });
    assertStrictEquals(guarded.authorized, source.authorized);
    assertEquals(guarded.visible.map((tool) => tool.name), ["read_file", TOOL_SEARCH_TOOL_NAME]);
    assertEquals(guarded.deferred.map((tool) => tool.name), ["create_agent", "update_agent"]);
    assertEquals([...guarded.bootstrapToolNames!], ["read_file"]);
    assertEquals([...source.bootstrapToolNames!], ["create_agent", "read_file"]);
    assertEquals([...source.loadedToolNames], ["read_file"]);
    const repeated = applyAgentWriteFinalResponseGuard(guarded, { reloadable: true });
    assertEquals(repeated.visible, guarded.visible);
    assertEquals(repeated.deferred, guarded.deferred);
  });

  it("leaves a catalog without writes free of a discovery tool", () => {
    const source = plan();
    source.authorized = source.visible = [source.authorized[1]!];
    source.deferred = [];
    const guarded = applyAgentWriteFinalResponseGuard(source, { reloadable: true });
    assertEquals(guarded.visible.map((tool) => tool.name), ["read_file"]);
    assertEquals(guarded.deferred, []);
  });

  it("recognizes only successfully loaded agent write tools", () => {
    assertEquals(didReloadProjectAgentWriteTool(search(0, "create_agent")), false);
    assertEquals(didReloadProjectAgentWriteTool(search(1, "create_agent", "available")), false);
    assertEquals(didReloadProjectAgentWriteTool(search(1, "read_file")), false);
    assertEquals(didReloadProjectAgentWriteTool(search(1, "create_agent")), true);
    assertEquals(didReloadProjectAgentWriteTool(search(1, "update_agent")), true);
  });
});
