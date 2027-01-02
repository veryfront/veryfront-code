import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertMatch, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { ModelRuntime } from "#veryfront/provider";
import type { RuntimeToolFilterConfig } from "./runtime-tool-config.ts";
import { createToolExposurePlan, createToolExposureState } from "./tool-exposure.ts";
import { assembleRuntimeStepRequest, resolveStepToolSchemaOptions } from "./step-request.ts";
import { withRuntimeToolInventory } from "./tool-inventory.ts";

const languageModel = {} as ModelRuntime;

function input(): Parameters<typeof assembleRuntimeStepRequest>[0] {
  return {
    messages: [{ id: "user", role: "user", parts: [{ type: "text", text: "hello" }] }],
    plan: createToolExposurePlan({
      authorized: [{
        name: "lookup",
        description: "Look up a value",
        parameters: { type: "object", properties: {} },
      }],
      state: createToolExposureState(),
      mode: "eager",
    }),
    toolResultContext: undefined,
    supportsToolCalling: true,
    agentWriteFinalResponseToolGuardEnabled: false,
    providerTools: [],
    model: "openai/gpt-4o",
    languageModel,
    toolSchemaOptions: {},
    broadCatalog: false,
    baseSystemPrompt: "You are helpful.",
    integrationToolDiscovery: undefined,
    runRuntimeContext: {
      currentTimeUtc: "2027-01-01T00:00:00Z",
      currentDateUtc: "2027-01-01",
      runStartedAtUtc: "2027-01-01T00:00:00Z",
    },
    bootstrapToolNames: [],
  };
}

describe("runtime step request", () => {
  it("assembles tools and messages without changing the persistent prompt or plan", () => {
    const request = input();
    const result = assembleRuntimeStepRequest(request);
    assertEquals(Object.keys(result.runtimeTools ?? {}), ["lookup"]);
    assertEquals(result.providerMessages, [{
      role: "user",
      content: "hello",
    }]);
    assertStrictEquals(result.systemPrompt, request.baseSystemPrompt);
    assertMatch(JSON.stringify(result.providerSystemPrompt), /You are helpful/);
    assertMatch(JSON.stringify(result.providerSystemPrompt), /2027-01-01/);
    assertEquals(request.plan.visible.map((tool) => tool.name), ["lookup"]);
  });

  it("refreshes a hosted inventory while retaining its instruction array shape", () => {
    const request = input();
    request.baseSystemPrompt = withRuntimeToolInventory("Helpful.", ["stale"]);
    const result = assembleRuntimeStepRequest(request);
    assertEquals(Array.isArray(result.systemPrompt), true);
    const rendered = JSON.stringify(result.systemPrompt);
    assertMatch(rendered, /lookup/);
    assertEquals(rendered.includes("stale"), false);
  });

  it("adds deferred discovery guidance only to the provider prompt", () => {
    const request = input();
    request.plan = createToolExposurePlan({
      authorized: [{ ...request.plan.authorized[0]!, name: "gmail__list_emails" }],
      mode: "deferred",
      state: createToolExposureState(),
    });
    request.broadCatalog = true;
    const result = assembleRuntimeStepRequest(request);
    assertStrictEquals(result.systemPrompt, request.baseSystemPrompt);
    assertMatch(JSON.stringify(result.providerSystemPrompt), /gmail__/);
    assertEquals(Object.keys(result.runtimeTools ?? {}), ["veryfront__tool_search"]);
    assertEquals(request.baseSystemPrompt, "You are helpful.");
  });

  it("reminds the provider of recent proxy functions without persisting or expanding schemas", () => {
    const request = input();
    request.baseSystemPrompt = withRuntimeToolInventory("Helpful.", []);
    const tools = Array.from({ length: 11 }, (_, i) => ({
      name: `lookup_${i}`,
      description: "Look up a value",
      parameters: {
        type: "object" as const,
        properties: { id: { type: "string" as const, default: "private-default" } },
        required: ["id"],
      },
    }));
    const restoredToolNames = [...tools.map((tool) => tool.name), "invoke_agent", "unloaded"];
    const state = createToolExposureState(restoredToolNames);
    state.restoredToolNames = restoredToolNames;
    request.plan = createToolExposurePlan({
      authorized: [
        ...tools,
        { ...tools[0]!, name: "invoke_agent" },
        { ...tools[0]!, name: "unloaded" },
      ],
      mode: "proxy",
      state,
    });
    request.plan.loadedToolNames.delete("unloaded");
    const result = assembleRuntimeStepRequest(request);
    const prompt = JSON.stringify(result.providerSystemPrompt);
    assertMatch(prompt, /veryfront__tool_call.*without another search/);
    assertMatch(prompt, /lookup_10\(id: string\).*lookup_1\(id: string\)/);
    assertEquals(prompt.includes("lookup_0("), false);
    assertEquals(prompt.includes("invoke_agent("), false);
    assertEquals(prompt.includes("unloaded("), false);
    assertEquals(prompt.includes("private-default"), false);
    assertEquals(JSON.stringify(result.systemPrompt).includes("lookup_10("), false);
    assertEquals(Object.keys(result.runtimeTools ?? {}).sort(), [
      "invoke_agent",
      "veryfront__tool_call",
      "veryfront__tool_search",
    ]);
  });

  it("adds the result reader for a proxied step and keeps it in runtime tools", () => {
    const request = input();
    request.plan.proxy = true;
    request.toolResultContext = { size: 0 } as NonNullable<typeof request.toolResultContext>;
    const result = assembleRuntimeStepRequest(request);
    assertEquals(Object.keys(result.runtimeTools ?? {}), ["lookup", "veryfront__get_tool_result"]);
    assertEquals(request.plan.visible.map((tool) => tool.name), ["lookup"]);
  });

  it("uses trusted schema targets only for the matching effective model", () => {
    const config = {
      __vfToolSchemaTarget: { model: "openai/gpt-4o", wireSurface: "openai-responses" },
    } as RuntimeToolFilterConfig;
    assertEquals(resolveStepToolSchemaOptions(config, languageModel, "openai/gpt-4o"), {
      toolSchemaModel: "openai/gpt-4o",
      wireSurface: "openai-responses",
    });
    assertEquals(resolveStepToolSchemaOptions(config, languageModel, "openai/other"), {});
    assertEquals(
      resolveStepToolSchemaOptions({ system: "Helpful." }, languageModel, "openai/gpt-4o"),
      {},
    );
  });
});
