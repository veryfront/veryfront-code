import "#veryfront/schemas/_test-setup.ts";
import { describe, it } from "#veryfront/testing/bdd";
import { assertEquals } from "#veryfront/testing/assert";
import { dynamicTool, tool } from "./factory.ts";
import { normalizeToolDisplay } from "./display.ts";
import type { ToolConfig } from "./types.ts";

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
