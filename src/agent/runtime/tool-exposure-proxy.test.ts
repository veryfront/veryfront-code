import { markDirectToolIdentity } from "#veryfront/tool/direct-identity.ts";
import { markTrustedPlatformPolicyToolDefinition } from "./skill-policy-enforcement.ts";
import { createProviderNativeToolExposureDefinitions } from "./provider-native-tool-inventory.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import type { ToolDefinition } from "#veryfront/tool";
import {
  createToolExposureCheckpoint,
  createToolExposurePlan,
  createToolExposureState,
  createToolSearchDefinition,
  loadToolExposureNames,
  readStepToolExposure,
  searchToolExposure,
  TOOL_CALL_TOOL_NAME,
  TOOL_SEARCH_TOOL_NAME,
} from "./tool-exposure.ts";

const definitions: ToolDefinition[] = [
  {
    name: "read_marker",
    description: "Read marker",
    parameters: { type: "object", properties: {} },
  },
  { name: "startup", description: "Startup", parameters: { type: "object", properties: {} } },
];

it("proxy discovery preserves model schemas and retains execution receipts", () => {
  const state = createToolExposureState();
  const options = {
    authorized: definitions,
    mode: "proxy" as const,
    state,
    bootstrapToolNames: new Set(["startup"]),
  };
  const before = createToolExposurePlan(options);
  assertEquals(before.visible.map((definition) => definition.name), [
    "startup",
    TOOL_CALL_TOOL_NAME,
    TOOL_SEARCH_TOOL_NAME,
  ]);
  searchToolExposure({
    query: "read_marker",
    authorized: before.deferred,
    available: readStepToolExposure({ plan: before, state }).available,
    state,
    step: before,
  });
  const after = createToolExposurePlan(options);
  assertEquals(after.visible, before.visible);
  assertEquals(
    readStepToolExposure({ plan: after, state }).available.map((definition) => definition.name),
    ["read_marker", "startup"],
  );
  assertEquals(readStepToolExposure({ plan: after, state }).deferred, []);
  assertEquals(createToolExposureCheckpoint(definitions, state).loadedToolNames, ["read_marker"]);
  assertEquals(after.proxy, true);
});

it("proxy discovery prunes a removed target and reserves its framework envelope", () => {
  const state = createToolExposureState(["read_marker"]);
  const plan = createToolExposurePlan({ authorized: [], mode: "proxy", state });
  assertEquals([...plan.loadedToolNames], []);
  assertEquals(plan.visible.map((definition) => definition.name), [
    TOOL_CALL_TOOL_NAME,
    TOOL_SEARCH_TOOL_NAME,
  ]);
  assertThrows(() =>
    createToolExposurePlan({
      authorized: [{ ...definitions[0]!, name: TOOL_CALL_TOOL_NAME }],
      mode: "proxy",
      state,
    })
  );
});

it("proxy reserves envelope slots and caps direct native schemas", () => {
  const native = createProviderNativeToolExposureDefinitions({
    provider: "anthropic",
    toolNames: ["web_fetch", "web_search"],
  });
  const state = createToolExposureState(["read_marker", "web_fetch", "web_search"]);
  const plan = createToolExposurePlan({
    authorized: [...definitions, ...native],
    mode: "proxy",
    state,
    bootstrapToolNames: new Set(["startup"]),
    maxVisibleTools: 4,
  });
  assertEquals(plan.visible.length, 4);
  assertEquals(plan.visible.some((definition) => definition.name === TOOL_CALL_TOOL_NAME), true);
  assertEquals(plan.visible.some((definition) => definition.name === TOOL_SEARCH_TOOL_NAME), true);
  assertEquals(plan.visible.some((definition) => definition.name === "startup"), true);
  assertEquals(plan.loadedToolNames.has("read_marker"), true);
  assertEquals([...plan.loadedToolNames].filter((name) => name.startsWith("web_")).length, 1);
  assertThrows(
    () => createToolExposurePlan({ authorized: [], mode: "proxy", state, maxVisibleTools: 1 }),
    Error,
    "two provider tool slots",
  );
});

it("proxy query and names report native capacity honestly without charging function receipts", () => {
  const native = createProviderNativeToolExposureDefinitions({
    provider: "anthropic",
    toolNames: ["web_fetch", "web_search"],
  });
  const state = createToolExposureState();
  const plan = createToolExposurePlan({
    authorized: [...definitions, ...native],
    mode: "proxy",
    state,
    maxVisibleTools: 3,
  });
  const first = searchToolExposure({
    query: "web_fetch",
    authorized: plan.deferred,
    state,
    step: plan,
  });
  assertEquals(first.loadedCount, 1);
  const second = searchToolExposure({
    query: "web_search",
    authorized: plan.deferred,
    state,
    step: plan,
  });
  assertEquals(second.loadedCount, 0);
  assertEquals(second.notLoaded, ["web_search"]);
  const mixed = loadToolExposureNames({
    names: ["web_search", "read_marker"],
    authorized: plan.deferred,
    state,
    step: plan,
  });
  assertEquals(mixed.loadedCount, 1);
  assertEquals(mixed.notLoaded, ["web_search"]);
  assertEquals(mixed.matches.map((match) => match.name), ["read_marker"]);
});

