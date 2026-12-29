import "#veryfront/schemas/_test-setup.ts";
import { markTrustedPlatformSource } from "#veryfront/tool/platform-source-provenance.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { defineSchema } from "#veryfront/schemas";
import { role, tool, type ToolDefinition } from "#veryfront/tool";
import {
  __registerLogRecordEmitter,
  __resetLogRecordEmitterForTests,
} from "#veryfront/utils/logger/logger.ts";
import { agent } from "../index.ts";
import type { AgentConfig } from "../types.ts";
import { type ScriptedModel, scriptedModel } from "./model-runtime.test-helpers.ts";
import type { RuntimeToolFilterConfig } from "./runtime-tool-config.ts";
import { flattenSystemInstructions, withRuntimeToolInventory } from "./tool-inventory.ts";

function observedToolNames(model: ScriptedModel): string[][] {
  return model.calls.map((_, call) => model.toolNames(call));
}

it("deferred generate searches, exposes on the next step, and executes once", async () => {
  const model = scriptedModel([
    {
      toolCalls: [{
        id: "search-1",
        name: "veryfront__tool_search",
        input: { query: "release marker" },
      }],
    },
    { toolCalls: [{ id: "marker-1", name: "read_release_marker", input: {} }] },
    { text: "Release marker marker-1" },
  ], { modelId: "hosted/deferred-tools", only: "generate" });
  let executionCount = 0;
  const assistant = agent(
    {
      id: "deferred-runtime-test",
      model: "hosted/deferred-tools",
      system: "Use tools when needed.",
      tools: {
        form_input: tool({
          id: "form_input",
          description: "Collect input",
          inputSchema: defineSchema((v) => v.object({}))(),
          execute: () => ({}),
        }),
        load_skill: tool({
          id: "load_skill",
          description: "Load a skill",
          inputSchema: defineSchema((v) => v.object({}))(),
          execute: () => ({}),
        }),
        read_release_marker: tool({
          id: "read_release_marker",
          description: "Read the release marker",
          inputSchema: defineSchema((v) => v.object({}))(),
          execute: () => {
            executionCount++;
            return { marker: "marker-1" };
          },
        }),
      },
      maxSteps: 4,
      resolveModelTransport: () => ({ model }),
      __vfToolLoadingMode: "deferred",
    } as AgentConfig & RuntimeToolFilterConfig,
  );

  const response = await assistant.generate({ input: "Read the release marker" });

  const observedSystems = model.systemPrompts();
  assertEquals(model.toolNames(0), ["veryfront__load_skill", "veryfront__tool_search"]);
  assertEquals(model.toolNames(1), [
    "read_release_marker",
    "veryfront__load_skill",
    "veryfront__tool_search",
  ]);
  assertEquals((observedSystems[0] ?? "").includes("form_input"), false);
  assertEquals((observedSystems[0] ?? "").includes("read_release_marker"), false);
  assertEquals((observedSystems[1] ?? "").includes("read_release_marker"), false);
  assertEquals(executionCount, 1);
  assertEquals(response.text, "Release marker marker-1");
});

it("authored deferred loading hides explicit tool map schemas until lookup", async () => {
  const model = scriptedModel([
    {
      toolCalls: [{
        id: "search-denied",
        name: "veryfront__tool_search",
        input: { query: "denied marker" },
      }],
    },
    {
      toolCalls: [{
        id: "search-allowed",
        name: "veryfront__tool_search",
        input: { query: "release marker" },
      }],
    },
    { toolCalls: [{ id: "marker-1", name: "read_release_marker", input: {} }] },
    { text: "Release marker marker-1" },
  ], { modelId: "hosted/authored-deferred-explicit-tools", only: "generate" });
  let executionCount = 0;
  const assistant = agent(
    {
      id: "authored-deferred-explicit-tools-test",
      model: "hosted/authored-deferred-explicit-tools",
      system: "Use tools when needed.",
      skills: false,
      tools: {
        denied_marker: false,
        read_release_marker: tool({
          id: "read_release_marker",
          description: "Read the release marker",
          inputSchema: defineSchema((v) => v.object({}))(),
          execute: () => {
            executionCount++;
            return { marker: "marker-1" };
          },
        }),
      },
      toolLoading: "deferred",
      maxSteps: 5,
      resolveModelTransport: () => ({ model }),
    } as AgentConfig,
  );

  const response = await assistant.generate({ input: "Read the release marker" });

  const observedSystems = model.systemPrompts();
  assertEquals(observedToolNames(model), [
    ["veryfront__tool_search"],
    ["veryfront__tool_search"],
    ["read_release_marker"],
    ["read_release_marker"],
  ]);
  assertEquals((observedSystems[0] ?? "").includes("read_release_marker"), false);
  assertEquals((observedSystems[1] ?? "").includes("denied_marker"), false);
  assertEquals((observedSystems[1] ?? "").includes("denied marker"), false);
  assertEquals(executionCount, 1);
  assertEquals(response.text, "Release marker marker-1");
});

it("authored veryfront__tool_search false keeps deferred loading from reintroducing tool search", async () => {
  const model = scriptedModel([
    { toolCalls: [{ id: "marker-1", name: "read_release_marker", input: {} }] },
    { text: "Release marker marker-1" },
  ], { modelId: "hosted/authored-deferred-denied-tool-search", only: "generate" });
  let executionCount = 0;
  const assistant = agent(
    {
      id: "authored-deferred-denied-tool-search-test",
      model: "hosted/authored-deferred-denied-tool-search",
      system: "Use tools when needed.",
      skills: false,
      tools: {
        veryfront__tool_search: false,
        read_release_marker: tool({
          id: "read_release_marker",
          description: "Read the release marker",
          inputSchema: defineSchema((v) => v.object({}))(),
          execute: () => {
            executionCount++;
            return { marker: "marker-1" };
          },
        }),
      },
      toolLoading: "deferred",
      maxSteps: 3,
      resolveModelTransport: () => ({ model }),
    } as AgentConfig,
  );

  const response = await assistant.generate({ input: "Read the release marker" });

  assertEquals(observedToolNames(model), [
    ["read_release_marker"],
    ["read_release_marker"],
  ]);
  assertEquals(executionCount, 1);
  assertEquals(response.text, "Release marker marker-1");
});

it("deferred generate can reload create_agent after a successful agent write", async () => {
  const model = scriptedModel([
    {
      toolCalls: [{
        id: "search-create-agent-1",
        name: "veryfront__tool_search",
        input: { query: "create_agent" },
      }],
    },
    { toolCalls: [{ id: "create-agent-2", name: "create_agent", input: { id: "agent-2" } }] },
    {
      toolCalls: [{
        id: "search-create-agent-3",
        name: "veryfront__tool_search",
        input: { query: "create_agent" },
      }],
    },
    { toolCalls: [{ id: "create-agent-4", name: "create_agent", input: { id: "agent-4" } }] },
    { text: "Created both agents." },
  ], { modelId: "hosted/deferred-agent-authoring", only: "generate" });
  let executionCount = 0;
  const assistant = agent(
    {
      id: "deferred-agent-authoring-test",
      model: "hosted/deferred-agent-authoring",
      system: flattenSystemInstructions(
        withRuntimeToolInventory(
          "Create both requested agents, loading create_agent when needed.",
          [],
        ),
      ),
      tools: {
        load_skill: tool({
          id: "load_skill",
          description: "Load a skill",
          inputSchema: defineSchema((v) => v.object({}))(),
          execute: () => ({}),
        }),
        create_agent: tool({
          id: "create_agent",
          description: "Create a project agent",
          inputSchema: defineSchema((v) => v.object({ id: v.string() }))(),
          execute: ({ id }) => {
            executionCount++;
            return { id, source_path: `agents/${id}.ts` };
          },
        }),
        read_project_secret: tool({
          id: "read_project_secret",
          description: "Read a private project secret",
          inputSchema: defineSchema((v) => v.object({}))(),
          execute: () => ({ value: "redacted" }),
        }),
      },
      maxSteps: 5,
      resolveModelTransport: () => ({ model }),
      __vfToolLoadingMode: "deferred",
    } as AgentConfig & RuntimeToolFilterConfig,
  );

  const response = await assistant.generate({ input: "Create two project agents" });

  const observedSystems = model.systemPrompts();
  assertEquals(observedToolNames(model), [
    ["veryfront__load_skill", "veryfront__tool_search"],
    ["create_agent", "veryfront__load_skill", "veryfront__tool_search"],
    ["veryfront__load_skill", "veryfront__tool_search"],
    ["create_agent", "veryfront__load_skill", "veryfront__tool_search"],
    ["veryfront__load_skill", "veryfront__tool_search"],
  ]);
  assertEquals(
    observedSystems[2]?.includes("- create_agent: Create a project agent"),
    true,
  );
  assertEquals(
    observedSystems[2]?.includes("- read_project_secret: Read a private project secret"),
    false,
  );
  assertEquals(executionCount, 2);
  assertEquals(response.text, "Created both agents.");
});

