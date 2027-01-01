import { runWithVeryfrontCloudContext } from "#veryfront/provider/veryfront-cloud/context.ts";
import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import type { AgentConfig } from "#veryfront/agent/types.ts";
import { type Tool } from "#veryfront/tool";
import { toolRegistry } from "#veryfront/tool/registry.ts";
import { clearMCPRegistry, registerTool } from "#veryfront/mcp";
import { createEphemeralAgent } from "#veryfront/agent/factory.ts";
import { getAvailableTools } from "#veryfront/agent/runtime/tool-helpers.ts";
import { getRuntimeRemoteToolSources } from "#veryfront/agent/runtime/mcp-server-tool-sources.ts";
import {
  getRuntimeAllowedRemoteTools,
  resolveRuntimeToolLoading,
} from "#veryfront/agent/runtime/runtime-tool-config.ts";
import { markRemoteToolProvenance } from "#veryfront/tool/remote-tool-provenance.ts";
import {
  applyAgUiRuntimeRestrictions,
  applyAgUiRuntimeRestrictionsForModel,
  hasAgUiRuntimeRestrictions,
} from "./runtime-restrictions.ts";

function createConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    id: "researcher",
    system: "Answer directly.",
    model: "anthropic/claude-sonnet-4-6",
    tools: { web_search: true, delete_project: true },
    providerTools: ["web_fetch"],
    delegates: ["writer"],
    skills: true,
    maxSteps: 20,
    mcpServers: [{ kind: "veryfront-api" }],
    ...overrides,
  } as AgentConfig;
}

function registerVisibleTestTool(id: string): void {
  registerTool(id, {
    id,
    type: "function",
    description: `${id} test tool`,
    inputSchema: { type: "object", properties: {} },
    execute: () => Promise.resolve({ ok: true }),
  } as unknown as Tool);
}

