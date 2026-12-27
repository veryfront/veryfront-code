import { renderToString } from "react-dom/server";
import { describe, it } from "#veryfront/testing/bdd";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert";
import type { ChatDynamicToolPart } from "#veryfront/agent/react";
import { ToolCall } from "./tool-ui.tsx";
import { getToolGroupStep, getToolStepLabel } from "../utils/tool-step-label.ts";

const display = {
  running: "Searching the book",
  done: "Searched the book",
  failed: "Could not search the book",
};

describe("customer tool display", () => {
  for (
    const [state, label] of [
      ["input-available", display.running],
      ["output-available", display.done],
      ["output-error", display.failed],
    ] as const
  ) {
    it(`renders the declared line for ${state}`, () => {
      const part = {
        type: "dynamic-tool" as const,
        toolName: "search_book",
        toolCallId: "book-1",
        state,
        display,
      };
      assertStringIncludes(renderToString(<ToolCall tool={part} />), label);
    });
  }

  it("keeps approval and stopped phases truthful when only core labels are supplied", () => {
    assertEquals(getToolStepLabel("search_book", "stopped", display), "Search stopped");
    assertEquals(getToolStepLabel("search_book", "waiting", display), "Search book needs approval");
  });

  it("uses the custom running and failed lines in combined rows", () => {
    assertEquals(
      getToolGroupStep([
        { toolName: "search_book", state: "output-available", display },
        { toolName: "search_book", state: "input-available", display },
      ]).label,
      "Searching the book · 1 of 2",
    );
    assertEquals(
      getToolGroupStep([
        { toolName: "search_book", state: "output-error", display },
      ]).label,
      "Could not search the book · 1",
    );
  });

  it("uses the same custom line in a combined row", () => {
    const calls = [1, 2].map((id) => ({
      toolName: "search_book",
      toolCallId: `book-${id}`,
      state: "output-available" as ChatDynamicToolPart["state"],
      display,
    }));
    assertEquals(getToolGroupStep(calls).label, "Searched the book · 2");
  });
});