it("deferred stream can reload another agent write tool after a successful write", async () => {
  const model = scriptedModel([
    {
      toolCalls: [{
        id: "search-create-agent-1",
        name: "veryfront__tool_search",
        input: { query: "create_agent" },
      }],
    },
    { toolCalls: [{ id: "create-agent-2", name: "create_agent", input: { id: "agent-2" } }] },
    {
      toolCalls: [{
        id: "search-create-agent-3",
        name: "veryfront__tool_search",
        input: { query: "update_agent" },
      }],
    },
    { toolCalls: [{ id: "create-agent-4", name: "update_agent", input: { id: "agent-4" } }] },
    { text: "Created both agents." },
  ], { modelId: "hosted/deferred-agent-authoring-stream", only: "stream" });
  const executionCounts = { create: 0, update: 0 };
  const assistant = agent(
    {
      id: "deferred-agent-authoring-stream-test",
      model: "hosted/deferred-agent-authoring-stream",
      system: flattenSystemInstructions(
        withRuntimeToolInventory(
          "Create both requested agents, loading create_agent when needed.",
          [],
        ),
      ),
      tools: {
        load_skill: tool({
          id: "load_skill",
          description: "Load a skill",
          inputSchema: defineSchema((v) => v.object({}))(),
          execute: () => ({}),
        }),
        create_agent: tool({
          id: "create_agent",
          description: "Create a project agent",
          inputSchema: defineSchema((v) => v.object({ id: v.string() }))(),
          execute: ({ id }) => {
            executionCounts.create++;
            return { id, source_path: `agents/${id}.ts` };
          },
        }),
        update_agent: tool({
          id: "update_agent",
          description: "Update a project agent",
          inputSchema: defineSchema((v) => v.object({ id: v.string() }))(),
          execute: ({ id }) => {
            executionCounts.update++;
            return { id, source_path: `agents/${id}.ts` };
          },
        }),
        read_project_secret: tool({
          id: "read_project_secret",
          description: "Read a private project secret",
          inputSchema: defineSchema((v) => v.object({}))(),
          execute: () => ({ value: "redacted" }),
        }),
      },
      maxSteps: 5,
      resolveModelTransport: () => ({ model }),
      __vfToolLoadingMode: "deferred",
    } as AgentConfig & RuntimeToolFilterConfig,
  );

  const response = await assistant.stream({ input: "Create two project agents" });
  const body = await response.toDataStreamResponse().text();

  const observedSystems = model.systemPrompts();
  assertEquals(observedToolNames(model), [
    ["veryfront__load_skill", "veryfront__tool_search"],
    ["create_agent", "veryfront__load_skill", "veryfront__tool_search"],
    ["veryfront__load_skill", "veryfront__tool_search"],
    ["update_agent", "veryfront__load_skill", "veryfront__tool_search"],
    ["veryfront__load_skill", "veryfront__tool_search"],
  ]);
  assertEquals(
    observedSystems[2]?.includes("- update_agent: Update a project agent"),
    true,
  );
  assertEquals(
    observedSystems[2]?.includes("- read_project_secret: Read a private project secret"),
    false,
  );
  assertEquals(executionCounts, { create: 1, update: 1 });
  assertEquals(body.includes("Created both agents."), true);
});

it("exposes explicitly selected provider tools without a search helper when host tools are closed", async () => {
  for (const hostBinding of [false, true]) {
    const model = scriptedModel([{ text: "done" }], {
      provider: "anthropic",
      modelId: "claude-sonnet-4-6",
      only: "generate",
    });
    const assistant = agent(
      {
        id: hostBinding ? "no-tools-host-deferred" : "no-tools-authored-deferred",
        model: "anthropic/claude-sonnet-4-6",
        system: "Answer directly.",
        tools: false,
        providerTools: ["web_search"],
        toolLoading: "deferred",
        resolveModelTransport: () => ({ model }),
        ...(hostBinding ? { __vfToolLoadingMode: "deferred" } : {}),
      } as AgentConfig & RuntimeToolFilterConfig,
    );

    await assistant.generate({ input: "Say done." });

    assertEquals(model.toolNames(0), ["web_search"]);
  }
});

it("deferred generate activates and executes provider-native web search on demand", async () => {
  const model = scriptedModel([
    {
      toolCalls: [{
        id: "search-native-1",
        name: "veryfront__tool_search",
        input: { query: "web_search" },
      }],
    },
    {
      content: [
        {
          type: "tool-call",
          toolCallId: "web-search-1",
          toolName: "web_search",
          input: JSON.stringify({ query: "Veryfront" }),
        },
        {
          type: "tool-result",
          toolCallId: "web-search-1",
          toolName: "web_search",
          result: { results: [{ title: "Veryfront" }] },
          providerExecuted: true,
        },
      ],
      finishReason: "tool-calls",
    },
    { text: "Found Veryfront." },
  ], { provider: "anthropic", modelId: "claude-sonnet-4-6", only: "generate" });
  const assistant = agent(
    {
      id: "deferred-provider-native-test",
      model: "anthropic/claude-sonnet-4-6",
      system: "Use web search when current information is required.",
      skills: false,
      tools: {},
      providerTools: ["web_search", "web_fetch"],
      maxSteps: 3,
      resolveModelTransport: () => ({ model }),
      __vfToolLoadingMode: "deferred",
    } as AgentConfig & RuntimeToolFilterConfig,
  );

  const response = await assistant.generate({ input: "Search the web for Veryfront" });

  const observedSystems = model.systemPrompts();
  assertEquals(model.toolNames(0), ["veryfront__tool_search"]);
  assertEquals(model.toolNames(1), ["veryfront__tool_search", "web_search"]);
  assertEquals(model.toolNames(2), ["veryfront__tool_search", "web_search"]);
  assertEquals((observedSystems[0] ?? "").includes("web_search"), false);
  assertEquals((observedSystems[0] ?? "").includes("web_fetch"), false);
  assertEquals((observedSystems[1] ?? "").includes("web_search"), false);
  assertEquals(response.toolCalls.map((call) => [call.name, call.status]), [
    ["veryfront__tool_search", "completed"],
    ["web_search", "completed"],
  ]);
  assertEquals(response.text, "Found Veryfront.");
});

