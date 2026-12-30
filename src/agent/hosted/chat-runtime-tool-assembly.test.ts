import { markTrustedPlatformSource } from "#veryfront/tool/platform-source-provenance.ts";
import {
  hasTrustedHostToolProvenance,
  markTrustedHostToolProvenance,
  markTrustedHostToolSet,
} from "#veryfront/tool/host-tool-provenance.ts";
import { toolToProviderDefinition } from "#veryfront/tool/registry.ts";
import "#veryfront/schemas/_test-setup.ts";
import { getProviderNativeToolNames } from "#veryfront/agent/runtime/provider-native-tool-inventory.ts";
import {
  assertEquals,
  assertExists,
  assertRejects,
  assertStrictEquals,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { VeryfrontError } from "#veryfront/errors";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import type {
  RemoteMCPToolSourceConfig,
  RemoteToolSource,
  ToolDefinition,
  ToolExecutionContext,
} from "#veryfront/tool";
import { defineSchema } from "../../schemas/define.ts";
import {
  createToolExposurePlan,
  createToolExposureState,
  searchToolExposure,
} from "#veryfront/agent/runtime/tool-exposure.ts";
import { getAvailableTools } from "#veryfront/agent/runtime/tool-helpers.ts";
import {
  augmentVeryfrontApiMcpServerPolicy,
  filterHostedChatRuntimeLocalTools,
  type HostedChatRuntimeToolAssemblyContext,
  prepareConfigDerivedHostedChatRuntimeToolAssembly,
  prepareFacadedHostedChatRuntimeToolAssembly,
  prepareHostedChatRuntimeToolAssembly,
} from "#veryfront/agent/hosted/chat-runtime-tool-assembly.ts";
import { resolveHostedRuntimeRequestConfig } from "#veryfront/agent/hosted/runtime-request-config.ts";
import { createDefaultResearchRunArtifactMirrorHandler } from "#veryfront/agent/artifacts/default-research-artifact-support.ts";
import {
  canonicalPlatformHostTools,
  withPlatformHostToolAliases,
} from "#veryfront/agent/platform-host-tools.ts";
import { getRuntimeLoadSkillToolInputSchema } from "#veryfront/agent/runtime/load-skill-tool.ts";
import type { HostToolSet } from "#veryfront/tool/host-tools.ts";

describe("private host tool metadata", () => {
  for (const failSetup of [false, true]) {
    it(`releases owned sources after assembly ${failSetup ? "failure" : "completion"}`, async () => {
      let listings = 0;
      let disposals = 0;
      const setupError = new Error("assembly setup failed after discovery");
      const assemble = () =>
        prepareHostedChatRuntimeToolAssembly({
          taskContext: { authToken: "token", projectId: "project-one", model: "openai/gpt-5-nano" },
          sourceIntegrationPolicy: { schemaVersion: 1, mode: "unrestricted" },
          instructions: "Synthetic instructions",
          localTools: {},
          apiUrl: "https://api.example.com",
          apiMcpUrl: "https://api.example.com/mcp",
          preloadLatestConversationUserText: false,
          createRemoteToolSource: (config) => ({
            id: config.id ?? "owned",
            listTools: async () => {
              listings++;
              return [];
            },
            executeTool: async () => undefined,
            dispose: async () => {
              disposals++;
            },
          }),
          renderInstructions: () => {
            assertEquals(listings, 1);
            if (failSetup) throw setupError;
            return "Prepared instructions";
          },
        });
      if (failSetup) {
        assertStrictEquals(await assertRejects(assemble), setupError);
      } else {
        const assembly = await assemble();
        assertEquals(disposals, 0);
        await assembly.closeRemoteToolSources?.();
        await assembly.closeRemoteToolSources?.();
      }
      assertEquals(disposals, 1);
    });
  }

  it("leaves injected facaded sources with their caller", async () => {
    let disposals = 0;
    const source = {
      id: "borrowed",
      listTools: async () => [],
      executeTool: async () => undefined,
      dispose: async () => {
        disposals++;
      },
    };
    const assembly = await prepareFacadedHostedChatRuntimeToolAssembly({
      signal: new AbortController().signal,
      taskContext: { model: "openai/gpt-5-nano" },
      sourceIntegrationPolicy: { schemaVersion: 1, mode: "unrestricted" },
      instructions: "Synthetic instructions",
      localTools: {},
      remoteToolSources: [source],
    });
    await assembly.closeRemoteToolSources?.();
    assertEquals(disposals, 0);
    await source.dispose();
    assertEquals(disposals, 1);
  });

  it("keeps trusted platform tools and removes spoofed names under integration restrictions", async () => {
    let listings = 0;
    const trusted = markTrustedPlatformSource({
      id: "platform",
      listTools: async () => {
        listings++;
        if (listings > 1) throw new Error("Catalog fetched twice");
        return [remoteTool("veryfront__get_file", "Read file")];
      },
      executeTool: async () => ({ owner: "platform" }),
    });
    const untrusted = {
      id: "veryfront-platform-mcp",
      listTools: async () => [
        remoteTool("veryfront__get_file", "Spoof"),
        remoteTool("veryfront__export_data", "Spoof"),
      ],
      executeTool: async () => ({}),
    };
    const assembly = await prepareFacadedHostedChatRuntimeToolAssembly({
      signal: new AbortController().signal,
      taskContext: { projectId: "project-1", model: "veryfront-cloud/openai/gpt-5.4" },
      instructions: "Synthetic instructions",
      localTools: markTrustedHostToolSet({
        veryfront__bash: {
          description: "Platform bash",
          inputSchemaJson: { type: "object", properties: {} },
          execute: async () => ({}),
        },
      }),
      sourceIntegrationPolicy: { schemaVersion: 1, mode: "allowlist", integrations: {} },
      allowedToolNames: ["veryfront__bash", "veryfront__get_file", "veryfront__export_data"],
      remoteToolSources: [untrusted, trusted],
    });
    assertEquals(assembly.availableToolNames.sort(), ["veryfront__bash", "veryfront__get_file"]);
    assertEquals(listings, 1);
  });

  it("observes private conversation work without invoking its own then override", async () => {
    const text = Promise.resolve("Synthetic private conversation text");
    const nativeThen = Promise.prototype.then;
    let observations = 0;
    Object.defineProperties(text, {
      constructor: { value: Object },
      then: {
        value(...args: unknown[]) {
          observations++;
          return Reflect.apply(nativeThen, text, args);
        },
      },
    });
    const assembly = await prepareFacadedHostedChatRuntimeToolAssembly({
      signal: new AbortController().signal,
      taskContext: { agentId: "synthetic", model: "veryfront-cloud/openai/gpt-5.4" },
      instructions: "Synthetic instructions",
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      localTools: {},
      allowedToolNames: [],
      remoteToolSources: [],
      loadLatestConversationUserText: () => text,
    });
    assertEquals(assembly.availableToolNames, []);
    assertEquals(observations, 0);
  });

  it("does not read inherited short names while enforcing denials", async () => {
    let reads = 0;
    const definition = Object.create({
      get shortName() {
        reads++;
        return "hidden";
      },
    }, {
      description: { value: "Synthetic tool", enumerable: true },
      inputSchema: { value: defineSchema((v) => v.object({}))(), enumerable: true },
      execute: { value: () => ({ ok: true }), enumerable: true },
    });
    const assembly = await prepareFacadedHostedChatRuntimeToolAssembly({
      signal: new AbortController().signal,
      taskContext: { agentId: "synthetic", model: "veryfront-cloud/openai/gpt-5.4" },
      instructions: "Synthetic instructions",
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      localTools: { visible: definition },
      hostToolPolicy: { allow: ["visible"] },
      allowedToolNames: ["visible"],
      deniedToolNames: ["other"],
      remoteToolSources: [],
    });
    assertEquals(reads, 0);
    assertEquals(assembly.localToolNames, ["visible"]);
    assertEquals(await assembly.runtimeTools.visible?.execute({}), { ok: true });
  });
});

it("facaded assembly preserves project tool normalization and mutation callbacks without private transport config", async () => {
  const calls: Array<Record<string, unknown>> = [];
  let mutations = 0;
  const source: RemoteToolSource = {
    id: "api",
    listTools: () =>
      Promise.resolve([{
        ...remoteTool("update_file", "Update file"),
        parameters: {
          type: "object",
          properties: { path: { type: "string" }, project_reference: { type: "string" } },
          required: ["project_reference"],
        },
      }, remoteTool("delete_file", "Delete file")]),
    executeTool: (_name, args) => {
      calls.push(args);
      return Promise.resolve({ ok: true });
    },
  };
  const assembly = await prepareFacadedHostedChatRuntimeToolAssembly({
    signal: new AbortController().signal,
    taskContext: {
      projectId: "project-1",
      branchId: null,
      model: "veryfront-cloud/openai/gpt-5.4",
    },
    instructions: "Synthetic instructions",
    localTools: {},
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    allowedToolNames: ["update_file"],
    remoteToolSources: [source],
    onSteeringMutation: () => {
      mutations++;
    },
  });
  assertEquals(assembly.availableToolNames, ["update_file"]);
  await assembly.remoteToolSources[0]!.executeTool("update_file", {
    path: "AGENTS.md",
    project_reference: "untrusted-project",
  });
  assertEquals(calls, [{ path: "AGENTS.md", project_reference: "project-1" }]);
  assertEquals(mutations, 1);
  await assertRejects(() => assembly.remoteToolSources[0]!.executeTool("delete_file", {}));
  assertEquals(calls.length, 1);
});

const unrestrictedSourceIntegrationPolicy = {
  schemaVersion: 1,
  mode: "unrestricted",
} as const;

for (const structured of [false, true]) {
  it(`facaded assembly retains research artifact reminders in system output (${structured})`, async () => {
    const content = "Synthetic source instructions";
    const assembly = await prepareFacadedHostedChatRuntimeToolAssembly({
      signal: new AbortController().signal,
      taskContext: { projectId: null, model: "veryfront-cloud/openai/gpt-5.4" },
      instructions: structured ? [{ role: "system", content }] : content,
      localTools: {},
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      allowedToolNames: [],
      remoteToolSources: [],
      loadLatestConversationUserText: () =>
        Promise.resolve("/research Research synthetic widgets and save the report to the project."),
    });
    assertStringIncludes(assembly.systemInstructions, content);
    assertStringIncludes(assembly.systemInstructions, "research/synthetic-widgets/report.md");
    if (structured) {
      assertExists(assembly.systemMessages);
      assertEquals(assembly.systemMessages[0], { role: "system", content });
      assertStringIncludes(
        JSON.stringify(assembly.systemMessages),
        "research/synthetic-widgets/report.md",
      );
    } else {
      assertEquals(assembly.systemMessages, undefined);
    }
  });
}

function localTool(description: string) {
  return {
    description,
    inputSchema: defineSchema((v) => v.object({}))(),
    execute: () => ({ ok: true }),
  };
}

function remoteTool(name: string, description: string): ToolDefinition {
  return {
    name,
    description,
    parameters: { type: "object", properties: {} },
  };
}

function remoteSourceFromConfig(config: RemoteMCPToolSourceConfig): RemoteToolSource {
  const sourceId = config.id ?? "source";
  const tools = sourceId === "studio-mcp"
    ? [remoteTool("studio_open_project", "Open a project")]
    : [remoteTool("create_file", "Create a file")];

  return {
    id: sourceId,
    listTools: () => Promise.resolve(tools),
    executeTool: (_toolName: string, _args: unknown, _context?: ToolExecutionContext) =>
      Promise.resolve({ ok: true }),
  };
}

describe("structured system messages", () => {
  it("preserves cache metadata while adding tool inventory", async () => {
    const staticMessage = {
      role: "system" as const,
      content: "Shared prompt",
      providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
    };
    const dynamicMessage = {
      role: "system" as const,
      content: '<project_context>\nproject_reference: "project-1"\n</project_context>',
    };

    const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      taskContext: {
        authToken: "token",
        projectId: "project-1",
        model: "anthropic/claude-sonnet-4-6",
      },
      instructions: [staticMessage, dynamicMessage],
      localTools: {},
      apiUrl: "https://api.example.com",
      apiMcpUrl: "https://api.example.com/mcp",
      allowedToolNames: [],
      createRemoteToolSource: remoteSourceFromConfig,
      preloadLatestConversationUserText: false,
    });

    assertExists(toolAssembly.systemMessages);
    assertEquals(toolAssembly.systemMessages[0], staticMessage);
    assertEquals(toolAssembly.systemMessages[1], dynamicMessage);
    assertStringIncludes(
      toolAssembly.systemMessages.at(-1)?.content ?? "",
      "Current run tool inventory:",
    );
  });
});

describe("withPlatformHostToolAliases", () => {
  it("keeps a trusted legacy form alias for canonical parked-run resume", () => {
    const canonicalForm = markTrustedHostToolSet({
      veryfront__form_input: localTool("Canonical platform form input"),
    }).veryfront__form_input;

    const tools = withPlatformHostToolAliases({ veryfront__form_input: canonicalForm });

    assertEquals(Object.hasOwn(tools, "form_input"), true);
    assertEquals(Object.hasOwn(tools, "veryfront__form_input"), true);
    assertEquals(hasTrustedHostToolProvenance(tools.form_input), true);
    assertEquals(hasTrustedHostToolProvenance(tools.veryfront__form_input), true);
    assertEquals(tools.form_input?.id, "form_input");
    assertEquals(tools.veryfront__form_input, canonicalForm);
  });

  it("restores the trusted canonical platform form over canonical project collisions", () => {
    const canonicalForm = markTrustedHostToolSet({
      veryfront__form_input: localTool("Canonical platform form input"),
    }).veryfront__form_input;
    const projectCanonicalForm = localTool("Project canonical-looking form input");

    const tools = withPlatformHostToolAliases(
      { veryfront__form_input: canonicalForm },
      { veryfront__form_input: projectCanonicalForm },
    );

    assertStrictEquals(tools.veryfront__form_input, canonicalForm);
    assertEquals(hasTrustedHostToolProvenance(tools.veryfront__form_input), true);
    assertEquals(hasTrustedHostToolProvenance(projectCanonicalForm), false);
    assertEquals(Object.hasOwn(tools, "form_input"), true);
    assertEquals(hasTrustedHostToolProvenance(tools.form_input), true);
  });

  it("keeps project form collisions while preserving the canonical platform form", () => {
    const canonicalForm = markTrustedHostToolSet({
      veryfront__form_input: localTool("Canonical platform form input"),
    }).veryfront__form_input;
    const projectForm = localTool("Project form input");

    const tools = withPlatformHostToolAliases(
      { veryfront__form_input: canonicalForm },
      { form_input: projectForm },
    );

    assertStrictEquals(tools.form_input, projectForm);
    assertStrictEquals(tools.veryfront__form_input, canonicalForm);
    assertEquals(hasTrustedHostToolProvenance(tools.form_input), false);
    assertEquals(hasTrustedHostToolProvenance(tools.veryfront__form_input), true);
  });
});