describe("agent/ag-ui/runtime-restrictions", () => {
  beforeEach(() => {
    clearMCPRegistry();
    for (const id of ["web_search", "web_fetch", "read_file", "load_skill"]) {
      registerVisibleTestTool(id);
    }
  });

  afterEach(() => clearMCPRegistry());

  it("retains allowed native search for an omitted direct model without fixing the runtime model", () => {
    const restricted = applyAgUiRuntimeRestrictionsForModel(
      createConfig({ model: undefined, tools: true, providerTools: ["web_search"] }),
      { allowedTools: ["web_search"] },
    );
    assertEquals(restricted.providerTools, ["web_search"]);
    assertEquals(restricted.model, undefined);
    assertEquals(restricted.tools, {});
  });

  it("classifies an omitted hosted default within the current request context", async () => {
    await runWithVeryfrontCloudContext(
      { apiToken: "vf_test", projectSlug: "test-project" },
      () => {
        const restricted = applyAgUiRuntimeRestrictionsForModel(
          createConfig({ model: undefined, tools: true, providerTools: ["web_search"] }),
          { allowedTools: ["web_search"] },
        );
        // The hosted Mistral default has no native search; preserve the local tool.
        assertEquals(restricted.tools, { web_search: true });
        assertEquals(restricted.model, undefined);
        return Promise.resolve();
      },
    );
  });

  it("reports whether a restriction set narrows anything", () => {
    assertEquals(hasAgUiRuntimeRestrictions(undefined), false);
    assertEquals(hasAgUiRuntimeRestrictions({}), false);
    assertEquals(hasAgUiRuntimeRestrictions({ maxSteps: 2 }), true);
    assertEquals(hasAgUiRuntimeRestrictions({ allowedTools: [] }), true);
  });

  it("keeps an authored no-tools selector closed under a wider run allowlist", () => {
    const restricted = applyAgUiRuntimeRestrictions(
      createConfig({
        tools: false,
        knowledge: true,
        providerTools: ["web_fetch", "unsupported_native"],
      }),
      {
        allowedTools: [
          "web_fetch",
          "unsupported_native",
          "veryfront__load_skill",
          "veryfront__search_knowledge",
          "agent_writer",
        ],
      },
    );

    assertEquals(restricted.tools, false);
    assertEquals(restricted.providerTools, ["web_fetch"]);
    assertEquals(createEphemeralAgent(restricted).config.tools, false);
  });

  it("keeps only allowlisted configured tools", () => {
    const restricted = applyAgUiRuntimeRestrictions(createConfig(), {
      allowedTools: ["web_search"],
    });

    assertEquals(restricted.tools, { web_search: true });
    assertEquals(restricted.providerTools, []);
    assertEquals(restricted.delegates, []);
    assertEquals(restricted.mcpServers, []);
    assertEquals(restricted.skills, false);
  });

  it("matches an aliased remote tool by its canonical provenance", () => {
    const aliasedTool = markRemoteToolProvenance(
      { id: "email_search" },
      "gmail__search_emails",
    );
    const restricted = applyAgUiRuntimeRestrictions(
      createConfig({
        tools: { email_search: aliasedTool } as unknown as AgentConfig["tools"],
      }),
      { allowedTools: ["gmail__search_emails"] },
    );

    assertEquals(
      restricted.tools,
      { email_search: aliasedTool } as unknown as AgentConfig["tools"],
    );
    assertEquals(getRuntimeAllowedRemoteTools(restricted), ["gmail__search_emails"]);
  });

  it("authorizes no tools for an empty allowlist", () => {
    const restricted = applyAgUiRuntimeRestrictions(createConfig(), { allowedTools: [] });

    assertEquals(restricted.tools, {});
    assertEquals(restricted.providerTools, []);
    assertEquals(restricted.delegates, []);
    assertEquals(restricted.mcpServers, []);
    assertEquals(restricted.skills, false);
  });

  it("replaces an unrestricted tool catalog with the allowlisted names", () => {
    const restricted = applyAgUiRuntimeRestrictions(createConfig({ tools: true }), {
      allowedTools: ["web_search", "read_file"],
    });

    assertEquals(restricted.tools, { web_search: true, read_file: true });
  });

  it("resolves an owner-scoped short name in an unrestricted catalog", () => {
    registerTool("researcher--fetch-paper", {
      id: "researcher--fetch-paper",
      shortName: "fetch-paper",
      ownerAgentId: "researcher",
      type: "function",
      description: "Fetch a paper",
      inputSchema: { type: "object", properties: {} },
      execute: () => Promise.resolve({ ok: true }),
    } as unknown as Tool);

    const restricted = applyAgUiRuntimeRestrictions(createConfig({ tools: true }), {
      allowedTools: ["fetch-paper"],
    });

    assertEquals(restricted.tools, { "fetch-paper": true });
  });

  it("preserves deferred tool loading when replacing an unrestricted catalog", () => {
    // Replacing `tools: true` with an explicit map must not flip the run from
    // deferred to eager loading, or a restricted run would send every
    // allowlisted schema on the first provider call instead of exposing
    // `veryfront__tool_search`.
    const restricted = applyAgUiRuntimeRestrictions(createConfig({ tools: true }), {
      allowedTools: ["web_search", "read_file"],
    });

    assertEquals(resolveRuntimeToolLoading(restricted), {
      mode: "deferred",
      provenance: "host-runtime-binding",
    });
  });

  it("keeps eager loading for an authored explicit tool map", () => {
    const restricted = applyAgUiRuntimeRestrictions(createConfig(), {
      allowedTools: ["web_search"],
    });

    assertEquals(resolveRuntimeToolLoading(restricted).mode, "eager");
  });

  it("keeps provider-native tool names out of the generated local selector", () => {
    const restricted = applyAgUiRuntimeRestrictions(
      createConfig({ tools: true, providerTools: ["web_fetch"] }),
      { allowedTools: ["web_fetch", "read_file"] },
    );

    // The runtime resolves every `true` entry against the tool registries and
    // throws `Unknown tool reference` for a provider-native name, so the
    // allowed provider tool travels in `providerTools` alone.
    assertEquals(restricted.tools, { read_file: true });
    assertEquals(restricted.providerTools, ["web_fetch"]);
  });

  it("preserves a colliding local selector when the model lacks the provider tool", () => {
    const restricted = applyAgUiRuntimeRestrictions(
      createConfig({
        model: "google/gemini-3.5-flash",
        tools: true,
        providerTools: ["web_search"],
      }),
      { allowedTools: ["web_search"] },
    );

    assertEquals(restricted.tools, { web_search: true });
    assertEquals(restricted.providerTools, ["web_search"]);
  });

  it("computes provider collisions from the request model override", () => {
    const restricted = applyAgUiRuntimeRestrictionsForModel(
      createConfig({
        model: "anthropic/claude-sonnet-4-6",
        tools: true,
        providerTools: ["web_fetch"],
      }),
      { allowedTools: ["web_fetch"] },
      "google/gemini-3.5-flash",
    );

    assertEquals(restricted.tools, { web_fetch: true });
    assertEquals(restricted.providerTools, ["web_fetch"]);
  });

  it("leaves no remote tool source reachable for an allowlisted unresolved tool", () => {
    // An absent `mcpServers` makes `getRuntimeRemoteToolSources` synthesize an
    // implicit Veryfront API server for boolean tool references no local
    // registry resolves, which would hand the run a same-named platform tool it
    // was never configured with.
    const restricted = applyAgUiRuntimeRestrictions(
      createConfig({ tools: true, providerTools: undefined, mcpServers: undefined }),
      { allowedTools: ["not_in_any_registry"] },
    );

    assertEquals(restricted.tools, {});
    assertEquals(getRuntimeRemoteToolSources(restricted), []);
  });

  it("preserves an explicitly configured MCP source behind the allowlist", () => {
    const mcpServer = {
      id: "docs",
      transport: { type: "http" as const, url: "https://docs.example.test/mcp" },
      toolPolicy: { allow: ["search_docs", "delete_project"] },
    };
    const restricted = applyAgUiRuntimeRestrictions(
      createConfig({
        tools: { search_docs: true, delete_project: true },
        providerTools: undefined,
        mcpServers: [mcpServer],
      }),
      { allowedTools: ["search_docs"] },
    );

    assertEquals(restricted.tools, { search_docs: true });
    assertEquals(restricted.mcpServers, [{
      ...mcpServer,
      toolPolicy: { allow: ["search_docs"] },
    }]);
    assertEquals(getRuntimeAllowedRemoteTools(restricted), ["search_docs"]);
    assertEquals(getRuntimeRemoteToolSources(restricted)?.length, 1);
  });

  it("does not widen an explicit selector with catalog-only MCP candidates", () => {
    const selectors: Array<Record<string, boolean>> = [{ search_docs: false }, {}];
    for (const tools of selectors) {
      const restricted = applyAgUiRuntimeRestrictions(
        createConfig({
          tools,
          providerTools: undefined,
          mcpServers: [{
            id: "docs",
            transport: { type: "http", url: "https://docs.example.test/mcp" },
          }],
        }),
        { allowedTools: ["search_docs"] },
      );

      assertEquals(restricted.tools, tools);
      assertEquals(restricted.mcpServers, []);
      assertEquals(getRuntimeAllowedRemoteTools(restricted), []);
    }
  });

  it("preserves an allowlisted MCP candidate from a tools-true catalog", () => {
    const mcpServer = {
      id: "docs",
      transport: { type: "http" as const, url: "https://docs.example.test/mcp" },
      toolPolicy: { allow: ["search_docs", "delete_project"] },
    };
    const restricted = applyAgUiRuntimeRestrictions(
      createConfig({
        tools: true,
        providerTools: undefined,
        mcpServers: [mcpServer],
      }),
      { allowedTools: ["search_docs"] },
    );

    assertEquals(restricted.tools, {});
    assertEquals(restricted.mcpServers, [{
      ...mcpServer,
      toolPolicy: { allow: ["search_docs"] },
    }]);
    assertEquals(getRuntimeAllowedRemoteTools(restricted), ["search_docs"]);
  });

  it("preserves an explicitly allowlisted first-party MCP candidate", () => {
    const restricted = applyAgUiRuntimeRestrictions(
      createConfig({
        tools: true,
        providerTools: undefined,
        mcpServers: [{
          kind: "veryfront-api",
          toolPolicy: { allow: ["get_file", "delete_project"] },
        }],
      }),
      { allowedTools: ["get_file"] },
    );

    assertEquals(restricted.tools, {});
    assertEquals(restricted.mcpServers, [{
      kind: "veryfront-api",
      toolPolicy: { allow: ["get_file"] },
    }]);
    assertEquals(getRuntimeAllowedRemoteTools(restricted), ["get_file"]);
  });

  it("keeps a policy-free MCP candidate optional until discovery", () => {
    const restricted = applyAgUiRuntimeRestrictions(
      createConfig({
        tools: true,
        providerTools: undefined,
        mcpServers: [{ kind: "veryfront-api" }],
      }),
      { allowedTools: ["get_file"] },
    );

    assertEquals(restricted.tools, {});
    assertEquals(restricted.mcpServers, [{
      kind: "veryfront-api",
      toolPolicy: { allow: ["get_file"] },
    }]);
    assertEquals(getRuntimeAllowedRemoteTools(restricted), ["get_file"]);
  });

  it("keeps an MCP fallback when the request provider does not support the colliding native tool", () => {
    toolRegistry.delete("web_fetch");
    const mcpServer = {
      id: "docs",
      transport: { type: "http" as const, url: "https://docs.example.test/mcp" },
      toolPolicy: { allow: ["web_fetch"] },
    };
    const restricted = applyAgUiRuntimeRestrictionsForModel(
      createConfig({
        model: "anthropic/claude-sonnet-4-6",
        tools: true,
        providerTools: ["web_fetch"],
        mcpServers: [mcpServer],
      }),
      { allowedTools: ["web_fetch"] },
      "hosted/model-without-native-tools",
    );

    assertEquals(restricted.tools, {});
    assertEquals(restricted.mcpServers, [{
      ...mcpServer,
      toolPolicy: { allow: ["web_fetch"] },
    }]);
    assertEquals(getRuntimeAllowedRemoteTools(restricted), ["web_fetch"]);
  });

  it("keeps a policy-free MCP fallback when the request provider lacks the native tool", () => {
    toolRegistry.delete("web_fetch");
    const mcpServer = {
      id: "docs",
      transport: { type: "http" as const, url: "https://docs.example.test/mcp" },
    };
    const restricted = applyAgUiRuntimeRestrictionsForModel(
      createConfig({
        model: "anthropic/claude-sonnet-4-6",
        tools: true,
        providerTools: ["web_fetch"],
        mcpServers: [mcpServer],
      }),
      { allowedTools: ["web_fetch"] },
      "hosted/model-without-native-tools",
    );

    assertEquals(restricted.tools, {});
    assertEquals(restricted.mcpServers, [{
      ...mcpServer,
      toolPolicy: { allow: ["web_fetch"] },
    }]);
    assertEquals(getRuntimeAllowedRemoteTools(restricted), ["web_fetch"]);
  });

  it("produces an empty intersection when an optional MCP candidate is unavailable", async () => {
    const restricted = applyAgUiRuntimeRestrictions(
      createConfig({
        tools: true,
        providerTools: undefined,
        mcpServers: [{
          id: "docs",
          transport: { type: "http", url: "https://docs.example.test/mcp" },
        }],
      }),
      { allowedTools: ["missing_docs_tool"] },
    );

    const definitions = await getAvailableTools(restricted.tools, {
      includeIntegrationTools: false,
      allowedRemoteToolNames: getRuntimeAllowedRemoteTools(restricted),
      remoteToolSources: [{
        id: "docs",
        listTools: () => Promise.resolve([]),
        executeTool: () => Promise.reject(new Error("unavailable")),
      }],
    });

    assertEquals(definitions, []);
  });

  it("does not treat reserved delegation as a policy-free MCP candidate", () => {
    const restricted = applyAgUiRuntimeRestrictions(
      createConfig({
        tools: true,
        delegates: undefined,
        providerTools: undefined,
        mcpServers: [{ kind: "veryfront-api" }],
      }),
      { allowedTools: ["invoke_agent"] },
    );

    assertEquals(restricted.tools, {});
    assertEquals(restricted.mcpServers, []);
  });

  it("retains a concrete local invoke_agent tool without reconstructing delegation", () => {
    registerVisibleTestTool("invoke_agent");
    const registered = toolRegistry.get("invoke_agent");
    const restricted = applyAgUiRuntimeRestrictions(
      createConfig({
        tools: true,
        delegates: undefined,
        providerTools: undefined,
        mcpServers: undefined,
      }),
      { allowedTools: ["invoke_agent"] },
    );

    assertEquals(
      (restricted.tools as Record<string, unknown>).invoke_agent === registered,
      true,
    );
  });

  it("does not add generic delegation to a tools-true source agent", () => {
    const restricted = applyAgUiRuntimeRestrictions(
      createConfig({ tools: true, delegates: undefined, mcpServers: undefined }),
      { allowedTools: ["invoke_agent"] },
    );

    assertEquals(restricted.tools, {});
  });

  it("does not regrant explicitly denied delegate tools", () => {
    const restricted = applyAgUiRuntimeRestrictions(
      createConfig({
        tools: { agent_writer: false },
        delegates: ["writer"],
      }),
      { allowedTools: ["agent_writer"] },
    );

    assertEquals(restricted.delegates, ["writer"]);
    assertEquals(restricted.tools, { agent_writer: false });
  });

  it("keeps allowlisted provider tools, delegates, and skills", () => {
    const restricted = applyAgUiRuntimeRestrictions(createConfig(), {
      allowedTools: ["web_fetch", "agent_writer", "load_skill"],
    });

    assertEquals(restricted.providerTools, ["web_fetch"]);
    assertEquals(restricted.delegates, ["writer"]);
    assertEquals(restricted.skills, true);
  });

  it("explicitly disables skill infrastructure tools outside the allowlist", () => {
    // With skills enabled, the factory injects the whole `load_skill` family
    // unless an entry is explicitly `false`, so removing the names from the
    // tool map is not enough to keep them out of the rebuilt agent.
    const restricted = applyAgUiRuntimeRestrictions(createConfig({ tools: true }), {
      allowedTools: ["load_skill"],
    });

    assertEquals(restricted.skills, true);
    assertEquals(restricted.tools, {
      load_skill: true,
      veryfront__load_skill: true,
      load_skill_reference: false,
      execute_skill_script: false,
      veryfront__load_skill_reference: false,
      veryfront__execute_skill_script: false,
    });
  });

  it("keeps the factory from injecting non-allowlisted skill tools into the rebuilt agent", () => {
    // End to end against the factory: `resolveToolsConfiguration` injects the
    // whole skill family for a skills-enabled agent unless an entry is
    // explicitly `false`, so the rebuilt ephemeral agent must carry the
    // stamped denials, not just a narrowed name list.
    const restrictedAgent = createEphemeralAgent(
      applyAgUiRuntimeRestrictions(createConfig({ tools: true }), {
        allowedTools: ["load_skill"],
      }),
    );

    const tools = (restrictedAgent.config.tools ?? {}) as Record<string, unknown>;
    assertEquals(Object.keys(tools).sort(), [
      "execute_skill_script",
      "load_skill_reference",
      "veryfront__execute_skill_script",
      "veryfront__load_skill",
      "veryfront__load_skill_reference",
    ]);
    assertEquals(tools.load_skill, undefined);
    assertEquals(tools.load_skill_reference, false);
    assertEquals(tools.execute_skill_script, false);
    assertEquals(typeof tools.veryfront__load_skill, "object");
    assertEquals(tools.veryfront__load_skill_reference, false);
    assertEquals(tools.veryfront__execute_skill_script, false);
  });

  it("disables non-allowlisted skill tools even when the config declares no tools", () => {
    const restricted = applyAgUiRuntimeRestrictions(createConfig({ tools: undefined }), {
      allowedTools: ["load_skill", "load_skill_reference"],
    });

    assertEquals(restricted.skills, true);
    assertEquals(restricted.tools, {
      execute_skill_script: false,
      load_skill: true,
      load_skill_reference: true,
      veryfront__execute_skill_script: false,
      veryfront__load_skill: true,
      veryfront__load_skill_reference: true,
    });
  });

  it("keeps canonical skill infrastructure denied outside the allowlist", () => {
    const restrictedAgent = createEphemeralAgent(
      applyAgUiRuntimeRestrictions(createConfig({ tools: true }), {
        allowedTools: ["veryfront__load_skill"],
      }),
    );

    const tools = (restrictedAgent.config.tools ?? {}) as Record<string, unknown>;
    assertEquals(restrictedAgent.config.skills, true);
    assertEquals(tools.load_skill, undefined);
    assertEquals(tools.load_skill_reference, false);
    assertEquals(tools.execute_skill_script, false);
    assertEquals(typeof tools.veryfront__load_skill, "object");
    assertEquals(tools.veryfront__load_skill_reference, false);
    assertEquals(tools.veryfront__execute_skill_script, false);
  });

  it("preserves an explicit legacy loader denial under a canonical ceiling", () => {
    const restrictedAgent = createEphemeralAgent(
      applyAgUiRuntimeRestrictions(
        createConfig({ tools: { load_skill: false } }),
        { allowedTools: ["veryfront__load_skill"] },
      ),
    );

    const tools = (restrictedAgent.config.tools ?? {}) as Record<string, unknown>;
    assertEquals(restrictedAgent.config.skills, false);
    assertEquals(tools.load_skill, false);
    assertEquals(tools.veryfront__load_skill, false);
  });

  it("allows an explicit canonical loader grant beside a legacy denial", () => {
    const restrictedAgent = createEphemeralAgent(
      applyAgUiRuntimeRestrictions(
        createConfig({ tools: { load_skill: false, veryfront__load_skill: true } }),
        { allowedTools: ["veryfront__load_skill"] },
      ),
    );

    const tools = restrictedAgent.config.tools;
    assert(tools !== undefined && typeof tools !== "boolean");
    assertEquals(restrictedAgent.config.skills, true);
    assertEquals(tools.load_skill, false);
    assertEquals(typeof tools.veryfront__load_skill, "object");
  });

  it("does not treat an inherited canonical loader grant as configured", () => {
    const sourceTools = { load_skill: false };
    Object.setPrototypeOf(sourceTools, { veryfront__load_skill: true });
    const restricted = applyAgUiRuntimeRestrictions(
      createConfig({ tools: sourceTools }),
      { allowedTools: ["veryfront__load_skill"] },
    );
    assertEquals(restricted.skills, false);
    const tools = restricted.tools;
    assert(tools !== undefined && typeof tools !== "boolean");
    assertEquals(tools.veryfront__load_skill, false);
  });

  it("keeps a concrete canonical loader binding beside a legacy denial", () => {
    const canonicalLoader = toolRegistry.get("load_skill");
    assert(canonicalLoader !== undefined);
    const restricted = applyAgUiRuntimeRestrictions(
      createConfig({
        tools: { load_skill: false, veryfront__load_skill: canonicalLoader },
      }),
      { allowedTools: ["veryfront__load_skill"] },
    );

    const tools = restricted.tools;
    assert(tools !== undefined && typeof tools !== "boolean");
    assertEquals(restricted.skills, true);
    assertEquals(tools.load_skill, false);
    assertEquals(tools.veryfront__load_skill, canonicalLoader);
  });

  it("disables skills when only non-loader canonical skill tools are allowed", () => {
    const restricted = applyAgUiRuntimeRestrictions(createConfig({ tools: true }), {
      allowedTools: ["veryfront__execute_skill_script"],
    });

    assertEquals(restricted.skills, false);
    assertEquals(restricted.tools, {});
  });

  it("never raises the configured step bound", () => {
    assertEquals(
      applyAgUiRuntimeRestrictions(createConfig({ maxSteps: 20 }), { maxSteps: 2 }).maxSteps,
      2,
    );
    assertEquals(
      applyAgUiRuntimeRestrictions(createConfig({ maxSteps: 1 }), { maxSteps: 5 }).maxSteps,
      1,
    );
    assertEquals(
      applyAgUiRuntimeRestrictions(createConfig({ maxSteps: undefined }), { maxSteps: 3 }).maxSteps,
      3,
    );
  });

  it("caps an unconfigured agent at the runtime default step limit", () => {
    // Without a configured bound the agent still runs at the 20-step runtime
    // default, so a larger requested ceiling must not widen the run past it.
    assertEquals(
      applyAgUiRuntimeRestrictions(createConfig({ maxSteps: undefined }), { maxSteps: 50 })
        .maxSteps,
      20,
    );
  });

  it("narrows an enabled edge step limit to the ceiling", () => {
    // `computeMaxSteps` prefers an enabled edge limit over the top-level
    // bound, so the ceiling must narrow both.
    const restricted = applyAgUiRuntimeRestrictions(
      createConfig({ maxSteps: 20, edge: { enabled: true, maxSteps: 20 } } as Partial<AgentConfig>),
      { maxSteps: 2 },
    );

    assertEquals(restricted.maxSteps, 2);
    assertEquals(restricted.edge, { enabled: true, maxSteps: 2 });

    const disabledEdge = applyAgUiRuntimeRestrictions(
      createConfig({ edge: { enabled: false, maxSteps: 20 } } as Partial<AgentConfig>),
      { maxSteps: 2 },
    );

    // A disabled edge limit never reaches `computeMaxSteps`, so it stays.
    assertEquals(disabledEdge.edge, { enabled: false, maxSteps: 20 });
  });

  // The tampered-reflection-intrinsics test mutates shared global intrinsics,
  // so it lives in tests/integration/agent/ag-ui-runtime-restrictions-intrinsics.test.ts
  // to keep this unit hermetic.

  it("retains scoped framework knowledge only when the tool ceiling allows it", () => {
    const allowed = applyAgUiRuntimeRestrictions(
      createConfig({ tools: true, knowledge: "knowledge/public/**" }),
      { allowedTools: ["veryfront__search_knowledge"] },
    );
    const allowedTools = allowed.tools;
    if (typeof allowedTools === "boolean" || allowedTools === undefined) {
      throw new Error("Expected explicit restricted tool map");
    }
    assertEquals(typeof allowedTools.veryfront__search_knowledge, "object");

    const denied = applyAgUiRuntimeRestrictions(
      createConfig({ tools: true, knowledge: "knowledge/public/**" }),
      { allowedTools: [] },
    );
    assertEquals(denied.tools, {});
  });

  it("leaves the tool surface alone when only the step bound is restricted", () => {
    const config = createConfig();
    const restricted = applyAgUiRuntimeRestrictions(config, { maxSteps: 2 });

    assertEquals(restricted.tools, config.tools);
    assertEquals(restricted.providerTools, config.providerTools);
    assertEquals(restricted.mcpServers, config.mcpServers);
    assertEquals(restricted.skills, true);
  });
});