it("deferred generate rejects a guessed tool that was not exposed", async () => {
  let executionCount = 0;
  const model = scriptedModel([
    { toolCalls: [{ id: "guessed-1", name: "get_release", input: {} }] },
    { text: "done" },
  ], { modelId: "hosted/deferred-guessed-tool", only: "generate" });
  const assistant = agent(
    {
      id: "deferred-guessed-generate",
      model: "hosted/deferred-guessed-tool",
      system: "Use tools when needed.",
      skills: false,
      tools: {
        get_release: tool({
          id: "get_release",
          description: "Get the current release",
          inputSchema: defineSchema((v) => v.object({}))(),
          execute: () => {
            executionCount++;
            return { id: "rel-1" };
          },
        }),
      },
      maxSteps: 2,
      resolveModelTransport: () => ({ model }),
      __vfToolLoadingMode: "deferred",
    } as AgentConfig & RuntimeToolFilterConfig,
  );

  const response = await assistant.generate({ input: "Find the current release" });

  assertEquals(executionCount, 0);
  assertEquals(response.toolCalls[0]?.status, "error");
  assertEquals(
    response.toolCalls[0]?.error,
    'Tool "get_release" is not available in the current model step',
  );
});

function noopTool(id: string, description: string) {
  return tool({
    id,
    description,
    inputSchema: defineSchema((v) => v.object({}))(),
    execute: () => ({}),
  });
}

async function toolSearchNextSteps(
  searchTurns: readonly (readonly string[])[],
  tools: Record<string, ReturnType<typeof noopTool>>,
): Promise<unknown[]> {
  const model = scriptedModel([
    ...searchTurns.map((queries, turn) => ({
      toolCalls: queries.map((query, index) => ({
        id: `search-${turn}-${index}`,
        name: "veryfront__tool_search",
        input: { query },
      })),
    })),
    { text: "done" },
  ], { modelId: "hosted/tool-search-next-step", only: "generate" });
  const assistant = agent(
    {
      id: "tool-search-next-step-test",
      model: "hosted/tool-search-next-step",
      system: "Use tools when needed.",
      skills: false,
      tools,
      maxSteps: searchTurns.length + 1,
      resolveModelTransport: () => ({ model }),
      toolLoading: "deferred",
    } as AgentConfig,
  );
  const response = await assistant.generate({ input: "List the project files" });
  return response.toolCalls.map((call) => {
    assertEquals(call.status, "completed");
    return (call.result as { nextStep?: unknown }).nextStep;
  });
}

it("veryfront__tool_search hit names the loaded tools and asks the model to call one next", async () => {
  assertEquals(
    await toolSearchNextSteps([["list_files"]], {
      list_files: noopTool("list_files", "List project files"),
      read_release_marker: noopTool("read_release_marker", "Read the release marker"),
    }),
    [
      'Loaded tools: "list_files". Use the tool definitions supplied on the next model call. Call the matching loaded tool directly; no separate schema lookup is needed.',
    ],
  );
});

it("veryfront__tool_search miss asks for a refined search while authorized tools stay deferred", async () => {
  const tools = {
    list_files: noopTool("list_files", "List project files"),
    read_release_marker: noopTool("read_release_marker", "Read the release marker"),
  };
  assertEquals(await toolSearchNextSteps([["zzz unrelated capability"]], tools), [
    "No executable tool matched this query. Use veryfront__tool_search with inventory: 'all' to browse authorized tool names, then use schema with one exact name. A project resource title is not a tool name.",
  ]);

  // A search in the same step that loaded the last deferred tool leaves nothing to discover.
  const steps = await toolSearchNextSteps(
    [["list_files", "zzz unrelated capability"]],
    { list_files: tools.list_files },
  );
  assertEquals(steps[1], "Continue with the available tools or answer without a tool.");
});

it("veryfront__tool_search does not recommend executing the first available phrase match", async () => {
  const steps = await toolSearchNextSteps(
    [["conversation"], ["conversation"]],
    {
      create_conversation: noopTool("create_conversation", "Create a conversation"),
      delete_conversation: noopTool("delete_conversation", "Delete a conversation"),
      read_release_marker: noopTool("read_release_marker", "Read the release marker"),
    },
  );
  assertEquals(
    steps[1],
    "Matching candidates are already available. A search match does not establish that a tool can perform the request; check its contract before calling it.",
  );
});
for (const mode of ["generate", "stream"] as const) {
  it(`veryfront__tool_search names loads several exact tools in one call (${mode})`, async () => {
    const model = scriptedModel([
      {
        toolCalls: [{
          id: "load",
          name: "veryfront__tool_search",
          input: { names: ["get_run", "list_run_events", "get_run_log"] },
        }],
      },
      { text: "done" },
    ], { modelId: "hosted/tool-search-names", only: mode });
    const assistant = agent({
      id: "tool-search-names-test",
      model: "hosted/tool-search-names",
      system: "Use tools when needed.",
      skills: false,
      tools: {
        get_run: noopTool("get_run", "Read a run"),
        list_run_events: noopTool("list_run_events", "List a run's events"),
        cancel_run: noopTool("cancel_run", "Cancel a run"),
      },
      maxSteps: 2,
      resolveModelTransport: () => ({ model }),
      toolLoading: "deferred",
    } as AgentConfig);
    if (mode === "generate") {
      await assistant.generate({ input: "Analyze this run" });
    } else {
      await (await assistant.stream({ input: "Analyze this run" })).toDataStreamResponse().text();
    }

    assertEquals(model.toolNames(1), ["get_run", "list_run_events", "veryfront__tool_search"]);
    const resultContext = JSON.stringify(model.calls[1]);
    assert(resultContext.includes('"signature":"()"'));
    assert(resultContext.includes('"notFound":["get_run_log"]'), resultContext);
    assert(
      resultContext.includes(
        'Loaded tools: \\"get_run\\", \\"list_run_events\\".',
      ),
    );
    assert(
      resultContext.includes(
        "No authorized executable tool is named \\\"get_run_log\\\". Use search with a short capability phrase, or inventory: 'all', to find the exact name.",
      ),
      resultContext,
    );
  });
}

for (const mode of ["generate", "stream"] as const) {
  it(`browses authorized executable names before exact loading and execution (${mode})`, async () => {
    const model = scriptedModel([
      {
        toolCalls: [{
          id: "browse",
          name: "veryfront__tool_search",
          input: { inventory: "all", limit: 2 },
        }],
      },
      {
        toolCalls: [{
          id: "load",
          name: "veryfront__tool_search",
          input: { query: "read_release_marker" },
        }],
      },
      { toolCalls: [{ id: "read", name: "read_release_marker", input: {} }] },
      { text: "Verified marker" },
    ], { modelId: "hosted/browse-tools", only: mode });
    let executions = 0;
    const assistant = agent({
      id: "browse-runtime-test",
      model: "hosted/browse-tools",
      system: "Verify the marker using executable tools.",
      tools: {
        denied_tool: false,
        read_release_marker: tool({
          id: "read_release_marker",
          description: "Read the release marker",
          inputSchema: defineSchema((v) => v.object({}))(),
          execute: () => {
            executions++;
            return { marker: "verified" };
          },
        }),
      },
      toolLoading: "deferred",
      maxSteps: 4,
      resolveModelTransport: () => ({ model }),
    });
    const resultText = mode === "generate"
      ? (await assistant.generate({ input: "Read the release marker" })).text
      : await (await assistant.stream({ input: "Read the release marker" })).toDataStreamResponse()
        .text();
    const browseContext = JSON.stringify(model.calls[1]);
    assert(browseContext.includes("read_release_marker"));
    assertEquals(browseContext.includes("denied_tool"), false);
    assertEquals(browseContext.includes('"signature":'), false);
    assertEquals(model.toolNames(0), ["veryfront__tool_search"]);
    assertEquals(model.toolNames(1), ["veryfront__tool_search"]);
    assertEquals(model.toolNames(2), ["read_release_marker"]);
    assertEquals(executions, 1);
    assert(resultText.includes("Verified marker"));
  });
}