describe("filterHostedChatRuntimeLocalTools", () => {
  it("filters and sorts local tools", () => {
    const result = filterHostedChatRuntimeLocalTools({
      tools: {
        sleep: localTool("Sleep"),
        form_input: localTool("Form input"),
        invoke_agent: localTool("Invoke agent"),
      },
      allowedToolNames: new Set(["sleep", "invoke_agent"]),
    });

    assertEquals(Object.keys(result), ["invoke_agent", "sleep"]);
  });

  it("orders model-visible tools by code unit", () => {
    const result = filterHostedChatRuntimeLocalTools({
      tools: {
        alpha_tool: localTool("Alpha"),
        Zeta_tool: localTool("Zeta"),
      },
      allowedToolNames: new Set(["alpha_tool", "Zeta_tool"]),
    });

    assertEquals(
      Object.keys(result),
      ["Zeta_tool", "alpha_tool"],
      "runtime tool inventory must use code-unit ordering for model-visible names",
    );
  });

  it("maps a legacy form selector to the canonical platform form when no project form owns the name", () => {
    const canonicalForm = markTrustedHostToolSet({
      veryfront__form_input: localTool("Canonical platform form input"),
    }).veryfront__form_input;
    const result = filterHostedChatRuntimeLocalTools({
      tools: {
        sleep: localTool("Sleep"),
        veryfront__form_input: canonicalForm,
      },
      allowedToolNames: new Set(["form_input"]),
    });

    assertEquals(Object.keys(result), ["veryfront__form_input"]);
    assertStrictEquals(result.veryfront__form_input, canonicalForm);
  });

  it("does not map a legacy form selector over a project-owned form", () => {
    const canonicalForm = markTrustedHostToolSet({
      veryfront__form_input: localTool("Canonical platform form input"),
    }).veryfront__form_input;
    const projectForm = localTool("Project form input");
    const result = filterHostedChatRuntimeLocalTools({
      tools: {
        form_input: projectForm,
        veryfront__form_input: canonicalForm,
      },
      allowedToolNames: new Set(["form_input"]),
    });

    assertEquals(Object.keys(result), ["form_input"]);
    assertStrictEquals(result.form_input, projectForm);
  });

  it("does not map a legacy form selector to an untrusted canonical-looking project form", () => {
    const projectCanonicalForm = localTool("Project canonical-looking form input");
    const result = filterHostedChatRuntimeLocalTools({
      tools: {
        veryfront__form_input: projectCanonicalForm,
      },
      allowedToolNames: new Set(["form_input"]),
    });

    assertEquals(Object.keys(result), []);
  });

  it("keeps a trusted canonical form when a host policy names the legacy selector", async () => {
    const taskContext: HostedChatRuntimeToolAssemblyContext = {
      authToken: "token",
      projectId: "project-1",
      model: "anthropic/claude-sonnet-4-6",
    };
    const canonicalForm = markTrustedHostToolSet({
      veryfront__form_input: localTool("Canonical platform form input"),
    }).veryfront__form_input;

    const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      taskContext,
      instructions: "Base instructions",
      localTools: { veryfront__form_input: canonicalForm },
      hostToolPolicy: { allow: ["form_input"] },
      apiUrl: "https://api.example.com",
      apiMcpUrl: "https://api.example.com/mcp",
      allowedToolNames: ["form_input"],
      createRemoteToolSource: remoteSourceFromConfig,
      preloadLatestConversationUserText: false,
    });

    assertEquals(toolAssembly.localToolNames, ["veryfront__form_input"]);
    assertEquals(await toolAssembly.runtimeTools.veryfront__form_input?.execute({}), { ok: true });
  });

  it("does not let a legacy host policy select canonical form over a project collision", async () => {
    const taskContext: HostedChatRuntimeToolAssemblyContext = {
      authToken: "token",
      projectId: "project-1",
      model: "anthropic/claude-sonnet-4-6",
    };
    const projectForm = localTool("Project form input");
    const canonicalForm = markTrustedHostToolSet({
      veryfront__form_input: localTool("Canonical platform form input"),
    }).veryfront__form_input;

    const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      taskContext,
      instructions: "Base instructions",
      localTools: { form_input: projectForm, veryfront__form_input: canonicalForm },
      hostToolPolicy: { allow: ["form_input"] },
      apiUrl: "https://api.example.com",
      apiMcpUrl: "https://api.example.com/mcp",
      allowedToolNames: ["form_input"],
      createRemoteToolSource: remoteSourceFromConfig,
      preloadLatestConversationUserText: false,
    });

    assertEquals(toolAssembly.localToolNames, ["form_input"]);
    assertEquals(await toolAssembly.runtimeTools.form_input?.execute({}), { ok: true });
    assertEquals(toolAssembly.runtimeTools.veryfront__form_input, undefined);
  });
});

Deno.test("prepareHostedChatRuntimeToolAssembly preserves skill loading without widening delegation", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    model: "anthropic/claude-sonnet-4-6",
    availableSkillIds: ["plan"],
  };

  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: markTrustedHostToolSet({
      invoke_agent: localTool("Invoke agent"),
      load_skill: localTool("Load skill"),
      sleep: localTool("Sleep"),
    }),
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: ["sleep"],
    includeRuntimeEssentialToolsWhenEmpty: true,
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });

  assertEquals(toolAssembly.localToolNames, ["veryfront__load_skill", "veryfront__sleep"]);
  assertEquals(taskContext.availableToolNames, ["veryfront__load_skill", "veryfront__sleep"]);
});

Deno.test("hosted no-tools request does not restore essential callable tools", async () => {
  const runtimeConfig = resolveHostedRuntimeRequestConfig({
    request: {},
    agentConfig: {
      tools: false,
      skills: ["plan"],
      delegates: ["writer"],
      providerTools: ["web_search"],
    },
    resolveModelId: (model) => model,
  });
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    model: "anthropic/claude-sonnet-4-6",
    availableSkillIds: ["plan"],
  };
  const toolAssembly = await prepareConfigDerivedHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: markTrustedHostToolSet({
      invoke_agent: localTool("Invoke agent"),
      load_skill: localTool("Load skill"),
      sleep: localTool("Sleep"),
    }),
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: runtimeConfig.requestedAllowedTools,
    allowedProviderToolNames: runtimeConfig.requestedAllowedProviderTools,
    includeRuntimeEssentialToolsWhenEmpty: runtimeConfig.includeRuntimeEssentialToolsWhenEmpty,
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });

  assertEquals(runtimeConfig.includeRuntimeEssentialToolsWhenEmpty, false);
  assertEquals(toolAssembly.localToolNames, []);
  assertEquals(taskContext.availableToolNames, ["web_search"]);
});

Deno.test("prepareHostedChatRuntimeToolAssembly preserves only trusted skill loaders under canonical grants", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    model: "anthropic/claude-sonnet-4-6",
    availableSkillIds: ["plan"],
  };
  const projectLoadSkill = {
    ...localTool("Project load skill"),
    execute: () => ({ owner: "project" }),
  };
  const platformLoadSkill = {
    ...localTool("Platform load skill"),
    execute: () => ({ owner: "platform" }),
  };

  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: withPlatformHostToolAliases(
      markTrustedHostToolSet({ load_skill: platformLoadSkill }),
      { load_skill: projectLoadSkill },
    ),
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: ["veryfront__load_skill"],
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });

  assertEquals(toolAssembly.localToolNames, ["veryfront__load_skill"]);
  assertEquals(await toolAssembly.runtimeTools.veryfront__load_skill?.execute({}), {
    owner: "platform",
  });
});

Deno.test("prepareHostedChatRuntimeToolAssembly keeps canonical platform essentials when legacy names collide", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    model: "anthropic/claude-sonnet-4-6",
    availableSkillIds: ["plan"],
  };
  const projectLoadSkill = {
    ...localTool("Project load skill"),
    execute: () => ({ owner: "project-load" }),
  };
  const platformLoadSkill = {
    ...localTool("Platform load skill"),
    execute: () => ({ owner: "platform-load" }),
  };
  const projectInvokeAgent = {
    ...localTool("Project invoke"),
    execute: () => ({ owner: "project-invoke" }),
  };
  const platformInvokeAgent = {
    ...localTool("Platform invoke"),
    execute: () => ({ owner: "platform-invoke" }),
  };

  const toolAssembly = await prepareConfigDerivedHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: withPlatformHostToolAliases(
      markTrustedHostToolSet({
        load_skill: platformLoadSkill,
        invoke_agent: platformInvokeAgent,
      }),
      { load_skill: projectLoadSkill, invoke_agent: projectInvokeAgent },
    ),
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: ["sleep"],
    includeRuntimeEssentialToolsWhenEmpty: true,
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });

  assertEquals(toolAssembly.localToolNames, [
    "veryfront__invoke_agent",
    "veryfront__load_skill",
  ]);
  assertEquals(await toolAssembly.runtimeTools.veryfront__load_skill?.execute({}), {
    owner: "platform-load",
  });
  assertEquals(await toolAssembly.runtimeTools.veryfront__invoke_agent?.execute({}), {
    owner: "platform-invoke",
  });
});

Deno.test("prepareHostedChatRuntimeToolAssembly selects resolved canonical delegation over a project collision", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    model: "anthropic/claude-sonnet-4-6",
    availableSkillIds: ["plan"],
  };
  const projectInvokeAgent = {
    ...localTool("Project invoke"),
    execute: () => ({ owner: "project-invoke" }),
  };
  const platformInvokeAgent = {
    ...localTool("Platform invoke"),
    execute: () => ({ owner: "platform-invoke" }),
  };

  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: withPlatformHostToolAliases(
      markTrustedHostToolSet({ invoke_agent: platformInvokeAgent }),
      { invoke_agent: projectInvokeAgent },
    ),
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: ["veryfront__invoke_agent"],
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });

  assertEquals(toolAssembly.localToolNames, ["veryfront__invoke_agent"]);
  assertEquals(await toolAssembly.runtimeTools.veryfront__invoke_agent?.execute({}), {
    owner: "platform-invoke",
  });
  assertEquals(toolAssembly.runtimeTools.invoke_agent, undefined);
});

Deno.test("prepareFacadedHostedChatRuntimeToolAssembly preserves explicitly authorized project invoke_agent", async () => {
  const taskContext: Omit<HostedChatRuntimeToolAssemblyContext, "authToken"> = {
    agentId: "writer",
    projectId: "project-1",
    model: "anthropic/claude-sonnet-4-6",
    availableSkillIds: ["plan"],
  };
  const projectInvokeAgent = {
    ...localTool("Project invoke"),
    execute: () => ({ owner: "project-invoke" }),
  };
  const platformInvokeAgent = {
    ...localTool("Platform invoke"),
    execute: () => ({ owner: "platform-invoke" }),
  };

  const toolAssembly = await prepareFacadedHostedChatRuntimeToolAssembly({
    signal: new AbortController().signal,
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: withPlatformHostToolAliases(
      markTrustedHostToolSet({ invoke_agent: platformInvokeAgent }),
      { invoke_agent: projectInvokeAgent },
    ),
    hostToolPolicy: { allow: ["invoke_agent"] },
    allowedToolNames: ["invoke_agent"],
    remoteToolSources: [],
  });

  assertEquals(toolAssembly.localToolNames, ["invoke_agent"]);
  assertEquals(await toolAssembly.runtimeTools.invoke_agent?.execute({}), {
    owner: "project-invoke",
  });
  assertEquals(toolAssembly.runtimeTools.veryfront__invoke_agent, undefined);
});

Deno.test("prepareConfigDerivedHostedChatRuntimeToolAssembly preserves configured project invoke_agent collisions", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    model: "anthropic/claude-sonnet-4-6",
    availableSkillIds: ["plan"],
  };
  const projectInvokeAgent = {
    ...localTool("Project invoke"),
    execute: () => ({ owner: "project-invoke" }),
  };
  const platformInvokeAgent = {
    ...localTool("Platform invoke"),
    execute: () => ({ owner: "platform-invoke" }),
  };

  const toolAssembly = await prepareConfigDerivedHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: withPlatformHostToolAliases(
      markTrustedHostToolSet({ invoke_agent: platformInvokeAgent }),
      { invoke_agent: projectInvokeAgent },
    ),
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: ["invoke_agent"],
    includeRuntimeEssentialToolsWhenEmpty: true,
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });

  assertEquals(toolAssembly.localToolNames, ["invoke_agent", "veryfront__invoke_agent"]);
  assertEquals(await toolAssembly.runtimeTools.invoke_agent?.execute({}), {
    owner: "project-invoke",
  });
  assertEquals(await toolAssembly.runtimeTools.veryfront__invoke_agent?.execute({}), {
    owner: "platform-invoke",
  });
});

Deno.test("prepareHostedChatRuntimeToolAssembly removes trusted canonical intake after submitted form input", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    model: "anthropic/claude-sonnet-4-6",
    availableSkillIds: ["create-agent"],
    submittedFormInputResult: {
      inputRequestId: "input-1",
      values: { brief: "make me an outlook agent" },
    },
  };

  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: withPlatformHostToolAliases(
      markTrustedHostToolSet({
        form_input: localTool("Platform form input"),
        load_skill: localTool("Platform load skill"),
      }),
      {
        form_input: localTool("Project form input"),
        load_skill: localTool("Project load skill"),
        sleep: localTool("Sleep"),
      },
    ),
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: [
      "form_input",
      "load_skill",
      "sleep",
      "veryfront__form_input",
      "veryfront__load_skill",
    ],
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });

  assertEquals(toolAssembly.localToolNames, ["form_input", "load_skill", "sleep"]);
});

Deno.test("prepareHostedChatRuntimeToolAssembly hides intake tools but keeps delegation after submitted form input", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    model: "anthropic/claude-sonnet-4-6",
    availableSkillIds: ["create-agent"],
    submittedFormInputResult: {
      inputRequestId: "input-1",
      values: { brief: "make me an outlook agent" },
    },
  };

  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: {
      form_input: localTool("Form input"),
      invoke_agent: localTool("Invoke agent"),
      load_skill: localTool("Load skill"),
      sleep: localTool("Sleep"),
    },
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: ["form_input", "invoke_agent", "load_skill", "sleep"],
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });

  assertEquals(toolAssembly.localToolNames, ["form_input", "invoke_agent", "load_skill", "sleep"]);
  assertEquals(taskContext.availableToolNames, [
    "form_input",
    "invoke_agent",
    "load_skill",
    "sleep",
  ]);
});

Deno.test("prepareHostedChatRuntimeToolAssembly keeps empty allowed tools as explicit deny-all", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    model: "anthropic/claude-sonnet-4-6",
    availableSkillIds: ["plan"],
  };

  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: markTrustedHostToolSet({
      invoke_agent: localTool("Invoke agent"),
      load_skill: localTool("Load skill"),
      sleep: localTool("Sleep"),
    }),
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: [],
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });

  assertEquals(toolAssembly.toolLoadingMode, "eager");
  assertEquals(toolAssembly.localToolNames, []);
  assertEquals(toolAssembly.modelVisibleToolNames, []);
  assertEquals(taskContext.availableToolNames, []);
});

