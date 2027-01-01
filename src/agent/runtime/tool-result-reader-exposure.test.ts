import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { ToolDefinition } from "#veryfront/tool";
import type { ToolExposurePlan } from "./tool-exposure.ts";
import type { ToolResultContext } from "./tool-result-context.ts";
import { GET_TOOL_RESULT_TOOL_NAME } from "./tool-result-context-tools.ts";
import {
  assertToolResultReaderNameAvailable,
  canExposeToolResultReader,
  createActiveToolResultContext,
  getRequiredRuntimeToolNames,
  getToolResultReaderReservedSlots,
  shouldBlockToolResultReadName,
  shouldHandleToolResultRead,
  withToolResultReaderTool,
} from "./tool-result-reader-exposure.ts";

function plan(input: { visible?: string[]; proxy?: boolean } = {}): ToolExposurePlan {
  return {
    visible: (input.visible ?? []).map((name) => ({ name })),
    authorized: [],
    deferred: [],
    proxy: input.proxy,
  } as unknown as ToolExposurePlan;
}

const empty = { size: 0 } as ToolResultContext;
const filled = { size: 1 } as ToolResultContext;
const conflicting = plan({ visible: [GET_TOOL_RESULT_TOOL_NAME] });

describe("tool result reader exposure", () => {
  it("creates a context only when tools run and the agent enables it", () => {
    assertEquals(
      createActiveToolResultContext({ config: { toolResultContext: false } }),
      undefined,
    );
    assertEquals(
      createActiveToolResultContext({ config: { tools: false, toolResultContext: true } }),
      undefined,
    );
    assertEquals(
      createActiveToolResultContext({
        config: { toolResultContext: true },
        supportsToolCalling: false,
      }),
      undefined,
    );
    assertEquals(
      createActiveToolResultContext({
        config: { toolResultContext: true },
        hasToolReplacements: true,
      }),
      undefined,
    );
    assertEquals(
      createActiveToolResultContext({ config: { toolResultContext: true } })?.size,
      0,
    );
  });

  it("exposes the reader once results exist or the step is proxied, unless its name is taken", () => {
    assertEquals(canExposeToolResultReader({ plan: plan(), context: undefined }), false);
    assertEquals(canExposeToolResultReader({ plan: plan(), context: empty }), false);
    assertEquals(canExposeToolResultReader({ plan: plan({ proxy: true }), context: empty }), true);
    assertEquals(canExposeToolResultReader({ plan: plan(), context: filled }), true);
    assertEquals(canExposeToolResultReader({ plan: conflicting, context: filled }), false);
  });

  it("refuses a step whose tools take the reader's name", () => {
    assertToolResultReaderNameAvailable({ plan: conflicting, context: undefined });
    assertToolResultReaderNameAvailable({ plan: plan(), context: empty });
    assertThrows(
      () => assertToolResultReaderNameAvailable({ plan: conflicting, context: empty }),
      Error,
      "is reserved for framework tool-result references",
    );
  });

  it("appends the reader and keeps it through schema capping", () => {
    const tools = [{ name: "lookup" }] as ToolDefinition[];
    assertEquals(withToolResultReaderTool(tools, false).map((tool) => tool.name), ["lookup"]);
    assertEquals(
      withToolResultReaderTool(tools, true).map((tool) => tool.name),
      ["lookup", GET_TOOL_RESULT_TOOL_NAME],
    );
    assertEquals(getToolResultReaderReservedSlots(undefined), 0);
    assertEquals(getToolResultReaderReservedSlots(empty), 1);
    assertEquals(getRequiredRuntimeToolNames(false, []), undefined);
    assertEquals(getRequiredRuntimeToolNames(true, []), [GET_TOOL_RESULT_TOOL_NAME]);
    assertEquals(getRequiredRuntimeToolNames(false, ["boot"]), ["boot"]);
    assertEquals(getRequiredRuntimeToolNames(true, ["boot"]), [GET_TOOL_RESULT_TOOL_NAME, "boot"]);
  });

  it("keeps the reader without iterating an empty startup list", () => {
    const names: string[] = [];
    Object.defineProperty(names, Symbol.iterator, {
      get() {
        throw new Error("unexpected startup tool iteration");
      },
    });
    assertEquals(getRequiredRuntimeToolNames(true, names), [GET_TOOL_RESULT_TOOL_NAME]);
  });

  it("handles a reader call only while results exist and the name is free", () => {
    const call = { toolName: GET_TOOL_RESULT_TOOL_NAME };
    assertEquals(shouldHandleToolResultRead({ ...call, plan: plan(), context: filled }), true);
    assertEquals(shouldHandleToolResultRead({ ...call, plan: plan(), context: empty }), false);
    assertEquals(
      shouldHandleToolResultRead({ ...call, plan: conflicting, context: filled }),
      false,
    );
    assertEquals(shouldBlockToolResultReadName({ ...call, context: filled }), true);
    assertEquals(shouldBlockToolResultReadName({ ...call, context: empty }), false);
    assertEquals(shouldBlockToolResultReadName({ toolName: "lookup", context: filled }), false);
  });
});
