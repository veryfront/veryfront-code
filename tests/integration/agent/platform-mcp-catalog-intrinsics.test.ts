import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createPlatformMcpCatalogSource } from "#veryfront/agent/platform-mcp-tool-source.ts";

describe("platform MCP catalog intrinsics", () => {
  it("platform catalog names and dispatch ignore replaced string and array methods", async () => {
    const calls: string[] = [];
    const definitions = ["get_file", "veryfront__get_file", "list_agents", "github__delete_repo"]
      .map((name) => ({
        name,
        description: name,
        parameters: { type: "object" as const, properties: {} },
      }));
    const raw = {
      id: "platform",
      listTools: async () => definitions,
      executeTool: async (name: string) => {
        calls.push(name);
        return {};
      },
    };
    const stringIncludes = Object.getOwnPropertyDescriptor(String.prototype, "includes")!;
    const arrayMap = Object.getOwnPropertyDescriptor(Array.prototype, "map")!;
    const arrayPush = Object.getOwnPropertyDescriptor(Array.prototype, "push")!;
    const arrayIterator = Object.getOwnPropertyDescriptor(Array.prototype, Symbol.iterator)!;
    let catalog: ReturnType<typeof createPlatformMcpCatalogSource>;
    try {
      Object.defineProperty(String.prototype, "includes", {
        ...stringIncludes,
        value: function (this: string, search: string, position?: number) {
          return !Reflect.apply(stringIncludes.value, this, [search, position]);
        },
      });
      Object.defineProperty(Array.prototype, "map", { ...arrayMap, value: () => [] });
      Object.defineProperty(Array.prototype, "push", { ...arrayPush, value: () => 0 });
      Object.defineProperty(Array.prototype, Symbol.iterator, {
        ...arrayIterator,
        value: function* () {},
      });
      catalog = createPlatformMcpCatalogSource(raw, definitions);
    } finally {
      Object.defineProperty(Array.prototype, Symbol.iterator, arrayIterator);
      Object.defineProperty(Array.prototype, "push", arrayPush);
      Object.defineProperty(Array.prototype, "map", arrayMap);
      Object.defineProperty(String.prototype, "includes", stringIncludes);
    }

    assertEquals(catalog.definitions.map(({ name }) => name), [
      "veryfront__get_file",
      "veryfront__list_agents",
      "github__delete_repo",
    ]);
    assertEquals([...catalog.aliases], [["veryfront__list_agents", "list_agents"]]);
    await catalog.source.executeTool("veryfront__get_file", {});
    await catalog.source.executeTool("veryfront__list_agents", {});
    await catalog.source.executeTool("github__delete_repo", {});
    assertThrows(() => catalog.source.executeTool("veryfront__github__delete_repo", {}));
    assertEquals(calls, ["veryfront__get_file", "list_agents", "github__delete_repo"]);
  });
});