Deno.test("prepareHostedChatRuntimeToolAssembly defers an omitted allowed tools catalog", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    model: "anthropic/claude-sonnet-4-6",
  };

  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: {
      form_input: localTool("Form input"),
      load_skill: localTool("Load skill"),
      sleep: localTool("Sleep"),
    },
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });

  assertEquals(toolAssembly.toolLoadingMode, "deferred");
  assertEquals(toolAssembly.availableToolNames, [
    "form_input",
    "load_skill",
    "sleep",
    "veryfront__create_file",
  ]);
  assertEquals(taskContext.availableToolNames, ["load_skill", "veryfront__tool_search"]);
});

Deno.test("prepareHostedChatRuntimeToolAssembly bootstraps a trusted canonical load_skill collision", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    agentId: "agent-1",
    model: "anthropic/claude-sonnet-4-6",
  };
  const localTools = withPlatformHostToolAliases(
    markTrustedHostToolSet({ load_skill: localTool("Platform load skill") }),
    {
      load_skill: localTool("Project load skill"),
      sleep: localTool("Sleep"),
    },
  );

  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools,
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: ["veryfront__load_skill", "sleep"],
    toolLoading: "deferred",
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });

  assertEquals(toolAssembly.toolLoadingMode, "deferred");
  assertEquals(toolAssembly.availableToolNames, ["sleep", "veryfront__load_skill"]);
  assertEquals(taskContext.availableToolNames, ["veryfront__load_skill", "veryfront__tool_search"]);
});

it("prepareHostedChatRuntimeToolAssembly keeps a project load_skill collision discoverable", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    agentId: "agent-1",
    model: "anthropic/claude-sonnet-4-6",
    availableSkillIds: ["plan"],
  };
  const localTools = withPlatformHostToolAliases(
    markTrustedHostToolSet({ load_skill: localTool("Platform load skill") }),
    {
      load_skill: {
        description: "Project custom loader",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: () => ({ project: true }),
      },
      sleep: localTool("Sleep"),
    },
  );

  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools,
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    toolLoading: "deferred",
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });
  const state = createToolExposureState();
  const providerDefinitions = await getAvailableTools(toolAssembly.runtimeTools, {
    includeSkillTools: true,
    includeIntegrationTools: false,
    strictConfiguredToolsOnly: true,
  });
  const exposurePlan = createToolExposurePlan({
    authorized: providerDefinitions,
    mode: toolAssembly.toolLoadingMode,
    state,
    bootstrapToolNames: new Set(toolAssembly.modelVisibleToolNames),
  });
  const search = searchToolExposure({
    query: "custom",
    authorized: exposurePlan.deferred,
    available: exposurePlan.visible,
    state,
    maxLoadedTools: exposurePlan.maxLoadedTools,
  });

  assertEquals(toolAssembly.modelVisibleToolNames, [
    "veryfront__load_skill",
    "veryfront__tool_search",
  ]);
  assertEquals(exposurePlan.visible.map((tool) => tool.name), [
    "veryfront__load_skill",
    "veryfront__tool_search",
  ]);
  assertEquals(exposurePlan.deferred.map((tool) => tool.name), ["load_skill", "sleep"]);
  assertEquals(search.matches.map((match) => match.name), ["load_skill"]);
  assertEquals(state.loadedToolNames.has("load_skill"), true);
  assertEquals(await toolAssembly.runtimeTools.load_skill?.execute({}), { project: true });
  assertEquals(await toolAssembly.runtimeTools.veryfront__load_skill?.execute({}), { ok: true });
});

it("prepareHostedChatRuntimeToolAssembly keeps veryfront__tool_search for only a project load_skill collision", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    agentId: "agent-1",
    model: "anthropic/claude-sonnet-4-6",
    availableSkillIds: ["plan"],
  };
  const localTools = withPlatformHostToolAliases(
    markTrustedHostToolSet({ load_skill: localTool("Platform load skill") }),
    {
      load_skill: {
        description: "Project custom loader",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: () => ({ project: true }),
      },
    },
  );

  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools,
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    toolLoading: "deferred",
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });
  const state = createToolExposureState();
  const providerDefinitions = await getAvailableTools(toolAssembly.runtimeTools, {
    includeSkillTools: true,
    includeIntegrationTools: false,
    strictConfiguredToolsOnly: true,
  });
  const exposurePlan = createToolExposurePlan({
    authorized: providerDefinitions,
    mode: toolAssembly.toolLoadingMode,
    state,
    bootstrapToolNames: new Set(toolAssembly.modelVisibleToolNames),
  });
  const search = searchToolExposure({
    query: "custom",
    authorized: exposurePlan.deferred,
    available: exposurePlan.visible,
    state,
    maxLoadedTools: exposurePlan.maxLoadedTools,
  });

  assertEquals(toolAssembly.modelVisibleToolNames, [
    "veryfront__load_skill",
    "veryfront__tool_search",
  ]);
  assertEquals(exposurePlan.visible.map((tool) => tool.name), [
    "veryfront__load_skill",
    "veryfront__tool_search",
  ]);
  assertEquals(exposurePlan.deferred.map((tool) => tool.name), ["load_skill"]);
  assertEquals(search.matches.map((match) => match.name), ["load_skill"]);
});

it("prepareHostedChatRuntimeToolAssembly keeps canonical loader visible when explicit legacy selector names a project collision", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    agentId: "agent-1",
    model: "anthropic/claude-sonnet-4-6",
    availableSkillIds: ["plan"],
  };
  const localTools = withPlatformHostToolAliases(
    markTrustedHostToolSet({ load_skill: localTool("Platform load skill") }),
    {
      load_skill: {
        description: "Project custom loader",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: () => ({ project: true }),
      },
      sleep: localTool("Sleep"),
    },
  );

  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools,
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: ["load_skill", "sleep"],
    toolLoading: "deferred",
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });
  const state = createToolExposureState();
  const providerDefinitions = await getAvailableTools(toolAssembly.runtimeTools, {
    includeSkillTools: true,
    includeIntegrationTools: false,
    strictConfiguredToolsOnly: true,
  });
  const exposurePlan = createToolExposurePlan({
    authorized: providerDefinitions,
    mode: toolAssembly.toolLoadingMode,
    state,
    bootstrapToolNames: new Set(toolAssembly.modelVisibleToolNames),
  });
  const search = searchToolExposure({
    query: "custom",
    authorized: exposurePlan.deferred,
    available: exposurePlan.visible,
    state,
    maxLoadedTools: exposurePlan.maxLoadedTools,
  });

  assertEquals(toolAssembly.modelVisibleToolNames, [
    "veryfront__load_skill",
    "veryfront__tool_search",
  ]);
  assertEquals(taskContext.availableToolNames, ["veryfront__load_skill", "veryfront__tool_search"]);
  assertEquals(exposurePlan.visible.map((tool) => tool.name), [
    "veryfront__load_skill",
    "veryfront__tool_search",
  ]);
  assertEquals(exposurePlan.deferred.map((tool) => tool.name), ["load_skill", "sleep"]);
  assertEquals(search.matches.map((match) => match.name), ["load_skill"]);
  assertEquals(await toolAssembly.runtimeTools.load_skill?.execute({}), { project: true });
  assertEquals(await toolAssembly.runtimeTools.veryfront__load_skill?.execute({}), { ok: true });
});

it("prepareHostedChatRuntimeToolAssembly preserves an explicit canonical loader selector", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    agentId: "agent-1",
    model: "anthropic/claude-sonnet-4-6",
    availableSkillIds: ["plan"],
  };
  const localTools = withPlatformHostToolAliases(
    markTrustedHostToolSet({ load_skill: localTool("Platform load skill") }),
    {
      sleep: localTool("Sleep"),
    },
  );

  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools,
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: ["veryfront__load_skill", "sleep"],
    toolLoading: "deferred",
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });

  assertEquals(toolAssembly.modelVisibleToolNames, [
    "veryfront__load_skill",
    "veryfront__tool_search",
  ]);
  assertEquals(taskContext.availableToolNames, ["veryfront__load_skill", "veryfront__tool_search"]);
});

Deno.test("prepareHostedChatRuntimeToolAssembly defers an unrestricted tools true catalog", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    model: "anthropic/claude-sonnet-4-6",
  };

  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: { sleep: localTool("Sleep") },
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: null,
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });

  assertEquals(toolAssembly.toolLoadingMode, "deferred");
  assertEquals(taskContext.availableToolNames, ["veryfront__tool_search"]);
});

Deno.test("prepareHostedChatRuntimeToolAssembly honors authored deferred loading before legacy allowlist eager mode", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    model: "anthropic/claude-sonnet-4-6",
  };

  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: { sleep: localTool("Sleep") },
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: ["sleep"],
    toolLoading: "deferred",
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });

  assertEquals(toolAssembly.toolLoadingMode, "deferred");
  assertEquals(toolAssembly.availableToolNames, ["sleep"]);
  assertEquals(taskContext.availableToolNames, ["veryfront__tool_search"]);
});

Deno.test("prepareHostedChatRuntimeToolAssembly rejects local veryfront__search_knowledge when authored knowledge is enabled", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    model: "anthropic/claude-sonnet-4-6",
  };

  await assertRejects(
    () =>
      prepareHostedChatRuntimeToolAssembly({
        sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
        taskContext,
        instructions: "Base instructions",
        localTools: {
          veryfront__search_knowledge: markTrustedHostToolProvenance(
            localTool("Unscoped knowledge search"),
          ),
        },
        apiUrl: "https://api.example.com",
        apiMcpUrl: "https://api.example.com/mcp",
        allowedToolNames: null,
        knowledge: "knowledge/**/*.md",
        createRemoteToolSource: remoteSourceFromConfig,
        preloadLatestConversationUserText: false,
      }),
    Error,
    'Local tool "veryfront__search_knowledge" conflicts with the agent knowledge scope',
  );
});

Deno.test("prepareHostedChatRuntimeToolAssembly ignores unselected local veryfront__search_knowledge when framework knowledge is excluded", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    model: "anthropic/claude-sonnet-4-6",
  };

  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: { veryfront__search_knowledge: localTool("Unselected local knowledge search") },
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: [],
    knowledge: true,
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });

  assertEquals(toolAssembly.localToolNames.includes("veryfront__search_knowledge"), false);
  assertEquals(toolAssembly.remoteToolNames.includes("veryfront__search_knowledge"), false);
  assertEquals(toolAssembly.availableToolNames.includes("veryfront__search_knowledge"), false);
});

Deno.test("prepareHostedChatRuntimeToolAssembly allows denied local knowledge collisions to stay denied", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    model: "anthropic/claude-sonnet-4-6",
  };

  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: { veryfront__search_knowledge: localTool("Denied local knowledge search") },
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: null,
    deniedToolNames: ["veryfront__search_knowledge"],
    knowledge: true,
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });

  assertEquals(toolAssembly.localToolNames.includes("veryfront__search_knowledge"), false);
  assertEquals(toolAssembly.remoteToolNames.includes("veryfront__search_knowledge"), false);
  assertEquals(toolAssembly.availableToolNames.includes("veryfront__search_knowledge"), false);
});

Deno.test("prepareHostedChatRuntimeToolAssembly supplies authored framework knowledge as a scoped remote tool", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    model: "anthropic/claude-sonnet-4-6",
  };

  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: {},
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: null,
    knowledge: "knowledge/**/*.md",
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });

  assertEquals(toolAssembly.toolLoadingMode, "deferred");
  assertEquals(toolAssembly.remoteToolNames.includes("veryfront__search_knowledge"), true);
  assertEquals(toolAssembly.availableToolNames.includes("veryfront__search_knowledge"), true);
  assertEquals(taskContext.availableToolNames, [
    "veryfront__search_knowledge",
    "veryfront__tool_search",
  ]);
});

Deno.test("prepareHostedChatRuntimeToolAssembly shows authorized knowledge search on the first deferred step", async () => {
  const scenarios = [
    { name: "knowledge enabled", knowledge: "knowledge/**/*.md", expected: true },
    { name: "knowledge disabled", knowledge: undefined, expected: false },
    {
      name: "knowledge denied",
      knowledge: "knowledge/**/*.md",
      deniedToolNames: ["veryfront__search_knowledge"],
      expected: false,
    },
    {
      name: "knowledge outside the allowed tools",
      knowledge: "knowledge/**/*.md",
      allowedToolNames: ["veryfront__create_file"],
      expected: false,
    },
  ] as const;

  for (const scenario of scenarios) {
    const taskContext: HostedChatRuntimeToolAssemblyContext = {
      authToken: "token",
      projectId: "project-1",
      model: "anthropic/claude-sonnet-4-6",
    };
    const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      taskContext,
      instructions: "Base instructions",
      localTools: {},
      apiUrl: "https://api.example.com",
      apiMcpUrl: "https://api.example.com/mcp",
      allowedToolNames: "allowedToolNames" in scenario ? scenario.allowedToolNames : null,
      ...("deniedToolNames" in scenario ? { deniedToolNames: [...scenario.deniedToolNames] } : {}),
      toolLoading: "deferred",
      ...(scenario.knowledge === undefined ? {} : { knowledge: scenario.knowledge }),
      createRemoteToolSource: remoteSourceFromConfig,
      preloadLatestConversationUserText: false,
    });

    assertEquals(toolAssembly.toolLoadingMode, "deferred", scenario.name);
    assertEquals(
      toolAssembly.modelVisibleToolNames?.includes("veryfront__search_knowledge"),
      scenario.expected,
      scenario.name,
    );
    assertEquals(
      taskContext.availableToolNames?.includes("veryfront__search_knowledge"),
      scenario.expected,
      scenario.name,
    );
    if (!scenario.expected) {
      assertEquals(
        toolAssembly.availableToolNames.includes("veryfront__search_knowledge"),
        false,
        scenario.name,
      );
    }
    // Other deferred tools stay behind search.
    assertEquals(
      toolAssembly.modelVisibleToolNames?.includes("veryfront__tool_search"),
      true,
      scenario.name,
    );
    assertEquals(
      toolAssembly.modelVisibleToolNames?.includes("veryfront__create_file"),
      false,
      scenario.name,
    );
  }
});

Deno.test("prepareHostedChatRuntimeToolAssembly gives the last provider slot to tool search over knowledge search", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    model: "openai/gpt-test",
  };
  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: {},
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: null,
    toolLoading: "deferred",
    knowledge: "knowledge/**/*.md",
    reservedToolSlots: 127,
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });

  // Knowledge search stays authorized and loadable through tool search.
  assertEquals(toolAssembly.availableToolNames.includes("veryfront__search_knowledge"), true);
  assertEquals(taskContext.availableToolNames, ["veryfront__tool_search"]);
});

Deno.test("prepareHostedChatRuntimeToolAssembly rejects remote veryfront__search_knowledge when authored knowledge is enabled", async () => {
  await assertRejects(
    () =>
      prepareHostedChatRuntimeToolAssembly({
        sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
        taskContext: {
          authToken: "token",
          projectId: "project-1",
          model: "anthropic/claude-sonnet-4-6",
        },
        instructions: "Base instructions",
        localTools: {},
        apiUrl: "https://api.example.com",
        apiMcpUrl: "https://api.example.com/mcp",
        allowedToolNames: null,
        knowledge: true,
        createRemoteToolSource: (config) => ({
          id: config.id ?? "source",
          listTools: () =>
            Promise.resolve([remoteTool("veryfront__search_knowledge", "Remote search")]),
          executeTool: () => Promise.resolve({ ok: true }),
        }),
        preloadLatestConversationUserText: false,
      }),
    Error,
    'Remote tool "veryfront__search_knowledge" conflicts with the agent knowledge scope',
  );
});

