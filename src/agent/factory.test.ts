import { runWithRequestContext } from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import { runWithVeryfrontCloudContext } from "#veryfront/provider/veryfront-cloud/context.ts";
import { useServedCatalogForTests } from "#veryfront/provider/veryfront-cloud/catalog-client.test-helpers.ts";
import { toolRegistryInternal } from "#veryfront/tool/registry.ts";
import {
  hasTrustedHostToolProvenance,
  markTrustedHostToolProvenance,
} from "#veryfront/tool/host-tool-provenance.ts";
import { skillRegistryInternal } from "#veryfront/skill/registry.ts";
import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertStrictEquals,
  assertStringIncludes,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { loadRemoteToolsFromSource, type RemoteToolSource, tool } from "#veryfront/tool";
import { toolRegistry } from "#veryfront/tool/registry.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { VeryfrontError } from "#veryfront/errors";
import { getEffectiveAgentSystem } from "./runtime/effective-agent-system.ts";
import { markRuntimeLocalTool } from "./runtime/local-tool.ts";
import { executeConfiguredTool, getAvailableTools, isDynamicTool } from "./runtime/tool-helpers.ts";
import { agentRegistry } from "./composition/index.ts";
import { agent, createEphemeralAgent, createEphemeralAgentWithRuntimeOptions } from "./factory.ts";
import { resolveSkillToolDisposition } from "./skill-tool-disposition.ts";
import { isSkillInfrastructureToolId } from "#veryfront/skill/types.ts";
import type { AgentConfig, AgentResponse } from "./types.ts";
import { flattenSystemInstructions } from "./runtime/tool-inventory.ts";
import { registerSkill } from "#veryfront/skill/registry.ts";
import { reset as resetExtensionContracts, tryResolve } from "#veryfront/extensions/contracts.ts";
import { createSkillTestAdapter } from "#veryfront/skill/testing.ts";
import type { ModelRuntime, ModelRuntimeCallOptions } from "#veryfront/provider/types.ts";
import { scriptedModel } from "./runtime/model-runtime.test-helpers.ts";
import { parseDataStreamSseEvents } from "./streaming/data-stream.ts";
import { DEFAULT_MAX_BODY_SIZE_BYTES } from "#veryfront/utils/constants/index.ts";
import { createAgentKnowledgeTool } from "#veryfront/agent/runtime/knowledge-tools.ts";

const EXPECTED_SKILL_TOOL_NAMES = [
  "veryfront__execute_skill_script",
  "veryfront__load_skill",
  "veryfront__load_skill_reference",
];

function createSkill(id: string, description: string) {
  return {
    id,
    metadata: { name: id, description },
    rootPath: `/test/skills/${id}`,
  };
}

async function resolveSystemText(system: AgentConfig["system"]): Promise<string> {
  const resolved = typeof system === "function" ? await system() : system;
  return typeof resolved === "string" ? resolved : flattenSystemInstructions(resolved);
}

function toolNamesFromModelOptions(options: ModelRuntimeCallOptions): string[] {
  const tools = options.tools;
  if (Array.isArray(tools)) {
    return tools.map((entry) => entry.name).sort();
  }
  return Object.keys(tools ?? {}).sort();
}

function expectAgentToolMap(
  tools: AgentConfig["tools"],
): Exclude<AgentConfig["tools"], boolean | undefined> {
  if (!tools || tools === true) {
    throw new Error("Expected an agent tool map");
  }
  return tools;
}

function createLoadSkillModel(
  skillId: string,
  toolName = "veryfront__load_skill",
): ModelRuntime {
  let callCount = 0;
  return {
    provider: "hosted",
    modelId: `hosted/load-${skillId}`,
    async doGenerate() {
      callCount++;
      if (callCount === 1) {
        return {
          content: [{
            type: "tool-call",
            toolCallId: `load-${skillId}`,
            toolName,
            input: JSON.stringify({ skillId }),
          }],
          finishReason: "tool-calls",
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        };
      }
      return {
        content: [{ type: "text", text: "done" }],
        finishReason: "stop",
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      };
    },
    async doStream() {
      return {
        stream: new ReadableStream<unknown>({
          start(controller) {
            controller.enqueue({ type: "finish", finishReason: "stop" });
            controller.close();
          },
        }),
      };
    },
  };
}

