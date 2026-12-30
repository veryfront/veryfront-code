import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { tool, type ToolDefinition } from "#veryfront/tool";
import {
  inheritRuntimeProviderSchemaHiddenTool,
  markRuntimeProviderSchemaHiddenTool,
} from "./local-tool.ts";
import { proxyInputGuidance, proxyUnknownToolGuidance } from "./tool-proxy-guidance.ts";

function definition(name: string): ToolDefinition {
  return {
    name,
    description: "Private description",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: { id: { type: "string", default: "private-default" } },
      required: ["id"],
    },
  };
}
it("proxy input failures offer a signature without schema values", () => {
  assertEquals(
    proxyInputGuidance(definition("read_marker")),
    "Expected input: read_marker(id: string).",
  );
  assertEquals(
    proxyInputGuidance({
      ...definition("read_marker"),
      parameters: { type: "object", additionalProperties: true },
    }),
    "The target requires its full server-side input contract; no compact signature is available.",
  );
});
it("proxy typo suggestions rank only current discoverable names and require discovery", () => {
  const hidden = definition("read_markr");
  inheritRuntimeProviderSchemaHiddenTool(
    markRuntimeProviderSchemaHiddenTool(
      tool({
        description: "Hidden",
        inputSchema: { type: "object", properties: {} },
        execute: () => ({}),
      }),
    ),
    hidden,
  );
  assertEquals(
    proxyUnknownToolGuidance("read_markr", [
      definition("unrelated"),
      definition("read_markers"),
      definition("read_marker"),
      hidden,
    ]),
    "Closest authorized names: read_marker, read_markers. Search the exact name before calling it.",
  );
  assertEquals(proxyUnknownToolGuidance("read_markr", []).includes("read_markr"), false);
});
it("proxy guidance ignores accessors and bounds invalid names", () => {
  let reads = 0;
  const accessor = Object.defineProperty(definition("unused"), "name", {
    get() {
      reads++;
      return "read_marker";
    },
  });
  const fallback = "Search the current authorized catalog before calling a tool.";
  assertEquals(proxyUnknownToolGuidance("read_markr", [accessor]), fallback);
  assertEquals(reads, 0);
  assertEquals(proxyUnknownToolGuidance("x".repeat(257), [definition("read_marker")]), fallback);
});

it("proxy suggestions de-duplicate and bound the closest names", () => {
  const names = ["read_a", "read_b", "read_b", "read_c", "read_d"].map(definition);
  assertEquals(
    proxyUnknownToolGuidance("read_x", names),
    "Closest authorized names: read_a, read_b, read_c. Search the exact name before calling it.",
  );
});