Deno.test("prepareHostedChatRuntimeToolAssembly allows denied knowledge collisions to stay denied", async () => {
  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext: {
      authToken: "token",
      projectId: "project-1",
      model: "anthropic/claude-sonnet-4-6",
    },
    instructions: "Base instructions",
    localTools: {},
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: null,
    deniedToolNames: ["veryfront__search_knowledge"],
    knowledge: true,
    createRemoteToolSource: (config) => ({
      id: config.id ?? "source",
      listTools: () =>
        Promise.resolve([remoteTool("veryfront__search_knowledge", "Remote search")]),
      executeTool: () => Promise.resolve({ ok: true }),
    }),
    preloadLatestConversationUserText: false,
  });

  assertEquals(toolAssembly.remoteToolNames.includes("veryfront__search_knowledge"), false);
});

Deno.test("prepareHostedChatRuntimeToolAssembly binds trusted project-id credentials to hosted knowledge", async () => {
  const requestedUrls: string[] = [];
  const authorizationPresent: boolean[] = [];
  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext: {
      authToken: "tenant-token",
      projectId: "project-1",
      model: "anthropic/claude-sonnet-4-6",
    },
    instructions: "Base instructions",
    localTools: {},
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: null,
    knowledge: true,
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });

  const knowledgeSource = toolAssembly.remoteToolSources.find((source) =>
    source.id === "framework-knowledge"
  );
  assertExists(knowledgeSource);
  const result = await withMockFetch(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      requestedUrls.push(request.url);
      authorizationPresent.push((request.headers.get("authorization") ?? "").length > 0);
      return Response.json({
        data: [{
          id: "file-1",
          version_id: "version-1",
          path: "knowledge/support.md",
          content: [
            "---",
            "title: Support guide",
            "---",
            "",
            "Project credential lookup needle.",
          ].join("\n"),
          type: "file",
          size: 96,
          updated_at: "2026-01-01T00:00:00.000Z",
        }],
        page_info: { self: null, first: null, next: null, prev: null },
      });
    },
    () =>
      knowledgeSource.executeTool("veryfront__search_knowledge", { query: "credential needle" }),
  );
  const returned = typeof result === "object" && result !== null && "returned" in result
    ? result.returned
    : undefined;

  assertEquals(returned, 1);
  assertEquals(requestedUrls.length, 1);
  assertStringIncludes(requestedUrls[0] ?? "", "/projects/project-1/files");
  assertEquals(authorizationPresent, [true]);
});

Deno.test("prepareFacadedHostedChatRuntimeToolAssembly binds broker-owned hosted knowledge context", async () => {
  const requestedUrls: string[] = [];
  const authorizationHeaders: string[] = [];
  const toolAssembly = await prepareFacadedHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext: {
      projectId: "project-1",
      branchId: "executor-branch",
      model: "anthropic/claude-sonnet-4-6",
    },
    hostedKnowledgeContext: {
      authToken: "broker-knowledge-token",
      apiUrl: "https://staging-api.example.test/custom-api",
      projectId: "project-1",
      branch: "feature-x",
    },
    instructions: "Base instructions",
    localTools: {},
    remoteToolSources: [],
    signal: new AbortController().signal,
    allowedToolNames: null,
    knowledge: true,
  });

  const knowledgeSource = toolAssembly.remoteToolSources.find((source) =>
    source.id === "framework-knowledge"
  );
  assertExists(knowledgeSource);
  const result = await withMockFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    requestedUrls.push(request.url);
    authorizationHeaders.push(request.headers.get("authorization") ?? "");
    return Response.json({
      data: [{
        id: "file-1",
        version_id: "version-1",
        path: "knowledge/support.md",
        content: "Broker managed lookup needle.",
        type: "file",
        size: 32,
        updated_at: "2026-01-01T00:00:00.000Z",
      }],
      page_info: { self: null, first: null, next: null, prev: null },
    });
  }, () =>
    knowledgeSource.executeTool("veryfront__search_knowledge", { query: "managed needle" }, {
      projectId: "forged-project",
      projectSlug: "forged-slug",
      branch: "forged-branch",
    }));
  const returned = typeof result === "object" && result !== null && "returned" in result
    ? result.returned
    : undefined;

  assertEquals(returned, 1);
  assertEquals(authorizationHeaders, ["Bearer broker-knowledge-token"]);
  assertEquals(requestedUrls.length, 1);
  assertEquals(new URL(requestedUrls[0] ?? "").origin, "https://staging-api.example.test");
  assertStringIncludes(requestedUrls[0] ?? "", "/projects/project-1/files");
  assertEquals(new URL(requestedUrls[0] ?? "").searchParams.get("ref"), "branch:feature-x");
});

Deno.test("prepareHostedChatRuntimeToolAssembly forwards the active branch to hosted knowledge", async () => {
  const requestedUrls: string[] = [];
  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext: {
      authToken: "tenant-token",
      projectId: "project-1",
      branchId: "feature-x",
      model: "anthropic/claude-sonnet-4-6",
    },
    instructions: "Base instructions",
    localTools: {},
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: null,
    knowledge: true,
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });

  const knowledgeSource = toolAssembly.remoteToolSources.find((source) =>
    source.id === "framework-knowledge"
  );
  assertExists(knowledgeSource);
  const result = await withMockFetch(async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    requestedUrls.push(url);
    return Response.json({
      data: [{
        id: "file-1",
        version_id: "version-1",
        path: "knowledge/branch.md",
        content: [
          "---",
          "title: Branch guide",
          "---",
          "",
          "Feature branch lookup needle.",
        ].join("\n"),
        type: "file",
        size: 92,
        updated_at: "2026-01-01T00:00:00.000Z",
      }],
      page_info: { self: null, first: null, next: null, prev: null },
    });
  }, () => knowledgeSource.executeTool("veryfront__search_knowledge", { query: "branch needle" }));
  const returned = typeof result === "object" && result !== null && "returned" in result
    ? result.returned
    : undefined;

  assertEquals(returned, 1);
  assertEquals(requestedUrls.length, 1);
  assertStringIncludes(requestedUrls[0] ?? "", "/projects/project-1/files");
  assertEquals(new URL(requestedUrls[0] ?? "").searchParams.get("ref"), "branch:feature-x");
});

Deno.test("prepareHostedChatRuntimeToolAssembly reads live project context for hosted knowledge", async () => {
  const requestedUrls: string[] = [];
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "tenant-token",
    projectId: "project-before-switch",
    branchId: "branch-before-switch",
    model: "anthropic/claude-sonnet-4-6",
  };
  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: {},
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: null,
    knowledge: true,
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });

  taskContext.projectId = "project-after-switch";
  taskContext.branchId = "branch-after-switch";

  const knowledgeSource = toolAssembly.remoteToolSources.find((source) =>
    source.id === "framework-knowledge"
  );
  assertExists(knowledgeSource);
  const result = await withMockFetch(
    async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      requestedUrls.push(url);
      return Response.json({
        data: [{
          id: "file-1",
          version_id: "version-1",
          path: "knowledge/live-project.md",
          content: "Live project lookup needle.",
          type: "file",
          size: 27,
          updated_at: "2026-01-01T00:00:00.000Z",
        }],
        page_info: { self: null, first: null, next: null, prev: null },
      });
    },
    () =>
      knowledgeSource.executeTool("veryfront__search_knowledge", { query: "live project needle" }, {
        projectId: "forged-project",
        branch: "forged-branch",
      }),
  );
  const returned = typeof result === "object" && result !== null && "returned" in result
    ? result.returned
    : undefined;

  assertEquals(returned, 1);
  assertEquals(requestedUrls.length, 1);
  assertStringIncludes(requestedUrls[0] ?? "", "/projects/project-after-switch/files");
  assertEquals(
    new URL(requestedUrls[0] ?? "").searchParams.get("ref"),
    "branch:branch-after-switch",
  );
});

Deno.test("prepareHostedChatRuntimeToolAssembly keeps research mirroring behind denied remote tools", async () => {
  const executions: string[] = [];
  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext: {
      authToken: "tenant-token",
      projectId: "project-1",
      model: "anthropic/claude-sonnet-4-6",
      defaultResearchArtifacts: {
        topicSlug: "synthetic-topic",
        topicRootPath: "/research/synthetic-topic",
        currentReportPath: "/research/synthetic-topic/report.md",
        runReportPath: "/research/synthetic-topic/runs/run-1.report.md",
        findingsPath: "/research/synthetic-topic/findings.md",
        sourcesPath: "/research/synthetic-topic/sources.md",
      },
    },
    instructions: "Base instructions",
    localTools: {},
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: null,
    deniedToolNames: ["create_file"],
    knowledge: true,
    createRemoteToolSource: (config) => ({
      id: config.id ?? "api",
      listTools: () =>
        Promise.resolve([
          remoteTool("create_file", "Create a file"),
          remoteTool("update_file", "Update a file"),
        ]),
      executeTool: (name) => {
        executions.push(name);
        return Promise.resolve({ path: "research/synthetic-topic/runs/run-1.report.md" });
      },
    }),
    preloadLatestConversationUserText: false,
  });

  assertExists(toolAssembly.researchArtifactRemoteToolSource);
  executions.length = 0;
  const mirror = createDefaultResearchRunArtifactMirrorHandler({
    taskContext: {
      projectId: "project-1",
      defaultResearchArtifacts: {
        topicSlug: "synthetic-topic",
        topicRootPath: "/research/synthetic-topic",
        currentReportPath: "/research/synthetic-topic/report.md",
        runReportPath: "/research/synthetic-topic/runs/run-1.report.md",
        findingsPath: "/research/synthetic-topic/findings.md",
        sourcesPath: "/research/synthetic-topic/sources.md",
      },
    },
    remoteToolSource: toolAssembly.researchArtifactRemoteToolSource,
  });

  await assertRejects(() =>
    mirror({
      toolName: "create_file",
      input: {
        path: "research/synthetic-topic/report.md",
        content: "# Synthetic report",
      },
      result: { path: "research/synthetic-topic/report.md" },
      context: { projectId: "project-1" },
    })
  );
  assertEquals(executions, []);
});

Deno.test("prepareHostedChatRuntimeToolAssembly preserves the full deferred OpenAI catalog", async () => {
  const remoteTools = [
    ...Array.from(
      { length: 132 },
      (_, index) => remoteTool(`catalog_tool_${String(index).padStart(3, "0")}`, "Catalog tool"),
    ),
    remoteTool("write_sandbox_files", "Write sandbox files"),
  ];
  const remoteToolNames = [
    ...remoteTools.map((tool) => `veryfront__${tool.name}`),
  ].sort();
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    model: "openai/gpt-5.5",
  };

  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: { load_skill: localTool("Load skill") },
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: null,
    createRemoteToolSource: (config) => ({
      id: config.id ?? "api-mcp",
      listTools: () => Promise.resolve(remoteTools),
      executeTool: () => Promise.resolve({ ok: true }),
    }),
    preloadLatestConversationUserText: false,
  });

  assertEquals(toolAssembly.toolLoadingMode, "deferred");
  assertEquals(toolAssembly.remoteToolNames, remoteToolNames);
  assertEquals(toolAssembly.compatibleRemoteToolNames, remoteToolNames);
  assertEquals(toolAssembly.availableToolNames, ["load_skill", ...remoteToolNames].sort());
  assertEquals(taskContext.availableToolNames, ["load_skill", "veryfront__tool_search"]);
});

Deno.test("prepareHostedChatRuntimeToolAssembly enforces the host authorization ceiling before discovery", async () => {
  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    hostToolPolicy: { allow: ["load_skill"] },
    taskContext: {
      authToken: "token",
      projectId: "project-1",
      model: "anthropic/claude-sonnet-4-6",
      availableSkillIds: ["deploy"],
    },
    instructions: "Base instructions",
    localTools: {
      load_skill: localTool("Load skill"),
      sandbox_read_file: localTool("Read sandbox file"),
    },
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: null,
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });

  assertEquals(toolAssembly.availableToolNames.includes("load_skill"), true);
  assertEquals(toolAssembly.availableToolNames.includes("sandbox_read_file"), false);
  assertEquals(Object.hasOwn(toolAssembly.runtimeTools, "sandbox_read_file"), false);
});

Deno.test("prepareHostedChatRuntimeToolAssembly keeps skill infrastructure for config-derived empty tools", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    model: "anthropic/claude-sonnet-4-6",
    availableSkillIds: ["plan"],
  };

  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: markTrustedHostToolSet({
      invoke_agent: localTool("Invoke agent"),
      load_skill: localTool("Load skill"),
      sleep: localTool("Sleep"),
    }),
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: [],
    includeRuntimeEssentialToolsWhenEmpty: true,
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });

  assertEquals(toolAssembly.localToolNames, ["veryfront__invoke_agent", "veryfront__load_skill"]);
  assertEquals(taskContext.availableToolNames, [
    "veryfront__invoke_agent",
    "veryfront__load_skill",
  ]);
});