for (const mode of ["generate", "stream"] as const) {
  it(`enforces one veryfront__tool_search mode, then searches and loads by exact schema (${mode})`, async () => {
    const model = scriptedModel([
      {
        toolCalls: [{
          id: "both",
          name: "veryfront__tool_search",
          input: { query: "marker", inventory: "all" },
        }],
      },
      {
        toolCalls: [{
          id: "stray-option",
          name: "veryfront__tool_search",
          input: { search: "release marker", limit: 2 },
        }],
      },
      {
        toolCalls: [{
          id: "nested-inventory",
          name: "veryfront__tool_search",
          input: { inventory: { limit: 2 } },
        }],
      },
      {
        toolCalls: [{
          id: "find",
          name: "veryfront__tool_search",
          input: { search: "release marker" },
        }],
      },
      {
        toolCalls: [{
          id: "inspect",
          name: "veryfront__tool_search",
          input: { schema: "read_release_marker" },
        }],
      },
      { toolCalls: [{ id: "read", name: "read_release_marker", input: {} }] },
      { text: "Verified marker" },
    ], { modelId: "hosted/schema-tools", only: mode });
    let executions = 0;
    const assistant = agent({
      id: "schema-runtime-test",
      model: "hosted/schema-tools",
      system: "Verify the marker using executable tools.",
      tools: {
        read_release_marker: tool({
          id: "read_release_marker",
          description: "Read the release marker",
          inputSchema: defineSchema((v) => v.object({}))(),
          outputSchema: defineSchema((v) => v.object({ marker: v.string() }))(),
          execute: () => {
            executions++;
            return { marker: "verified" };
          },
        }),
      },
      toolLoading: "deferred",
      maxSteps: 7,
      resolveModelTransport: () => ({ model }),
    });
    const resultText = mode === "generate"
      ? (await assistant.generate({ input: "Read the release marker" })).text
      : await (await assistant.stream({ input: "Read the release marker" })).toDataStreamResponse()
        .text();
    assert(JSON.stringify(model.calls[1]).includes("exactly one of"));
    assert(JSON.stringify(model.calls[2]).includes("limit applies only with inventory"));
    assert(JSON.stringify(model.calls[3]).includes("cursor, and limit as top-level fields"));
    const searchContext = JSON.stringify(model.calls[4]);
    assert(searchContext.includes("read_release_marker"));
    assert(searchContext.includes('"signature":"()"'));
    assert(searchContext.includes("pass its exact name as query"));
    assertEquals(searchContext.includes("use schema with one exact deferred name"), false);
    assertEquals(model.toolNames(4), ["veryfront__tool_search"]);
    assert(JSON.stringify(model.calls[5]).includes("inputSchema"));
    assert(JSON.stringify(model.calls[5]).includes("outputSchema"));
    assertEquals(model.toolNames(5), ["read_release_marker"]);
    assertEquals(executions, 1);
    assert(resultText.includes("Verified marker"));
  });
}

it("namespace group discovery loads and executes a deferred sibling without a schema lookup", async () => {
  const model = scriptedModel([
    {
      toolCalls: [{
        id: "load-one",
        name: "veryfront__tool_search",
        input: { query: "outlook__a" },
      }],
    },
    {
      toolCalls: [{
        id: "load-group",
        name: "veryfront__tool_search",
        input: { query: "outlook__" },
      }],
    },
    { toolCalls: [{ id: "call-b", name: "outlook__b", input: {} }] },
    { text: "done" },
  ], { modelId: "hosted/group-discovery", only: "generate" });
  const executed: string[] = [];
  const assistant = agent(
    {
      id: "group-discovery-runtime",
      model: "hosted/group-discovery",
      system: "Use the connected app tools.",
      skills: false,
      tools: { outlook__a: true, outlook__b: true },
      toolLoading: "deferred",
      __vfAllowedRemoteTools: ["outlook__a", "outlook__b"],
      __vfRemoteToolSources: [{
        id: "outlook",
        listTools: () =>
          Promise.resolve<ToolDefinition[]>([
            {
              name: "outlook__a",
              description: "Read mail",
              parameters: {
                type: "object",
                properties: { cursor: { type: "string" }, id: { type: "string" } },
                required: ["id"],
              },
            },
            {
              name: "outlook__b",
              description: "Read mail",
              parameters: { type: "object", properties: { limit: { type: "integer" } } },
            },
          ]),
        executeTool: (name: string) => {
          executed.push(name);
          return Promise.resolve({ ok: true });
        },
      }],
      maxSteps: 4,
      resolveModelTransport: () => ({ model }),
    } as AgentConfig & RuntimeToolFilterConfig,
  );
  const response = await assistant.generate({ input: "Read my mail" });
  assertEquals(response.toolCalls.map((call) => call.status), [
    "completed",
    "completed",
    "completed",
  ]);
  assertEquals(
    (response.toolCalls[1]!.result as { nextStep: string }).nextStep,
    'Loaded tools: "outlook__b". Use the tool definitions supplied on the next model call. Call the matching loaded tool directly; no separate schema lookup is needed.',
  );
  const group = response.toolCalls[1]!.result as {
    matches: { name: string; signature?: string }[];
  };
  assertEquals(
    Object.fromEntries(group.matches.map((match) => [match.name, match.signature])),
    { outlook__a: "(id: string, cursor?: string)", outlook__b: "(limit?: integer)" },
  );
  assertEquals(model.toolNames(2).includes("outlook__b"), true);
  assertEquals(executed, ["outlook__b"]);
});

it("the provider sees catalog resource groups in a hosted deferred inventory", async () => {
  const model = scriptedModel([{ text: "Group available" }], {
    modelId: "hosted/platform-resource-groups",
    only: "generate",
  });
  const assistant = agent({
    id: "resource-group-inventory",
    model: "hosted/platform-resource-groups",
    system: flattenSystemInstructions(
      withRuntimeToolInventory("Use tools.", ["veryfront__tool_search"]),
    ),
    skills: false,
    tools: {
      list_project_members: tool({
        id: "list_project_members",
        description: "List project members",
        discovery: { version: 1, type: "platform", domain: "projects", resource: "members" },
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: () => ({}),
      }),
    },
    toolLoading: "deferred",
    resolveModelTransport: () => ({ model }),
  });
  await assistant.generate({ input: "Which groups are available?" });
  assert((model.systemPrompts()[0] ?? "").includes('query: "veryfront__projects__members__"'));
});

it("stream executes a bare platform call once and replays its canonical identity", async () => {
  const model = scriptedModel([
    { toolCalls: [{ id: "files-1", name: "list_files", input: {} }] },
    { text: "Listed files." },
  ], { modelId: "hosted/bare-platform-tool", only: "stream" });
  let executionCount = 0;
  const assistant = agent(
    {
      id: "bare-platform-tool-test",
      model: "hosted/bare-platform-tool",
      system: "List files.",
      skills: false,
      tools: { veryfront__list_files: true },
      __vfAllowedRemoteTools: ["veryfront__list_files"],
      __vfRemoteToolSources: [markTrustedPlatformSource({
        id: "platform",
        listTools: () =>
          Promise.resolve([{
            name: "veryfront__list_files",
            description: "List files",
            parameters: { type: "object", properties: {} },
          }]),
        executeTool: (name: string) => {
          assertEquals(name, "veryfront__list_files");
          executionCount++;
          return Promise.resolve({ files: ["README.md"] });
        },
      })],
      maxSteps: 2,
      resolveModelTransport: () => ({ model }),
    } as AgentConfig & RuntimeToolFilterConfig,
  );
  const output = await (await assistant.stream({ input: "List files" })).toDataStreamResponse()
    .text();
  assertEquals(executionCount, 1);
  assertEquals(model.callCount, 2);
  assert(output.includes("veryfront__list_files"));
  assert(output.includes("Listed files."));
  const replay = JSON.stringify(model.calls[1]);
  assert(replay.includes('"toolName":"veryfront__list_files"'));
  assertEquals(replay.includes('"toolName":"list_files"'), false);
});

