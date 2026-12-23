import "#veryfront/schemas/_test-setup.ts";
import { describe, it } from "#veryfront/testing/bdd";
import { assertEquals } from "#veryfront/testing/assert";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { dynamicTool, tool } from "./factory.ts";
import { normalizeToolDisplay } from "./display.ts";
import { createToolsFromRemoteDefinitions } from "./remote-source-tools.ts";
import { toolToProviderDefinition } from "./registry.ts";
import { createProjectScopedRemoteToolCatalog } from "./project-scoped-remote-tools.ts";
import { createToolsFromHostDefinitions } from "./host-tools.ts";
import type { RemoteToolSource, ToolConfig } from "./types.ts";

describe("tool display metadata", () => {
  it("ignores malformed and inherited labels without evaluating accessors", () => {
    const value = Object.create({ done: "Inherited" });
    Object.defineProperty(value, "running", {
      get() {
        throw new Error("must not run");
      },
    });
    value.failed = "";
    value.stopped = "x".repeat(513);
    assertEquals(normalizeToolDisplay(value), undefined);
    assertEquals(normalizeToolDisplay({ done: "Done", extension: "Ignored" }), { done: "Done" });
  });

  for (const create of [tool, dynamicTool]) {
    it(`preserves customer state labels through ${create.name}`, () => {
      const display = {
        running: "Searching the book",
        done: "Searched the book",
        failed: "Could not search the book",
      };
      const config: ToolConfig = {
        id: "search_book",
        description: "Find passages",
        display,
        inputSchema: { type: "object", properties: {} },
        execute: () => [],
      };
      const created = create(config);
      assertEquals(created.display, display);
      assertEquals(Object.isFrozen(created.display), true);
      display.done = "Changed after creation";
      assertEquals(created.display?.done, "Searched the book");
    });
  }
});

describe("display metadata conversions", () => {
  const display = { running: "Searching", done: "Searched" };
  const definition = {
    name: "search_book",
    description: "Find passages",
    parameters: { type: "object" as const, properties: {} },
    display,
  };
  const source: RemoteToolSource = {
    id: "books",
    listTools: () => Promise.resolve([definition]),
    executeTool: () => Promise.resolve([]),
  };

  it("round-trips remote and provider definitions without losing labels", () => {
    const remote = createToolsFromRemoteDefinitions(source, [definition]).search_book!;
    assertEquals(remote.display, display);
    assertEquals(toolToProviderDefinition(remote).display, display);
    assertEquals(
      toolToProviderDefinition(dynamicTool({
        id: "local_book",
        description: "Find passages",
        inputSchema: defineSchema((v) => v.object({}))(),
        display,
        execute: () => [],
      })).display,
      display,
    );
  });

  it("preserves labels through catalog snapshots", async () => {
    const catalog = createProjectScopedRemoteToolCatalog({ source });
    const listed = await catalog.listTools();
    assertEquals(listed[0]?.display, display);
    assertEquals(createToolsFromRemoteDefinitions(source, listed).search_book?.display, display);
  });

  it("preserves labels through both host factories", () => {
    for (const create of [tool, dynamicTool]) {
      const original = create({
        id: "host_book",
        description: "Find passages",
        inputSchema: defineSchema((v) => v.object({}))(),
        display,
        execute: () => [],
      });
      const hosted = createToolsFromHostDefinitions({
        host_book: original,
        schema_book: {
          description: "Find passages",
          inputSchema: defineSchema((v) => v.object({}))(),
          display,
          execute: () => [],
        },
      });
      assertEquals(hosted.schema_book?.display, display);
      assertEquals(hosted.host_book?.display, display);
    }
  });
});