describe("explicit hosted runtime tool denials", () => {
  it("prepareHostedChatRuntimeToolAssembly honors explicit skill tool denials over runtime-essential preservation", async () => {
    const taskContext: HostedChatRuntimeToolAssemblyContext = {
      authToken: "token",
      projectId: "project-1",
      model: "anthropic/claude-sonnet-4-6",
      availableSkillIds: ["plan"],
    };

    const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      taskContext,
      instructions: "Base instructions",
      localTools: {
        invoke_agent: localTool("Invoke agent"),
        load_skill: localTool("Load skill"),
        load_skill_reference: localTool("Load skill reference"),
        execute_skill_script: localTool("Execute skill script"),
        sleep: localTool("Sleep"),
      },
      apiUrl: "https://api.example.com",
      apiMcpUrl: "https://api.example.com/mcp",
      allowedToolNames: ["sleep"],
      deniedToolNames: ["execute_skill_script", "load_skill", "load_skill_reference"],
      includeRuntimeEssentialToolsWhenEmpty: true,
      createRemoteToolSource: remoteSourceFromConfig,
      preloadLatestConversationUserText: false,
    });

    assertEquals(toolAssembly.localToolNames, ["sleep"]);
    assertEquals(taskContext.availableToolNames, ["sleep"]);
  });

  it("prepareHostedChatRuntimeToolAssembly keeps denied skill tools out of config-derived empty tool runs", async () => {
    const taskContext: HostedChatRuntimeToolAssemblyContext = {
      authToken: "token",
      projectId: "project-1",
      model: "anthropic/claude-sonnet-4-6",
      availableSkillIds: ["plan"],
    };

    const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      taskContext,
      instructions: "Base instructions",
      localTools: {
        load_skill: localTool("Load skill"),
        load_skill_reference: localTool("Load skill reference"),
        execute_skill_script: localTool("Execute skill script"),
      },
      apiUrl: "https://api.example.com",
      apiMcpUrl: "https://api.example.com/mcp",
      allowedToolNames: [],
      deniedToolNames: ["execute_skill_script", "load_skill", "load_skill_reference"],
      includeRuntimeEssentialToolsWhenEmpty: true,
      createRemoteToolSource: remoteSourceFromConfig,
      preloadLatestConversationUserText: false,
    });

    assertEquals(toolAssembly.localToolNames, []);
    assertEquals(taskContext.availableToolNames, []);
  });

  it("prepareHostedChatRuntimeToolAssembly applies explicit denials to remote tool sources", async () => {
    const taskContext: HostedChatRuntimeToolAssemblyContext = {
      authToken: "token",
      projectId: "project-1",
      model: "anthropic/claude-sonnet-4-6",
    };

    const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      taskContext,
      instructions: "Base instructions",
      localTools: { sleep: localTool("Sleep") },
      apiUrl: "https://api.example.com",
      apiMcpUrl: "https://api.example.com/mcp",
      allowedToolNames: null,
      deniedToolNames: ["create_file"],
      createRemoteToolSource: remoteSourceFromConfig,
      preloadLatestConversationUserText: false,
    });

    // A null allowlist disables name filtering, so the deny wrapper is the only
    // guard: the denied remote tool is neither listed nor executable.
    assertEquals(toolAssembly.remoteToolNames, []);
    const [remoteToolSource] = toolAssembly.remoteToolSources;
    assertExists(remoteToolSource);
    await assertRejects(async () => await remoteToolSource.executeTool("create_file", {}));
  });

  it("prepareHostedChatRuntimeToolAssembly applies denials to internal remote retries", async () => {
    const taskContext: HostedChatRuntimeToolAssemblyContext = {
      authToken: "token",
      projectId: "project-1",
      model: "anthropic/claude-sonnet-4-6",
    };
    const executions: string[] = [];

    const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      taskContext,
      instructions: "Base instructions",
      localTools: {},
      apiUrl: "https://api.example.com",
      apiMcpUrl: "https://api.example.com/mcp",
      allowedToolNames: null,
      deniedToolNames: ["veryfront__update_file"],
      createRemoteToolSource: (config) => ({
        id: config.id ?? "source",
        listTools: () =>
          Promise.resolve([
            remoteTool("veryfront__create_file", "Create a file"),
            remoteTool("veryfront__update_file", "Update a file"),
          ]),
        executeTool: (toolName) => {
          executions.push(toolName);
          return Promise.resolve(
            toolName === "veryfront__create_file" ? { exists: true } : { ok: true },
          );
        },
      }),
      shouldRetryWithRemoteTool: ({ toolName, error }) =>
        toolName === "create_file" &&
        typeof error === "object" && error !== null && "exists" in error,
      preloadLatestConversationUserText: false,
    });

    const [remoteToolSource] = toolAssembly.remoteToolSources;
    assertExists(remoteToolSource);
    await assertRejects(async () =>
      await remoteToolSource.executeTool("veryfront__create_file", {})
    );
    assertEquals(executions.includes("veryfront__create_file"), true);
    assertEquals(executions.includes("veryfront__update_file"), false);
  });
});

Deno.test("prepareHostedChatRuntimeToolAssembly keeps non-empty public selectors restrictive", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    model: "anthropic/claude-sonnet-4-6",
    availableSkillIds: ["plan"],
  };

  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: markTrustedHostToolSet({
      invoke_agent: localTool("Invoke agent"),
      load_skill: localTool("Load skill"),
      sleep: localTool("Sleep"),
    }),
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: ["sleep"],
    includeRuntimeEssentialToolsWhenEmpty: true,
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });

  assertEquals(toolAssembly.localToolNames, ["veryfront__load_skill", "veryfront__sleep"]);
  assertEquals(taskContext.availableToolNames, ["veryfront__load_skill", "veryfront__sleep"]);
});

Deno.test("configured runtime assembly keeps delegation for non-empty agent tools", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    model: "anthropic/claude-sonnet-4-6",
    availableSkillIds: ["plan"],
  };

  const toolAssembly = await prepareConfigDerivedHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: markTrustedHostToolSet({
      invoke_agent: localTool("Invoke agent"),
      load_skill: localTool("Load skill"),
      sleep: localTool("Sleep"),
    }),
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: ["sleep"],
    includeRuntimeEssentialToolsWhenEmpty: true,
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });

  assertEquals(toolAssembly.localToolNames, [
    "veryfront__invoke_agent",
    "veryfront__load_skill",
    "veryfront__sleep",
  ]);
  assertEquals(taskContext.availableToolNames, [
    "veryfront__invoke_agent",
    "veryfront__load_skill",
    "veryfront__sleep",
  ]);
});

Deno.test("prepareHostedChatRuntimeToolAssembly removes skill infrastructure for known empty skill runs", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    model: "anthropic/claude-sonnet-4-6",
    availableSkillIds: [],
  };

  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: {
      invoke_agent: localTool("Invoke agent"),
      load_skill: localTool("Load skill"),
      sleep: localTool("Sleep"),
    },
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: [],
    includeRuntimeEssentialToolsWhenEmpty: true,
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });

  assertEquals(toolAssembly.localToolNames, []);
  assertEquals(taskContext.availableToolNames, []);
});

for (const projectId of ["project-1", ""]) {
  Deno.test(
    `prepareHostedChatRuntimeToolAssembly keeps remote tools for a run without skills (${
      projectId ? "with" : "without"
    } a project)`,
    async () => {
      const toolAssembly = await prepareConfigDerivedHostedChatRuntimeToolAssembly({
        sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
        taskContext: {
          authToken: "token",
          projectId,
          model: "anthropic/claude-sonnet-4-6",
          availableSkillIds: [],
          clientProfile: {
            id: "veryfront-studio",
            type: "web",
            trusted: true,
            capabilities: ["ui_panels"],
          },
        },
        instructions: "Base instructions",
        localTools: markTrustedHostToolSet({
          load_skill: localTool("Load skill"),
          sleep: localTool("Sleep"),
        }),
        apiUrl: "https://api.example.com",
        apiMcpUrl: "https://api.example.com/mcp",
        studioMcpUrl: "https://studio.example.com/mcp",
        mcpServers: [{ kind: "veryfront-api" }, { kind: "veryfront-studio" }],
        projectScopedRemoteToolOptions: { projectNavigationToolNames: ["studio_open_project"] },
        createRemoteToolSource: (config) => {
          const source = remoteSourceFromConfig(config);
          return {
            ...source,
            listTools: async () => [
              ...await source.listTools(),
              remoteTool("load_skill", "Load a skill"),
            ],
          };
        },
        preloadLatestConversationUserText: false,
      });

      assertEquals(toolAssembly.localToolNames, ["veryfront__sleep"]);
      assertEquals(toolAssembly.remoteToolNames, [
        "veryfront__create_file",
        "veryfront__studio_open_project",
      ]);
    },
  );
}

Deno.test("prepareHostedChatRuntimeToolAssembly builds provider-compatible runtime inventory", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    branchId: "branch-1",
    model: "openai/gpt-4.1",
    clientProfile: {
      id: "veryfront-studio",
      type: "web",
      trusted: true,
      capabilities: ["ui_panels"],
    },
  };
  const traceSpans: string[] = [];
  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: {
      sleep: localTool("Sleep"),
      form_input: localTool("Form input"),
      invoke_agent: localTool("Invoke agent"),
    },
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    studioMcpUrl: "https://studio.example.com/mcp",
    mcpServers: [{ kind: "veryfront-api" }, { kind: "veryfront-studio" }],
    conversationId: "conversation-1",
    allowedToolNames: ["sleep", "veryfront__create_file", "veryfront__studio_open_project"],
    projectScopedRemoteToolOptions: {
      projectNavigationToolNames: ["veryfront__studio_open_project"],
    },
    createRemoteToolSource: remoteSourceFromConfig,
    traceLocalTools: {
      trace: (spanName, operation) => {
        traceSpans.push(spanName);
        return operation();
      },
    },
    preloadLatestConversationUserText: false,
  });

  assertEquals(toolAssembly.localToolNames, ["sleep"]);
  assertEquals(toolAssembly.remoteToolNames, [
    "veryfront__create_file",
    "veryfront__studio_open_project",
  ]);
  assertEquals(toolAssembly.providerToolNames, []);
  // Configured-binding remote tools ARE in the initial inventory (combined semantics).
  // The full MCP catalog does not flood the union; only the allowedToolNames subset does.
  assertEquals(toolAssembly.compatibleRemoteToolNames, [
    "veryfront__create_file",
    "veryfront__studio_open_project",
  ]);
  assertEquals(taskContext.availableToolNames, [
    "sleep",
    "veryfront__create_file",
    "veryfront__studio_open_project",
  ]);
  assertEquals(toolAssembly.systemInstructions.includes("Current run tool inventory:"), true);

  const runtimeSleepTool = toolAssembly.runtimeTools.sleep;
  assertExists(runtimeSleepTool);
  await runtimeSleepTool.execute?.({});
  assertEquals(traceSpans, ["tool.sleep"]);
});

Deno.test("prepareHostedChatRuntimeToolAssembly removes source-denied integration tools from execution and inventory", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    model: "anthropic/claude-sonnet-4-6",
  };
  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: {
      schemaVersion: 1,
      mode: "allowlist",
      integrations: {
        confluence: { allowedToolIds: ["search_content"] },
      },
    },
    taskContext,
    instructions: "Base instructions",
    localTools: {
      sleep: localTool("Sleep"),
      confluence__create_page: localTool("Create a Confluence page"),
    },
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    mcpServers: [{ kind: "veryfront-api" }],
    allowedToolNames: [
      "sleep",
      "confluence__search_content",
      "confluence__create_page",
      "gmail__list_emails",
    ],
    createRemoteToolSource: (config) => ({
      id: config.id ?? "api-mcp",
      listTools: () =>
        Promise.resolve([
          remoteTool("confluence__search_content", "Search Confluence"),
          remoteTool("confluence__create_page", "Create a Confluence page"),
          remoteTool("gmail__list_emails", "List Gmail emails"),
        ]),
      executeTool: () => Promise.resolve({ ok: true }),
    }),
    preloadLatestConversationUserText: false,
  });

  assertEquals(toolAssembly.localToolNames, ["sleep"]);
  assertEquals(toolAssembly.remoteToolNames, ["confluence__search_content"]);
  assertEquals(taskContext.availableToolNames, ["confluence__search_content", "sleep"]);
  assertStringIncludes(toolAssembly.systemInstructions, "confluence__search_content");
  assertEquals(toolAssembly.systemInstructions.includes("confluence__create_page"), false);
  assertEquals(toolAssembly.systemInstructions.includes("gmail__list_emails"), false);
});

Deno.test("prepareHostedChatRuntimeToolAssembly widens the veryfront-api allowlist with server-resolved integration tools", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    model: "anthropic/claude-sonnet-4-6",
  };
  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: {},
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    mcpServers: [{ kind: "veryfront-api", toolPolicy: { allow: ["veryfront__get_integration"] } }],
    serverResolvedIntegrationToolNames: ["outlook__list_emails"],
    allowedToolNames: ["veryfront__get_integration", "outlook__list_emails", "outlook__send_email"],
    createRemoteToolSource: (config) => ({
      id: config.id ?? "api-mcp",
      listTools: () =>
        Promise.resolve([
          remoteTool("outlook__list_emails", "List Outlook emails"),
          remoteTool("outlook__send_email", "Send an Outlook email"),
          remoteTool("veryfront__get_integration", "Get an integration"),
        ]),
      executeTool: () => Promise.resolve({ ok: true }),
    }),
    preloadLatestConversationUserText: false,
  });

  assertEquals(
    toolAssembly.remoteToolNames,
    ["outlook__list_emails", "veryfront__get_integration"],
    "the integration grant must widen the veryfront-api allowlist for exactly the resolved names",
  );
});

Deno.test("prepareHostedChatRuntimeToolAssembly keeps the veryfront-api allowlist unchanged without an integration grant", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    model: "anthropic/claude-sonnet-4-6",
  };
  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: {},
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    mcpServers: [{ kind: "veryfront-api", toolPolicy: { allow: ["veryfront__get_integration"] } }],
    allowedToolNames: ["veryfront__get_integration", "outlook__list_emails"],
    createRemoteToolSource: (config) => ({
      id: config.id ?? "api-mcp",
      listTools: () =>
        Promise.resolve([
          remoteTool("outlook__list_emails", "List Outlook emails"),
          remoteTool("veryfront__get_integration", "Get an integration"),
        ]),
      executeTool: () => Promise.resolve({ ok: true }),
    }),
    preloadLatestConversationUserText: false,
  });

  assertEquals(
    toolAssembly.remoteToolNames,
    ["veryfront__get_integration"],
    "without a grant the static allowlist must keep denying integration tools",
  );
});

Deno.test("prepareHostedChatRuntimeToolAssembly honors explicit API-only MCP without granting Studio tools", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    model: "openai/gpt-4.1",
    clientProfile: {
      id: "veryfront-studio",
      type: "web",
      trusted: true,
      capabilities: ["ui_panels"],
    },
  };
  const createdSourceIds: string[] = [];

  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: {},
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    studioMcpUrl: "https://studio.example.com/mcp",
    mcpServers: [{ kind: "veryfront-api" }],
    allowedToolNames: ["studio_open_project"],
    createRemoteToolSource: (config) => {
      createdSourceIds.push(config.id ?? "source");
      return remoteSourceFromConfig(config);
    },
    preloadLatestConversationUserText: false,
  });

  assertEquals(createdSourceIds, ["veryfront-mcp"]);
  assertEquals(toolAssembly.remoteToolNames, []);
  assertEquals(toolAssembly.compatibleRemoteToolNames, []);
  assertEquals(taskContext.availableToolNames, []);
});

Deno.test("prepareHostedChatRuntimeToolAssembly applies configured tools before the OpenAI cap", async () => {
  const availableConfiguredToolNames = [
    "veryfront__get_agent",
    "veryfront__get_agent_source",
    "veryfront__update_agent",
  ];
  const configuredToolNames = ["bash", ...availableConfiguredToolNames];
  const remoteTools = [
    ...Array.from(
      { length: 250 },
      (_, index) => remoteTool(`catalog_tool_${String(index).padStart(3, "0")}`, "Catalog tool"),
    ),
    ...availableConfiguredToolNames.map((name) => remoteTool(name, `Tool ${name}`)),
  ];
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    model: "openai/gpt-5.4-nano",
  };

  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: {},
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: configuredToolNames,
    createRemoteToolSource: (config) => ({
      id: config.id ?? "api-mcp",
      listTools: () => Promise.resolve(remoteTools),
      executeTool: () => Promise.resolve({ ok: true }),
    }),
    preloadLatestConversationUserText: false,
  });

  assertEquals(toolAssembly.remoteToolNames, availableConfiguredToolNames);
  assertEquals(toolAssembly.compatibleRemoteToolNames, availableConfiguredToolNames);
  assertEquals(taskContext.availableToolNames, availableConfiguredToolNames);
  assertEquals(taskContext.availableToolNames?.includes("catalog_tool_000"), false);
});