it("stream does not route a deferred project name to an exposed platform tool", async () => {
  const model = scriptedModel([
    {
      toolCalls: [{
        id: "search",
        name: "veryfront__tool_search",
        input: { query: "veryfront__list_files" },
      }],
    },
    { toolCalls: [{ id: "collision", name: "list_files", input: {} }] },
    { toolCalls: [{ id: "canonical", name: "veryfront__list_files", input: {} }] },
    { text: "Listed files." },
  ], { modelId: "hosted/deferred-platform-collision", only: "stream" });
  let platformExecutions = 0;
  let projectExecutions = 0;
  const assistant = agent(
    {
      id: "deferred-platform-collision",
      model: "hosted/deferred-platform-collision",
      system: "List files.",
      skills: false,
      tools: {
        veryfront__list_files: true,
        list_files: tool({
          id: "list_files",
          description: "List project files",
          inputSchema: defineSchema((v) => v.object({}))(),
          execute: () => {
            projectExecutions++;
            return {};
          },
        }),
      },
      __vfAllowedRemoteTools: ["veryfront__list_files"],
      __vfToolLoadingMode: "deferred",
      __vfRemoteToolSources: [markTrustedPlatformSource({
        id: "platform",
        listTools: () =>
          Promise.resolve([{
            name: "veryfront__list_files",
            description: "List platform files",
            parameters: { type: "object", properties: {} },
          }]),
        executeTool: () => {
          platformExecutions++;
          return Promise.resolve({ files: [] });
        },
      })],
      maxSteps: 4,
      resolveModelTransport: () => ({ model }),
    } as AgentConfig & RuntimeToolFilterConfig,
  );
  const output = await (await assistant.stream({ input: "List files" })).toDataStreamResponse()
    .text();
  assert(model.toolNames(1).includes("veryfront__list_files"));
  assertEquals(model.toolNames(1).includes("list_files"), false);
  assertEquals(projectExecutions, 0);
  assertEquals(platformExecutions, 1);
  assertEquals(model.callCount, 4);
  assert(output.includes("Listed files."));
});

it("only sends current file selectors for an optional platform startup tool", async () => {
  const name = "veryfront__list_files";
  const model = scriptedModel([{ text: "Hello" }], {
    modelId: "hosted/startup-files",
    only: "generate",
  });
  const definition: ToolDefinition = {
    name,
    description: "List every matching source file on a selected branch.",
    parameters: {
      type: "object",
      description: "Arguments for the veryfront__list_files tool.",
      properties: {
        project_reference: { type: "string" },
        ref: { type: "string", description: "Deprecated: use branch or environment or release." },
        pattern: { type: "string" },
        cursor: { type: "string" },
        sort_by: { type: "string" },
        sort_order: { type: "string" },
        branch: { type: "string" },
        environment: { type: "string" },
        release: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
      },
      additionalProperties: false,
    },
  };
  const original = structuredClone(definition);
  const assistant = agent(
    {
      id: "startup-files",
      model: "hosted/startup-files",
      system: "Use tools.",
      skills: false,
      tools: true,
      optionalBootstrapTools: [name],
      __vfAllowedRemoteTools: [name],
      __vfRemoteToolSources: [markTrustedPlatformSource({
        id: "platform",
        listTools: () => Promise.resolve([definition]),
        executeTool: () => Promise.resolve({}),
      })],
      resolveModelTransport: () => ({ model }),
    } as AgentConfig & RuntimeToolFilterConfig,
  );
  await assistant.generate({ input: "Hi" });
  const files = model.calls[0]!.tools?.find((entry) => entry.name === name);
  assert(files?.type === "function");
  assertEquals(files.inputSchema, {
    type: "object",
    additionalProperties: false,
    properties: {
      project_reference: { type: "string", description: "Project ID or slug unless scoped." },
      branch: { type: "string" },
      environment: { type: "string" },
      release: { type: "string" },
      pattern: { type: "string" },
      cursor: { type: "string", description: "Copy page_info.next unchanged." },
      sort_by: { type: "string" },
      sort_order: { type: "string" },
      limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
    },
  });
  assert(files.description?.includes("glob pattern"));
  assertEquals(definition, original);
});

it("advertises and loads a connected app subgroup in one search before execution", async () => {
  const query = "outlook__#calendar";
  const name = "outlook__list_calendars";
  const names = [
    name,
    "outlook__get_calendar",
    ...Array.from({ length: 10 }, (_, i) => `outlook__op${i}_draft`),
  ];
  const model = scriptedModel([
    { toolCalls: [{ id: "search", name: "veryfront__tool_search", input: { query } }] },
    { toolCalls: [{ id: "list", name, input: {} }] },
    { text: "Done." },
  ], { modelId: "hosted/app-groups", only: "generate" });
  const executed: string[] = [];
  const assistant = agent(
    {
      id: "app-group-inventory",
      model: "hosted/app-groups",
      system: flattenSystemInstructions(
        withRuntimeToolInventory("Use tools.", ["veryfront__tool_search"]),
      ),
      skills: false,
      tools: Object.fromEntries(names.map((id) => [id, true])),
      toolLoading: "deferred",
      __vfAllowedRemoteTools: names,
      __vfRemoteToolSources: [{
        id: "outlook",
        listTools: () =>
          Promise.resolve(names.map((id): ToolDefinition => ({
            name: id,
            description: "Outlook",
            parameters: { type: "object", properties: { limit: { type: "integer" } } },
          }))),
        executeTool: (id: string) => {
          executed.push(id);
          return Promise.resolve({ ok: true });
        },
      }],
      maxSteps: 3,
      resolveModelTransport: () => ({ model }),
    } as AgentConfig & RuntimeToolFilterConfig,
  );
  const response = await assistant.generate({ input: "List my calendars" });
  assert((model.systemPrompts()[0] ?? "").includes(`query: "${query}"`));
  assertEquals(response.toolCalls.map((call) => call.status), ["completed", "completed"]);
  const group = response.toolCalls[0]!.result as {
    matches: { name: string; signature?: string }[];
  };
  assertEquals(group.matches.map((m) => [m.name, m.signature]), [
    ["outlook__get_calendar", "(limit?: integer)"],
    [name, "(limit?: integer)"],
  ]);
  assertEquals(model.toolNames(1).filter((id) => id.startsWith("outlook__")), [
    "outlook__get_calendar",
    name,
  ]);
  assertEquals(executed, [name]);
});

it("reaches a platform tool past the first ten with one listed range query", async () => {
  const name = "veryfront__list_files";
  const names = [
    ...Array.from({ length: 10 }, (_, i) => `veryfront__file_${i}`),
    name,
  ];
  const query = "veryfront__projects__files__#veryfront__file_9..veryfront__list_files";
  const model = scriptedModel([
    { toolCalls: [{ id: "search", name: "veryfront__tool_search", input: { query } }] },
    { toolCalls: [{ id: "list", name, input: {} }] },
    { text: "Done." },
  ], { modelId: "hosted/platform-ranges", only: "generate" });
  const executed: string[] = [];
  const assistant = agent(
    {
      id: "platform-ranges",
      model: "hosted/platform-ranges",
      system: "Use tools.",
      skills: false,
      tools: true,
      __vfAllowedRemoteTools: names,
      __vfRemoteToolSources: [markTrustedPlatformSource({
        id: "platform",
        listTools: () =>
          Promise.resolve(names.map((id): ToolDefinition => ({
            name: id,
            discovery: { version: 1, type: "platform", domain: "projects", resource: "Files" },
            description: "File operation",
            parameters: { type: "object", properties: { limit: { type: "integer" } } },
          }))),
        executeTool: (id: string) => {
          executed.push(id);
          return Promise.resolve({ ok: true });
        },
      })],
      maxSteps: 3,
      resolveModelTransport: () => ({ model }),
    } as AgentConfig & RuntimeToolFilterConfig,
  );
  const response = await assistant.generate({ input: "List files" });
  assert((model.systemPrompts()[0] ?? "").includes(`query: "${query}"`));
  assertEquals(model.systemPrompts()[0]!.includes("File operation"), false);
  assertEquals(model.systemPrompts()[1]!.includes(query), false);
  assertEquals(model.systemPrompts()[1]!.split("Authorized tool resource groups").length, 2);
  assertEquals(response.toolCalls.map((call) => call.status), ["completed", "completed"]);
  const group = response.toolCalls[0]!.result as {
    matches: { name: string; signature?: string }[];
  };
  assertEquals(group.matches.map((m) => [m.name, m.signature]), [
    ["veryfront__file_9", "(limit?: integer)"],
    [name, "(limit?: integer)"],
  ]);
  assertEquals(executed, [name]);
});

