import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { ToolDefinition } from "#veryfront/tool";
import type { Message } from "../types.ts";
import {
  compactRuntimeTraceAttributes,
  estimateSerializedSizeBytes,
  findAdmittedToolResult,
  ProxyInputValidationError,
  snapshotAdmittedToolTurn,
  stripInputContractAnnotations,
  validateProxyToolInput,
} from "./tool-execution-trace.ts";

function definition(parameters: ToolDefinition["parameters"]): ToolDefinition {
  return { name: "lookup", description: "Look up a record", parameters } as ToolDefinition;
}

describe("tool execution trace", () => {
  it("measures serialized size in UTF-8 bytes and tolerates unserializable values", () => {
    assertEquals(estimateSerializedSizeBytes("é"), 2);
    assertEquals(estimateSerializedSizeBytes({ a: 1 }), 7);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    assertEquals(estimateSerializedSizeBytes(cyclic), undefined);
  });

  it("keeps only primitive trace attribute values", () => {
    assertEquals(
      compactRuntimeTraceAttributes({ a: "x", b: 1, c: false, d: undefined, e: null }),
      { a: "x", b: 1, c: false },
    );
  });

  it("strips coercion annotations from nested schema positions only", () => {
    const schema = {
      type: "object",
      "x-veryfront-coerce": "number",
      properties: {
        count: { type: "number", "x-veryfront-coerce": "number" },
      },
      anyOf: [{ "x-veryfront-coerce": "string" }],
      items: { "x-veryfront-coerce": "string" },
      default: { "x-veryfront-coerce": "kept" },
    };
    assertEquals<unknown>(stripInputContractAnnotations(schema), {
      type: "object",
      properties: { count: { type: "number" } },
      anyOf: [{}],
      items: {},
      default: { "x-veryfront-coerce": "kept" },
    });
  });

  it("rejects proxy input that fails the tool contract", async () => {
    const lookup = definition(
      {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      } as ToolDefinition["parameters"],
    );
    await validateProxyToolInput(lookup, { id: "abc" });
    await assertRejects(
      () => validateProxyToolInput(lookup, { id: 1 }),
      ProxyInputValidationError,
      "Proxy input validation failed; the tool did not run.",
    );
  });

  it("finds a tool result only at or after the admitted turn", () => {
    const call: Message = {
      id: "a1",
      role: "assistant",
      parts: [{ type: "tool-lookup", toolCallId: "call-1", toolName: "lookup", args: { id: "x" } }],
    } as Message;
    const result = { type: "tool-result", toolCallId: "call-1", toolName: "lookup", result: 1 };
    const stale: Message = { id: "t0", role: "tool", parts: [result] } as Message;
    const fresh: Message = { id: "t1", role: "tool", parts: [{ ...result, result: 2 }] } as Message;
    const turn = snapshotAdmittedToolTurn(call, 1);
    assertEquals(turn.calls.map((entry) => entry.toolCallId), ["call-1"]);
    assertStrictEquals(Object.isFrozen(turn.calls[0]), true);
    const messages = [stale, call, fresh];
    assertStrictEquals(findAdmittedToolResult(messages, turn, "call-1"), fresh.parts[0]);
    assertEquals(findAdmittedToolResult([stale, call], turn, "call-1"), undefined);
  });
});