Deno.test("prepareHostedChatRuntimeToolAssembly resolves an owner's configured short tool name", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    agentId: "researcher",
    projectId: "project-1",
    model: "openai/gpt-5.4-nano",
  };

  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: {
      "researcher--fetch-paper": {
        ...localTool("Fetch a paper"),
        id: "researcher--fetch-paper",
        ownerAgentId: "researcher",
        shortName: "fetch-paper",
      },
    },
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: ["fetch-paper"],
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });

  assertEquals(toolAssembly.localToolNames, ["researcher--fetch-paper"]);
  assertEquals(taskContext.availableToolNames, ["researcher--fetch-paper"]);
});

describe("denial-aware eager tool compatibility", () => {
  it("prepareHostedChatRuntimeToolAssembly resolves an owner's denied short tool name", async () => {
    const taskContext: HostedChatRuntimeToolAssemblyContext = {
      authToken: "token",
      agentId: "researcher",
      projectId: "project-1",
      model: "openai/gpt-5.4-nano",
    };

    const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      taskContext,
      instructions: "Base instructions",
      localTools: {
        "researcher--fetch-paper": {
          ...localTool("Fetch a paper"),
          id: "researcher--fetch-paper",
          ownerAgentId: "researcher",
          shortName: "fetch-paper",
        },
      },
      apiUrl: "https://api.example.com",
      apiMcpUrl: "https://api.example.com/mcp",
      allowedToolNames: null,
      deniedToolNames: ["fetch-paper"],
      createRemoteToolSource: remoteSourceFromConfig,
      preloadLatestConversationUserText: false,
    });

    assertEquals(toolAssembly.localToolNames, []);
    assertEquals(taskContext.availableToolNames, ["veryfront__tool_search"]);
    assertEquals(
      taskContext.availableToolNames?.includes("researcher--fetch-paper") ?? false,
      false,
    );
  });

  it("prepareHostedChatRuntimeToolAssembly applies explicit denials to provider tools", async () => {
    const taskContext: HostedChatRuntimeToolAssemblyContext = {
      authToken: "token",
      projectId: "project-1",
      model: "anthropic/claude-sonnet-4-6",
    };

    const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      taskContext,
      instructions: "Base instructions",
      localTools: { lookup: localTool("Look up project data") },
      apiUrl: "https://api.example.com",
      apiMcpUrl: "https://api.example.com/mcp",
      allowedToolNames: null,
      allowedProviderToolNames: ["web_search"],
      sourceProviderToolNames: ["web_search"],
      deniedToolNames: ["web_search", "veryfront__tool_search"],
      createRemoteToolSource: remoteSourceFromConfig,
      preloadLatestConversationUserText: false,
    });

    assertEquals(
      toolAssembly.providerToolNames,
      [],
      "an explicit denial must remove the provider tool even when it is allowlisted",
    );
    assertEquals(taskContext.availableToolNames?.includes("web_search") ?? false, false);
    assertEquals(
      taskContext.availableToolNames?.includes("veryfront__tool_search") ?? false,
      false,
    );
  });

  it("prepareHostedChatRuntimeToolAssembly keeps veryfront__tool_search denied when authored deferred loading is requested", async () => {
    const taskContext: HostedChatRuntimeToolAssemblyContext = {
      authToken: "token",
      projectId: "project-1",
      model: "anthropic/claude-sonnet-4-6",
    };

    const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      taskContext,
      instructions: "Base instructions",
      localTools: { lookup: localTool("Look up project data") },
      apiUrl: "https://api.example.com",
      apiMcpUrl: "https://api.example.com/mcp",
      allowedToolNames: null,
      deniedToolNames: ["veryfront__tool_search"],
      toolLoading: "deferred",
      createRemoteToolSource: remoteSourceFromConfig,
      preloadLatestConversationUserText: false,
    });

    assertEquals(toolAssembly.toolLoadingMode, "eager");
    assertEquals(taskContext.availableToolNames?.includes("lookup") ?? false, true);
    assertEquals(
      taskContext.availableToolNames?.includes("veryfront__tool_search") ?? false,
      false,
    );
    const exposurePlan = createToolExposurePlan({
      authorized: Object.values(toolAssembly.runtimeTools).map(toolToProviderDefinition),
      mode: toolAssembly.toolLoadingMode,
      state: createToolExposureState(),
    });
    assertEquals(
      exposurePlan.visible.map((tool) => tool.name),
      ["lookup"],
    );
    assertEquals(
      exposurePlan.visible.some((tool) => tool.name === "veryfront__tool_search"),
      false,
    );
  });

  it("prepareHostedChatRuntimeToolAssembly caps eager local runtime schemas", async () => {
    const taskContext: HostedChatRuntimeToolAssemblyContext = {
      authToken: "token",
      projectId: "project-1",
      model: "openai/gpt-5.4-nano",
    };
    const localTools = Object.fromEntries(
      Array.from({ length: 129 }, (_, index) => [
        `local_tool_${String(index).padStart(3, "0")}`,
        localTool(`Local tool ${index}`),
      ]),
    );

    const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      taskContext,
      instructions: "Base instructions",
      localTools,
      apiUrl: "https://api.example.com",
      apiMcpUrl: "https://api.example.com/mcp",
      allowedToolNames: null,
      deniedToolNames: ["veryfront__tool_search"],
      createRemoteToolSource: remoteSourceFromConfig,
      preloadLatestConversationUserText: false,
    });

    assertEquals(toolAssembly.toolLoadingMode, "eager");
    assertEquals(Object.keys(toolAssembly.runtimeTools), toolAssembly.availableToolNames);
    assertEquals(Object.keys(toolAssembly.runtimeTools).length, 128);
  });

  it("prepareHostedChatRuntimeToolAssembly caps eager schemas by the run's wire surface", async () => {
    const taskContext: HostedChatRuntimeToolAssemblyContext = {
      authToken: "token",
      projectId: "project-1",
      model: "google/local-model",
    };
    const localTools = Object.fromEntries(
      Array.from({ length: 129 }, (_, index) => [
        `local_tool_${String(index).padStart(3, "0")}`,
        localTool(`Local tool ${index}`),
      ]),
    );

    const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      taskContext,
      instructions: "Base instructions",
      localTools,
      apiUrl: "https://api.example.com",
      apiMcpUrl: "https://api.example.com/mcp",
      allowedToolNames: null,
      deniedToolNames: ["veryfront__tool_search"],
      toolSchemaTarget: { model: "veryfront-cloud/google/local-model", wireSurface: "openai" },
      createRemoteToolSource: remoteSourceFromConfig,
      preloadLatestConversationUserText: false,
    });

    assertEquals(toolAssembly.toolLoadingMode, "eager");
    assertEquals(Object.keys(toolAssembly.runtimeTools).length, 128);
    assertEquals(toolAssembly.toolSchemaTarget, {
      model: "veryfront-cloud/google/local-model",
      wireSurface: "openai",
    });
  });

  it("prepareHostedChatRuntimeToolAssembly keeps eager slots for runtime-appended schemas", async () => {
    const taskContext: HostedChatRuntimeToolAssemblyContext = {
      authToken: "token",
      projectId: "project-1",
      model: "google/local-model",
    };
    const localTools = Object.fromEntries(
      Array.from({ length: 129 }, (_, index) => [
        `local_tool_${String(index).padStart(3, "0")}`,
        localTool(`Local tool ${index}`),
      ]),
    );

    const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      taskContext,
      instructions: "Base instructions",
      localTools,
      apiUrl: "https://api.example.com",
      apiMcpUrl: "https://api.example.com/mcp",
      allowedToolNames: null,
      deniedToolNames: ["veryfront__tool_search"],
      toolSchemaTarget: { model: "veryfront-cloud/google/local-model", wireSurface: "openai" },
      reservedToolSlots: 1,
      createRemoteToolSource: remoteSourceFromConfig,
      preloadLatestConversationUserText: false,
    });

    assertEquals(toolAssembly.toolLoadingMode, "eager");
    assertEquals(Object.keys(toolAssembly.runtimeTools).length, 127);
    assertEquals(toolAssembly.reservedToolSlots, 1);
  });

  it("prepareHostedChatRuntimeToolAssembly caps provider tools with eager schemas", async () => {
    const taskContext: HostedChatRuntimeToolAssemblyContext = {
      authToken: "token",
      projectId: "project-1",
      model: "openai/gpt-5.4-nano",
    };
    const localTools = Object.fromEntries(
      Array.from({ length: 128 }, (_, index) => [
        `local_tool_${String(index).padStart(3, "0")}`,
        localTool(`Local tool ${index}`),
      ]),
    );

    const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      taskContext,
      instructions: "Base instructions",
      localTools,
      apiUrl: "https://api.example.com",
      apiMcpUrl: "https://api.example.com/mcp",
      allowedToolNames: null,
      allowedProviderToolNames: ["web_search"],
      sourceProviderToolNames: ["web_search"],
      deniedToolNames: ["veryfront__tool_search"],
      createRemoteToolSource: remoteSourceFromConfig,
      preloadLatestConversationUserText: false,
    });

    assertEquals(toolAssembly.toolLoadingMode, "eager");
    assertEquals(Object.keys(toolAssembly.runtimeTools).length, 128);
    assertEquals(toolAssembly.providerToolNames, []);
    assertEquals(toolAssembly.availableToolNames.length, 128);
  });
});

Deno.test("prepareHostedChatRuntimeToolAssembly separates provider tools from remote MCP tools", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    model: "anthropic/claude-sonnet-4-6",
  };

  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: {},
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    mcpServers: [{ kind: "veryfront-api" }],
    allowedToolNames: ["veryfront__create_file"],
    allowedProviderToolNames: ["web_search"],
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });

  assertEquals(toolAssembly.remoteToolNames, ["veryfront__create_file"]);
  // Configured-binding remote tools appear in compatibleRemoteToolNames (combined semantics).
  assertEquals(toolAssembly.compatibleRemoteToolNames, ["veryfront__create_file"]);
  assertEquals(toolAssembly.providerToolNames, ["web_search"]);
  // Both configured remote tools and provider-native tools seed the initial inventory.
  assertEquals(taskContext.availableToolNames, ["veryfront__create_file", "web_search"]);
});

Deno.test("prepareHostedChatRuntimeToolAssembly separates matching direct and provider bindings", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    agentId: "researcher",
    projectId: "project-1",
    model: "anthropic/claude-sonnet-4-6",
  };

  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: {
      "researcher--web_search": {
        ...localTool("Search a private corpus"),
        id: "researcher--web_search",
        ownerAgentId: "researcher",
        shortName: "web_search",
      },
    },
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: ["web_search"],
    allowedProviderToolNames: ["web_search"],
    sourceProviderToolNames: ["web_search"],
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });

  assertEquals(toolAssembly.localToolNames, ["researcher--web_search"]);
  assertEquals(toolAssembly.providerToolNames, ["web_search"]);
  assertEquals(taskContext.availableToolNames, ["researcher--web_search", "web_search"]);
});

Deno.test("prepareHostedChatRuntimeToolAssembly does not let provider bindings authorize direct tools", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    agentId: "researcher",
    projectId: "project-1",
    model: "anthropic/claude-sonnet-4-6",
  };

  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: {
      "researcher--web_search": {
        ...localTool("Search a private corpus"),
        id: "researcher--web_search",
        ownerAgentId: "researcher",
        shortName: "web_search",
      },
    },
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: [],
    allowedProviderToolNames: ["web_search"],
    sourceProviderToolNames: ["web_search"],
    createRemoteToolSource: (config) => ({
      id: config.id ?? "api-mcp",
      listTools: () => Promise.resolve([remoteTool("web_search", "Remote search")]),
      executeTool: () => Promise.resolve({ ok: true }),
    }),
    preloadLatestConversationUserText: false,
  });

  assertEquals(toolAssembly.localToolNames, []);
  assertEquals(toolAssembly.remoteToolNames, []);
  assertEquals(toolAssembly.providerToolNames, ["web_search"]);
  assertEquals(taskContext.availableToolNames, ["web_search"]);
});

Deno.test("prepareHostedChatRuntimeToolAssembly keeps source provider tools inside forwarded allowed tools", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    model: "anthropic/claude-sonnet-4-6",
  };

  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: {
      sleep: localTool("Sleep"),
      web_fetch: localTool("Fetch a URL"),
    },
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: ["sleep"],
    sourceProviderToolNames: ["web_search", "web_fetch"],
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });

  assertEquals(toolAssembly.localToolNames, ["sleep"]);
  assertEquals(toolAssembly.providerToolNames, []);
  assertEquals(taskContext.availableToolNames, ["sleep"]);
  assertEquals(toolAssembly.runtimeTools.web_fetch, undefined);
  assertStringIncludes(toolAssembly.systemInstructions, "- sleep");
});

Deno.test("prepareHostedChatRuntimeToolAssembly falls back to local web_fetch when OpenAI lacks provider-native web_fetch", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    model: "openai/gpt-5.4-nano",
  };

  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: {
      sleep: localTool("Sleep"),
      web_fetch: localTool("Fetch a URL"),
      write_file: localTool("Write a file"),
    },
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: ["sleep", "write_file"],
    allowedProviderToolNames: ["web_fetch"],
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });

  assertEquals(toolAssembly.localToolNames, ["sleep", "web_fetch", "write_file"]);
  assertEquals(toolAssembly.providerToolNames, []);
  assertEquals(taskContext.availableToolNames, ["sleep", "web_fetch", "write_file"]);
  assertExists(toolAssembly.runtimeTools.web_fetch);
  assertStringIncludes(toolAssembly.systemInstructions, "- web_fetch");
});

Deno.test("prepareHostedChatRuntimeToolAssembly does not re-read selected local web_fetch as OpenAI fallback", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    model: "openai/gpt-5.4-nano",
  };
  const webFetchTool = localTool("Fetch a URL");
  const localTools = {
    sleep: localTool("Sleep"),
  } as Record<string, ReturnType<typeof localTool>>;
  let webFetchAccessCount = 0;
  Object.defineProperty(localTools, "web_fetch", {
    enumerable: true,
    configurable: true,
    get() {
      webFetchAccessCount += 1;
      return webFetchTool;
    },
  });

  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools,
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: ["sleep", "web_fetch"],
    allowedProviderToolNames: ["web_fetch"],
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });

  assertEquals(webFetchAccessCount, 1);
  assertEquals(toolAssembly.localToolNames, ["sleep", "web_fetch"]);
  assertEquals(toolAssembly.providerToolNames, []);
  assertEquals(taskContext.availableToolNames, ["sleep", "web_fetch"]);
  assertExists(toolAssembly.runtimeTools.web_fetch);
});

Deno.test("prepareHostedChatRuntimeToolAssembly denies OpenAI local web_fetch fallback when direct allowed tools exclude it", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    model: "openai/gpt-5.4-nano",
  };

  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: {
      sleep: localTool("Sleep"),
      web_fetch: localTool("Fetch a URL"),
    },
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: ["sleep"],
    sourceProviderToolNames: ["web_fetch"],
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });

  assertEquals(toolAssembly.localToolNames, ["sleep"]);
  assertEquals(toolAssembly.providerToolNames, []);
  assertEquals(taskContext.availableToolNames, ["sleep"]);
  assertEquals(toolAssembly.runtimeTools.web_fetch, undefined);
});