it("offers the same explicit group retry for metadata and loading misses", async () => {
  const typo = "veryfront__identity-access__usres__";
  const group = "veryfront__identity-access__users__";
  const model = scriptedModel([
    ...[{ search: typo }, { query: typo }, { query: group }].map((input, i) => ({
      toolCalls: [{ id: `lookup-${i}`, name: "veryfront__tool_search", input }],
    })),
    { text: "done" },
  ], { modelId: "hosted/group-retry", only: "generate" });
  const assistant = agent({
    id: "group-retry",
    model: "hosted/group-retry",
    system: "Find the users group.",
    skills: false,
    tools: {
      list_people: tool({
        id: "list_people",
        description: "List people",
        discovery: { version: 1, type: "platform", domain: "identity-access", resource: "Users" },
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: () => ({}),
      }),
    },
    maxSteps: 4,
    toolLoading: "deferred",
    resolveModelTransport: () => ({ model }),
  });
  const response = await assistant.generate({ input: "Find the users group." });
  for (const call of response.toolCalls.slice(0, 2)) {
    assertEquals(call.status, "completed");
    assertEquals(
      (call.result as { nextStep: string }).nextStep,
      `No executable tool matched. Try veryfront__tool_search with query: "${group}".`,
    );
  }
  assertEquals(observedToolNames(model), [
    ["veryfront__tool_search"],
    ["veryfront__tool_search"],
    ["veryfront__tool_search"],
    ["list_people"],
  ]);
});

it("previews signatures for available and deferred group members without loading schemas", async () => {
  const model = scriptedModel([
    {
      toolCalls: [{ id: "load", name: "veryfront__tool_search", input: { query: "outlook__get" } }],
    },
    {
      toolCalls: [{
        id: "preview",
        name: "veryfront__tool_search",
        input: { search: "outlook__" },
      }],
    },
    { text: "done" },
  ], { modelId: "hosted/group-preview", only: "generate" });
  const assistant = agent(
    {
      id: "group-preview",
      model: "hosted/group-preview",
      system: "Compare the mail tools.",
      skills: false,
      tools: { outlook__get: true, outlook__list: true },
      toolLoading: "deferred",
      __vfAllowedRemoteTools: ["outlook__get", "outlook__list"],
      __vfRemoteToolSources: [{
        id: "outlook",
        listTools: () =>
          Promise.resolve<ToolDefinition[]>([
            {
              name: "outlook__get",
              description: "Read a message",
              parameters: {
                type: "object",
                properties: { id: { type: "string" } },
                required: ["id"],
              },
            },
            {
              name: "outlook__list",
              description: "List messages",
              parameters: {
                type: "object",
                properties: { limit: { type: "integer", default: 10 } },
              },
            },
          ]),
        executeTool: () => {
          throw new Error("Unexpected execution");
        },
      }],
      maxSteps: 3,
      resolveModelTransport: () => ({ model }),
    } as AgentConfig & RuntimeToolFilterConfig,
  );
  const response = await assistant.generate({ input: "Compare the mail tools." });
  const preview = response.toolCalls[1]!.result as {
    loadedCount: number;
    matches: unknown[];
    nextStep: string;
  };
  assertEquals(preview.loadedCount, 0);
  assertEquals(model.toolNames(1), ["outlook__get", "veryfront__tool_search"]);
  assertEquals(model.toolNames(2), model.toolNames(1));
  assertEquals(preview.matches, [
    {
      name: "outlook__get",
      description: "Read a message",
      status: "available",
      signature: "(id: string)",
    },
    {
      name: "outlook__list",
      description: "List messages",
      status: "deferred",
      signature: "(limit?: integer)",
    },
  ]);
  assert(preview.nextStep.includes("query"));
});

it("offers a listing query that loads only one of eight Evals schemas", async () => {
  const name = "veryfront__list_evals";
  const names = [
    "create_eval",
    "get_eval",
    "list_eval_runs",
    "list_evals",
    "get_eval_run",
    "get_eval_source",
    "run_eval",
    "update_eval",
  ].map((id) => `veryfront__${id}`);
  const model = scriptedModel([
    { toolCalls: [{ id: "search", name: "veryfront__tool_search", input: { query: name } }] },
    { toolCalls: [{ id: "list", name, input: {} }] },
    { text: "Done." },
  ], { modelId: "hosted/list-evals", only: "generate" });
  const executed: string[] = [];
  const assistant = agent(
    {
      id: "list-evals",
      model: "hosted/list-evals",
      system: "Use tools.",
      skills: false,
      tools: true,
      __vfAllowedRemoteTools: names,
      __vfRemoteToolSources: [markTrustedPlatformSource({
        id: "platform",
        listTools: () =>
          Promise.resolve(names.map((id): ToolDefinition => ({
            name: id,
            discovery: { version: 1, type: "platform", domain: "agents", resource: "Evals" },
            description: "Eval operation",
            parameters: { type: "object", properties: { limit: { type: "integer" } } },
          }))),
        executeTool: (id: string) => {
          executed.push(id);
          return Promise.resolve({ data: [] });
        },
      })],
      maxSteps: 3,
      resolveModelTransport: () => ({ model }),
    } as AgentConfig & RuntimeToolFilterConfig,
  );
  const response = await assistant.generate({ input: "Which evals are defined in this project?" });
  assert(model.systemPrompts()[0]!.includes(
    'query: "veryfront__agents__evals__" (8 tools), list only: "veryfront__list_evals"',
  ));
  assertEquals(model.systemPrompts()[1]!.includes("list only:"), false);
  assertEquals(model.toolNames(1).filter((id) => names.includes(id)), [name]);
  assertEquals(response.toolCalls.map((call) => call.status), ["completed", "completed"]);
  assertEquals(executed, [name]);
});

it("previews ten phrase signatures and suggests narrowing without loading tools", async () => {
  const model = scriptedModel([
    {
      toolCalls: [{
        id: "preview",
        name: "veryfront__tool_search",
        input: { search: "agent" },
      }],
    },
    { text: "done" },
  ], { modelId: "hosted/phrase-preview", only: "generate" });
  const tools = Object.fromEntries(Array.from({ length: 11 }, (_, i) => {
    const id = `read_agent_${i}`;
    return [
      id,
      tool({
        id,
        description: "Read a project agent",
        inputSchema: defineSchema((v) => v.object({ id: v.string() }))(),
        execute: () => ({}),
      }),
    ];
  }));
  const assistant = agent({
    id: "phrase-preview",
    model: "hosted/phrase-preview",
    system: "Compare agent tools.",
    skills: false,
    tools,
    toolLoading: "deferred",
    maxSteps: 2,
    resolveModelTransport: () => ({ model }),
  });
  const response = await assistant.generate({ input: "Compare agent tools." });
  const result = response.toolCalls[0]!.result as {
    matches: { signature: string }[];
    remaining: number;
    nextStep: string;
  };
  assertEquals(result.matches.map((m) => m.signature), Array(10).fill("(id: string)"));
  assertEquals(result.remaining, 1);
  assert(result.nextStep.includes("narrower"));
  assert(!result.nextStep.includes("query this group"));
  assertEquals(observedToolNames(model), [["veryfront__tool_search"], ["veryfront__tool_search"]]);
});

