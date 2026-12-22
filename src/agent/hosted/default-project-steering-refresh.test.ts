import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { normalizeSourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import type { RemoteToolSource, Tool } from "#veryfront/tool";
import { markTrustedHostToolProvenance } from "#veryfront/tool/host-tool-provenance.ts";
import { markTrustedPlatformSource } from "#veryfront/tool/platform-source-provenance.ts";
import type { DefaultHostedChatRuntimeSystemRefreshInput } from "./default-chat-runtime.ts";
import {
  createDefaultHostedProjectSteeringRefresh,
  fetchDefaultHostedProjectSteering,
} from "./default-project-steering-refresh.ts";
import type { RuntimeAgentMarkdownDefinition } from "../runtime/agent-definition.ts";
import type { RuntimeSkillDefinition } from "../runtime/skill-metadata.ts";
import type { AgentSystem } from "../types.ts";
import { flattenSystemInstructions } from "../runtime/tool-inventory.ts";
import { markRuntimeProviderSchemaHiddenTool } from "../runtime/local-tool.ts";
import { defineSchema } from "../../schemas/define.ts";

function systemText(system: AgentSystem): string {
  return typeof system === "string" ? system : flattenSystemInstructions(system);
}

function createAgent(): RuntimeAgentMarkdownDefinition {
  return {
    id: "agent-1",
    name: "Agent",
    description: "Agent description",
    instructions: "Base instructions",
    tools: true,
  };
}

function runtimeTool(id: string, description: string): Tool<unknown, unknown> {
  return {
    id,
    type: "function",
    description,
    inputSchema: defineSchema((v) => v.object({}))(),
    execute: async () => ({ ok: true }),
  };
}

function createSkill(id: string): RuntimeSkillDefinition {
  return {
    id,
    name: id,
    description: `${id} skill`,
    instructions: `${id} instructions`,
    allowedTools: [],
  };
}

function createRefreshInput(
  overrides: Partial<DefaultHostedChatRuntimeSystemRefreshInput> = {},
): DefaultHostedChatRuntimeSystemRefreshInput {
  return {
    taskContext: {
      authToken: "auth-token",
      projectId: "project-1",
      branchId: "branch-1",
      model: "openai/gpt-test",
      availableSkillIds: ["build"],
    },
    liveProjectSteering: {
      agent: createAgent(),
      environmentContext: "Editor context",
      initialProjectInstructions: "Initial instructions",
      initialSkills: [createSkill("initial")],
    },
    toolAssembly: {
      sourceIntegrationPolicy: normalizeSourceIntegrationPolicy(undefined),
      runtimeTools: {},
      remoteToolSources: [],
      localToolNames: ["form_input", "load_skill", "sleep"],
      remoteToolNames: [],
      providerToolNames: [],
      availableToolNames: [],
      toolLoadingMode: "deferred",
      compatibleRemoteToolNames: [],
      systemInstructions: "",
    },
    ...overrides,
  };
}

describe("agent/default-hosted-project-steering-refresh", () => {
  it("fetches project steering in parallel for an active project", async () => {
    const lookups: Array<{ projectId: string; authToken: string; branchId?: string | null }> = [];
    const traceOperations: string[] = [];

    const steering = await fetchDefaultHostedProjectSteering({
      projectId: "project-1",
      authToken: "auth-token",
      branchId: "branch-1",
      fetchProjectInstructions: (lookup) => {
        lookups.push(lookup);
        return Promise.resolve("Fresh instructions");
      },
      fetchSkills: (lookup) => {
        lookups.push(lookup);
        return Promise.resolve([createSkill("build")]);
      },
      trace: async (operationName, operation) => {
        traceOperations.push(operationName);
        return await operation();
      },
      traceOperationName: "test.fetchProjectSteering",
    });

    assertEquals(traceOperations, ["test.fetchProjectSteering"]);
    assertEquals(lookups, [
      { projectId: "project-1", authToken: "auth-token", branchId: "branch-1" },
      { projectId: "project-1", authToken: "auth-token", branchId: "branch-1" },
    ]);
    assertEquals(steering, {
      instructions: "Fresh instructions",
      skills: [createSkill("build")],
    });
  });

  it("returns empty steering without fetching when no project is active", async () => {
    let fetchCount = 0;

    const steering = await fetchDefaultHostedProjectSteering({
      projectId: null,
      authToken: "auth-token",
      fetchProjectInstructions: () => {
        fetchCount++;
        return Promise.resolve("Fresh instructions");
      },
      fetchSkills: () => {
        fetchCount++;
        return Promise.resolve([createSkill("build")]);
      },
    });

    assertEquals(fetchCount, 0);
    assertEquals(steering, { instructions: "", skills: [] });
  });

  it("refreshes instructions, filters visible skills, and records available tools", async () => {
    const lookups: Array<{ projectId: string; authToken: string; branchId?: string | null }> = [];
    const refresh = createDefaultHostedProjectSteeringRefresh({
      fetchProjectInstructions: (lookup) => {
        lookups.push(lookup);
        return Promise.resolve("Fresh instructions");
      },
      fetchSkills: (lookup) => {
        lookups.push(lookup);
        return Promise.resolve([createSkill("build"), createSkill("hidden")]);
      },
      buildInstructions: (input) => [
        {
          role: "system",
          content: "Shared prompt",
          providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
        },
        {
          role: "system",
          content: `${input.instructions}:${
            input.skills.map((skill) => skill.id).join(",")
          }:${input.environmentContext}`,
        },
      ],
    });
    const input = createRefreshInput();
    input.liveProjectSteering.agent.skills = ["build"];
    input.taskContext.availableSkillIds = ["build", "hidden"];

    const refreshedSystem = await refresh(input);
    assertEquals(Array.isArray(refreshedSystem), true);
    if (!Array.isArray(refreshedSystem)) {
      throw new Error("Expected structured refreshed system instructions");
    }
    assertEquals(refreshedSystem[0]?.providerOptions, {
      anthropic: { cacheControl: { type: "ephemeral" } },
    });
    const system = systemText(refreshedSystem);

    assertEquals(lookups, [
      { projectId: "project-1", authToken: "auth-token", branchId: "branch-1" },
      { projectId: "project-1", authToken: "auth-token", branchId: "branch-1" },
    ]);
    assertEquals(input.taskContext.availableToolNames, ["load_skill", "veryfront__tool_search"]);
    assertEquals(
      system.includes("Fresh instructions:build:Editor context"),
      true,
    );
    assertEquals(system.includes("Current run tool inventory:"), true);
  });

  it("keeps the selected canonical loader during live steering refresh", async () => {
    const runtimeTools = {
      load_skill: markTrustedHostToolProvenance(
        runtimeTool("load_skill", "Platform load skill"),
      ),
      veryfront__load_skill: markTrustedHostToolProvenance(
        runtimeTool("veryfront__load_skill", "Platform load skill"),
      ),
    };
    const legacyLoader = runtimeTools.load_skill;
    if (legacyLoader === undefined) throw new Error("Expected legacy loader alias");
    markRuntimeProviderSchemaHiddenTool(legacyLoader);
    let visibleToolNames: readonly string[] | undefined;
    let visibleSkillIds: readonly string[] | undefined;
    const refresh = createDefaultHostedProjectSteeringRefresh({
      fetchProjectInstructions: () => Promise.resolve("Fresh instructions"),
      fetchSkills: () => Promise.resolve([createSkill("build")]),
      buildInstructions: (input) => {
        visibleToolNames = input.availableToolNames;
        visibleSkillIds = input.skills.map((skill) => skill.id);
        return input.instructions;
      },
    });
    const input = createRefreshInput({
      toolAssembly: {
        sourceIntegrationPolicy: normalizeSourceIntegrationPolicy(undefined),
        runtimeTools,
        remoteToolSources: [],
        localToolNames: ["load_skill", "veryfront__load_skill"],
        remoteToolNames: [],
        providerToolNames: [],
        availableToolNames: ["load_skill", "veryfront__load_skill"],
        modelVisibleToolNames: ["veryfront__load_skill"],
        toolLoadingMode: "deferred",
        compatibleRemoteToolNames: [],
        systemInstructions: "",
      },
    });

    await refresh(input);

    assertEquals(input.taskContext.availableToolNames, ["veryfront__load_skill"]);
    assertEquals(visibleToolNames, ["veryfront__load_skill"]);
    assertEquals(visibleSkillIds, ["build"]);
  });

  it("keeps a project legacy load_skill collision deferred during live steering refresh", async () => {
    const runtimeTools = {
      load_skill: runtimeTool("load_skill", "Project custom loader"),
      sleep: runtimeTool("sleep", "Sleep"),
      veryfront__load_skill: markTrustedHostToolProvenance(
        runtimeTool("veryfront__load_skill", "Platform load skill"),
      ),
    };
    let visibleToolNames: readonly string[] | undefined;
    let visibleSkillIds: readonly string[] | undefined;
    const refresh = createDefaultHostedProjectSteeringRefresh({
      fetchProjectInstructions: () => Promise.resolve("Fresh instructions"),
      fetchSkills: () => Promise.resolve([createSkill("build")]),
      buildInstructions: (input) => {
        visibleToolNames = input.availableToolNames;
        visibleSkillIds = input.skills.map((skill) => skill.id);
        return input.instructions;
      },
    });
    const input = createRefreshInput({
      toolAssembly: {
        sourceIntegrationPolicy: normalizeSourceIntegrationPolicy(undefined),
        runtimeTools,
        remoteToolSources: [],
        localToolNames: ["load_skill", "sleep", "veryfront__load_skill"],
        remoteToolNames: [],
        providerToolNames: [],
        availableToolNames: ["load_skill", "sleep", "veryfront__load_skill"],
        modelVisibleToolNames: ["veryfront__load_skill", "veryfront__tool_search"],
        toolLoadingMode: "deferred",
        compatibleRemoteToolNames: [],
        systemInstructions: "",
      },
    });

    await refresh(input);

    assertEquals(input.taskContext.availableToolNames, [
      "veryfront__load_skill",
      "veryfront__tool_search",
    ]);
    assertEquals(visibleToolNames, ["veryfront__load_skill", "veryfront__tool_search"]);
    assertEquals(visibleSkillIds, ["build"]);
  });

  it("keeps source-denied integration tools out of refreshed inventory", async () => {
    const remoteToolSource: RemoteToolSource = {
      id: "api",
      listTools: () =>
        Promise.resolve([
          {
            name: "confluence__search_content",
            description: "Search Confluence",
            parameters: { type: "object", properties: {} },
          },
          {
            name: "gmail__list_emails",
            description: "List Gmail emails",
            parameters: { type: "object", properties: {} },
          },
        ]),
      executeTool: () => Promise.resolve({ ok: true }),
    };
    const refresh = createDefaultHostedProjectSteeringRefresh({
      fetchProjectInstructions: () => Promise.resolve("Fresh instructions"),
      fetchSkills: () => Promise.resolve([]),
      buildInstructions: (input) => input.instructions,
    });
    const input = createRefreshInput({
      toolAssembly: {
        sourceIntegrationPolicy: normalizeSourceIntegrationPolicy({
          allow: { confluence: {} },
        }),
        runtimeTools: {},
        remoteToolSources: [remoteToolSource],
        localToolNames: ["sleep"],
        remoteToolNames: ["confluence__search_content"],
        providerToolNames: [],
        availableToolNames: ["confluence__search_content", "sleep"],
        toolLoadingMode: "deferred",
        compatibleRemoteToolNames: ["confluence__search_content"],
        systemInstructions: "",
      },
    });

    const system = systemText(await refresh(input));

    assertEquals(input.taskContext.availableToolNames, ["veryfront__tool_search"]);
    assertEquals(system.includes("confluence__search_content"), false);
    assertEquals(system.includes("gmail__list_emails"), false);
    assertEquals(input.toolAssembly.compatibleRemoteToolNames, [
      "confluence__search_content",
    ]);
  });

  it("keeps deferred startup knowledge search only while the refreshed catalog lists it", async () => {
    // Deferred mode authorizes the whole catalog, so the provider schema cap
    // must not drop a listed startup tool that sorts after it (third case), but
    // tool search keeps priority for the slots (fourth case).
    const filler = (name: string) => ({
      name,
      description: name,
      parameters: { type: "object" as const, properties: {} },
    });
    for (
      const { stillListed, reservedToolSlots, extraToolNames, expected } of [
        {
          stillListed: true,
          reservedToolSlots: undefined,
          extraToolNames: [],
          expected: ["veryfront__search_knowledge", "veryfront__tool_search"],
        },
        {
          stillListed: false,
          reservedToolSlots: undefined,
          extraToolNames: [],
          expected: ["veryfront__tool_search"],
        },
        {
          stillListed: true,
          reservedToolSlots: 125,
          extraToolNames: ["veryfront__a_tool", "veryfront__b_tool"],
          expected: ["veryfront__search_knowledge", "veryfront__tool_search"],
        },
        {
          stillListed: true,
          reservedToolSlots: 127,
          extraToolNames: [],
          expected: ["veryfront__tool_search"],
        },
      ]
    ) {
      const catalogToolNames = [
        "veryfront__create_file",
        ...extraToolNames,
        ...(stillListed ? ["veryfront__search_knowledge"] : []),
      ].sort();
      const remoteToolSource: RemoteToolSource = markTrustedPlatformSource({
        id: "framework-knowledge",
        listTools: () => Promise.resolve(catalogToolNames.map(filler)),
        executeTool: () => Promise.resolve({ ok: true }),
      });
      const refresh = createDefaultHostedProjectSteeringRefresh({
        fetchProjectInstructions: () => Promise.resolve("Fresh instructions"),
        fetchSkills: () => Promise.resolve([]),
        buildInstructions: (input) => input.instructions,
      });
      const startupToolNames = [
        "veryfront__create_file",
        ...extraToolNames,
        "veryfront__search_knowledge",
      ].sort();
      const input = createRefreshInput({
        toolAssembly: {
          sourceIntegrationPolicy: normalizeSourceIntegrationPolicy(undefined),
          runtimeTools: {},
          remoteToolSources: [remoteToolSource],
          localToolNames: [],
          remoteToolNames: startupToolNames,
          providerToolNames: [],
          availableToolNames: startupToolNames,
          modelVisibleToolNames: ["veryfront__search_knowledge", "veryfront__tool_search"],
          toolLoadingMode: "deferred",
          compatibleRemoteToolNames: startupToolNames,
          systemInstructions: "",
          ...(reservedToolSlots === undefined ? {} : { reservedToolSlots }),
        },
      });

      await refresh(input);

      assertEquals(input.taskContext.availableToolNames, expected);
    }
  });

  it("keeps tool search when one slot remains and an authorized tool sorts after knowledge search", async () => {
    const remoteToolSource: RemoteToolSource = markTrustedPlatformSource({
      id: "framework-knowledge",
      listTools: () =>
        Promise.resolve([
          {
            name: "veryfront__search_knowledge",
            description: "Search knowledge",
            parameters: { type: "object" as const, properties: {} },
          },
          {
            name: "veryfront__write_file",
            description: "Write a file",
            parameters: { type: "object" as const, properties: {} },
          },
        ]),
      executeTool: () => Promise.resolve({ ok: true }),
    });
    const refresh = createDefaultHostedProjectSteeringRefresh({
      fetchProjectInstructions: () => Promise.resolve("Fresh instructions"),
      fetchSkills: () => Promise.resolve([]),
      buildInstructions: (input) => input.instructions,
    });
    const input = createRefreshInput({
      toolAssembly: {
        sourceIntegrationPolicy: normalizeSourceIntegrationPolicy(undefined),
        runtimeTools: {},
        remoteToolSources: [remoteToolSource],
        localToolNames: [],
        remoteToolNames: ["veryfront__search_knowledge", "veryfront__write_file"],
        providerToolNames: [],
        availableToolNames: ["veryfront__search_knowledge", "veryfront__write_file"],
        modelVisibleToolNames: ["veryfront__search_knowledge", "veryfront__tool_search"],
        toolLoadingMode: "deferred",
        compatibleRemoteToolNames: ["veryfront__search_knowledge", "veryfront__write_file"],
        systemInstructions: "",
        reservedToolSlots: 127,
      },
    });

    await refresh(input);

    // The single slot goes to tool search: veryfront__write_file stays
    // reachable, and knowledge search remains loadable through search.
    assertEquals(input.taskContext.availableToolNames, ["veryfront__tool_search"]);
  });

  it("applies the source integration policy to the eager model-visible inventory", async () => {
    const remoteToolSource: RemoteToolSource = {
      id: "api",
      listTools: () =>
        Promise.resolve([
          {
            name: "confluence__search_content",
            description: "Search Confluence",
            parameters: { type: "object", properties: {} },
          },
          {
            name: "gmail__list_emails",
            description: "List Gmail emails",
            parameters: { type: "object", properties: {} },
          },
        ]),
      executeTool: () => Promise.resolve({ ok: true }),
    };
    const refresh = createDefaultHostedProjectSteeringRefresh({
      fetchProjectInstructions: () => Promise.resolve("Fresh instructions"),
      fetchSkills: () => Promise.resolve([]),
      buildInstructions: (input) => input.instructions,
    });
    const input = createRefreshInput({
      toolAssembly: {
        sourceIntegrationPolicy: normalizeSourceIntegrationPolicy({
          allow: { confluence: {} },
        }),
        runtimeTools: {},
        remoteToolSources: [remoteToolSource],
        localToolNames: ["sleep"],
        remoteToolNames: ["confluence__search_content"],
        providerToolNames: [],
        availableToolNames: ["confluence__search_content", "sleep"],
        toolLoadingMode: "eager",
        compatibleRemoteToolNames: ["confluence__search_content"],
        systemInstructions: "",
      },
    });

    const system = systemText(await refresh(input));

    assertEquals(
      input.taskContext.availableToolNames,
      ["confluence__search_content", "sleep"],
      "eager inventory must contain only source-allowed remote tools plus local tools",
    );
    assertEquals(
      system.includes("gmail__list_emails"),
      false,
      "source-denied tools must not be advertised",
    );
    assertEquals(
      system.includes("confluence__search_content"),
      true,
      "source-allowed tools must be advertised in eager mode",
    );
  });

  it("keeps schema-hidden local tools executable but out of eager steering inventory", async () => {
    const hiddenLoader = markRuntimeProviderSchemaHiddenTool(
      runtimeTool("load_skill", "Hidden loader alias"),
    );
    const visibleLoader = markTrustedHostToolProvenance(
      runtimeTool("veryfront__load_skill", "Visible loader"),
    );
    const runtimeTools = {
      load_skill: hiddenLoader,
      veryfront__load_skill: visibleLoader,
    };
    let buildVisibleToolNames: readonly string[] | undefined;
    const refresh = createDefaultHostedProjectSteeringRefresh({
      fetchProjectInstructions: () => Promise.resolve("Fresh instructions"),
      fetchSkills: () => Promise.resolve([createSkill("build")]),
      buildInstructions: (input) => {
        buildVisibleToolNames = input.availableToolNames;
        return `${input.instructions}:${(input.availableToolNames ?? []).join(",")}`;
      },
    });
    const input = createRefreshInput({
      toolAssembly: {
        sourceIntegrationPolicy: normalizeSourceIntegrationPolicy(undefined),
        runtimeTools,
        remoteToolSources: [],
        localToolNames: ["load_skill", "veryfront__load_skill"],
        remoteToolNames: [],
        providerToolNames: [],
        availableToolNames: ["load_skill", "veryfront__load_skill"],
        toolLoadingMode: "eager",
        compatibleRemoteToolNames: [],
        systemInstructions: "",
      },
    });

    const system = systemText(await refresh(input));

    assertEquals(input.toolAssembly.runtimeTools.load_skill, hiddenLoader);
    assertEquals(await input.toolAssembly.runtimeTools.load_skill?.execute?.({}, {}), { ok: true });
    assertEquals(input.taskContext.availableToolNames, ["veryfront__load_skill"]);
    assertEquals(buildVisibleToolNames, ["veryfront__load_skill"]);
    assertEquals(system.includes("- load_skill\n"), false);
    assertStringIncludes(system, "veryfront__load_skill");
  });

  it("does not let schema-hidden local tools consume eager provider capacity", async () => {
    const runtimeTools: Record<string, Tool<unknown, unknown>> = {
      hidden_alias: markRuntimeProviderSchemaHiddenTool(
        runtimeTool("hidden_alias", "Hidden alias"),
      ),
    };
    const visibleToolNames = Array.from(
      { length: 128 },
      (_, index) => `visible_tool_${index.toString().padStart(3, "0")}`,
    );
    for (const toolName of visibleToolNames) {
      runtimeTools[toolName] = runtimeTool(toolName, "Visible tool");
    }
    const refresh = createDefaultHostedProjectSteeringRefresh({
      fetchProjectInstructions: () => Promise.resolve("Fresh instructions"),
      fetchSkills: () => Promise.resolve([]),
      buildInstructions: (input) => (input.availableToolNames ?? []).join(","),
    });
    const input = createRefreshInput({
      taskContext: {
        authToken: "auth-token",
        projectId: "project-1",
        branchId: "branch-1",
        model: "openai/gpt-test",
      },
      toolAssembly: {
        sourceIntegrationPolicy: normalizeSourceIntegrationPolicy(undefined),
        runtimeTools,
        remoteToolSources: [],
        localToolNames: ["hidden_alias", ...visibleToolNames],
        remoteToolNames: [],
        providerToolNames: [],
        availableToolNames: ["hidden_alias", ...visibleToolNames],
        toolLoadingMode: "eager",
        compatibleRemoteToolNames: [],
        systemInstructions: "",
      },
    });

    const system = systemText(await refresh(input));

    assertEquals(input.taskContext.availableToolNames?.length, 128);
    assertEquals(input.taskContext.availableToolNames?.includes("hidden_alias"), false);
    assertEquals(input.taskContext.availableToolNames?.includes("visible_tool_127"), true);
    assertEquals(system.includes("hidden_alias"), false);
    assertStringIncludes(system, "visible_tool_127");
  });

  it("keeps an explicitly empty advertised skill catalog during refresh", async () => {
    const refresh = createDefaultHostedProjectSteeringRefresh({
      fetchProjectInstructions: () => Promise.resolve("Fresh instructions"),
      fetchSkills: () => Promise.resolve([createSkill("other-agent--private")]),
      buildInstructions: (input) =>
        `${input.instructions}:${input.skills.map((skill) => skill.id).join(",")}`,
    });

    const input = createRefreshInput();
    input.liveProjectSteering.agent.skills = [];
    input.taskContext.availableSkillIds = ["other-agent--private"];
    const system = systemText(await refresh(input));

    assertEquals(system.includes("Fresh instructions:other-agent--private"), false);
    assertEquals(system.includes("Fresh instructions:"), true);
  });

  it("preserves authored skill selectors when no refresh policy exists", async () => {
    const refresh = createDefaultHostedProjectSteeringRefresh({
      fetchProjectInstructions: () => Promise.resolve("Fresh instructions"),
      fetchSkills: () =>
        Promise.resolve([
          createSkill("support-triage"),
          createSkill("support-private"),
          createSkill("billing"),
        ]),
      buildInstructions: (input) =>
        `${input.instructions}:${input.skills.map((skill) => skill.id).join(",")}`,
    });

    const runWithSelector = async (selector: RuntimeAgentMarkdownDefinition["skills"]) => {
      const input = createRefreshInput();
      input.liveProjectSteering.agent.skills = selector;
      input.taskContext.skillSelectorPolicy = undefined;
      input.liveProjectSteering.skillSelectorPolicy = undefined;
      input.taskContext.availableSkillIds = ["stale-skill"];

      const system = systemText(await refresh(input));
      return { input, system };
    };

    const stringGlob = await runWithSelector("support-*");
    assertStringIncludes(stringGlob.system, "Fresh instructions:support-triage,support-private");
    assertEquals(stringGlob.system.includes("billing"), false);
    assertEquals(stringGlob.input.taskContext.availableSkillIds, [
      "support-triage",
      "support-private",
    ]);

    const mapGrantAndDeny = await runWithSelector({
      "support-*": true,
      "support-private": false,
    });
    assertStringIncludes(mapGrantAndDeny.system, "Fresh instructions:support-triage");
    assertEquals(mapGrantAndDeny.system.includes("support-private"), false);
    assertEquals(mapGrantAndDeny.system.includes("billing"), false);
    assertEquals(mapGrantAndDeny.input.taskContext.availableSkillIds, ["support-triage"]);

    const emptyMap = await runWithSelector({});
    assertStringIncludes(emptyMap.system, "Fresh instructions:");
    assertEquals(emptyMap.system.includes("support-triage"), false);
    assertEquals(emptyMap.input.taskContext.availableSkillIds, []);

    const exclusionOnlyMap = await runWithSelector({
      "support-private": false,
    });
    assertStringIncludes(exclusionOnlyMap.system, "Fresh instructions:");
    assertEquals(exclusionOnlyMap.system.includes("support-private"), false);
    assertEquals(exclusionOnlyMap.system.includes("support-triage"), false);
    assertEquals(exclusionOnlyMap.input.taskContext.availableSkillIds, []);
  });

  it("suppresses refreshed skills when the loader is unavailable", async () => {
    const refresh = createDefaultHostedProjectSteeringRefresh({
      fetchProjectInstructions: () => Promise.resolve("Fresh instructions"),
      fetchSkills: () => Promise.resolve([createSkill("build")]),
      buildInstructions: (input) =>
        `${input.instructions}:${input.skills.map((skill) => skill.id).join(",")}`,
    });
    const input = createRefreshInput({
      toolAssembly: {
        sourceIntegrationPolicy: normalizeSourceIntegrationPolicy(undefined),
        runtimeTools: {},
        remoteToolSources: [],
        localToolNames: ["sleep"],
        remoteToolNames: [],
        providerToolNames: [],
        availableToolNames: ["sleep"],
        toolLoadingMode: "deferred",
        compatibleRemoteToolNames: [],
        systemInstructions: "",
      },
    });

    const system = systemText(await refresh(input));

    assertEquals(input.taskContext.availableToolNames, ["veryfront__tool_search"]);
    assertEquals(system.includes("Fresh instructions:build"), false);
    assertEquals(system.includes("Fresh instructions:"), true);
  });

  it("refreshes omitted selectors dynamically but does not broaden explicit allowlists", async () => {
    const refresh = createDefaultHostedProjectSteeringRefresh({
      fetchProjectInstructions: () => Promise.resolve("Fresh instructions"),
      fetchSkills: () => Promise.resolve([createSkill("build"), createSkill("new-skill")]),
      buildInstructions: (input) =>
        `${input.instructions}:${input.skills.map((skill) => skill.id).join(",")}`,
    });

    const dynamicInput = createRefreshInput();
    dynamicInput.taskContext.skillSelectorPolicy = { kind: "all-visible", source: "omitted" };
    dynamicInput.taskContext.availableSkillIds = ["build"];

    const dynamicSystem = systemText(await refresh(dynamicInput));

    assertStringIncludes(dynamicSystem, "Fresh instructions:build,new-skill");
    assertEquals(dynamicInput.taskContext.availableSkillIds, ["build", "new-skill"]);

    const explicitInput = createRefreshInput();
    explicitInput.liveProjectSteering.agent.skills = ["build"];
    explicitInput.taskContext.skillSelectorPolicy = { kind: "allowlist", entries: ["build"] };
    explicitInput.taskContext.availableSkillIds = ["build"];

    const explicitSystem = systemText(await refresh(explicitInput));

    assertStringIncludes(explicitSystem, "Fresh instructions:build");
    assertEquals(explicitSystem.includes("new-skill"), false);
    assertEquals(explicitInput.taskContext.availableSkillIds, ["build"]);
  });

  it("preserves rules selector policies during refresh", async () => {
    const refresh = createDefaultHostedProjectSteeringRefresh({
      fetchProjectInstructions: () => Promise.resolve("Fresh instructions"),
      fetchSkills: () =>
        Promise.resolve([
          createSkill("support-triage"),
          createSkill("support-private"),
          createSkill("billing"),
        ]),
      buildInstructions: (input) =>
        `${input.instructions}:${input.skills.map((skill) => skill.id).join(",")}`,
    });

    const input = createRefreshInput();
    input.taskContext.skillSelectorPolicy = {
      kind: "rules",
      entries: [
        { pattern: "support-*", allow: true },
        { pattern: "support-private", allow: false },
      ],
    };
    input.taskContext.availableSkillIds = ["support-triage"];

    const system = systemText(await refresh(input));

    assertStringIncludes(system, "Fresh instructions:support-triage");
    assertEquals(system.includes("support-private"), false);
    assertEquals(system.includes("billing"), false);
    assertEquals(input.taskContext.availableSkillIds, ["support-triage"]);
    assertEquals(input.taskContext.skillSelectorPolicy, {
      kind: "rules",
      entries: [
        { pattern: "support-*", allow: true },
        { pattern: "support-private", allow: false },
      ],
    });
  });

  it("rejects deleted explicit skill selections during refresh without narrowing state", async () => {
    const refresh = createDefaultHostedProjectSteeringRefresh({
      fetchProjectInstructions: () => Promise.resolve("Fresh instructions"),
      fetchSkills: () => Promise.resolve([createSkill("new-skill")]),
      buildInstructions: (input) =>
        `${input.instructions}:${input.skills.map((skill) => skill.id).join(",")}`,
    });
    const input = createRefreshInput();
    input.liveProjectSteering.agent.skills = ["build"];
    input.taskContext.skillSelectorPolicy = { kind: "allowlist", entries: ["build"] };
    input.taskContext.availableSkillIds = ["build"];

    const error = await assertRejects(
      () => refresh(input),
      Error,
      "configured skills are not available",
    );

    assertEquals(String(error).includes("build"), false);
    assertEquals(input.taskContext.availableSkillIds, ["build"]);
    assertEquals(input.taskContext.skillSelectorPolicy, {
      kind: "allowlist",
      entries: ["build"],
    });
  });

  it("keeps deferred provider-native tools out of refreshed model inventory", async () => {
    const refresh = createDefaultHostedProjectSteeringRefresh({
      fetchProjectInstructions: () => Promise.resolve("Fresh instructions"),
      fetchSkills: () => Promise.resolve([]),
      buildInstructions: (input) => input.instructions,
    });

    const input = createRefreshInput({
      taskContext: {
        authToken: "auth-token",
        projectId: "project-1",
        branchId: "branch-1",
        model: "anthropic/claude-sonnet-4-6",
      },
      toolAssembly: {
        sourceIntegrationPolicy: normalizeSourceIntegrationPolicy(undefined),
        runtimeTools: {},
        remoteToolSources: [],
        localToolNames: ["sleep"],
        remoteToolNames: [],
        providerToolNames: ["web_fetch", "web_search"],
        availableToolNames: [],
        toolLoadingMode: "deferred",
        compatibleRemoteToolNames: [],
        systemInstructions: "",
      },
    });

    const system = systemText(await refresh(input));

    assertEquals(input.taskContext.availableToolNames, ["veryfront__tool_search"]);
    assertEquals(system.includes("web_fetch"), false);
    assertEquals(system.includes("web_search"), false);
  });

  it("falls back to initial steering when refresh lookups fail", async () => {
    const errors: Array<{ message: string; metadata?: Record<string, unknown> }> = [];
    const refresh = createDefaultHostedProjectSteeringRefresh({
      fetchProjectInstructions: () => Promise.reject(new Error("instructions down")),
      fetchSkills: () => Promise.reject(new Error("skills down")),
      buildInstructions: (input) =>
        `${input.instructions}:${input.skills.map((skill) => skill.id).join(",")}`,
      logger: {
        error: (message, metadata) => {
          errors.push({ message, metadata });
        },
      },
    });

    const system = systemText(
      await refresh(
        createRefreshInput({
          taskContext: {
            authToken: "auth-token",
            projectId: "project-1",
            branchId: "branch-1",
            model: "openai/gpt-test",
            availableSkillIds: ["initial"],
          },
        }),
      ),
    );

    assertEquals(system.includes("Initial instructions:initial"), true);
    assertEquals(errors.map((error) => error.message), [
      "Refreshing project instructions failed during hosted runtime steering update",
      "Refreshing skills failed during hosted runtime steering update",
    ]);
  });
});