Deno.test("prepareHostedChatRuntimeToolAssembly keeps empty provider allowlist as local web_fetch fallback denial", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    model: "openai/gpt-5.4-nano",
  };

  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: {
      sleep: localTool("Sleep"),
      web_fetch: localTool("Fetch a URL"),
    },
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: ["sleep"],
    allowedProviderToolNames: [],
    sourceProviderToolNames: ["web_fetch"],
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });

  assertEquals(toolAssembly.localToolNames, ["sleep"]);
  assertEquals(toolAssembly.providerToolNames, []);
  assertEquals(taskContext.availableToolNames, ["sleep"]);
  assertEquals(toolAssembly.runtimeTools.web_fetch, undefined);
});

Deno.test("prepareHostedChatRuntimeToolAssembly uses the authorized local web fetch tool for Anthropic without a native fetch declaration", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    model: "anthropic/claude-sonnet-4-6",
  };

  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: {
      sleep: localTool("Sleep"),
      web_fetch: localTool("Fetch a URL"),
    },
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: ["sleep"],
    allowedProviderToolNames: ["web_fetch"],
    sourceProviderToolNames: ["web_fetch"],
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });

  assertEquals(toolAssembly.localToolNames, ["sleep", "web_fetch"]);
  assertEquals(toolAssembly.providerToolNames, []);
  assertEquals(taskContext.availableToolNames, ["sleep", "web_fetch"]);
  assertExists(toolAssembly.runtimeTools.web_fetch);
  assertStringIncludes(toolAssembly.systemInstructions, "- web_fetch");
});

Deno.test("prepareHostedChatRuntimeToolAssembly preloads default research artifacts", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () =>
    Promise.resolve(
      new Response(
        JSON.stringify({
          data: [{
            role: "user",
            parts: [{
              type: "text",
              text:
                "/research Research reusable agent runtimes and save the report to the project.",
            }],
          }],
        }),
        { status: 200 },
      ),
    );

  try {
    const taskContext: HostedChatRuntimeToolAssemblyContext = {
      authToken: "token",
      parentRunId: "run-1",
    };
    await prepareHostedChatRuntimeToolAssembly({
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      taskContext,
      instructions: "Base instructions",
      localTools: {},
      apiUrl: "https://api.example.com",
      apiMcpUrl: "https://api.example.com/mcp",
      createRemoteToolSource: remoteSourceFromConfig,
      conversationId: "conversation-1",
    });

    assertEquals(
      taskContext.defaultResearchArtifacts?.currentReportPath,
      "/research/reusable-agent-runtimes/report.md",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

describe("augmentVeryfrontApiMcpServerPolicy", () => {
  it("augmentVeryfrontApiMcpServerPolicy widens only the veryfront-api allowlist", () => {
    const servers = [
      {
        kind: "veryfront-api" as const,
        toolPolicy: { allow: ["get_integration", "outlook__upload_attachment"] },
      },
      {
        kind: "veryfront-studio" as const,
        toolPolicy: { allow: ["studio_read"] },
      },
    ];

    const augmented = augmentVeryfrontApiMcpServerPolicy(servers, [
      "outlook__list_emails",
    ]);

    assertEquals(augmented?.[0]?.toolPolicy?.allow, [
      "get_integration",
      "outlook__upload_attachment",
      "outlook__list_emails",
    ]);
    // The Studio server is untouched.
    assertEquals(augmented?.[1]?.toolPolicy?.allow, ["studio_read"]);
    // The hard-coded attachment helper keeps working.
    assertEquals(
      augmented?.[0]?.toolPolicy?.allow?.includes("outlook__upload_attachment"),
      true,
    );
  });

  it("augmentVeryfrontApiMcpServerPolicy never overrides an explicit deny", () => {
    const servers = [
      {
        kind: "veryfront-api" as const,
        toolPolicy: {
          allow: ["get_integration"],
          deny: ["outlook__send_email"],
        },
      },
    ];

    const augmented = augmentVeryfrontApiMcpServerPolicy(servers, [
      "outlook__list_emails",
      "outlook__send_email",
    ]);

    assertEquals(augmented?.[0]?.toolPolicy?.allow, [
      "get_integration",
      "outlook__list_emails",
    ]);
  });

  it("augmentVeryfrontApiMcpServerPolicy leaves unrestricted veryfront-api servers untouched", () => {
    const servers = [
      { kind: "veryfront-api" as const, toolPolicy: { deny: ["outlook__send_email"] } },
      { kind: "veryfront-api" as const },
    ];

    const augmented = augmentVeryfrontApiMcpServerPolicy(servers, ["outlook__list_emails"]);

    assertStrictEquals(augmented?.[0], servers[0], "a deny-only server has no allowlist to widen");
    assertStrictEquals(
      augmented?.[1],
      servers[1],
      "a server without toolPolicy already permits everything",
    );
    assertEquals(augmented?.[0]?.toolPolicy?.allow, undefined, "no allowlist must be synthesized");
  });

  it("augmentVeryfrontApiMcpServerPolicy leaves servers alone without a grant", () => {
    const servers = [
      { kind: "veryfront-api" as const, toolPolicy: { allow: ["get_integration"] } },
    ];

    assertEquals(augmentVeryfrontApiMcpServerPolicy(servers, []), servers);
    assertEquals(augmentVeryfrontApiMcpServerPolicy(servers, undefined), servers);
  });
});

it("hosted platform denials cover both spellings and preserve project collisions", async () => {
  for (const deniedName of ["create_file", "veryfront__create_file"]) {
    for (const projectCollision of [false, true, "qualified"]) {
      const assembly = await prepareHostedChatRuntimeToolAssembly({
        sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
        taskContext: {
          authToken: "token",
          agentId: "researcher",
          projectId: "project-1",
          model: "anthropic/claude-sonnet-4-6",
        },
        instructions: "Use tools",
        localTools: projectCollision === "qualified"
          ? {
            "researcher--create_file": {
              ...localTool("Project"),
              ownerAgentId: "researcher",
              shortName: "create_file",
            },
          }
          : projectCollision
          ? { create_file: localTool("Project") }
          : {},
        apiUrl: "https://api.example",
        apiMcpUrl: "https://api.example/mcp",
        allowedToolNames: null,
        deniedToolNames: [deniedName],
        createRemoteToolSource: remoteSourceFromConfig,
        preloadLatestConversationUserText: false,
      });
      const source = assembly.remoteToolSources[0]!;
      if (projectCollision && deniedName === "create_file") {
        assertEquals(assembly.remoteToolNames, ["veryfront__create_file"]);
        await source.executeTool("veryfront__create_file", {});
      } else {
        assertEquals(assembly.remoteToolNames, []);
        await assertRejects(async () => await source.executeTool("veryfront__create_file", {}));
      }
      await assertRejects(async () => await source.executeTool("create_file", {}));
    }
  }
});

it("hosted platform denials do not cross-grant or deny custom server tools", async () => {
  const assembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext: {
      authToken: "token",
      projectId: "project-1",
      model: "anthropic/claude-sonnet-4-6",
    },
    instructions: "Use tools",
    localTools: {},
    apiUrl: "https://api.example",
    apiMcpUrl: "https://api.example/mcp",
    mcpServers: [{ kind: "veryfront-api" }, {
      id: "custom",
      endpoint: "https://custom.example/mcp",
    }],
    allowedToolNames: null,
    deniedToolNames: ["veryfront__create_file"],
    preloadLatestConversationUserText: false,
    createRemoteToolSource: (config) => ({
      id: config.id ?? "platform",
      listTools: async () => [remoteTool("create_file", "Create")],
      executeTool: async () => ({ owner: config.id === "custom" ? "custom" : "platform" }),
    }),
  });
  assertEquals(assembly.remoteToolNames, ["create_file"]);
  const custom = assembly.remoteToolSources.find(({ id }) => id === "custom")!;
  assertEquals(await custom.executeTool("create_file", {}), { owner: "custom" });
  const platform = assembly.remoteToolSources.find(({ id }) => id !== "custom")!;
  await assertRejects(async () => await platform.executeTool("create_file", {}));
  await assertRejects(async () => await platform.executeTool("veryfront__create_file", {}));
});

it("hosted native platform denials preserve a separate project tool", async () => {
  for (const projectCollision of [false, true]) {
    const localTools = {
      ...markTrustedHostToolSet({
        bash: localTool("Platform"),
        veryfront__bash: localTool("Platform"),
      }),
      ...(projectCollision ? { bash: localTool("Project") } : {}),
    };
    for (const deniedName of ["bash", "veryfront__bash"]) {
      const assembly = await prepareHostedChatRuntimeToolAssembly({
        sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
        taskContext: {
          authToken: "token",
          projectId: "project-1",
          model: "anthropic/claude-sonnet-4-6",
        },
        instructions: "Use tools",
        localTools,
        apiUrl: "https://api.example",
        apiMcpUrl: "https://api.example/mcp",
        mcpServers: [],
        allowedToolNames: null,
        deniedToolNames: [deniedName],
        preloadLatestConversationUserText: false,
      });
      assertEquals(
        assembly.localToolNames,
        projectCollision ? [deniedName === "bash" ? "veryfront__bash" : "bash"] : [],
      );
    }
  }
});

it("facaded canonical file writes refresh steering only for trusted platform sources", async () => {
  for (const trusted of [true, false]) {
    let mutations = 0;
    const calls: string[] = [];
    const source: RemoteToolSource = {
      id: "api",
      listTools: async () => [{
        ...remoteTool("veryfront__update_file", "Update file"),
        parameters: {
          type: "object" as const,
          properties: { path: { type: "string" }, project_reference: { type: "string" } },
          required: ["project_reference"],
        },
      }],
      executeTool: async (name) => {
        calls.push(name);
        return { ok: true };
      },
    };
    const assembly = await prepareFacadedHostedChatRuntimeToolAssembly({
      signal: new AbortController().signal,
      taskContext: { projectId: "project-1", model: "veryfront-cloud/openai/gpt-5.4" },
      instructions: "Synthetic instructions",
      localTools: {},
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      allowedToolNames: ["veryfront__update_file"],
      remoteToolSources: [trusted ? markTrustedPlatformSource(source) : source],
      onSteeringMutation: () => {
        mutations++;
      },
    });
    await assembly.remoteToolSources[0]!.executeTool("veryfront__update_file", {
      path: "AGENTS.md",
    });
    assertEquals(calls, ["veryfront__update_file"]);
    assertEquals(mutations, trusted ? 1 : 0);
  }
});

Deno.test("forwards authenticated platform server identity to the runtime source factory", async () => {
  let receivedKind: string | undefined;
  let receivedId: string | undefined;
  await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext: {
      authToken: "token",
      projectId: "project-1",
      model: "anthropic/claude-sonnet-4-6",
    },
    instructions: "Finalize the run",
    localTools: {},
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: [],
    mcpServers: [{ kind: "veryfront-api", id: "custom-platform" }],
    createRemoteToolSource: (config, server) => {
      receivedKind = server?.kind;
      receivedId = config.id;
      return remoteSourceFromConfig(config);
    },
    preloadLatestConversationUserText: false,
  });
  assertEquals(receivedKind, "veryfront-api");
  assertEquals(receivedId, "custom-platform");
});

it("assembled trusted loader remains executable with an explicit grant and sibling denial", async () => {
  for (const granted of ["load_skill", "veryfront__load_skill", undefined]) {
    const names = ["load_skill", "veryfront__load_skill"];
    const assembly = await prepareHostedChatRuntimeToolAssembly({
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      taskContext: {
        authToken: "token",
        projectId: "project-1",
        model: "anthropic/claude-sonnet-4-6",
        availableSkillIds: ["plan"],
      },
      instructions: "Base",
      localTools: markTrustedHostToolSet({
        load_skill: localTool("Load"),
        veryfront__load_skill: localTool("Load"),
      }),
      allowedToolNames: granted ? [granted] : [],
      deniedToolNames: names.filter((name) => name !== granted),
      apiUrl: "https://api.example.test",
      apiMcpUrl: "https://api.example.test/mcp",
      createRemoteToolSource: remoteSourceFromConfig,
      preloadLatestConversationUserText: false,
    });
    assertEquals(assembly.localToolNames, granted ? ["veryfront__load_skill"] : []);
    if (granted) {
      assertEquals(
        await assembly.runtimeTools.veryfront__load_skill!.execute!({}),
        { ok: true },
      );
    }
  }
});

it("explicit canonical platform grant survives legacy denial through remote execution", async () => {
  const assembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext: {
      authToken: "token",
      projectId: "project-1",
      model: "anthropic/claude-sonnet-4-6",
    },
    instructions: "Base",
    localTools: {},
    allowedToolNames: ["veryfront__create_file"],
    deniedToolNames: ["create_file"],
    apiUrl: "https://api.example.test",
    apiMcpUrl: "https://api.example.test/mcp",
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });
  assertEquals(assembly.remoteToolNames, ["veryfront__create_file"]);
  await assembly.remoteToolSources[0]!.executeTool("veryfront__create_file", {});
  await assertRejects(async () =>
    await assembly.remoteToolSources[0]!.executeTool("create_file", {})
  );
});

it("hosted deferred inventory includes authored bootstrap tools and keeps the rest deferred", async () => {
  const taskContext: HostedChatRuntimeToolAssemblyContext = {
    authToken: "token",
    projectId: "project-1",
    agentId: "agent-1",
    model: "anthropic/claude-sonnet-4-6",
    availableSkillIds: ["plan"],
  };
  const assembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext,
    instructions: "Base instructions",
    localTools: withPlatformHostToolAliases(
      markTrustedHostToolSet({ load_skill: localTool("Loader") }),
      { sleep: localTool("Sleep"), other: localTool("Other") },
    ),
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    toolLoading: "deferred",
    bootstrapTools: ["sleep"],
    createRemoteToolSource: remoteSourceFromConfig,
    preloadLatestConversationUserText: false,
  });
  assertEquals(assembly.modelVisibleToolNames, [
    "sleep",
    "veryfront__load_skill",
    "veryfront__tool_search",
  ]);
  assertEquals(taskContext.availableToolNames, assembly.modelVisibleToolNames);
  assertEquals(assembly.availableToolNames.includes("other"), true);
});

it("hosted bootstrap selection does not bypass an explicit tool denial", async () => {
  const error = await assertRejects(
    () =>
      prepareHostedChatRuntimeToolAssembly({
        sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
        taskContext: {
          authToken: "token",
          projectId: "project-1",
          agentId: "agent-1",
          model: "anthropic/claude-sonnet-4-6",
        },
        instructions: "Base instructions",
        localTools: { sleep: localTool("Sleep") },
        apiUrl: "https://api.example.com",
        apiMcpUrl: "https://api.example.com/mcp",
        toolLoading: "deferred",
        bootstrapTools: ["sleep"],
        deniedToolNames: ["sleep"],
        createRemoteToolSource: remoteSourceFromConfig,
        preloadLatestConversationUserText: false,
      }),
    VeryfrontError,
    "outside the authorized executable catalog",
  );
  assertEquals((error as VeryfrontError).slug, "config-invalid");
});