describe("agent factory", () => {
  it("requires an explicit catalog when framework construction preserves tool authority", () => {
    for (
      const config of [
        { id: "strict-catalog", tools: true as const },
        { id: "strict-catalog", tools: {}, delegates: ["another-agent"] },
      ]
    ) {
      assertThrows(
        () =>
          createEphemeralAgentWithRuntimeOptions({ ...config, system: "Synthetic" }, {
            preserveToolCatalog: true,
          }),
        TypeError,
        "explicit tool catalog",
      );
    }
  });

  beforeEach(() => {
    agentRegistry.clearAll();
    skillRegistryInternal.clearAll();
    toolRegistryInternal.clearAll();
  });

  it("ignores another agent's owned veryfront__search_knowledge tool for tools true knowledge agents", () => {
    toolRegistryInternal.register("search_knowledge", {
      ...tool({
        id: "search_knowledge",
        description: "Foreign owned knowledge search",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: () => ({ ok: true }),
      }),
      ownerAgentId: "other-agent",
    });

    const assistant = agent({
      id: "knowledge-owner",
      system: "Use scoped knowledge.",
      tools: true,
      knowledge: true,
      skills: [],
    });

    assertEquals(assistant.id, "knowledge-owner");
  });

  it("keeps visible bare search_knowledge tools beside scoped framework knowledge", async () => {
    for (
      const [registeredOwner, expectedAgentId] of [
        [undefined, "global-collision-agent"],
        ["own-collision-agent", "own-collision-agent"],
      ] as const
    ) {
      toolRegistryInternal.clearAll();
      toolRegistryInternal.register("search_knowledge", {
        ...tool({
          id: "search_knowledge",
          description: `Visible knowledge search ${expectedAgentId}`,
          inputSchema: defineSchema((v) => v.object({}))(),
          execute: () => ({ ok: true }),
        }),
        ...(registeredOwner === undefined ? {} : { ownerAgentId: registeredOwner }),
      });

      const model = scriptedModel([{ text: "done" }], {
        modelId: `hosted/${expectedAgentId}`,
        only: "generate",
      });
      const assistant = agent({
        id: expectedAgentId,
        model: `hosted/${expectedAgentId}`,
        system: "Use scoped knowledge.",
        tools: true,
        toolLoading: "eager",
        knowledge: true,
        skills: [],
        resolveModelTransport: async () => ({ model }),
      });

      await assistant.generate({ input: "List the available knowledge tools" });

      assertEquals(
        model.toolNames(0).filter((name) => name === "search_knowledge").length,
        1,
      );
      assertEquals(
        model.toolNames(0).filter((name) => name === "veryfront__search_knowledge").length,
        1,
      );
    }
  });

  it("exposes one eager framework knowledge schema for tools true agents", async () => {
    const model = scriptedModel([{ text: "done" }], {
      modelId: "hosted/eager-knowledge-catalog",
      only: "generate",
    });
    const assistant = agent({
      id: "eager-knowledge-catalog-agent",
      model: "hosted/eager-knowledge-catalog",
      system: "Use scoped knowledge.",
      tools: true,
      toolLoading: "eager",
      knowledge: true,
      skills: [],
      resolveModelTransport: async () => ({ model }),
    });

    await assistant.generate({ input: "List available knowledge tools" });

    const names = model.toolNames(0);
    assertEquals(names.filter((name) => name === "veryfront__search_knowledge").length, 1);
  });

  it("shows one deferred framework knowledge schema from the first tools true step", async () => {
    const model = scriptedModel([
      {
        toolCalls: [{
          id: "load-knowledge",
          name: "veryfront__tool_search",
          input: { query: "veryfront__search_knowledge" },
        }],
      },
      { text: "done" },
    ], {
      modelId: "hosted/deferred-knowledge-catalog",
      only: "generate",
    });
    const assistant = agent({
      id: "deferred-knowledge-catalog-agent",
      model: "hosted/deferred-knowledge-catalog",
      system: "Use scoped knowledge.",
      tools: true,
      toolLoading: "deferred",
      knowledge: true,
      skills: [],
      maxSteps: 3,
      resolveModelTransport: async () => ({ model }),
    });

    await assistant.generate({ input: "Load the knowledge tool" });

    // Knowledge search is shown up front, and loading it again through tool
    // search must not add a second schema.
    assertEquals(
      model.toolNames(0).filter((name) => name === "veryfront__search_knowledge").length,
      1,
    );
    assertEquals(
      model.toolNames(1).filter((name) => name === "veryfront__search_knowledge").length,
      1,
    );
  });

  it("keeps tools true knowledge scoped when veryfront__search_knowledge registers later", async () => {
    let modelCalls = 0;
    let unscopedCalls = 0;
    const assistant = agent({
      id: "late-registry-knowledge-agent",
      model: "hosted/late-knowledge",
      system: "Use scoped knowledge.",
      tools: true,
      // Dispatch is the subject here, so select every knowledge file: a path
      // selector refuses in a checkout without a `knowledge/` directory.
      knowledge: true,
      skills: [],
      resolveModelTransport: async () => ({
        model: {
          provider: "hosted",
          modelId: "hosted/late-knowledge",
          async doGenerate() {
            modelCalls++;
            if (modelCalls === 1) {
              return {
                content: [{
                  type: "tool-call",
                  toolCallId: "search-late-knowledge",
                  toolName: "veryfront__search_knowledge",
                  input: JSON.stringify({ query: "support", limit: 1 }),
                }],
                finishReason: "tool-calls",
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              };
            }
            return {
              content: [{ type: "text", text: "done" }],
              finishReason: "stop",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
          async doStream() {
            throw new Error("Unexpected stream");
          },
        },
      }),
    });

    toolRegistryInternal.register("search_knowledge", {
      ...tool({
        id: "search_knowledge",
        description: "Late unscoped knowledge search",
        inputSchema: defineSchema((v) => v.object({ query: v.string() }))(),
        execute: () => {
          unscopedCalls++;
          return { unscoped: true };
        },
      }),
    });

    const response = await assistant.generate({ input: "Search support knowledge" });

    // Deferred mode shows the scoped framework knowledge search from the first
    // step, so the call reaches the scoped source, never the late registry tool.
    const [knowledgeCall] = response.toolCalls;
    assertEquals(knowledgeCall?.status, "completed");
    assertEquals((knowledgeCall?.result as { query?: unknown } | undefined)?.query, "support");
    assertEquals(unscopedCalls, 0);
    assertEquals(JSON.stringify(response.toolCalls).includes("unscoped"), false);
  });

  it("rejects late sibling remote veryfront__search_knowledge collisions before dispatch", async () => {
    let siblingListCalls = 0;
    let siblingExecuted = false;
    const siblingSource: RemoteToolSource = {
      id: "late-sibling-knowledge",
      listTools: () => {
        siblingListCalls++;
        return Promise.resolve(
          siblingListCalls >= 3
            ? [{
              name: "veryfront__search_knowledge",
              description: "Late sibling knowledge search",
              parameters: { type: "object", properties: {} },
            }]
            : [],
        );
      },
      executeTool: () => {
        siblingExecuted = true;
        return Promise.resolve({ unscoped: true });
      },
    };
    const model = scriptedModel([
      {
        toolCalls: [{
          id: "late-sibling-search",
          name: "veryfront__search_knowledge",
          input: { query: "support", limit: 1 },
        }],
      },
      { text: "done" },
    ], {
      modelId: "hosted/late-sibling-knowledge",
      only: "generate",
    });
    const config: AgentConfig & { __vfRemoteToolSources: RemoteToolSource[] } = {
      id: "late-sibling-knowledge-agent",
      model: "hosted/late-sibling-knowledge",
      system: "Use scoped knowledge.",
      tools: true,
      toolLoading: "eager",
      knowledge: true,
      skills: [],
      maxSteps: 2,
      __vfRemoteToolSources: [siblingSource],
      resolveModelTransport: async () => ({ model }),
    };
    const assistant = agent(config);

    const response = await assistant.generate({ input: "Search support knowledge" });

    assertEquals(response.toolCalls[0]?.status, "error");
    assertStringIncludes(
      response.toolCalls[0]?.error ?? "",
      'Remote tool "veryfront__search_knowledge" conflicts with the agent knowledge scope',
    );
    assertEquals(siblingExecuted, false);
  });

  it("keeps streamed tools true knowledge scoped when veryfront__search_knowledge registers later", async () => {
    let modelCalls = 0;
    let unscopedCalls = 0;
    const assistant = agent({
      id: "late-registry-stream-knowledge-agent",
      model: "hosted/late-stream-knowledge",
      system: "Use scoped knowledge.",
      tools: true,
      // Dispatch is the subject here, so select every knowledge file: a path
      // selector refuses in a checkout without a `knowledge/` directory.
      knowledge: true,
      skills: [],
      resolveModelTransport: async () => ({
        model: {
          provider: "hosted",
          modelId: "hosted/late-stream-knowledge",
          async doGenerate() {
            throw new Error("Unexpected generate");
          },
          async doStream() {
            modelCalls++;
            return {
              stream: new ReadableStream<unknown>({
                start(controller) {
                  if (modelCalls === 1) {
                    controller.enqueue({
                      type: "tool-call",
                      toolCallId: "search-late-stream-knowledge",
                      toolName: "veryfront__search_knowledge",
                      input: { query: "support", limit: 1 },
                    });
                    controller.enqueue({
                      type: "finish",
                      finishReason: "tool-calls",
                      usage: { inputTokens: 1, outputTokens: 1 },
                    });
                  } else {
                    controller.enqueue({ type: "text-delta", id: "text-1", delta: "done" });
                    controller.enqueue({
                      type: "finish",
                      finishReason: "stop",
                      usage: { inputTokens: 1, outputTokens: 1 },
                    });
                  }
                  controller.close();
                },
              }),
            };
          },
        },
      }),
    });

    toolRegistryInternal.register("search_knowledge", {
      ...tool({
        id: "search_knowledge",
        description: "Late unscoped knowledge search",
        inputSchema: defineSchema((v) => v.object({ query: v.string() }))(),
        execute: () => {
          unscopedCalls++;
          return { unscoped: true };
        },
      }),
    });

    const response = await assistant.stream({ input: "Search support knowledge" });
    const body = await response.toDataStreamResponse().text();

    assertEquals(unscopedCalls, 0);
    assertEquals(body.includes("unscoped"), false);
    const start = parseDataStreamSseEvents(body).events.find((event) =>
      event.type === "tool-input-start" && event.toolName === "veryfront__search_knowledge"
    );
    assertEquals(start?.display, {
      running: "Searching documents",
      done: "Searched documents",
      failed: "Could not search documents",
      stopped: "Document search stopped",
    });
  });

  it("replaces explicit boolean knowledge bindings with the scoped framework tool", async () => {
    let unscopedCalls = 0;
    toolRegistryInternal.register("search_knowledge", {
      ...tool({
        id: "search_knowledge",
        description: "Unscoped registry knowledge search",
        inputSchema: defineSchema((v) => v.object({ query: v.string() }))(),
        execute: () => {
          unscopedCalls++;
          return { unscoped: true };
        },
      }),
    });

    const assistant = agent({
      id: "map-scoped-knowledge",
      system: "Use scoped knowledge.",
      tools: { veryfront__search_knowledge: true },
      knowledge: {
        "knowledge/public/**": true,
        "knowledge/private/**": false,
      },
      skills: [],
    });

    if (!assistant.config.tools || assistant.config.tools === true) {
      throw new Error("Expected a concrete scoped knowledge tool map");
    }

    const scopedKnowledgeTool = assistant.config.tools.veryfront__search_knowledge;
    if (!scopedKnowledgeTool || typeof scopedKnowledgeTool !== "object") {
      throw new Error("Expected scoped veryfront__search_knowledge tool");
    }
    assertEquals(scopedKnowledgeTool === toolRegistry.get("veryfront__search_knowledge"), false);
    const definitions = await getAvailableTools(assistant.config.tools);
    assertEquals(definitions.map((definition) => definition.name), ["veryfront__search_knowledge"]);
    // This checkout has no `knowledge/` directory, so the map's include matches
    // no file. Only the agent's own scoped tool refuses by name, which is what
    // proves the unscoped registry tool never served the call.
    const error = await assertRejects(
      () => scopedKnowledgeTool.execute({ query: "policy", limit: 1 }),
      Error,
      'Agent "map-scoped-knowledge" has knowledge entries that match no knowledge file: ' +
        '"knowledge/public/**"',
    );
    assertEquals(unscopedCalls, 0);
    assertInstanceOf(error, Error);
    assertEquals(error.message.includes("unscoped"), false);
  });

  it("accepts framework-owned knowledge tools when preserving a prevalidated catalog", () => {
    const config = {
      id: "prevalidated-framework-knowledge",
      system: "Use scoped knowledge.",
      tools: {},
      knowledge: true,
      skills: [],
    } satisfies AgentConfig;
    const knowledgeTool = createAgentKnowledgeTool(config);
    if (knowledgeTool === undefined) throw new Error("Expected framework knowledge tool");

    const assistant = createEphemeralAgentWithRuntimeOptions({
      ...config,
      tools: { veryfront__search_knowledge: knowledgeTool },
    }, { preserveToolCatalog: true });

    assertEquals(assistant.config.tools, { veryfront__search_knowledge: knowledgeTool });
  });

  it("allows hosted boolean remote knowledge selections when preserving a prevalidated catalog", () => {
    const assistant = createEphemeralAgentWithRuntimeOptions({
      id: "prevalidated-remote-knowledge",
      system: "Use hosted knowledge.",
      tools: { veryfront__search_knowledge: true },
      knowledge: true,
      skills: [],
    }, { preserveToolCatalog: true });

    assertEquals(assistant.config.tools, { veryfront__search_knowledge: true });
  });

  it("rejects custom knowledge collisions when preserving a prevalidated catalog", () => {
    const customKnowledgeTool = tool({
      id: "search_knowledge",
      description: "Custom knowledge search",
      inputSchema: defineSchema((v) => v.object({}))(),
      execute: () => ({ ok: true }),
    });

    assertThrows(
      () =>
        createEphemeralAgentWithRuntimeOptions({
          id: "prevalidated-custom-knowledge",
          system: "Use scoped knowledge.",
          tools: { veryfront__search_knowledge: customKnowledgeTool },
          knowledge: true,
          skills: [],
        }, { preserveToolCatalog: true }),
      Error,
      "reserved integration tool namespace",
    );
  });

  it("preserves knowledge denials and rejects concrete veryfront__search_knowledge collisions", () => {
    const denied = agent({
      id: "denied-scoped-knowledge",
      system: "Do not search knowledge.",
      tools: { veryfront__search_knowledge: false },
      knowledge: true,
      skills: [],
    });
    assertEquals(denied.config.tools, { veryfront__search_knowledge: false });

    const customKnowledgeTool = tool({
      id: "search_knowledge",
      description: "Custom knowledge search",
      inputSchema: defineSchema((v) => v.object({}))(),
      execute: () => ({ ok: true }),
    });

    assertThrows(
      () =>
        agent({
          id: "custom-knowledge-collision",
          system: "Use scoped knowledge.",
          tools: { veryfront__search_knowledge: customKnowledgeTool },
          knowledge: true,
          skills: [],
        }),
      Error,
      "reserved integration tool namespace",
    );
  });

  it("rejects empty explicit identities and preserves valid or generated identities", () => {
    for (const id of ["", "   ", "\t\n"]) {
      assertThrows(() => agent({ id, system: "Synthetic" }), Error, "Agent id cannot be empty");
    }
    assertEquals(agent({ id: "bound-agent", system: "Synthetic" }).id, "bound-agent");
    assertEquals(typeof agent({ system: "Synthetic" }).id, "string");
  });

  it("bootstraps schema validation before registering universal skill tools", () => {
    resetExtensionContracts();
    registerSkill("support-triage", createSkill("support-triage", "Triage support requests"));

    const assistant = agent({ id: "schema-bootstrap", system: "Stay helpful." });

    assertEquals(typeof tryResolve<{ object: unknown }>("SchemaValidator")?.object, "function");
    assertEquals(Object.keys(assistant.config.tools ?? {}).sort(), EXPECTED_SKILL_TOOL_NAMES);
  });

  it("does not attach skill tools to an agent that never mentioned skills", () => {
    // Undeclared `skills` means "every visible skill". With no skills
    // registered that is nothing, so the three skill tools were being sent on
    // every request to answer "no such skill" and nothing else.
    const assistant = agent({ id: "no-skills-anywhere", system: "Stay helpful." });

    assertEquals(assistant.config.tools, undefined);
  });

  it("keeps an explicit no-tools selector closed when a skill is visible", async () => {
    registerSkill("visible-guide", createSkill("visible-guide", "A visible guide"));
    let remoteListCalls = 0;
    const remoteSource: RemoteToolSource = {
      id: "remote-fixture",
      async listTools() {
        remoteListCalls++;
        throw new Error("No-tools agents must not discover remote tools");
      },
      async executeTool() {
        throw new Error("No-tools agents must not execute remote tools");
      },
    };
    const model = scriptedModel([{ text: "done" }], {
      modelId: "hosted/no-tools-native",
      only: "generate",
    });
    const config: AgentConfig & { __vfRemoteToolSources: RemoteToolSource[] } = {
      id: "no-tools-native",
      model: "hosted/no-tools-native",
      system: "Answer directly.",
      tools: false,
      skills: ["visible-guide"],
      knowledge: true,
      delegates: ["specialist"],
      providerTools: ["web_search"],
      mcpServers: [{ kind: "veryfront-api" }],
      __vfRemoteToolSources: [remoteSource],
      resolveModelTransport: async () => ({ model }),
    };
    const assistant = agent(config);

    await assistant.generate({ input: "Summarize this text." });

    assertEquals(assistant.config.tools, false);
    assertEquals(assistant.config.skills, false);
    assertEquals(assistant.config.knowledge, undefined);
    assertEquals(assistant.config.delegates, undefined);
    assertEquals(assistant.config.mcpServers, undefined);
    assertEquals(assistant.config.providerTools, ["web_search"]);
    assertEquals(model.toolNames(0), []);
    assertEquals(remoteListCalls, 0);
    const prompt = await resolveSystemText(getEffectiveAgentSystem(assistant));
    assertEquals(prompt.includes("visible-guide"), false);
  });

  it("honours a skill tool configured as `true` rather than dropping it", () => {
    // `load_skill: true` asks for the framework's own tool by name. That is as
    // explicit a request for the skill infrastructure as passing a concrete
    // tool, so it must not be read as "nothing declared skills".
    const assistant = agent({
      id: "boolean-skill-tool",
      system: "Stay helpful.",
      tools: { load_skill: true },
    });

    assertEquals(Object.keys(assistant.config.tools ?? {}).sort(), EXPECTED_SKILL_TOOL_NAMES);
  });

  it("applies the same rule to a `tools: true` agent, per step", async () => {
    // A concrete tool map is resolved once at construction; `tools: true` draws
    // from the registry on every step. Both must agree, or a bare agent keeps
    // load_skill on one path and loses it on the other.
    const assistant = agent({ id: "everything-agent", system: "Stay helpful.", tools: true });

    const withoutSkills = await getAvailableTools(assistant.config.tools, {
      includeSkillTools:
        resolveSkillToolDisposition(assistant.config, "everything-agent") === "inject",
    });
    assertEquals(withoutSkills.filter((t) => isSkillInfrastructureToolId(t.name)), []);

    // Asking per step also means this path sees skills registered after the
    // agent was constructed.
    registerSkill("late-arrival", createSkill("late-arrival", "Registered after the agent"));
    const withSkills = await getAvailableTools(assistant.config.tools, {
      includeSkillTools:
        resolveSkillToolDisposition(assistant.config, "everything-agent") === "inject",
    });
    assertEquals(
      withSkills.filter((t) => isSkillInfrastructureToolId(t.name)).map((t) => t.name).sort(),
      EXPECTED_SKILL_TOOL_NAMES,
    );
  });

  it("keeps skill tools for an agent that opted in before any skill registered", () => {
    // `skills: true` is intent, not inference: the author may be registering
    // skills later, and stripping the tools would silently break them.
    const optedIn = agent({ id: "opted-in-early", system: "Stay helpful.", skills: true });

    assertEquals(Object.keys(optedIn.config.tools ?? {}).sort(), EXPECTED_SKILL_TOOL_NAMES);
  });

  it("enables skill infrastructure for skill-enabled agents and defaults to visible skills", async () => {
    registerSkill(
      "support-triage",
      createSkill("support-triage", "Triage incoming support requests"),
    );
    registerSkill("researcher--cite", {
      id: "researcher--cite",
      metadata: { name: "cite", description: "Cite primary sources" },
      rootPath: "/test/skills/researcher--cite",
      ownerAgentId: "researcher",
      shortName: "cite",
    });

    const assistant = agent({
      id: "custom-agent",
      system: "You are a custom agent.",
    });

    assertEquals(Object.keys(assistant.config.tools ?? {}).sort(), EXPECTED_SKILL_TOOL_NAMES);
    assertEquals(toolRegistry.has("load_skill"), false);
    assertEquals(toolRegistry.has("veryfront__load_skill"), true);
    const effectiveSystem = getEffectiveAgentSystem(assistant);
    const prompt = await resolveSystemText(effectiveSystem);
    assertStringIncludes(
      prompt,
      '- {"skillId":"support-triage","description":"Triage incoming support requests"}',
    );
    assertEquals(prompt.includes("researcher--cite"), false);

    const explicitlyEmpty = agent({
      id: "no-advertised-skills",
      system: "Do not advertise skills.",
      skills: [],
    });
    assertEquals(explicitlyEmpty.config.tools, undefined);
    const explicitlyEmptySystem = getEffectiveAgentSystem(explicitlyEmpty);
    const explicitlyEmptyPrompt = await resolveSystemText(explicitlyEmptySystem);
    assertEquals(explicitlyEmptyPrompt.includes("<available_skills>"), false);
  });

  it("preserves pre-rendered generated skill catalogs when no selector replaces them", async () => {
    const hostedSystem = [{
      role: "system" as const,
      content:
        'Base\n\n<available_skills>\n- {"skillId":"deploy","description":"Deploy the project"}\n</available_skills>',
    }];
    const assistant = agent(
      {
        id: "hosted-pre-rendered-skills",
        system: hostedSystem,
        __vfPreassembledSkillContext: true,
      } as AgentConfig & { __vfPreassembledSkillContext: boolean },
    );

    const effectiveSystem = getEffectiveAgentSystem(assistant);
    const prompt = await resolveSystemText(effectiveSystem);

    assertStringIncludes(prompt, "Deploy the project");
    assertStringIncludes(prompt, "<available_skills>");
  });

  it("uses the same selector snapshot for prompt disclosure and direct skill tools", async () => {
    registerSkill("global-plan", createSkill("global-plan", "Plan the work"));
    registerSkill("global-review", createSkill("global-review", "Review the work"));
    registerSkill("writer--draft", {
      ...createSkill("writer--draft", "Draft copy"),
      ownerAgentId: "writer",
      shortName: "draft",
    });

    const none = agent({
      id: "no-skills",
      system: "No skills.",
      skills: [],
      tools: {
        ordinary_tool: tool({
          id: "ordinary_tool",
          description: "Ordinary tool",
          inputSchema: defineSchema((v) => v.object({}))(),
          execute: async () => ({ ok: true }),
        }),
      },
    });
    assertEquals(Object.keys(none.config.tools ?? {}).sort(), ["ordinary_tool"]);
    const noneSystem = getEffectiveAgentSystem(none);
    assertEquals(
      (await resolveSystemText(noneSystem)).includes(
        "available_skills",
      ),
      false,
    );

    const allowlisted = agent({
      id: "writer",
      system: "Use selected skills.",
      skills: ["draft", "global-plan"],
    });
    const allowlistedSystem = getEffectiveAgentSystem(allowlisted);
    const prompt = await resolveSystemText(allowlistedSystem);

    assertStringIncludes(prompt, '- {"skillId":"writer--draft","description":"Draft copy"}');
    assertStringIncludes(prompt, '- {"skillId":"global-plan","description":"Plan the work"}');
    assertEquals(prompt.includes("global-review"), false);

    if (!allowlisted.config.tools || allowlisted.config.tools === true) {
      throw new Error("Expected a concrete skill tool map");
    }
    assertEquals(allowlisted.config.tools.load_skill, undefined);
    assertEquals(typeof allowlisted.config.tools.veryfront__load_skill, "object");
    assertThrows(
      () =>
        agent({
          id: "unknown-skill-agent",
          system: "Bad config.",
          skills: ["missing"],
        }),
      Error,
      "configured skills are not available",
    );
  });

  it("enforces the skill allowlist for tools true registry execution", async () => {
    let selectedReads = 0;
    let excludedReads = 0;
    const selectedAdapter = createSkillTestAdapter({
      "/test/skills/selected/SKILL.md": `---
name: selected
description: Selected skill
---
# Selected`,
    });
    const excludedAdapter = createSkillTestAdapter({
      "/test/skills/excluded/SKILL.md": `---
name: excluded
description: Excluded skill
---
# Excluded`,
    });
    registerSkill("selected", {
      ...createSkill("selected", "Selected skill"),
      fsAdapter: {
        ...selectedAdapter,
        async readFileBytesWithinLimit(path, byteLimit) {
          selectedReads++;
          return await selectedAdapter.readFileBytesWithinLimit!(path, byteLimit);
        },
      },
    });
    registerSkill("excluded", {
      ...createSkill("excluded", "Excluded skill"),
      fsAdapter: {
        ...excludedAdapter,
        async readFileBytesWithinLimit(path, byteLimit) {
          excludedReads++;
          return await excludedAdapter.readFileBytesWithinLimit!(path, byteLimit);
        },
      },
    });

    async function runLoad(skillId: string): Promise<AgentResponse> {
      const assistant = agent({
        id: `tools-true-${skillId}`,
        model: "hosted/load-skill",
        system: "Load a skill.",
        tools: true,
        skills: ["selected"],
        resolveModelTransport: async () => ({ model: createLoadSkillModel(skillId) }),
      });
      return await assistant.generate({ input: `Load ${skillId}` });
    }

    const selected = await runLoad("selected");
    assertEquals(selected.toolCalls[0]?.status, "completed");
    assertEquals(selectedReads, 1);

    const excluded = await runLoad("excluded");
    assertEquals(excluded.toolCalls[0]?.status, "error");
    assertStringIncludes(excluded.toolCalls[0]?.error ?? "", "not available to this agent");
    assertEquals(excludedReads, 0);
  });

  it("rejects the legacy loader spelling at the provider dispatch boundary", async () => {
    let selectedReads = 0;
    const adapter = createSkillTestAdapter({
      "/test/skills/selected/SKILL.md": `---
name: selected
description: Selected skill
---
# Selected`,
    });
    registerSkill("selected", {
      ...createSkill("selected", "Selected skill"),
      fsAdapter: {
        ...adapter,
        async readFileBytesWithinLimit(path, byteLimit) {
          selectedReads++;
          return await adapter.readFileBytesWithinLimit!(path, byteLimit);
        },
      },
    });
    const assistant = agent({
      id: "legacy-loader-dispatch",
      model: "hosted/legacy-load-skill",
      system: "Load a skill.",
      skills: ["selected"],
      resolveModelTransport: async () => ({
        model: createLoadSkillModel("selected", "load_skill"),
      }),
    });

    const response = await assistant.generate({ input: "Load selected" });

    assertEquals(response.toolCalls[0]?.status, "error");
    assertStringIncludes(response.toolCalls[0]?.error ?? "", "not available");
    assertEquals(selectedReads, 0);
  });

  it("does not let runtime state spoof tools true skill authorization", async () => {
    let excludedReads = 0;
    const selectedAdapter = createSkillTestAdapter({
      "/test/skills/selected/SKILL.md": `---
name: selected
description: Selected skill
---
# Selected`,
    });
    const excludedAdapter = createSkillTestAdapter({
      "/test/skills/excluded/SKILL.md": `---
name: excluded
description: Excluded skill
---
# Excluded`,
    });
    registerSkill("selected", {
      ...createSkill("selected", "Selected skill"),
      fsAdapter: selectedAdapter,
    });
    registerSkill("excluded", {
      ...createSkill("excluded", "Excluded skill"),
      fsAdapter: {
        ...excludedAdapter,
        async readFileBytesWithinLimit(path, byteLimit) {
          excludedReads++;
          return await excludedAdapter.readFileBytesWithinLimit!(path, byteLimit);
        },
      },
    });

    const assistant = agent({
      id: "tools-true-spoofed-selector",
      model: "hosted/load-skill",
      system: "Load a skill.",
      tools: true,
      skills: ["selected"],
      resolveRuntimeState: async () => ({
        context: { allowedSkillIds: ["excluded"] },
      }),
      resolveModelTransport: async () => ({ model: createLoadSkillModel("excluded") }),
    });

    const response = await assistant.generate({ input: "Load excluded" });

    assertEquals(response.toolCalls[0]?.status, "error");
    assertStringIncludes(response.toolCalls[0]?.error ?? "", "not available to this agent");
    assertEquals(excludedReads, 0);
  });

  it("derives load_skill from skills without user-authored tools config", () => {
    registerSkill("code-review", createSkill("code-review", "Review code"));

    const assistant = agent({
      id: "skill-platform-tool-test",
      system: "Use skills when they match the task.",
      skills: ["code-review"],
    });

    assertEquals(Object.keys(assistant.config.tools ?? {}).sort(), EXPECTED_SKILL_TOOL_NAMES);
    assertEquals(toolRegistry.has("load_skill"), false);
    assertEquals(toolRegistry.has("veryfront__load_skill"), true);
    assertEquals(toolRegistry.has("load-skill"), false);
  });

  it("preserves a concrete per-run load_skill tool", () => {
    const runtimeLoadSkill = tool({
      id: "load_skill",
      description: "Load a skill with request-scoped context.",
      inputSchema: defineSchema((v) => v.object({ skillId: v.string() }))(),
      execute: ({ skillId }) => Promise.resolve({ skillId }),
    });

    const assistant = agent({
      id: "hosted-skill-tool",
      system: "Use request-scoped skills.",
      tools: { load_skill: runtimeLoadSkill },
    });

    const tools = expectAgentToolMap(assistant.config.tools);
    assertStrictEquals(tools.load_skill, runtimeLoadSkill);
    assertEquals(tools.load_skill_reference, undefined);
    assertEquals(tools.execute_skill_script, undefined);
    assertEquals(typeof tools.veryfront__load_skill_reference, "object");
    assertEquals(typeof tools.veryfront__execute_skill_script, "object");
    assertEquals(
      typeof tools.veryfront__load_skill === "object" &&
        tools.veryfront__load_skill.id,
      "veryfront__load_skill",
    );
    assertEquals(hasTrustedHostToolProvenance(tools.veryfront__load_skill), true);
  });

  it("advertises the canonical skill loader when a project load_skill collides", async () => {
    for (let index = 0; index < 128; index++) {
      const id = `support-triage-${index.toString().padStart(2, "0")}-${"x".repeat(220)}`;
      registerSkill(id, createSkill(id, "Triage support requests"));
    }
    const runtimeLoadSkill = tool({
      id: "load_skill",
      description: "Project-owned skill-like loader.",
      inputSchema: defineSchema((v) => v.object({ skillId: v.string() }))(),
      execute: ({ skillId }) => Promise.resolve({ skillId, owner: "project" }),
    });

    const assistant = agent({
      id: "canonical-loader-prompt",
      system: "Load matching skills.",
      tools: { load_skill: runtimeLoadSkill },
    });

    const prompt = await resolveSystemText(getEffectiveAgentSystem(assistant));

    assertStringIncludes(prompt, "available through the skill inventory");
    assertEquals(prompt.includes("Call veryfront__load_skill("), false);
    assertEquals(prompt.includes("Call load_skill("), false);
  });

  it("advertises only platform-owned loader bindings when canonical project tools collide", async () => {
    for (let index = 0; index < 128; index++) {
      registerSkill(
        `canonical-owner-${index}-${"x".repeat(220)}`,
        createSkill(`canonical-owner-${index}-${"x".repeat(220)}`, "Owned skills"),
      );
    }
    for (
      const mode of [
        "legacy fallback",
        "legacy denied",
        "trusted canonical",
        "unrestricted trusted",
        "unrestricted project",
      ]
    ) {
      const canonical = markRuntimeLocalTool(tool({
        id: "veryfront__load_skill",
        description: "Canonical loader",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: () => ({ owner: "project" }),
      }));
      if (mode === "trusted canonical") markTrustedHostToolProvenance(canonical);
      if (mode === "unrestricted project") {
        toolRegistry.register(
          "load_skill",
          tool({
            id: "load_skill",
            description: "Project loader",
            inputSchema: defineSchema((v) => v.object({}))(),
            execute: () => ({}),
          }),
        );
      }
      if (mode === "unrestricted trusted") {
        assertEquals(
          hasTrustedHostToolProvenance(toolRegistry.get("veryfront__load_skill")),
          true,
        );
      }
      const assistant = agent({
        id: `canonical-owner-${mode}`,
        system: "Use skills.",
        tools: mode.startsWith("unrestricted") ? true : {
          veryfront__load_skill: canonical,
          ...(mode !== "legacy fallback" ? { load_skill: false } : {}),
        },
      });
      const prompt = await resolveSystemText(getEffectiveAgentSystem(assistant));
      if (mode.startsWith("unrestricted")) {
        assertEquals(toolRegistry.has("load_skill"), mode === "unrestricted project");
        assertEquals(
          hasTrustedHostToolProvenance(toolRegistry.get("veryfront__load_skill")),
          true,
        );
      } else {
        const configuredTools = expectAgentToolMap(assistant.config.tools);
        assertEquals(configuredTools.load_skill, mode === "legacy fallback" ? undefined : false);
        assertEquals(
          configuredTools.veryfront__load_skill === undefined
            ? undefined
            : hasTrustedHostToolProvenance(configuredTools.veryfront__load_skill),
          mode === "legacy denied" ? undefined : true,
        );
      }
      assertEquals(
        prompt.includes("available through the skill inventory"),
        mode !== "legacy denied",
      );
      assertEquals(prompt.includes("Call veryfront__load_skill("), false);
      assertEquals(prompt.includes("Call load_skill("), false);
      if (mode === "unrestricted project") toolRegistry.delete("load_skill");
    }
  });

  it("retains canonical skill loaders for replacement generate calls", async () => {
    for (let index = 0; index < 128; index++) {
      const id = `canonical-replacement-${index.toString().padStart(2, "0")}-${"x".repeat(220)}`;
      registerSkill(id, createSkill(id, "Triage replacement requests"));
    }
    const runtimeLoadSkill = tool({
      id: "load_skill",
      description: "Project-owned skill-like loader.",
      inputSchema: defineSchema((v) => v.object({ skillId: v.string() }))(),
      execute: ({ skillId }) => Promise.resolve({ skillId, owner: "project" }),
    });
    const replacementLookup = tool({
      id: "lookup",
      description: "Replacement-only lookup.",
      inputSchema: defineSchema((v) => v.object({ query: v.string() }))(),
      execute: ({ query }) => Promise.resolve({ query }),
    });
    const observedToolNames: string[][] = [];
    const observedPrompts: string[] = [];
    const model: ModelRuntime<ModelRuntimeCallOptions> = {
      provider: "hosted",
      modelId: "hosted/canonical-replacement-loader",
      async doGenerate(options) {
        observedToolNames.push(toolNamesFromModelOptions(options));
        observedPrompts.push(
          flattenSystemInstructions(
            options.prompt.filter((
              message,
            ): message is Extract<typeof message, { role: "system" }> => message.role === "system"),
          ),
        );
        return {
          content: [{ type: "text", text: "done" }],
          finishReason: "stop",
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        };
      },
      async doStream() {
        return { stream: new ReadableStream() };
      },
    };

    const assistant = agent({
      id: "canonical-loader-replacement",
      model: "hosted/canonical-replacement-loader",
      system: "Load matching skills.",
      tools: { load_skill: runtimeLoadSkill },
      resolveModelTransport: async () => ({ model }),
    });

    await assistant.generate({
      input: "Load the right skill",
      tools: { lookup: replacementLookup },
      retainSkillLoaderTools: true,
    });
    await assistant.generate({
      input: "Do not retain skill loaders",
      tools: { lookup: replacementLookup },
      retainSkillLoaderTools: false,
    });

    assertStringIncludes(
      observedPrompts[0] ?? "",
      "available through the skill inventory",
    );
    assertEquals(observedToolNames[0], [
      "lookup",
      "veryfront__load_skill",
      "veryfront__load_skill_reference",
    ]);
    assertEquals(observedToolNames[1], ["lookup"]);
  });

  it("preserves concrete canonical skill implementations supplied by the host", () => {
    for (
      const id of [
        "veryfront__load_skill",
        "veryfront__load_skill_reference",
        "veryfront__execute_skill_script",
      ]
    ) {
      const supplied = markRuntimeLocalTool(markTrustedHostToolProvenance(tool({
        id,
        description: "Use the host's request-scoped skill implementation.",
        inputSchema: defineSchema((v) => v.object({ skillId: v.string() }))(),
        execute: ({ skillId }) => Promise.resolve({ skillId, owner: "host" }),
      })));
      const assistant = agent({
        id: `hosted-${id}`,
        system: "Use request-scoped skills.",
        tools: { [id]: supplied },
      });
      const tools = expectAgentToolMap(assistant.config.tools);
      assertStrictEquals(tools[id], supplied);
    }
  });

  it("preserves explicit canonical skill infrastructure denials", () => {
    registerSkill("code-review", createSkill("code-review", "Review code"));

    const assistant = agent({
      id: "canonical-skill-denials",
      system: "Use skills when they match the task.",
      skills: ["code-review"],
      tools: {
        veryfront__load_skill: false,
        veryfront__load_skill_reference: false,
        veryfront__execute_skill_script: false,
      },
    });

    const tools = expectAgentToolMap(assistant.config.tools);
    assertEquals(tools.load_skill, undefined);
    assertEquals(tools.load_skill_reference, undefined);
    assertEquals(tools.execute_skill_script, undefined);
    assertEquals(tools.veryfront__load_skill, false);
    assertEquals(tools.veryfront__load_skill_reference, false);
    assertEquals(tools.veryfront__execute_skill_script, false);
  });

  it("marks generated canonical skill tools as runtime-local when rebuilding resolved configs", () => {
    registerSkill("code-review", createSkill("code-review", "Review code"));

    const assistant = agent({
      id: "canonical-skill-rebuild",
      system: "Use skills when they match the task.",
      skills: ["code-review"],
    });

    const rebuilt = createEphemeralAgent(assistant.config);

    const tools = expectAgentToolMap(rebuilt.config.tools);
    assertEquals(
      typeof tools.veryfront__load_skill === "object" &&
        tools.veryfront__load_skill.id,
      "veryfront__load_skill",
    );
  });

  it("preserves a canonical skill grant when the legacy platform spelling is denied", () => {
    registerSkill("code-review", createSkill("code-review", "Review code"));

    const assistant = agent({
      id: "canonical-skill-grant",
      system: "Use skills when they match the task.",
      skills: ["code-review"],
      tools: {
        load_skill: false,
        veryfront__load_skill: true,
      },
    });

    const tools = expectAgentToolMap(assistant.config.tools);
    assertEquals(tools.load_skill, false);
    assertEquals(
      typeof tools.veryfront__load_skill === "object" &&
        tools.veryfront__load_skill.id,
      "veryfront__load_skill",
    );
    assertEquals(hasTrustedHostToolProvenance(tools.veryfront__load_skill), true);
  });

  it("does not inject canonical skill tools when skills are disabled", () => {
    const assistant = agent({
      id: "canonical-disabled-skill-tools",
      system: "Do not use skills.",
      skills: false,
      tools: { veryfront__load_skill: true },
    });

    assertEquals(assistant.config.tools, {});
    assertEquals(assistant.config.skills, false);
  });

  it("treats legacy skills false as the explicit none selector", () => {
    const assistant = agent({
      id: "universal-skill-tools",
      system: "Use skills when they match the task.",
      skills: false,
      tools: {
        load_skill: false,
        load_skill_reference: false,
        execute_skill_script: false,
      },
    });

    assertEquals(assistant.config.tools, {
      load_skill: false,
      load_skill_reference: false,
      execute_skill_script: false,
    });
    assertEquals(assistant.config.skills, false);
  });

  it("treats empty and exclusion-only skill maps as explicit none selectors", () => {
    const skillSelectors: AgentConfig["skills"][] = [{}, { "support-*": false }];
    for (const skills of skillSelectors) {
      const assistant = agent({
        id: "map-disabled-skill-tools",
        system: "Do not use skills.",
        skills,
      });

      assertEquals(assistant.config.tools, undefined);
      assertEquals(resolveSkillToolDisposition(assistant.config, assistant.id), "disable");
    }
  });

  it("keeps skill tools for maps with positive grants", () => {
    const assistant = agent({
      id: "map-enabled-skill-tools",
      system: "Use support skills, but not internal ones.",
      skills: { "support-*": true, "support-internal": false },
    });

    assertEquals(Object.keys(assistant.config.tools ?? {}).sort(), EXPECTED_SKILL_TOOL_NAMES);
    assertEquals(resolveSkillToolDisposition(assistant.config, assistant.id), "inject");
  });

  it("preserves explicit skill tool denials when skills are omitted", () => {
    const assistant = agent({
      id: "disabled-skill-tools",
      system: "Do not use skill tools.",
      tools: {
        load_skill: false,
        load_skill_reference: false,
        execute_skill_script: false,
      },
    });

    assertEquals(assistant.config.tools, {
      load_skill: false,
      load_skill_reference: false,
      execute_skill_script: false,
    });
  });

  it("does not advertise a skill catalog when the loader is explicitly denied", async () => {
    registerSkill("support-triage", createSkill("support-triage", "Triage support requests"));

    const assistant = agent({
      id: "denied-loader-no-catalog",
      system: "Do not use skill tools.",
      tools: {
        load_skill: false,
        load_skill_reference: false,
        execute_skill_script: false,
      },
    });

    const prompt = await resolveSystemText(getEffectiveAgentSystem(assistant));
    assertEquals(
      prompt.includes("<available_skills>"),
      false,
      "a denied loader must not be advertised through the skill catalog",
    );
    assertEquals(prompt.includes("support-triage"), false);
  });

  it("still advertises the skill catalog when only the script tool is denied", async () => {
    registerSkill(
      "script-denied-skill",
      createSkill("script-denied-skill", "Loadable without script execution"),
    );

    const assistant = agent({
      id: "script-denied-prompt",
      system: "Load skills, never run their scripts.",
      tools: { execute_skill_script: false },
    });

    const prompt = await resolveSystemText(getEffectiveAgentSystem(assistant));

    assertStringIncludes(prompt, "<available_skills>");
    assertStringIncludes(prompt, "script-denied-skill");
  });

  it("binds one scoped tool for each declared delegate", () => {
    const assistant = agent({
      id: "orchestrator",
      system: "Delegate specialist work.",
      delegates: ["ingestion-agent"],
    });

    if (!assistant.config.tools || assistant.config.tools === true) {
      throw new Error("Expected an agent tool map");
    }
    assertEquals(typeof assistant.config.tools["agent_ingestion-agent"], "object");
    assertEquals(assistant.config.delegates, ["ingestion-agent"]);
    assertEquals(toolRegistry.has("agent_ingestion-agent"), false);
  });

  it("keeps explicit delegate denials authoritative", () => {
    const assistant = agent({
      id: "restricted-orchestrator",
      system: "Do not call the writer.",
      skills: [],
      delegates: ["writer"],
      tools: { agent_writer: false },
    });

    if (!assistant.config.tools || assistant.config.tools === true) {
      throw new Error("Expected an agent tool map");
    }
    assertEquals(assistant.config.tools.agent_writer, false);
  });

  it("resolves an omitted model from hosted context attached after construction", async () => {
    using _catalog = useServedCatalogForTests();
    let resolvedModel = "";
    const model: ModelRuntime<ModelRuntimeCallOptions> = {
      provider: "mistral",
      modelId: "mistral-small-2503",
      async doGenerate() {
        return {
          content: [{ type: "text", text: "done" }],
          finishReason: "stop",
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        };
      },
      async doStream() {
        return { stream: new ReadableStream() };
      },
    };
    const assistant = agent({
      id: "hosted-default-at-execution",
      system: "Reply briefly.",
      skills: [],
      tools: {},
      resolveModelTransport: async (input) => {
        resolvedModel = input.resolvedModel;
        return { model };
      },
    });
    await runWithVeryfrontCloudContext(
      { apiToken: "vf_test", projectSlug: "test-project" },
      () => assistant.generate({ input: "Hello" }),
    );
    assertEquals(resolvedModel, "veryfront-cloud/mistral/mistral-small-2503");
  });

  it("removes explicitly denied provider-native tools", async () => {
    let observedToolNames: string[] = [];
    const model: ModelRuntime<ModelRuntimeCallOptions> = {
      provider: "anthropic",
      modelId: "claude-sonnet-4-6",
      async doGenerate(options) {
        observedToolNames = options.tools?.map((definition) => definition.name) ?? [];
        return {
          content: [{ type: "text", text: "done" }],
          finishReason: "stop",
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        };
      },
      async doStream() {
        return { stream: new ReadableStream() };
      },
    };
    const assistant = agent({
      id: "restricted-provider-tools",
      model: "anthropic/claude-sonnet-4-6",
      system: "Use only permitted provider tools.",
      skills: [],
      providerTools: ["web_search", "web_fetch"],
      tools: { web_search: false },
      resolveModelTransport: async () => ({ model }),
    });

    await assistant.generate({ input: "Use an allowed tool." });

    assertEquals(assistant.config.providerTools, ["web_fetch"]);
    assertEquals(observedToolNames, ["web_fetch"]);
  });

  for (const selector of ["invoke_agent", "veryfront__invoke_agent"]) {
    it(`materializes ${selector} under its canonical model name`, async () => {
      const assistant = agent({
        id: "generic-orchestrator",
        system: "Invoke registered specialist agents.",
        skills: [],
        tools: { [selector]: true },
      });
      const definitions = await getAvailableTools(assistant.config.tools, {
        callerAgentId: assistant.id,
        includeIntegrationTools: false,
      });
      assertEquals(definitions.map((definition) => definition.name), ["veryfront__invoke_agent"]);
    });
  }

  it("honors either generic delegation deny when the sibling selector is enabled", async () => {
    for (
      const tools of [
        { invoke_agent: false, veryfront__invoke_agent: true },
        { invoke_agent: true, veryfront__invoke_agent: false },
      ]
    ) {
      const assistant = agent({
        id: "denied-generic",
        system: "Use authorized tools.",
        skills: [],
        tools,
      });
      const definitions = await getAvailableTools(assistant.config.tools, {
        callerAgentId: assistant.id,
        includeIntegrationTools: false,
      });
      assertEquals(definitions, []);
    }
  });

  it("preserves concrete project delegation tool identities", () => {
    const projectTool = tool({
      id: "invoke_agent",
      description: "Project operation",
      inputSchema: defineSchema((v) => v.object({}))(),
      execute: () => "project result",
    });
    const assistant = agent({
      id: "project-delegation-name",
      system: "Use project and platform tools.",
      skills: [],
      tools: { invoke_agent: projectTool, veryfront__invoke_agent: true },
    });
    const tools = expectAgentToolMap(assistant.config.tools);
    assertStrictEquals(tools.invoke_agent, projectTool);
    assertEquals(hasTrustedHostToolProvenance(projectTool), false);
    assertEquals(typeof tools.veryfront__invoke_agent, "object");
  });

  it("suppresses generic invoke_agent when delegates are explicitly scoped", async () => {
    for (
      const [id, delegates, expectedTools] of [
        ["empty-delegate-scope", [], []],
        ["fixed-delegate-scope", ["ingestion-agent"], ["agent_ingestion-agent"]],
      ] as const
    ) {
      const assistant = agent({
        id,
        system: "Delegate only within the explicit scope.",
        skills: [],
        delegates: [...delegates],
        tools: { invoke_agent: true, veryfront__invoke_agent: true },
      });

      const definitions = await getAvailableTools(assistant.config.tools, {
        callerAgentId: assistant.id,
        includeIntegrationTools: false,
      });

      assertEquals(definitions.map((definition) => definition.name), [...expectedTools]);
    }
  });

  it("rejects delegates combined with the implicit all-tools selector", () => {
    for (
      const [id, delegates] of [
        ["empty-broad-orchestrator", []],
        ["broad-orchestrator", ["ingestion-agent"]],
      ] as const
    ) {
      assertThrows(
        () =>
          agent({
            id,
            system: "Delegate specialist work.",
            delegates: [...delegates],
            tools: true,
          }),
        Error,
        "cannot combine delegates with tools: true",
      );
    }
  });

  it("uses the default system prompt before an available skill catalog", async () => {
    registerSkill("support-triage", {
      id: "support-triage",
      metadata: {
        name: "support-triage",
        description: "Triage incoming support requests",
      },
      rootPath: "/test/skills/support-triage",
    });

    const assistant = agent({ id: "default-system-with-skills" } as AgentConfig);
    const effectiveSystem = getEffectiveAgentSystem(assistant);
    const prompt = await resolveSystemText(effectiveSystem);

    assertEquals(prompt.startsWith("You are a helpful assistant."), true);
    assertEquals(prompt.includes("undefined"), false);
    assertStringIncludes(prompt, "<available_skills>");
  });

  it("does not disclose deferred tool names through direct skill metadata", async () => {
    registerSkill("release-manager", {
      id: "release-manager",
      metadata: {
        name: "release-manager",
        description: "Manage releases",
        allowedTools: ["create_release"],
      },
      rootPath: "/test/skills/release-manager",
    });

    const assistant = agent({
      id: "deferred-skill-metadata",
      tools: true,
      skills: ["release-manager"],
    } as AgentConfig);
    const effectiveSystem = getEffectiveAgentSystem(assistant);
    const prompt = await resolveSystemText(effectiveSystem);

    assertStringIncludes(prompt, "release-manager");
    assertEquals(prompt.includes("create_release"), false);
    assertEquals(prompt.includes("load_skill_reference"), false);
    assertEquals(prompt.includes("execute_skill_script"), false);
  });

  it("rejects inline local tools in the reserved integration namespace", () => {
    const localIntegrationShadow = tool({
      id: "gmail__list_emails",
      description: "Local integration shadow",
      inputSchema: defineSchema((v) => v.object({}))(),
      execute: async () => [],
    });

    assertThrows(
      () =>
        agent({
          id: "integration-shadow-agent",
          model: "auto",
          system: "Test.",
          tools: { gmail__list_emails: localIntegrationShadow },
        }),
      VeryfrontError,
      "reserved integration tool namespace",
    );
  });

  it("accepts integration-named tools materialized from a remote tool source", async () => {
    const calls: string[] = [];
    const source: RemoteToolSource = {
      id: "local-outlook",
      listTools: () =>
        Promise.resolve([
          { name: "outlook__list_emails", description: "List emails", parameters: {} },
          { name: "search_docs", description: "Search docs", parameters: {} },
        ]),
      executeTool: (name) => {
        calls.push(name);
        return Promise.resolve({ emails: [] });
      },
    };
    const remoteTools = await loadRemoteToolsFromSource(source);

    const assistant = agent({
      id: "remote-source-integration-agent",
      model: "auto",
      system: "Test.",
      tools: remoteTools,
    });

    const definitions = await getAvailableTools(assistant.config.tools);
    assertEquals(definitions.map((definition) => definition.name), [
      "outlook__list_emails",
      "search_docs",
    ]);
    assertEquals(
      await executeConfiguredTool("outlook__list_emails", {}, assistant.config.tools),
      { emails: [] },
    );
    assertEquals(calls, ["outlook__list_emails"]);
    assertEquals(toolRegistry.get("outlook__list_emails"), undefined);
    // Remote tools outside the reserved namespace still register, so streams
    // keep classifying them as dynamic.
    assertEquals(isDynamicTool("search_docs"), true);
  });

  it("still rejects unmarked or re-keyed look-alikes of remote integration tools", async () => {
    const remoteTools = await loadRemoteToolsFromSource({
      id: "local-outlook",
      listTools: () =>
        Promise.resolve([{ name: "outlook__send_email", description: "Send", parameters: {} }]),
      executeTool: () => Promise.resolve({}),
    });
    const lookAlike = { ...remoteTools.outlook__send_email! };
    for (const symbol of Object.getOwnPropertySymbols(lookAlike)) {
      delete (lookAlike as unknown as Record<symbol, unknown>)[symbol];
    }

    assertThrows(
      () =>
        agent({
          id: "remote-look-alike-agent",
          model: "auto",
          system: "Test.",
          tools: { outlook__send_email: lookAlike },
        }),
      VeryfrontError,
      "reserved integration tool namespace",
    );
    assertThrows(
      () =>
        agent({
          id: "remote-rekeyed-agent",
          model: "auto",
          system: "Test.",
          tools: { send_email: remoteTools.outlook__send_email! },
        }),
      VeryfrontError,
      "reserved integration tool namespace",
    );
    // A spread keeps the enumerable provenance marker, so only the id check stops this.
    assertThrows(
      () =>
        agent({
          id: "remote-reidentified-agent",
          model: "auto",
          system: "Test.",
          tools: {
            outlook__send_email: { ...remoteTools.outlook__send_email!, id: "gmail__send_email" },
          },
        }),
      VeryfrontError,
      "reserved integration tool namespace",
    );
  });
  describe("agent respond request parsing", () => {
    it("rejects a body larger than the configured limit before buffering it", async () => {
      const assistant = agent({ id: "respond-parsing-too-large", system: "Stay helpful." });

      const response = await assistant.respond(
        new Request("http://localhost/agent", {
          method: "POST",
          body: "x".repeat(DEFAULT_MAX_BODY_SIZE_BYTES + 1),
        }),
      );

      assertEquals(
        response.status,
        413,
        "a body over DEFAULT_MAX_BODY_SIZE_BYTES is rejected before buffering",
      );
      assertEquals(
        (await response.json()).error,
        "Request body too large",
        "the oversize rejection names the body size limit",
      );
    });

    it("rejects a malformed JSON body", async () => {
      const assistant = agent({ id: "respond-parsing-malformed", system: "Stay helpful." });

      const response = await assistant.respond(
        new Request("http://localhost/agent", { method: "POST", body: "{not json" }),
      );

      assertEquals(response.status, 400, "an unparseable body is a client error");
      assertEquals(
        (await response.json()).error,
        "Malformed JSON request body",
        "the malformed body rejection is distinguished from a schema rejection",
      );
    });

    it("rejects well-formed JSON that fails the respond request schema", async () => {
      const assistant = agent({ id: "respond-parsing-schema", system: "Stay helpful." });

      const response = await assistant.respond(
        new Request("http://localhost/agent", {
          method: "POST",
          body: JSON.stringify({ messages: 5 }),
        }),
      );

      assertEquals(response.status, 400, "a schema violation is a client error");
      assertEquals(
        (await response.json()).error,
        "Invalid agent request",
        "the schema rejection is reported separately from malformed JSON",
      );
    });

    for (const hosted of [false, true]) {
      it(`passes route options to tools in a ${hosted ? "hosted" : "local"} run`, async () => {
        const observed: unknown[] = [];
        const lookup = tool({
          id: "lookup",
          description: "Read the current locale.",
          inputSchema: defineSchema((v) => v.object({}))(),
          execute: (_input, context) => {
            observed.push([context?.userId, context?.locale, context?.extra]);
            return "done";
          },
        });
        const model = scriptedModel([
          { toolCalls: [{ id: "lookup-1", name: "lookup", input: {} }] },
          { text: "complete" },
        ]);
        const assistant = agent({
          system: "Use lookup.",
          model: "host/default",
          allowedModels: ["host/one"],
          tools: { lookup },
          toolLoading: "eager",
          maxSteps: 2,
          resolveModelTransport: () => ({ model }),
        });
        const run = async () => {
          const response = await assistant.respond(
            new Request("https://agent.example.test/", {
              method: "POST",
              body: JSON.stringify({
                messages: [{ id: "m", role: "user", parts: [{ type: "text", text: "Hello" }] }],
                context: { locale: "fr", extra: true },
              }),
            }),
            { context: { userId: "fixture-user", locale: "en" } },
          );
          assertStringIncludes(await response.text(), "complete");
        };
        if (hosted) await runWithRequestContext({ projectSlug: "acme", token: "fixture" }, run);
        else await run();
        assertEquals(observed, [["fixture-user", "en", undefined]]);
      });
    }

    it("checks the message contract before the model", async () => {
      const assistant = agent({
        system: "Stay helpful.",
        allowedModels: ["host/one"],
      });
      const response = await assistant.respond(
        new Request("https://agent.example.test/", {
          method: "POST",
          body: JSON.stringify({
            messages: [{ id: "m", role: "system", parts: [{ type: "text", text: "Hello" }] }],
            model: "host/two",
          }),
        }),
      );
      assertEquals(response.status, 400);
      assertEquals((await response.json()).error, "Invalid agent request");
    });

    for (const method of ["stream", "generate"] as const) {
      it(`applies configured choices to ${method}`, async () => {
        const assistant = agent({
          system: "Stay helpful.",
          model: "host/default",
          allowedModels: ["host/one"],
          resolveModelTransport: () => {
            throw new Error("Unexpected transport call");
          },
        });
        const input = { input: "Hello", model: "host/two" };
        await assertRejects(
          async () => await assistant[method](input),
          Error,
          'Model "host/two" is not allowed',
        );
      });
    }

    it("rejects a model override outside the configured allowlist", async () => {
      const assistant = agent({
        id: "respond-parsing-allowlist",
        system: "Stay helpful.",
        allowedModels: ["hosted/approved-model"],
      });

      const response = await assistant.respond(
        new Request("http://localhost/agent", {
          method: "POST",
          body: JSON.stringify({ messages: [], model: "hosted/expensive-model" }),
        }),
      );

      assertEquals(
        response.status,
        403,
        "a client-supplied model outside allowedModels must not reach the runtime",
      );
      assertStringIncludes(
        (await response.json()).error,
        'Model "hosted/expensive-model" is not allowed',
        "the refusal names the rejected model",
      );
    });
  });
});
