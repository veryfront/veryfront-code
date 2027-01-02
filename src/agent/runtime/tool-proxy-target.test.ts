import { assertEquals, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { ToolCall } from "../types.ts";
import type { ToolDefinition } from "#veryfront/tool";
import { createSensitiveToolInputs } from "./sensitive-tool-inputs.ts";
import {
  TOOL_CALL_TOOL_NAME,
  TOOL_SEARCH_TOOL_NAME,
  type ToolExposurePlan,
} from "./tool-exposure.ts";
import {
  discoveryExecutionCall,
  proxyInputRecoveryError,
  resolveProxyTarget,
} from "./tool-proxy-target.ts";

const definition: ToolDefinition = {
  name: "fixture_read",
  description: "Read a fixture",
  parameters: { type: "object", properties: {} },
};
function plan(): ToolExposurePlan {
  return {
    proxy: true,
    authorized: [definition],
    visible: [],
    deferred: [],
    loadedToolNames: new Set([definition.name]),
  };
}
const args = { name: definition.name, input: { value: "fixture" } };

describe("tool proxy targets", () => {
  it("retains ordinary calls and projects the discovered name without changing the envelope", () => {
    assertEquals(discoveryExecutionCall(undefined), undefined);
    const ordinary: ToolCall = { id: "call", name: "fixture_read", args, status: "pending" };
    assertStrictEquals(discoveryExecutionCall(ordinary), ordinary);
    const proxy = { ...ordinary, name: TOOL_CALL_TOOL_NAME };
    assertEquals(discoveryExecutionCall(proxy), { ...proxy, name: definition.name });
    assertEquals(proxy.name, TOOL_CALL_TOOL_NAME);
    const invalid = { ...proxy, args: { name: 7 } };
    assertStrictEquals(discoveryExecutionCall(invalid), invalid);
  });
  it("resolves loaded and bootstrap targets using exact input", () => {
    const sensitive = createSensitiveToolInputs(() => []);
    const current = plan();
    const target = resolveProxyTarget(TOOL_CALL_TOOL_NAME, args, current, sensitive, "call");
    assertEquals(target?.name, definition.name);
    assertStrictEquals(target?.definition, definition);
    assertStrictEquals(target?.input, args.input);
    current.loadedToolNames.clear();
    assertEquals(
      resolveProxyTarget(TOOL_CALL_TOOL_NAME, args, current, sensitive, "call"),
      undefined,
    );
    current.bootstrapToolNames = new Set([definition.name]);
    assertEquals(
      resolveProxyTarget(TOOL_CALL_TOOL_NAME, args, current, sensitive, "call")?.name,
      definition.name,
    );
  });
  it("rejects disabled proxies, unknown names, framework targets and invalid input", () => {
    const sensitive = createSensitiveToolInputs(() => []);
    const current = plan();
    for (
      const name of [
        "unknown",
        TOOL_CALL_TOOL_NAME,
        TOOL_SEARCH_TOOL_NAME,
        "veryfront__get_tool_result",
      ]
    ) {
      assertEquals(
        resolveProxyTarget(TOOL_CALL_TOOL_NAME, { ...args, name }, current, sensitive, "call"),
        undefined,
      );
    }
    for (const input of [null, [], "invalid"]) {
      assertEquals(
        resolveProxyTarget(TOOL_CALL_TOOL_NAME, { ...args, input }, current, sensitive, "call"),
        undefined,
      );
    }
    assertEquals(resolveProxyTarget("fixture_read", args, current, sensitive, "call"), undefined);
    current.proxy = false;
    assertEquals(
      resolveProxyTarget(TOOL_CALL_TOOL_NAME, args, current, sensitive, "call"),
      undefined,
    );
  });
  it("reports exact-input recovery errors and leaves non-proxy calls untouched", () => {
    const sensitive = createSensitiveToolInputs(() => []);
    sensitive.exactInput = () => {
      throw new Error("fixture recovery error");
    };
    const current = plan();
    assertEquals(
      proxyInputRecoveryError(TOOL_CALL_TOOL_NAME, args, current, sensitive, "call"),
      "fixture recovery error",
    );
    assertEquals(
      resolveProxyTarget(TOOL_CALL_TOOL_NAME, args, current, sensitive, "call"),
      undefined,
    );
    assertEquals(
      proxyInputRecoveryError("fixture_read", args, current, sensitive, "call"),
      undefined,
    );
    sensitive.exactInput = () => {
      // A primitive failure exercises recovery from values thrown outside Error contracts.
      // qlty-ignore: radarlint-js:typescript:S3696
      throw "fixture failure";
    };
    assertEquals(
      proxyInputRecoveryError(TOOL_CALL_TOOL_NAME, args, current, sensitive, "call"),
      "fixture failure",
    );
  });
});