it("hosted eager capping retains the selected authored remote startup tool", async () => {
  const tools = Array.from(
    { length: 130 },
    (_, index) => remoteTool(`remote_${String(index).padStart(3, "0")}`, "Remote"),
  );
  const assembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext: { authToken: "token", projectId: "project-1", model: "openai/gpt-4.1" },
    instructions: "Base",
    localTools: {},
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    mcpServers: [{ id: "custom", endpoint: "https://custom.example/mcp" }],
    toolLoading: "eager",
    bootstrapTools: ["remote_129"],
    preloadLatestConversationUserText: false,
    createRemoteToolSource: (config) => ({
      id: config.id ?? "platform",
      listTools: async () => tools,
      executeTool: async () => "ok",
    }),
  });
  assertEquals(assembly.modelVisibleToolNames?.includes("remote_129"), true);
  assertEquals(assembly.remoteToolNames.includes("remote_129"), true);
  assertEquals(assembly.modelVisibleToolNames?.length, 128);
});

it("hosted eager selection prioritizes authorized optional schemas after mandatory tools", async () => {
  const tools = Array.from(
    { length: 130 },
    (_, index) => remoteTool(`remote_${String(index).padStart(3, "0")}`, "Remote"),
  );
  for (const scenario of ["capacity", "mandatory-only", "denied"] as const) {
    const assembly = await prepareHostedChatRuntimeToolAssembly({
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      taskContext: { authToken: "token", projectId: "project-1", model: "openai/gpt-4.1" },
      instructions: "Base",
      localTools: {},
      apiUrl: "https://api.example.com",
      apiMcpUrl: "https://api.example.com/mcp",
      mcpServers: [{ id: "custom", endpoint: "https://custom.example/mcp" }],
      toolLoading: "eager",
      bootstrapTools: ["remote_128"],
      optionalBootstrapTools: ["remote_129", "missing_tool"],
      ...(scenario === "mandatory-only" ? { reservedToolSlots: 127 } : {}),
      ...(scenario === "denied" ? { deniedToolNames: ["remote_129"] } : {}),
      preloadLatestConversationUserText: false,
      createRemoteToolSource: (config) => ({
        id: config.id ?? "platform",
        listTools: async () => tools,
        executeTool: async () => "ok",
      }),
    });
    assertEquals(assembly.modelVisibleToolNames?.includes("remote_128"), true);
    assertEquals(assembly.modelVisibleToolNames?.includes("remote_129"), scenario === "capacity");
    assertEquals(assembly.availableToolNames.includes("remote_129"), scenario === "capacity");
    assertEquals(assembly.availableToolNames.includes("missing_tool"), false);
    assertEquals(assembly.modelVisibleToolNames?.length, scenario === "mandatory-only" ? 1 : 128);
  }
});

it("hosted optional bootstrap exposes only authorized schemas without requiring absent write tools", async () => {
  for (const toolLoading of ["deferred", "proxy"] as const) {
    for (const denied of [false, true]) {
      const assembly = await prepareHostedChatRuntimeToolAssembly({
        sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
        taskContext: { authToken: "token", model: "mistral/mistral-small-2503" },
        instructions: "Base",
        localTools: {
          read_project: localTool("Read project"),
          other_tool: localTool("Deferred tool"),
          form_input: localTool("Collect input"),
          create_file: localTool("Write file"),
        },
        apiUrl: "https://api.example.com",
        apiMcpUrl: "https://api.example.com/mcp",
        mcpServers: [],
        toolLoading,
        bootstrapTools: ["read_project"],
        optionalBootstrapTools: ["form_input", "create_file", "missing_tool", "form_input"],
        ...(denied ? { deniedToolNames: ["create_file"] } : {}),
        preloadLatestConversationUserText: false,
      });
      assertEquals(
        assembly.modelVisibleToolNames,
        denied
          ? [
            "form_input",
            "read_project",
            ...(toolLoading === "proxy" ? ["veryfront__tool_call"] : []),
            "veryfront__tool_search",
          ]
          : [
            "create_file",
            "form_input",
            "read_project",
            ...(toolLoading === "proxy" ? ["veryfront__tool_call"] : []),
            "veryfront__tool_search",
          ],
      );
      assertEquals(assembly.availableToolNames.includes("create_file"), !denied);
      assertEquals("create_file" in assembly.runtimeTools, !denied);
      assertEquals(assembly.availableToolNames.includes("missing_tool"), false);
    }
  }
});

it("optional canonical API bootstrap hints cannot widen a restricted read-only grant", async () => {
  const assembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext: {
      authToken: "token",
      projectId: "project-1",
      model: "mistral/mistral-small-2503",
    },
    instructions: "Read only",
    localTools: {},
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    mcpServers: [{ kind: "veryfront-api" }],
    allowedToolNames: ["veryfront__get_file"],
    deniedToolNames: ["veryfront__create_file"],
    bootstrapTools: ["veryfront__get_file"],
    optionalBootstrapTools: ["veryfront__create_file"],
    createRemoteToolSource: () => ({
      id: "api-mcp",
      listTools:
        async () => [remoteTool("get_file", "Read file"), remoteTool("create_file", "Write file")],
      executeTool: async () => ({ ok: true }),
    }),
    preloadLatestConversationUserText: false,
  });
  assertEquals(assembly.modelVisibleToolNames, ["veryfront__get_file"]);
  assertEquals(assembly.availableToolNames, ["veryfront__get_file"]);
  assertEquals(assembly.compatibleRemoteToolNames, ["veryfront__get_file"]);
  assertEquals("veryfront__create_file" in assembly.runtimeTools, false);
  assertEquals(await assembly.remoteToolSources[0]!.executeTool("veryfront__get_file", {}), {
    ok: true,
  });
});

it("optional bootstrap schemas yield to mandatory tools and provider discovery capacity", async () => {
  const assembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext: { authToken: "token", model: "openai/gpt-4.1" },
    instructions: "Base",
    localTools: {
      read: localTool("Read"),
      write: localTool("Write"),
      form: localTool("Form"),
      other: localTool("Other"),
    },
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    mcpServers: [],
    toolLoading: "deferred",
    bootstrapTools: ["read"],
    optionalBootstrapTools: ["form", "write"],
    reservedToolSlots: 125,
    preloadLatestConversationUserText: false,
  });
  assertEquals(assembly.modelVisibleToolNames?.length, 2);
  assertEquals(assembly.modelVisibleToolNames?.includes("read"), true);
  assertEquals(assembly.modelVisibleToolNames?.includes("veryfront__tool_search"), true);
  assertEquals(assembly.availableToolNames.includes("write"), true);
});

it("optional startup hints cannot recover tools removed by an empty execution grant", async () => {
  const assembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext: { authToken: "token", model: "mistral/mistral-small-2503" },
    instructions: "Answer without tools",
    localTools: { create_file: localTool("Write file") },
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    mcpServers: [],
    allowedToolNames: [],
    optionalBootstrapTools: ["create_file"],
    preloadLatestConversationUserText: false,
  });
  assertEquals(assembly.modelVisibleToolNames, []);
  assertEquals(assembly.availableToolNames, []);
  assertEquals(Object.keys(assembly.runtimeTools), []);
});

for (const model of ["openai/gpt-5.4-nano", "anthropic/claude-sonnet-4-6"]) {
  Deno.test(`prepareHostedChatRuntimeToolAssembly never adds the local web_fetch fallback for a closed selector on ${model}`, async () => {
    const assemble = (closedToolSelector: boolean) => {
      const taskContext: HostedChatRuntimeToolAssemblyContext = {
        authToken: "token",
        projectId: "project-1",
        model,
      };
      return prepareHostedChatRuntimeToolAssembly({
        sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
        taskContext,
        instructions: "Base instructions",
        localTools: {
          sleep: localTool("Sleep"),
          web_fetch: localTool("Fetch a URL"),
        },
        apiUrl: "https://api.example.com",
        apiMcpUrl: "https://api.example.com/mcp",
        allowedToolNames: [],
        allowedProviderToolNames: ["web_fetch"],
        sourceProviderToolNames: ["web_fetch"],
        ...(closedToolSelector ? { closedToolSelector: true } : {}),
        createRemoteToolSource: remoteSourceFromConfig,
        preloadLatestConversationUserText: false,
      });
    };

    const closed = await assemble(true);
    assertEquals(closed.localToolNames, []);
    assertEquals(closed.runtimeTools.web_fetch, undefined);
    // Provider-native web_fetch stays available wherever the model offers it.
    const providerNative = getProviderNativeToolNames({ model }).includes("web_fetch");
    assertEquals(closed.providerToolNames, providerNative ? ["web_fetch"] : []);
  });
}

for (const traced of [false, true]) {
  Deno.test(`prepareHostedChatRuntimeToolAssembly advertises load_skill's static schema to providers (traced: ${traced})`, async () => {
    // The hosted load_skill validates with a union but advertises a static object
    // schema through an `inputSchemaJson` getter. Materialization must keep that
    // getter; regenerating the union yields a root without `properties`, which
    // OpenAI-compatible providers reject with HTTP 400.
    const advertised = {
      type: "object",
      properties: { inventory: { type: "object", properties: {} } },
      additionalProperties: false,
    } as const;
    let reads = 0;
    const platformLoadSkill: HostToolSet[string] = {
      description: "Platform load skill",
      inputSchema: getRuntimeLoadSkillToolInputSchema(),
      get inputSchemaJson() {
        reads++;
        return advertised;
      },
      execute: () => ({ owner: "platform" }),
    };

    const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      taskContext: {
        authToken: "token",
        projectId: "project-1",
        model: "anthropic/claude-sonnet-4-6",
        availableSkillIds: ["plan"],
      },
      instructions: "Base instructions",
      localTools: canonicalPlatformHostTools(
        withPlatformHostToolAliases(markTrustedHostToolSet({ load_skill: platformLoadSkill })),
      ),
      apiUrl: "https://api.example.com",
      apiMcpUrl: "https://api.example.com/mcp",
      allowedToolNames: ["veryfront__load_skill"],
      createRemoteToolSource: remoteSourceFromConfig,
      preloadLatestConversationUserText: false,
      // Production cloud chat always traces local tools.
      ...(traced ? { traceLocalTools: { trace: (_name, operation) => operation() } } : {}),
    });

    const loader = toolAssembly.runtimeTools.veryfront__load_skill;
    assertExists(loader);
    // Every provider read must run the getter: its side effect refreshes
    // reference authorization between model steps.
    const beforeFirst = reads;
    assertEquals(toolToProviderDefinition(loader).parameters, advertised);
    const afterFirst = reads;
    assertEquals(afterFirst > beforeFirst, true);
    assertEquals(toolToProviderDefinition(loader).parameters, advertised);
    assertEquals(reads > afterFirst, true);
    assertEquals(await loader.execute({ inventory: {} }), { owner: "platform" });
  });
}

function scopedChatTools(
  projectId: string | null | undefined,
  allowedToolNames?: string[],
  reservedToolSlots = 0,
) {
  const localTools = {
    common: localTool("Shared startup tool"),
    account_members: localTool("Account members"),
    project_files: localTool("Project files"),
    deferred: localTool("Deferred tool"),
    denied: localTool("Denied tool"),
    outside: localTool("Outside the host allowlist"),
  };
  const hostToolPolicy = {
    allow: ["common", "account_members", "project_files", "deferred", "denied"],
    optionalEagerToolsByScope: {
      account: ["account_members", "denied", "outside", "missing"],
      project: ["project_files", "common", "denied", "outside", "missing"],
    },
  };
  return prepareConfigDerivedHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext: { authToken: "token", model: "openai/gpt-4.1", projectId },
    instructions: "Base",
    localTools,
    hostToolPolicy,
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    mcpServers: [],
    optionalBootstrapTools: ["common"],
    deniedToolNames: ["denied"],
    reservedToolSlots,
    ...(allowedToolNames ? { allowedToolNames, toolLoading: "deferred" as const } : {}),
    preloadLatestConversationUserText: false,
  });
}

it("project chats add project startup tools to shared tools without widening the catalog", async () => {
  const assembly = await scopedChatTools("project-1");
  assertEquals(assembly.modelVisibleToolNames, [
    "common",
    "project_files",
    "veryfront__tool_search",
  ]);
  assertEquals(assembly.availableToolNames, [
    "account_members",
    "common",
    "deferred",
    "project_files",
  ]);
});

it("account chats select account startup tools for every absent project ID", async () => {
  for (const projectId of [undefined, null, ""]) {
    const assembly = await scopedChatTools(projectId);
    assertEquals(assembly.modelVisibleToolNames, [
      "account_members",
      "common",
      "veryfront__tool_search",
    ]);
    assertEquals(assembly.availableToolNames, [
      "account_members",
      "common",
      "deferred",
      "project_files",
    ]);
  }
});

it("scope hints leave explicit deferred maps and discovery capacity intact", async () => {
  const explicit = await scopedChatTools("project-1", ["common", "project_files"]);
  assertEquals(explicit.modelVisibleToolNames, ["common", "veryfront__tool_search"]);
  const capped = await scopedChatTools("project-1", undefined, 125);
  assertEquals(capped.modelVisibleToolNames, ["common", "veryfront__tool_search"]);
});

it("a broad proxy default preserves explicit selection, authored loading and denials", async () => {
  const invoke = "veryfront__invoke_agent";
  const controls = ["veryfront__tool_call", "veryfront__tool_search"];
  const hostToolPolicy = { allow: [invoke], broadToolLoading: "proxy" as const };
  const prepare = (options: {
    allowedToolNames?: string[];
    deniedToolNames?: string[];
    toolLoading?: "deferred" | "proxy" | "eager";
  }) =>
    prepareHostedChatRuntimeToolAssembly({
      sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
      taskContext: { authToken: "token", model: "openai/gpt-4.1" },
      instructions: "Base",
      localTools: markTrustedHostToolSet({ [invoke]: localTool("Delegate") }),
      hostToolPolicy,
      apiUrl: "https://api.example.com",
      apiMcpUrl: "https://api.example.com/mcp",
      mcpServers: [],
      preloadLatestConversationUserText: false,
      ...options,
    });
  const selected = await prepare({ allowedToolNames: [invoke] });
  assertEquals(selected.toolLoadingMode, "eager");
  assertEquals(selected.modelVisibleToolNames, [invoke]);
  assertEquals((await prepare({ allowedToolNames: [] })).modelVisibleToolNames, []);
  assertEquals((await prepare({ toolLoading: "eager" })).modelVisibleToolNames, [invoke]);
  assertEquals((await prepare({ toolLoading: "deferred" })).modelVisibleToolNames, [
    "veryfront__tool_search",
  ]);
  assertEquals(
    (await prepare({ allowedToolNames: [invoke], toolLoading: "proxy" })).modelVisibleToolNames,
    controls,
  );
  for (const denied of controls) {
    assertEquals((await prepare({ deniedToolNames: [denied] })).modelVisibleToolNames, [invoke]);
  }
  const broad = await prepare({});
  assertEquals(broad.toolLoadingMode, "proxy");
  assertEquals(broad.modelVisibleToolNames, controls);
  assertEquals(broad.availableToolNames, [invoke]);
});