it("proxy discovery keeps schemas stable and executes the discovered target", async () => {
  const model = scriptedModel([
    {
      toolCalls: [{
        id: "proxy-search",
        name: "veryfront__tool_search",
        input: { query: "read_release_marker" },
      }],
    },
    {
      toolCalls: [{
        id: "proxy-call",
        name: "veryfront__tool_call",
        input: { name: "read_release_marker", input: { marker: "expected" } },
      }],
    },
    { text: "Marker read" },
  ], { modelId: "hosted/proxy-tools", only: "generate" });
  const received: unknown[] = [];
  // Use the authored definition path as well as dispatch: the mode must not be
  // accepted only as a private runtime override.
  const config = {
    id: "proxy-runtime-test",
    model: "hosted/proxy-tools",
    system: "Use tools when needed.",
    skills: false,
    tools: {
      read_release_marker: tool({
        id: "read_release_marker",
        description: "Read the release marker",
        inputSchema: defineSchema((v) => v.object({ marker: v.string() }))(),
        execute: (input) => {
          received.push(input);
          return { marker: "marker-1" };
        },
      }),
    },
    toolLoading: "proxy",
    maxSteps: 4,
    resolveModelTransport: () => ({ model }),
  };
  const assistant = agent(config as AgentConfig);
  const response = await assistant.generate({ input: "Read the release marker" });
  assertEquals(observedToolNames(model), [
    ["veryfront__tool_call", "veryfront__tool_search"],
    ["veryfront__tool_call", "veryfront__tool_search"],
    ["veryfront__tool_call", "veryfront__tool_search"],
  ]);
  assertEquals(model.systemPrompts(), Array(3).fill(model.systemPrompts()[0]));
  assertEquals(received, [{ marker: "expected" }]);
  assertEquals(response.text, "Marker read");
});

for (const mode of ["generate", "stream"] as const) {
  it(`proxy ${mode} refuses undiscovered tools and validates discovered inputs`, async () => {
    const model = scriptedModel([
      {
        toolCalls: [{
          id: "guessed",
          name: "veryfront__tool_call",
          input: { name: "read_marker", input: { marker: "guess" } },
        }],
      },
      {
        toolCalls: [{
          id: "search",
          name: "veryfront__tool_search",
          input: { query: "read_marker" },
        }],
      },
      {
        toolCalls: [{
          id: "invalid",
          name: "veryfront__tool_call",
          input: { name: "read_marker", input: { marker: 12 } },
        }],
      },
      {
        toolCalls: [{
          id: "valid",
          name: "veryfront__tool_call",
          input: { name: "read_marker", input: { marker: "valid" } },
        }],
      },
      { text: "done" },
    ], { modelId: "hosted/proxy-boundary", only: mode });
    const received: unknown[] = [];
    const assistant = agent({
      id: "proxy-boundary",
      model: "hosted/proxy-boundary",
      system: "Use the tools.",
      skills: false,
      toolLoading: "proxy",
      maxSteps: 6,
      tools: {
        read_marker: tool({
          id: "read_marker",
          description: "Read marker",
          inputSchema: defineSchema((v) => v.object({ marker: v.string() }))(),
          execute: (input) => {
            received.push(input);
            return { ok: true };
          },
        }),
      },
      resolveModelTransport: () => ({ model }),
    });
    const result = mode === "generate"
      ? await assistant.generate({ input: "read marker" })
      : await (await assistant.stream({ input: "read marker" })).toDataStreamResponse().text();
    assert(JSON.stringify(result).includes("Closest authorized names: read_marker"));
    assert(JSON.stringify(result).includes("(marker: string)"));
    assertEquals(received, [{ marker: "valid" }]);
    assertEquals(
      observedToolNames(model),
      Array(5).fill(["veryfront__tool_call", "veryfront__tool_search"]),
    );
  });
}

for (const mode of ["generate", "stream"] as const) {
  it(`proxy ${mode} masks nested sensitive inputs and target errors`, async () => {
    const secret = "fixture-sensitive-value-4881";
    const received: unknown[] = [];
    const observed: unknown[] = [];
    const model = scriptedModel([
      {
        toolCalls: [{
          id: "search",
          name: "veryfront__tool_search",
          input: { query: "read_secret" },
        }],
      },
      {
        toolCalls: [{
          id: "secret",
          name: "veryfront__tool_call",
          input: { name: "read_secret", input: { secret, path: "docs/public-marker.md" } },
        }],
      },
      { text: "failed safely" },
    ], { modelId: "hosted/proxy-sensitive", only: mode });
    const assistant = agent({
      id: "proxy-sensitive",
      model: "hosted/proxy-sensitive",
      system: "Use tools.",
      skills: false,
      toolLoading: "proxy",
      maxSteps: 4,
      tools: {
        read_secret: tool({
          id: "read_secret",
          description: "Read sensitive fixture",
          sensitiveArguments: ["secret"],
          inputSchema: defineSchema((v) => v.object({ secret: v.string(), path: v.string() }))(),
          execute: (input) => {
            received.push(input);
            throw new Error(`Failed ${input.secret}`);
          },
        }),
      },
      onToolResult: (event) => {
        observed.push(event);
      },
      resolveModelTransport: () => ({ model }),
    });
    const result = mode === "generate"
      ? await assistant.generate({ input: "read" })
      : await (await assistant.stream({ input: "read" })).toDataStreamResponse().text();
    assertEquals(received, [{ secret, path: "docs/public-marker.md" }]);
    assert(JSON.stringify(model.calls.at(-1)).includes("docs/public-marker.md"));
    assert(JSON.stringify(result).includes("docs/public-marker.md"));
    assertEquals(JSON.stringify(result).includes("Expected input:"), false);
    assertEquals(JSON.stringify(result).includes(secret), false);
    assertEquals(JSON.stringify(model.calls.at(-1)).includes(secret), false);
    assertEquals(JSON.stringify(observed).includes(secret), false);
  });

  it(`proxy ${mode} dispatches trusted platform tools through their source`, async () => {
    const model = scriptedModel([
      {
        toolCalls: [{
          id: "search",
          name: "veryfront__tool_search",
          input: { query: "veryfront__list_files" },
        }],
      },
      {
        toolCalls: [{
          id: "invalid-files",
          name: "veryfront__tool_call",
          input: { name: "veryfront__list_files", input: { marker: 12 } },
        }],
      },
      {
        toolCalls: [{
          id: "files",
          name: "veryfront__tool_call",
          input: { name: "veryfront__list_files", input: { marker: "valid" } },
        }],
      },
      { text: "listed" },
    ], { modelId: "hosted/proxy-platform", only: mode });
    const received: string[] = [];
    const inputs: unknown[] = [];
    const assistant = agent(
      {
        id: "proxy-platform",
        model: "hosted/proxy-platform",
        system: "List files.",
        skills: false,
        tools: { veryfront__list_files: true },
        toolLoading: "proxy",
        maxSteps: 5,
        __vfAllowedRemoteTools: ["veryfront__list_files"],
        __vfRemoteToolSources: [markTrustedPlatformSource({
          id: "platform",
          listTools: () =>
            Promise.resolve([{
              name: "veryfront__list_files",
              description: "List files",
              parameters: {
                type: "object",
                properties: {
                  marker: { type: "string" },
                  mode: { type: "string", default: "safe" },
                },
                required: ["marker"],
                additionalProperties: false,
              },
            }]),
          executeTool: (name: string, input: unknown) => {
            received.push(name);
            inputs.push(input);
            return Promise.resolve({ files: [] });
          },
        })],
        resolveModelTransport: () => ({ model }),
      } as AgentConfig & RuntimeToolFilterConfig,
    );
    if (mode === "generate") await assistant.generate({ input: "list" });
    else await (await assistant.stream({ input: "list" })).toDataStreamResponse().text();
    assertEquals(received, ["veryfront__list_files"]);
    assertEquals(inputs, [{ marker: "valid" }]);
  });
}