it("discovered framework form controls retain direct identity while custom names can proxy", () => {
  const trusted = markTrustedPlatformPolicyToolDefinition({
    ...definitions[0]!,
    name: "veryfront__form_input",
  });
  const custom = { ...definitions[0]!, name: "form_input" };
  const state = createToolExposureState([trusted.name, custom.name]);
  const plan = createToolExposurePlan({ authorized: [trusted, custom], mode: "proxy", state });
  assertEquals(plan.visible.map((definition) => definition.name), [
    "veryfront__form_input",
    TOOL_CALL_TOOL_NAME,
    TOOL_SEARCH_TOOL_NAME,
  ]);
  assertEquals(
    readStepToolExposure({ plan, state }).available.map((definition) => definition.name),
    [trusted.name, custom.name],
  );
});

it("proxy never silently discards required startup schemas to fit its envelopes", () => {
  assertThrows(
    () =>
      createToolExposurePlan({
        authorized: definitions,
        mode: "proxy",
        state: createToolExposureState(),
        bootstrapToolNames: new Set(["startup"]),
        maxVisibleTools: 2,
      }),
    Error,
    "bootstrapTools exceeds",
  );
});

it("only proxy search omits the model-facing full-schema mode", () => {
  const properties = (definition: ToolDefinition) => {
    const schema = definition.parameters;
    if (!schema || typeof schema !== "object") throw new Error("Expected a tool schema");
    return schema.properties ?? {};
  };
  assertEquals(
    Object.hasOwn(properties(createToolSearchDefinition({ proxy: true })), "schema"),
    false,
  );
  assertEquals(Object.hasOwn(properties(createToolSearchDefinition()), "schema"), true);
  assertEquals(
    Object.hasOwn(properties(createToolSearchDefinition({ proxy: false })), "schema"),
    true,
  );
});

it("a later proxy step can replace an unreserved direct schema while keeping server receipts", () => {
  const native = createProviderNativeToolExposureDefinitions({
    provider: "anthropic",
    toolNames: ["web_fetch", "web_search"],
  });
  const state = createToolExposureState(["read_marker", "web_fetch"]);
  const options = {
    authorized: [...definitions, ...native],
    mode: "proxy" as const,
    state,
    maxVisibleTools: 3,
  };
  const next = createToolExposurePlan(options);
  const result = searchToolExposure({
    query: "web_search",
    authorized: next.deferred,
    available: readStepToolExposure({ plan: next, state }).available,
    state,
    step: next,
  });
  assertEquals(result.loadedCount, 1);
  assertEquals(state.loadedToolNames.has("web_fetch"), false);
  assertEquals(state.loadedToolNames.has("web_search"), true);
  assertEquals(state.loadedToolNames.has("read_marker"), true);
});

it("private protocol markers and canonical delegates retain direct call identity", () => {
  const marked = markDirectToolIdentity({ ...definitions[0]!, name: "research_case" });
  const unmarked = { ...definitions[0]!, name: "agent_custom" };
  const invoke = { ...definitions[0]!, name: "invoke_agent" };
  const state = createToolExposureState([marked.name, unmarked.name, invoke.name]);
  const plan = createToolExposurePlan({
    authorized: [marked, unmarked, invoke],
    mode: "proxy",
    state,
  });
  assertEquals(plan.visible.map((definition) => definition.name), [
    "invoke_agent",
    "research_case",
    TOOL_CALL_TOOL_NAME,
    TOOL_SEARCH_TOOL_NAME,
  ]);
});

it("proxy exact-name batches reserve prior direct receipts even without available metadata", () => {
  const native = createProviderNativeToolExposureDefinitions({
    provider: "anthropic",
    toolNames: ["web_fetch", "web_search"],
  });
  const state = createToolExposureState(["web_fetch"]);
  const plan = createToolExposurePlan({
    authorized: native,
    mode: "proxy",
    state,
    maxVisibleTools: 3,
  });
  const result = loadToolExposureNames({
    names: ["web_fetch", "web_search"],
    authorized: native,
    state,
    step: plan,
  });
  assertEquals(result.matches.map((match) => match.name), ["web_fetch"]);
  assertEquals(result.notLoaded, ["web_search"]);
  assertEquals(state.loadedToolNames.has("web_fetch"), true);
  assertEquals(state.loadedToolNames.has("web_search"), false);
});