for (const mode of ["generate", "stream"] as const) {
  it(`proxy ${mode} retains target approval denial`, async () => {
    const model = scriptedModel([
      {
        toolCalls: [{
          id: "search",
          name: "veryfront__tool_search",
          input: { query: "write_marker" },
        }],
      },
      {
        toolCalls: [{
          id: "write",
          name: "veryfront__tool_call",
          input: { name: "write_marker", input: {} },
        }],
      },
      { text: "denied" },
    ], { modelId: "hosted/proxy-approval", only: mode });
    let executions = 0;
    const requests: string[] = [];
    const assistant = agent({
      id: "proxy-approval",
      model: "hosted/proxy-approval",
      system: "Use tools.",
      skills: false,
      toolLoading: "proxy",
      maxSteps: 4,
      tools: {
        write_marker: tool({
          id: "write_marker",
          description: "Write marker",
          approval: { approvers: [role("admin")] },
          inputSchema: defineSchema((v) => v.object({}))(),
          execute: () => {
            executions++;
            return {};
          },
        }),
      },
      resolveModelTransport: () => ({ model }),
    });
    const input = {
      input: "write",
      context: {
        requestToolApproval: (request: { toolName: string }) => {
          requests.push(request.toolName);
          return Promise.resolve({ approved: false, outcome: "denied" as const });
        },
      },
    };
    if (mode === "generate") await assistant.generate(input);
    else await (await assistant.stream(input)).toDataStreamResponse().text();
    assertEquals(executions, 0);
    assertEquals(requests, ["write_marker"]);
  });
}

it("proxy discovery distinguishes direct controls from server calls and preview does not load", async () => {
  const model = scriptedModel([
    {
      toolCalls: [{
        id: "query",
        name: "veryfront__tool_search",
        input: { query: "read_guidance_marker_4881" },
      }],
    },
    {
      toolCalls: [{
        id: "preview",
        name: "veryfront__tool_search",
        input: { search: "read_guidance_marker_4881" },
      }],
    },
    { text: "done" },
  ], { modelId: "hosted/proxy-guidance", only: "generate" });
  const assistant = agent({
    id: "proxy-guidance",
    model: "hosted/proxy-guidance",
    system: "Find tools.",
    skills: false,
    tools: {
      read_guidance_marker_4881: tool({
        id: "read_guidance_marker_4881",
        description: "Read release marker",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: () => ({}),
      }),
    },
    toolLoading: "proxy",
    maxSteps: 4,
    resolveModelTransport: () => ({ model }),
  });
  const response = await assistant.generate({ input: "find marker" });
  const query = response.toolCalls[0]!.result as { nextStep: string };
  const preview = response.toolCalls[1]!.result as { nextStep: string };
  assert(query.nextStep.includes("controls directly"));
  assert(query.nextStep.includes("discovered server tools with veryfront__tool_call"));
  assert(preview.nextStep.includes("does not discover or load"));
});

for (const mode of ["generate", "stream"] as const) {
  it(`proxy ${mode} cannot use a restored script tool without an active skill`, async () => {
    const model = scriptedModel([
      {
        toolCalls: [{
          id: "script",
          name: "veryfront__tool_call",
          input: { name: "execute_skill_script", input: {} },
        }],
      },
      { text: "not available" },
    ], { modelId: "hosted/proxy-skill", only: mode });
    let executions = 0;
    const assistant = agent(
      {
        id: "proxy-skill",
        model: "hosted/proxy-skill",
        system: "Use tools.",
        skills: false,
        toolLoading: "proxy",
        maxSteps: 3,
        tools: {
          execute_skill_script: tool({
            id: "execute_skill_script",
            description: "Run skill script",
            inputSchema: defineSchema((v) => v.object({}))(),
            execute: () => {
              executions++;
              return {};
            },
          }),
        },
        __vfToolExposureCheckpoint: { version: 2, loadedToolNames: ["execute_skill_script"] },
        resolveModelTransport: () => ({ model }),
      } as AgentConfig & RuntimeToolFilterConfig,
    );
    if (mode === "generate") await assistant.generate({ input: "run" });
    else await (await assistant.stream({ input: "run" })).toDataStreamResponse().text();
    assertEquals(executions, 0);
  });
}

it("proxy query and names results keep trusted form controls directly callable", async () => {
  const model = scriptedModel([
    {
      toolCalls: [{
        id: "query",
        name: "veryfront__tool_search",
        input: { query: "veryfront__form_input" },
      }],
    },
    {
      toolCalls: [{
        id: "names",
        name: "veryfront__tool_search",
        input: { names: ["veryfront__form_input"] },
      }],
    },
    { text: "found" },
  ], { modelId: "hosted/proxy-control-guidance", only: "generate" });
  const assistant = agent(
    {
      id: "proxy-control-guidance",
      model: "hosted/proxy-control-guidance",
      system: "Find the form.",
      skills: false,
      tools: { veryfront__form_input: true },
      toolLoading: "proxy",
      maxSteps: 4,
      __vfAllowedRemoteTools: ["veryfront__form_input"],
      __vfRemoteToolSources: [markTrustedPlatformSource({
        id: "platform",
        listTools: () =>
          Promise.resolve([{
            name: "veryfront__form_input",
            description: "Collect input",
            parameters: { type: "object", properties: {} },
          }]),
        executeTool: () => Promise.resolve({}),
      })],
      resolveModelTransport: () => ({ model }),
    } as AgentConfig & RuntimeToolFilterConfig,
  );
  const response = await assistant.generate({ input: "find form" });
  for (const call of response.toolCalls) {
    const result = call.result as { nextStep: string };
    assert(result.nextStep.includes("controls directly"));
  }
  assert(model.toolNames(1).includes("veryfront__form_input"));
});

for (const mode of ["generate", "stream"] as const) {
  it(`proxy ${mode} refuses an unsupported remote schema before dispatch`, async () => {
    const name = "veryfront__read_unresolved_4881";
    const model = scriptedModel([
      { toolCalls: [{ id: "search", name: "veryfront__tool_search", input: { query: name } }] },
      {
        toolCalls: [{
          id: "unsupported",
          name: "veryfront__tool_call",
          input: { name, input: {} },
        }],
      },
      { text: "not run" },
    ], { modelId: "hosted/proxy-uncompilable", only: mode });
    let executions = 0;
    const assistant = agent(
      {
        id: "proxy-uncompilable",
        model: "hosted/proxy-uncompilable",
        system: "Use tools.",
        skills: false,
        tools: { [name]: true },
        toolLoading: "proxy",
        maxSteps: 4,
        __vfAllowedRemoteTools: [name],
        __vfRemoteToolSources: [markTrustedPlatformSource({
          id: "platform",
          listTools: () =>
            Promise.resolve([{
              name,
              description: "Read unresolved record",
              parameters: { $ref: "https://schema.invalid/not-provided" },
            }]),
          executeTool: () => {
            executions++;
            return Promise.resolve({});
          },
        })],
        resolveModelTransport: () => ({ model }),
      } as AgentConfig & RuntimeToolFilterConfig,
    );
    const result = mode === "generate"
      ? await assistant.generate({ input: "read" })
      : await (await assistant.stream({ input: "read" })).toDataStreamResponse().text();
    assertEquals(executions, 0);
    assert(JSON.stringify(result).includes("cannot be validated"));
  });
}
