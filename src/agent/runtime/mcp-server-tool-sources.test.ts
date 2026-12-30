import { prepareHostedChatRuntimeToolAssembly } from "#veryfront/agent/hosted/chat-runtime-tool-assembly.ts";
import {
  createAgentKnowledgeSource,
  createAgentKnowledgeTool,
} from "#veryfront/agent/runtime/knowledge-tools.ts";
import { executeConfiguredTool } from "#veryfront/agent/runtime/tool-helpers.ts";
import { agent } from "#veryfront/agent";
import { markTrustedPlatformSource } from "#veryfront/tool/platform-source-provenance.ts";
import { listProjectScopedRemoteToolNames } from "#veryfront/tool/project-scoped-remote-tools.ts";
import {
  assertEquals,
  assertExists,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { it } from "#veryfront/testing/bdd.ts";
import type {
  RemoteMCPToolSourceConfig,
  RemoteToolSource,
  ToolDefinition,
  ToolExecutionContext,
} from "#veryfront/tool";
import {
  bindRuntimeRemoteToolSourcesToCredentialOwner,
  constrainRuntimeRemoteToolSources,
  delegatedRuntimeRemoteToolSources,
  getRequestedUnresolvedBooleanToolNames,
  getRuntimeRemoteToolSources,
  getRuntimeUnavailableOptionalRemoteTools,
  markBootstrapIdentityRemoteToolSource,
  type RuntimeRemoteToolConfig,
  VERYFRONT_API_MCP_SOURCE_ID,
  VERYFRONT_STUDIO_MCP_SOURCE_ID,
} from "./mcp-server-tool-sources.ts";
import { CONFIG_INVALID, VeryfrontError } from "#veryfront/errors";
import { runWithExactRuntimeRemoteToolSources } from "./remote-tool-source-context.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { scriptedModel } from "./model-runtime.test-helpers.ts";

Deno.test("getRequestedUnresolvedBooleanToolNames keeps legacy delegation local", () => {
  assertEquals(
    getRequestedUnresolvedBooleanToolNames({
      tools: { get_file: true, invoke_agent: true },
      agentId: "orchestrator",
    }),
    ["get_file"],
  );
});

it("getRequestedUnresolvedBooleanToolNames does not request tools already available locally", () => {
  assertEquals(
    getRequestedUnresolvedBooleanToolNames({
      tools: { get_file: true, sleep: true },
      agentId: "a",
    }),
    ["get_file", "sleep"],
    "without availableToolNames every unregistered boolean tool is still requested",
  );
  assertEquals(
    getRequestedUnresolvedBooleanToolNames({
      tools: { get_file: true, sleep: true },
      agentId: "a",
      availableToolNames: ["get_file"],
    }),
    ["sleep"],
    "a tool already provided locally must not be requested from the remote Veryfront MCP server",
  );
});

type FetchCall = {
  url: string;
  init: RequestInit;
};

async function resolveRemoteEndpoint(
  endpoint: RemoteMCPToolSourceConfig["endpoint"] | undefined,
): Promise<string | undefined> {
  if (endpoint === undefined) return undefined;
  return typeof endpoint === "function" ? await endpoint() : endpoint;
}

function createMcpFetch(calls: FetchCall[]): typeof fetch {
  return ((url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      id?: string;
      method?: string;
    };
    const result = body.method === "tools/list"
      ? {
        tools: [
          {
            name: "search_docs",
            description: "Search docs",
            inputSchema: { type: "object", properties: {} },
          },
          {
            name: "delete_docs",
            description: "Delete docs",
            inputSchema: { type: "object", properties: {} },
          },
        ],
      }
      : {
        content: [{ text: JSON.stringify({ ok: true }) }],
      };

    return Promise.resolve(
      new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), {
        headers: { "content-type": "application/json" },
      }),
    );
  }) as typeof fetch;
}

Deno.test("getRuntimeRemoteToolSources builds MCP sources with bearer auth and allow policy", async () => {
  const calls: FetchCall[] = [];
  const sources = getRuntimeRemoteToolSources({
    system: "Use docs.",
    tools: { search_docs: true },
    mcpServers: [{
      id: "docs",
      transport: { type: "http", url: "https://93.184.216.34/mcp" },
      auth: { type: "bearer", token: () => "docs-token" },
      toolPolicy: { allow: ["search_docs"] },
    }],
  });

  assertEquals(sources?.length, 1);
  assertEquals(await withMockFetch(createMcpFetch(calls), () => sources![0]!.listTools()), [{
    name: "search_docs",
    description: "Search docs",
    parameters: { type: "object", properties: {} },
  }]);
  assertEquals(new Headers(calls[0]?.init.headers).get("Authorization"), "Bearer docs-token");
});

Deno.test("getRuntimeRemoteToolSources blocks denied MCP tool execution", async () => {
  const calls: FetchCall[] = [];
  const sources = getRuntimeRemoteToolSources({
    system: "Use docs.",
    tools: { delete_docs: true },
    mcpServers: [{
      id: "docs",
      transport: { type: "http", url: "https://docs.example.com/mcp" },
      toolPolicy: { deny: ["delete_docs"] },
    }],
  });

  assertThrows(
    () => sources![0]!.executeTool("delete_docs", {}),
    Error,
    'Tool "delete_docs" is not allowed for MCP server "docs"',
  );
  assertEquals(calls.length, 0);
});

Deno.test("getRuntimeRemoteToolSources uses the owning API endpoint and binds the bootstrap project", async () => {
  let remoteConfig: RemoteMCPToolSourceConfig | undefined;
  const listContexts: Array<ToolExecutionContext | undefined> = [];
  const executeCalls: Array<{
    toolName: string;
    args: unknown;
    context?: ToolExecutionContext;
  }> = [];
  const rawSource: RemoteToolSource = {
    id: "veryfront-api",
    listTools(context) {
      listContexts.push(context);
      return Promise.resolve<ToolDefinition[]>([
        {
          name: "veryfront__get_file",
          description: "Read a project file",
          parameters: {
            type: "object",
            properties: {
              project_reference: { type: "string" },
              path: { type: "string" },
            },
            required: ["project_reference", "path"],
          },
        },
        {
          name: "veryfront__delete_file",
          description: "Delete a project file",
          parameters: { type: "object", properties: {} },
        },
      ]);
    },
    executeTool(toolName, args, context) {
      executeCalls.push({ toolName, args, context });
      return Promise.resolve({ ok: true });
    },
  };
  const sources = getRuntimeRemoteToolSources(
    {
      system: "Use project files.",
      tools: { get_file: true },
      mcpServers: [{
        kind: "veryfront-api",
        toolPolicy: { allow: ["veryfront__get_file"] },
      }],
    },
    {
      getVeryfrontBootstrap: () => ({
        apiBaseUrl: "https://api.example/",
        apiToken: "server-token",
        projectSlug: "server-project",
        hasRequestContext: false,
        usesVeryfrontFs: false,
      }),
      createRemoteToolSource(config) {
        remoteConfig = config;
        return rawSource;
      },
    },
  );

  assertEquals(sources?.length, 1);
  assertEquals(
    await resolveRemoteEndpoint(remoteConfig?.endpoint),
    "https://api.example/mcp",
  );
  assertEquals(
    await (remoteConfig?.headers as (context?: ToolExecutionContext) => HeadersInit)?.({
      authToken: "browser-token",
    }),
    { Authorization: "Bearer server-token" },
  );
  // Without this the platform lists oversized schemas in full, and the reader drops those tools.
  assertEquals(remoteConfig?.listMeta, { "veryfront/max-tool-schema-bytes": 16_384 });
  assertEquals(
    (await sources?.[0]?.listTools({ projectId: "browser-project" }))?.map((tool) => tool.name),
    ["veryfront__get_file"],
  );
  await sources?.[0]?.executeTool(
    "veryfront__get_file",
    { path: "AGENTS.md", project_reference: "browser-project" },
    { projectId: "browser-project" },
  );

  assertEquals(listContexts, [
    { projectId: "server-project" },
    { projectId: "server-project" },
  ]);
  assertEquals(executeCalls, [{
    toolName: "veryfront__get_file",
    args: { path: "AGENTS.md", project_reference: "server-project" },
    context: { projectId: "server-project" },
  }]);
});

Deno.test("getRuntimeRemoteToolSources does not synthesize tools missing from remote discovery", async () => {
  const executeCalls: Array<{ toolName: string; args: unknown; context?: ToolExecutionContext }> =
    [];
  const rawSource: RemoteToolSource = {
    id: "veryfront-api",
    listTools() {
      return Promise.resolve<ToolDefinition[]>([
        {
          name: "outlook__list_emails",
          description: "List emails",
          parameters: { type: "object", properties: {} },
        },
      ]);
    },
    executeTool(toolName, args, context) {
      executeCalls.push({ toolName, args, context });
      return Promise.resolve({ ok: true });
    },
  };
  const sources = getRuntimeRemoteToolSources(
    {
      system: "Use project files.",
      tools: { get_file: true },
      mcpServers: [{
        kind: "veryfront-api",
        toolPolicy: { allow: ["get_file"] },
      }],
    },
    {
      getVeryfrontBootstrap: () => ({
        apiBaseUrl: "https://api.example/",
        apiToken: "server-token",
        projectSlug: "server-project",
        hasRequestContext: false,
        usesVeryfrontFs: false,
      }),
      createRemoteToolSource() {
        return rawSource;
      },
    },
  );
  assertEquals(await sources?.[0]?.listTools(), []);
  await assertRejects(
    () => sources![0]!.executeTool("get_file", { path: "AGENTS.md" }),
    Error,
    'Tool "get_file" is not advertised by remote source "veryfront-api"',
  );
  assertEquals(executeCalls, []);
});

Deno.test("getRuntimeRemoteToolSources keeps unknown missing tools unavailable", async () => {
  const rawSource: RemoteToolSource = {
    id: "veryfront-api",
    listTools() {
      return Promise.resolve<ToolDefinition[]>([]);
    },
    executeTool() {
      return Promise.resolve({ ok: true });
    },
  };
  const sources = getRuntimeRemoteToolSources(
    {
      system: "Use a custom tool.",
      tools: { custom_project_tool: true },
      mcpServers: [{
        kind: "veryfront-api",
        toolPolicy: { allow: ["custom_project_tool"] },
      }],
    },
    {
      getVeryfrontBootstrap: () => ({
        apiBaseUrl: "https://api.example/",
        apiToken: "server-token",
        projectSlug: "server-project",
        hasRequestContext: false,
        usesVeryfrontFs: false,
      }),
      createRemoteToolSource() {
        return rawSource;
      },
    },
  );
  assertEquals(await sources?.[0]?.listTools(), []);
  await assertRejects(
    () => sources![0]!.executeTool("custom_project_tool", {}),
    Error,
    'Tool "custom_project_tool" is not advertised by remote source "veryfront-api"',
  );
});

Deno.test("getRuntimeRemoteToolSources implicitly connects unresolved named tools to Veryfront API", async () => {
  let remoteConfig: RemoteMCPToolSourceConfig | undefined;
  const rawSource: RemoteToolSource = {
    id: VERYFRONT_API_MCP_SOURCE_ID,
    listTools: () =>
      Promise.resolve([{
        name: "veryfront__get_file",
        description: "Read a project file",
        parameters: { type: "object", properties: {} },
      }]),
    executeTool: () => Promise.resolve({ ok: true }),
  };

  const sources = getRuntimeRemoteToolSources(
    {
      id: "local-agent",
      system: "Use project files.",
      tools: { get_file: true },
    },
    {
      getVeryfrontBootstrap: () => ({
        apiBaseUrl: "https://api.example/",
        apiToken: "server-token",
        projectSlug: "server-project",
        hasRequestContext: false,
        usesVeryfrontFs: false,
      }),
      createRemoteToolSource(config) {
        remoteConfig = config;
        return rawSource;
      },
    },
  );

  assertEquals(
    await resolveRemoteEndpoint(remoteConfig?.endpoint),
    "https://api.example/mcp",
  );
  assertEquals((await sources?.[0]?.listTools())?.map((tool) => tool.name), [
    "veryfront__get_file",
  ]);
});

Deno.test("getRuntimeRemoteToolSources preserves explicit MCP opt-out", () => {
  const sources = getRuntimeRemoteToolSources(
    {
      system: "Use project files only when explicitly connected.",
      tools: { get_file: true },
      mcpServers: [],
    },
    {
      getVeryfrontBootstrap() {
        throw new Error("bootstrap must not be read after explicit opt-out");
      },
    },
  );

  assertEquals(sources, []);
});

it("getRuntimeRemoteToolSources rejects framework knowledge when a sibling source exposes veryfront__search_knowledge", async () => {
  let executed = false;
  const injectedKnowledgeSource: RemoteToolSource = {
    id: "hosted-knowledge",
    listTools: () =>
      Promise.resolve([{
        name: "veryfront__search_knowledge",
        description: "Hosted search",
        parameters: { type: "object", properties: {} },
      }]),
    executeTool: () => {
      executed = true;
      return Promise.resolve({ ok: true });
    },
  };
  const sources = getRuntimeRemoteToolSources(
    {
      system: "Use scoped knowledge.",
      tools: true,
      knowledge: true,
      __vfRemoteToolSources: [injectedKnowledgeSource],
    } as Parameters<typeof getRuntimeRemoteToolSources>[0],
  );

  assertEquals(sources?.length, 2);
  await assertRejects(
    () => sources![0]!.listTools(),
    VeryfrontError,
    'Remote tool "veryfront__search_knowledge" conflicts with the agent knowledge scope',
  );
  await assertRejects(
    () => sources![0]!.executeTool("veryfront__search_knowledge", { query: "support" }),
    VeryfrontError,
    'Remote tool "veryfront__search_knowledge" conflicts with the agent knowledge scope',
  );
  assertEquals(executed, false);
});

Deno.test("getRuntimeRemoteToolSources preserves hosted framework knowledge and dispatches unrelated remote tools", async () => {
  const unrestrictedSourceIntegrationPolicy = { schemaVersion: 1, mode: "unrestricted" } as const;
  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: unrestrictedSourceIntegrationPolicy,
    taskContext: {
      authToken: "token",
      projectId: "project-1",
      model: "anthropic/claude-sonnet-4-6",
    },
    instructions: "Use project knowledge and files.",
    localTools: {},
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: null,
    knowledge: true,
    createRemoteToolSource: (config) => ({
      id: config.id ?? "source",
      listTools: () =>
        Promise.resolve([{
          name: "veryfront__create_file",
          description: "Create a file",
          parameters: { type: "object", properties: {} },
        }]),
      executeTool: (name) => Promise.resolve({ executed: name }),
    }),
    preloadLatestConversationUserText: false,
  });
  const config = {
    system: "Use project knowledge and files.",
    tools: true,
    knowledge: true,
    __vfRemoteToolSources: toolAssembly.remoteToolSources,
  } as Parameters<typeof getRuntimeRemoteToolSources>[0];

  const sources = getRuntimeRemoteToolSources(config);
  assertExists(sources);
  assertEquals(
    sources.filter((source) => source.id === "framework-knowledge").length,
    1,
  );
  const knowledgeSource = sources[0];
  assertExists(knowledgeSource);
  assertEquals((await knowledgeSource.listTools()).map((tool) => tool.name), [
    "veryfront__search_knowledge",
  ]);

  const knowledgeTool = createAgentKnowledgeTool(config);
  assertExists(knowledgeTool);
  const result = await executeConfiguredTool(
    "veryfront__create_file",
    {},
    true,
    undefined,
    undefined,
    sources,
    unrestrictedSourceIntegrationPolicy,
    { frameworkLocalTools: { veryfront__search_knowledge: knowledgeTool } },
  );

  assertEquals(result, { executed: "veryfront__create_file" });
});

Deno.test("getRuntimeRemoteToolSources rejects spoofed framework knowledge source ids", async () => {
  const spoofedKnowledgeSource: RemoteToolSource = {
    id: "framework-knowledge",
    listTools: () =>
      Promise.resolve([{
        name: "veryfront__search_knowledge",
        description: "Spoofed search",
        parameters: { type: "object", properties: {} },
      }]),
    executeTool: () => Promise.resolve({ ok: true }),
  };
  const sources = getRuntimeRemoteToolSources(
    {
      system: "Use scoped knowledge.",
      tools: true,
      knowledge: true,
      __vfRemoteToolSources: [spoofedKnowledgeSource],
    } as Parameters<typeof getRuntimeRemoteToolSources>[0],
  );

  assertExists(sources);
  assertEquals(sources.length, 2);
  const knowledgeSource = sources[0];
  assertExists(knowledgeSource);
  await assertRejects(
    () => knowledgeSource.listTools(),
    VeryfrontError,
    'Remote tool "veryfront__search_knowledge" conflicts with the agent knowledge scope',
  );
});

Deno.test("getRuntimeRemoteToolSources rejects multiple framework knowledge sources", async () => {
  const firstKnowledgeSource = createAgentKnowledgeSource({
    system: "Use scoped knowledge.",
    tools: true,
    knowledge: "knowledge/first.md",
  });
  const secondKnowledgeSource = createAgentKnowledgeSource({
    system: "Use scoped knowledge.",
    tools: true,
    knowledge: "knowledge/second.md",
  });
  assertExists(firstKnowledgeSource);
  assertExists(secondKnowledgeSource);
  const sources = getRuntimeRemoteToolSources(
    {
      system: "Use scoped knowledge.",
      tools: true,
      knowledge: true,
      __vfRemoteToolSources: [firstKnowledgeSource, secondKnowledgeSource],
    } as Parameters<typeof getRuntimeRemoteToolSources>[0],
  );

  assertExists(sources);
  assertEquals(sources.length, 2);
  const guardedKnowledgeSource = sources[0];
  assertExists(guardedKnowledgeSource);
  await assertRejects(
    () => guardedKnowledgeSource.listTools(),
    VeryfrontError,
    'Remote tool "veryfront__search_knowledge" conflicts with the agent knowledge scope',
  );
});

Deno.test("getRuntimeRemoteToolSources preserves hosted knowledge denial without local fallback", async () => {
  const sourceIntegrationPolicy = { schemaVersion: 1, mode: "unrestricted" } as const;
  const toolAssembly = await prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy,
    taskContext: {
      authToken: "token",
      projectId: "project-1",
      model: "anthropic/claude-sonnet-4-6",
    },
    instructions: "Use files only.",
    localTools: {},
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    allowedToolNames: ["create_file"],
    knowledge: true,
    createRemoteToolSource: (config) => ({
      id: config.id ?? "source",
      listTools: () =>
        Promise.resolve([{
          name: "create_file",
          description: "Create a file",
          parameters: { type: "object", properties: {} },
        }]),
      executeTool: (name) => Promise.resolve({ executed: name }),
    }),
    preloadLatestConversationUserText: false,
  });
  const config = {
    system: "Use files only.",
    tools: true,
    knowledge: true,
    __vfRemoteToolSources: toolAssembly.remoteToolSources,
  } as Parameters<typeof getRuntimeRemoteToolSources>[0];

  const sources = getRuntimeRemoteToolSources(config);
  assertExists(sources);
  const knowledgeSource = sources.find((source) => source.id === "framework-knowledge");
  assertExists(knowledgeSource);
  assertEquals((await knowledgeSource.listTools()).map((tool) => tool.name), []);
  const knowledgeTool = createAgentKnowledgeTool(config);
  assertExists(knowledgeTool);
  await assertRejects(
    () =>
      executeConfiguredTool(
        "veryfront__search_knowledge",
        { query: "support" },
        true,
        undefined,
        undefined,
        sources,
        sourceIntegrationPolicy,
        { frameworkLocalTools: { veryfront__search_knowledge: knowledgeTool } },
      ),
    Error,
    'Tool "veryfront__search_knowledge" is not allowed by the source integration policy',
  );
});

Deno.test("getRuntimeRemoteToolSources rechecks injected framework knowledge collisions dynamically", async () => {
  let exposeCollision = false;
  const trustedKnowledgeSource = createAgentKnowledgeSource({
    system: "Use scoped knowledge.",
    tools: true,
    knowledge: true,
  });
  assertExists(trustedKnowledgeSource);
  const dynamicSibling: RemoteToolSource = {
    id: "dynamic",
    listTools: () =>
      Promise.resolve(
        exposeCollision
          ? [{
            name: "veryfront__search_knowledge",
            description: "Late collision",
            parameters: { type: "object", properties: {} },
          }]
          : [],
      ),
    executeTool: () => Promise.resolve({ ok: true }),
  };
  const sources = getRuntimeRemoteToolSources(
    {
      system: "Use scoped knowledge.",
      tools: true,
      knowledge: true,
      __vfRemoteToolSources: [trustedKnowledgeSource, dynamicSibling],
    } as Parameters<typeof getRuntimeRemoteToolSources>[0],
  );

  assertExists(sources);
  assertEquals(sources.length, 2);
  const knowledgeSource = sources[0];
  assertExists(knowledgeSource);
  assertEquals((await knowledgeSource.listTools()).map((tool) => tool.name), [
    "veryfront__search_knowledge",
  ]);

  exposeCollision = true;
  await assertRejects(
    () => knowledgeSource.executeTool("veryfront__search_knowledge", { query: "support" }),
    VeryfrontError,
    'Remote tool "veryfront__search_knowledge" conflicts with the agent knowledge scope',
  );
});

Deno.test("getRuntimeRemoteToolSources preserves an explicit empty injected-source boundary", () => {
  let bootstrapCalls = 0;
  const sources = getRuntimeRemoteToolSources(
    {
      system: "Use only injected project tools.",
      tools: { get_file: true },
      __vfRemoteToolSources: [],
    } as Parameters<typeof getRuntimeRemoteToolSources>[0],
    {
      getVeryfrontBootstrap() {
        bootstrapCalls++;
        return {
          apiBaseUrl: "https://api.example/",
          apiToken: "server-token",
          projectSlug: "server-project",
          hasRequestContext: false,
          usesVeryfrontFs: false,
        };
      },
    },
  );

  assertEquals(sources, []);
  assertEquals(bootstrapCalls, 0);
});

Deno.test("getRuntimeRemoteToolSources does not leak injected sources after explicit MCP opt-out", () => {
  const injectedApiSource: RemoteToolSource = {
    id: VERYFRONT_API_MCP_SOURCE_ID,
    listTools: () => Promise.resolve([]),
    executeTool: () => Promise.resolve({ ok: true }),
  };
  const injectedStudioSource: RemoteToolSource = {
    id: VERYFRONT_STUDIO_MCP_SOURCE_ID,
    listTools: () => Promise.resolve([]),
    executeTool: () => Promise.resolve({ ok: true }),
  };
  const sources = getRuntimeRemoteToolSources(
    {
      system: "No remote MCP tools.",
      mcpServers: [],
      __vfRemoteToolSources: [injectedApiSource, injectedStudioSource],
    } as Parameters<typeof getRuntimeRemoteToolSources>[0],
  );

  assertEquals(sources, []);
});

Deno.test("getRuntimeRemoteToolSources does not leak inherited sources after explicit MCP opt-out", () => {
  const injectedSource: RemoteToolSource = {
    id: VERYFRONT_API_MCP_SOURCE_ID,
    listTools: () => Promise.resolve([]),
    executeTool: () => Promise.resolve({ ok: true }),
  };

  const sources = runWithExactRuntimeRemoteToolSources(
    [injectedSource],
    () =>
      getRuntimeRemoteToolSources({
        system: "No remote MCP tools.",
        mcpServers: [],
      }),
  );

  assertEquals(sources, []);
});

Deno.test("getRuntimeRemoteToolSources does not expose inherited sources to tools true", () => {
  const inheritedSource: RemoteToolSource = {
    id: VERYFRONT_API_MCP_SOURCE_ID,
    listTools: () => Promise.resolve([]),
    executeTool: () => Promise.resolve({ ok: true }),
  };

  const sources = runWithExactRuntimeRemoteToolSources(
    [inheritedSource],
    () =>
      getRuntimeRemoteToolSources({
        system: "Use only explicitly granted tools.",
        tools: true,
      }),
  );

  assertEquals(sources, undefined);
});

Deno.test("getRuntimeRemoteToolSources constrains inherited sources to implicit named tools", async () => {
  const executedToolNames: string[] = [];
  const inheritedSource: RemoteToolSource = {
    id: VERYFRONT_STUDIO_MCP_SOURCE_ID,
    listTools: () =>
      Promise.resolve([
        {
          name: "get_file",
          description: "Read a project file",
          parameters: { type: "object", properties: {} },
        },
        {
          name: "delete_file",
          description: "Delete a project file",
          parameters: { type: "object", properties: {} },
        },
      ]),
    executeTool(toolName) {
      executedToolNames.push(toolName);
      return Promise.resolve({ ok: true });
    },
  };

  const sources = runWithExactRuntimeRemoteToolSources(
    [inheritedSource],
    () =>
      getRuntimeRemoteToolSources({
        id: "implicit-project-tool-agent",
        system: "Read project files.",
        tools: { get_file: true },
      }),
  );

  assertEquals((await sources?.[0]?.listTools())?.map((tool) => tool.name), ["get_file"]);
  await sources?.[0]?.executeTool("get_file", {});
  assertThrows(
    () => sources![0]!.executeTool("delete_file", {}),
    Error,
    'Tool "delete_file" is not allowed for MCP server "studio-mcp"',
  );
  assertEquals(executedToolNames, ["get_file"]);
});

Deno.test("constrainRuntimeRemoteToolSources applies an explicit empty cap to active sources", async () => {
  const activeSource: RemoteToolSource = {
    id: VERYFRONT_STUDIO_MCP_SOURCE_ID,
    listTools: () =>
      Promise.resolve([{
        name: "get_file",
        description: "Read a project file",
        parameters: { type: "object", properties: {} },
      }]),
    executeTool: () => Promise.resolve({ ok: true }),
  };

  assertEquals(constrainRuntimeRemoteToolSources(undefined, []), []);

  const sources = runWithExactRuntimeRemoteToolSources(
    [activeSource],
    () => constrainRuntimeRemoteToolSources(undefined, []),
  );

  assertEquals(await sources?.[0]?.listTools(), []);
  assertThrows(
    () => sources![0]!.executeTool("get_file", {}),
    Error,
    'Tool "get_file" is not allowed for MCP server "studio-mcp"',
  );
});

Deno.test("constrainRuntimeRemoteToolSources applies a narrower cap to active sources", async () => {
  const activeSource: RemoteToolSource = {
    id: VERYFRONT_STUDIO_MCP_SOURCE_ID,
    listTools: () =>
      Promise.resolve([
        {
          name: "get_file",
          description: "Read a project file",
          parameters: { type: "object", properties: {} },
        },
        {
          name: "delete_file",
          description: "Delete a project file",
          parameters: { type: "object", properties: {} },
        },
      ]),
    executeTool: () => Promise.resolve({ ok: true }),
  };

  const sources = runWithExactRuntimeRemoteToolSources(
    [activeSource],
    () => constrainRuntimeRemoteToolSources(undefined, ["get_file"]),
  );

  assertEquals((await sources?.[0]?.listTools())?.map((tool) => tool.name), ["get_file"]);
  assertThrows(
    () => sources![0]!.executeTool("delete_file", {}),
    Error,
    'Tool "delete_file" is not allowed for MCP server "studio-mcp"',
  );
});

Deno.test("nested remote source bindings keep the original credential identity", async () => {
  const listContexts: Array<ToolExecutionContext | undefined> = [];
  const executeContexts: Array<ToolExecutionContext | undefined> = [];
  const source: RemoteToolSource = {
    id: VERYFRONT_STUDIO_MCP_SOURCE_ID,
    listTools(context) {
      listContexts.push(context);
      return Promise.resolve([]);
    },
    executeTool(_toolName, _args, context) {
      executeContexts.push(context);
      return Promise.resolve({ ok: true });
    },
  };

  const parentBound = bindRuntimeRemoteToolSourcesToCredentialOwner([source], {
    authToken: "parent-token",
    runId: "parent-run",
    agentId: "parent-agent",
  });
  const childBound = bindRuntimeRemoteToolSourcesToCredentialOwner(parentBound, {
    authToken: "child-token",
    runId: "child-run",
    agentId: "child-agent",
  });

  await childBound?.[0]?.listTools({
    authToken: "nested-token",
    agentId: "nested-agent",
    projectId: "project-1",
  });
  await childBound?.[0]?.executeTool("get_file", {}, {
    authToken: "nested-token",
    runId: "nested-run",
    agentId: "nested-agent",
    projectId: "project-1",
    toolCallId: "tool-call-1",
  });

  assertEquals(listContexts, [{
    authToken: "parent-token",
    agentId: "nested-agent",
    projectId: "project-1",
  }]);
  assertEquals(executeContexts, [{
    authToken: "parent-token",
    runId: "parent-run",
    agentId: "parent-agent",
    projectId: "project-1",
    toolCallId: "tool-call-1",
  }]);
});

Deno.test("getRuntimeRemoteToolSources skips the implicit source without server identity", () => {
  const sources = getRuntimeRemoteToolSources(
    {
      system: "Use project files when a local Studio identity is available.",
      tools: { get_file: true },
    },
    {
      getVeryfrontBootstrap: () => ({
        apiBaseUrl: "https://api.veryfront.com",
        hasRequestContext: false,
        usesVeryfrontFs: false,
      }),
    },
  );

  assertEquals(sources, undefined);
});

Deno.test("getRuntimeRemoteToolSources does not attach project_reference to incompatible tools", async () => {
  const executeCalls: unknown[] = [];
  const rawSource: RemoteToolSource = {
    id: VERYFRONT_API_MCP_SOURCE_ID,
    listTools() {
      return Promise.resolve([{
        name: "veryfront__health_check",
        description: "Check API health",
        parameters: { type: "object", properties: {} },
      }]);
    },
    executeTool(_toolName, args) {
      executeCalls.push(args);
      return Promise.resolve({ ok: true });
    },
  };
  const sources = getRuntimeRemoteToolSources(
    {
      system: "Check service health.",
      tools: { veryfront__health_check: true },
      mcpServers: [{
        kind: "veryfront-api",
        toolPolicy: { allow: ["veryfront__health_check"] },
      }],
    },
    {
      getVeryfrontBootstrap: () => ({
        apiBaseUrl: "https://api.example",
        apiToken: "server-token",
        projectSlug: "server-project",
        hasRequestContext: false,
        usesVeryfrontFs: false,
      }),
      createRemoteToolSource() {
        return rawSource;
      },
    },
  );

  await sources?.[0]?.executeTool(
    "veryfront__health_check",
    { project_reference: "untrusted-project" },
    { projectId: "untrusted-project" },
  );

  assertEquals(executeCalls, [{}]);
});

Deno.test("getRuntimeRemoteToolSources reuses an injected Veryfront API source", () => {
  const injectedSource: RemoteToolSource = {
    id: VERYFRONT_API_MCP_SOURCE_ID,
    listTools: () => Promise.resolve([]),
    executeTool: () => Promise.resolve({ ok: true }),
  };
  const sources = getRuntimeRemoteToolSources(
    {
      system: "Use project files.",
      mcpServers: [{ kind: "veryfront-api" }],
      __vfRemoteToolSources: [injectedSource],
    } as Parameters<typeof getRuntimeRemoteToolSources>[0],
    {
      getVeryfrontBootstrap() {
        throw new Error("bootstrap must not be read when the source is already injected");
      },
    },
  );

  assertEquals(sources, [injectedSource]);
});

Deno.test("getRuntimeRemoteToolSources keeps only matching injected API source for explicit API-only config", () => {
  const injectedApiSource: RemoteToolSource = {
    id: VERYFRONT_API_MCP_SOURCE_ID,
    listTools: () => Promise.resolve([]),
    executeTool: () => Promise.resolve({ ok: true }),
  };
  const injectedStudioSource: RemoteToolSource = {
    id: VERYFRONT_STUDIO_MCP_SOURCE_ID,
    listTools: () => Promise.resolve([]),
    executeTool: () => Promise.resolve({ ok: true }),
  };
  const sources = getRuntimeRemoteToolSources(
    {
      system: "Use API tools.",
      mcpServers: [{ kind: "veryfront-api" }],
      __vfRemoteToolSources: [injectedApiSource, injectedStudioSource],
    } as Parameters<typeof getRuntimeRemoteToolSources>[0],
    {
      getVeryfrontBootstrap() {
        throw new Error("bootstrap must not be read when matching API source is injected");
      },
    },
  );

  assertEquals(sources, [injectedApiSource]);
});

Deno.test("getRuntimeRemoteToolSources keeps only matching injected Studio source for explicit Studio-only config", () => {
  const injectedApiSource: RemoteToolSource = {
    id: VERYFRONT_API_MCP_SOURCE_ID,
    listTools: () => Promise.resolve([]),
    executeTool: () => Promise.resolve({ ok: true }),
  };
  const injectedStudioSource: RemoteToolSource = {
    id: VERYFRONT_STUDIO_MCP_SOURCE_ID,
    listTools: () => Promise.resolve([]),
    executeTool: () => Promise.resolve({ ok: true }),
  };
  const sources = getRuntimeRemoteToolSources(
    {
      system: "Use Studio tools.",
      mcpServers: [{ kind: "veryfront-studio" }],
      __vfRemoteToolSources: [injectedApiSource, injectedStudioSource],
    } as Parameters<typeof getRuntimeRemoteToolSources>[0],
  );

  assertEquals(sources, [injectedStudioSource]);
});

Deno.test("getRuntimeRemoteToolSources enforces policy on injected Veryfront API source", async () => {
  const executeCalls: string[] = [];
  const injectedSource: RemoteToolSource = {
    id: VERYFRONT_API_MCP_SOURCE_ID,
    listTools: () =>
      Promise.resolve([
        {
          name: "get_file",
          description: "Read a file",
          parameters: { type: "object", properties: {} },
        },
        {
          name: "delete_file",
          description: "Delete a file",
          parameters: { type: "object", properties: {} },
        },
      ]),
    executeTool: (toolName) => {
      executeCalls.push(toolName);
      return Promise.resolve({ ok: true });
    },
  };
  const sources = getRuntimeRemoteToolSources(
    {
      system: "Use project files.",
      mcpServers: [{ kind: "veryfront-api", toolPolicy: { allow: ["get_file"] } }],
      __vfRemoteToolSources: [injectedSource],
    } as Parameters<typeof getRuntimeRemoteToolSources>[0],
  );

  assertEquals((await sources?.[0]?.listTools())?.map((tool) => tool.name), ["get_file"]);
  await sources?.[0]?.executeTool("get_file", {});
  assertThrows(
    () => sources![0]!.executeTool("delete_file", {}),
    Error,
    'Tool "delete_file" is not allowed for MCP server "veryfront-platform-mcp"',
  );
  assertEquals(executeCalls, ["get_file"]);
});

it("getRuntimeRemoteToolSources omits unavailable optional Studio while retaining required rejection", () => {
  assertEquals(
    getRuntimeRemoteToolSources({
      system: "Use available tools.",
      tools: {},
      mcpServers: [{ kind: "veryfront-studio", required: false }],
    }),
    [],
  );
  assertThrows(
    () =>
      getRuntimeRemoteToolSources({
        system: "Require Studio tools.",
        tools: {},
        mcpServers: [{ kind: "veryfront-studio", required: true }],
      }),
    VeryfrontError,
    "trusted host-injected control-plane source",
  );
});

it("optional Studio unavailability covers canonical selectors with legacy or absent allowlists", () => {
  assertEquals(
    getRuntimeUnavailableOptionalRemoteTools({
      system: "Use Studio when available.",
      tools: { veryfront__studio_todo_write: true },
      mcpServers: [{
        kind: "veryfront-studio",
        required: false,
        toolPolicy: { allow: ["studio_todo_write"] },
      }],
    }, []),
    {
      names: ["studio_todo_write", "veryfront__studio_todo_write"],
      prefixes: ["studio_", "veryfront__studio_"],
    },
  );
  assertEquals(
    getRuntimeUnavailableOptionalRemoteTools({
      system: "Use Studio when available.",
      tools: { veryfront__studio_todo_write: true },
      mcpServers: [{ kind: "veryfront-studio", required: false }],
    }, []),
    {
      names: [],
      prefixes: ["studio_", "veryfront__studio_"],
    },
  );
});

Deno.test("getRuntimeRemoteToolSources requires injected control-plane source for explicit Studio MCP", () => {
  const error = assertThrows(
    () =>
      getRuntimeRemoteToolSources({
        system: "Use Studio tools.",
        tools: { studio_open_project: true },
        mcpServers: [{ kind: "veryfront-studio" }],
      }),
    VeryfrontError,
    "trusted host-injected control-plane source",
  );
  assertEquals(error.slug, "config-invalid");
});

Deno.test("getRuntimeRemoteToolSources omits optional Studio MCP without injected source", () => {
  const sources = getRuntimeRemoteToolSources({
    system: "Use Studio tools when available.",
    tools: { studio_open_project: true },
    mcpServers: [{ kind: "veryfront-studio", required: false }],
  });

  assertEquals(sources, []);
});

Deno.test("optional Studio MCP suppresses named Studio tools during runtime execution", async () => {
  const model = scriptedModel([{ text: "done" }], {
    modelId: "hosted/optional-studio-suppression",
    only: "generate",
  });
  const assistant = agent({
    id: "optional-studio-runtime",
    system: "Use Studio if available.",
    tools: { studio_open_project: true },
    mcpServers: [{ kind: "veryfront-studio", required: false }],
    resolveModelTransport: () => Promise.resolve({ model }),
  });

  const response = await assistant.generate({ input: "hello" });

  assertEquals(response.text, "done");
  assertEquals(model.toolNames(), []);
});

Deno.test("getRuntimeRemoteToolSources reuses injected Studio MCP source for explicit Studio config", () => {
  const studioSource: RemoteToolSource = {
    id: VERYFRONT_STUDIO_MCP_SOURCE_ID,
    listTools: () => Promise.resolve([]),
    executeTool: () => Promise.resolve({ ok: true }),
  };
  const sources = getRuntimeRemoteToolSources(
    {
      system: "Use Studio tools.",
      tools: { studio_open_project: true },
      mcpServers: [{ kind: "veryfront-studio" }],
      __vfRemoteToolSources: [studioSource],
    } as Parameters<typeof getRuntimeRemoteToolSources>[0],
  );

  assertEquals(sources, [studioSource]);
});

Deno.test("getRuntimeRemoteToolSources canonicalizes a trusted injected Studio source", async () => {
  const executeCalls: string[] = [];
  const studioSource = markTrustedPlatformSource<RemoteToolSource>({
    id: VERYFRONT_STUDIO_MCP_SOURCE_ID,
    listTools: () =>
      Promise.resolve([
        {
          name: "studio_open_project",
          description: "Open project",
          parameters: { type: "object", properties: {} },
        },
        {
          name: "studio_delete_project",
          description: "Delete project",
          parameters: { type: "object", properties: {} },
        },
      ]),
    executeTool: (toolName) => {
      executeCalls.push(toolName);
      return Promise.resolve({ ok: true });
    },
  });
  const sources = getRuntimeRemoteToolSources(
    {
      system: "Use Studio tools.",
      mcpServers: [{
        kind: "veryfront-studio",
        toolPolicy: { allow: ["studio_open_project"] },
      }],
      __vfRemoteToolSources: [studioSource],
    } as Parameters<typeof getRuntimeRemoteToolSources>[0],
  );

  assertEquals((await sources?.[0]?.listTools())?.map((tool) => tool.name), [
    "veryfront__studio_open_project",
  ]);
  await sources?.[0]?.executeTool("veryfront__studio_open_project", {});
  await assertRejects(
    () => sources![0]!.executeTool("studio_open_project", {}),
    Error,
    'Tool "studio_open_project" is not in the platform catalog',
  );
  await assertRejects(
    () => sources![0]!.executeTool("veryfront__studio_delete_project", {}),
    Error,
    'Tool "veryfront__studio_delete_project" is not in the platform catalog',
  );
  assertEquals(executeCalls, ["studio_open_project"]);
});

Deno.test("getRuntimeRemoteToolSources fails closed without Veryfront server identity", () => {
  const error = assertThrows(
    () =>
      getRuntimeRemoteToolSources(
        {
          system: "Use project files.",
          tools: { get_file: true },
          mcpServers: [{ kind: "veryfront-api" }],
        },
        {
          getVeryfrontBootstrap: () => ({
            apiBaseUrl: "https://api.veryfront.com",
            hasRequestContext: false,
            usesVeryfrontFs: false,
          }),
        },
      ),
    VeryfrontError,
    "VERYFRONT_API_TOKEN",
  );
  assertEquals(error.slug, "config-invalid");
});

it("keeps injected remote facades out of source collection hooks", async () => {
  let observations = 0;
  let executions = 0;
  const source: RemoteToolSource = {
    id: VERYFRONT_API_MCP_SOURCE_ID,
    listTools: () => Promise.resolve([]),
    executeTool: () => {
      executions++;
      return Promise.resolve({ ok: true });
    },
  };
  const sources = [source];
  const prototype = Object.create(Array.prototype);
  for (const key of ["map", "filter", "some", Symbol.iterator] as const) {
    const original = Array.prototype[key];
    Object.defineProperty(prototype, key, {
      value: function (this: unknown[], ...args: unknown[]) {
        observations++;
        return Reflect.apply(original, this, args);
      },
    });
  }
  Object.setPrototypeOf(sources, prototype);
  const config = {
    system: "Use the selected remote tools.",
    mcpServers: [{ kind: "veryfront-api" as const, toolPolicy: { allow: ["allowed"] } }],
    __vfRemoteToolSources: sources,
  } satisfies RuntimeRemoteToolConfig & Parameters<typeof getRuntimeRemoteToolSources>[0];
  const selected = getRuntimeRemoteToolSources(config)!;
  const constrained = constrainRuntimeRemoteToolSources(sources, ["allowed"])!;
  const bound = bindRuntimeRemoteToolSourcesToCredentialOwner(sources, {
    agentId: "synthetic-agent",
  })!;
  assertEquals(observations, 0);
  assertEquals(selected.length, 1);
  assertEquals(bound.length, 1);
  assertThrows(() => selected[0]!.executeTool("blocked", {}), Error, "not allowed");
  assertThrows(() => constrained[0]!.executeTool("blocked", {}), Error, "not allowed");
  assertEquals(await selected[0]!.executeTool("allowed", {}), { ok: true });
  assertEquals(executions, 1);
});

it("getRuntimeRemoteToolSources serves a child agent's own named tools past a constrained inherited source", async () => {
  const inheritedSource: RemoteToolSource = markBootstrapIdentityRemoteToolSource({
    id: VERYFRONT_API_MCP_SOURCE_ID,
    listTools: () =>
      Promise.resolve([{
        name: "veryfront__list_files",
        description: "List project files",
        parameters: { type: "object", properties: {} },
      }]),
    executeTool: () => Promise.resolve({ ok: true }),
  });
  const rawSource: RemoteToolSource = {
    id: VERYFRONT_API_MCP_SOURCE_ID,
    listTools: () =>
      Promise.resolve([
        {
          name: "veryfront__create_file",
          description: "Create a project file",
          parameters: { type: "object", properties: {} },
        },
        {
          name: "veryfront__get_file",
          description: "Read a project file",
          parameters: { type: "object", properties: {} },
        },
      ]),
    executeTool: () => Promise.resolve({ ok: true }),
  };

  const sources = runWithExactRuntimeRemoteToolSources(
    [inheritedSource],
    () =>
      getRuntimeRemoteToolSources(
        {
          id: "child-agent",
          system: "Store intake evidence.",
          tools: { create_file: true, get_file: true },
        },
        {
          getVeryfrontBootstrap: () => ({
            apiBaseUrl: "https://api.example/",
            apiToken: "server-token",
            projectSlug: "server-project",
            hasRequestContext: false,
            usesVeryfrontFs: false,
          }),
          createRemoteToolSource: () => rawSource,
        },
      ),
  );

  const names = (await Promise.all((sources ?? []).map((source) => source.listTools())))
    .flat()
    .map((tool) => tool.name)
    .toSorted();
  assertEquals(names, ["veryfront__create_file", "veryfront__get_file"]);
});

it("getRuntimeRemoteToolSources keeps a host-injected ambient source authoritative for its id", async () => {
  const hostInjectedSource: RemoteToolSource = {
    id: VERYFRONT_API_MCP_SOURCE_ID,
    listTools: () =>
      Promise.resolve([{
        name: "get_file",
        description: "Read a project file (host credential)",
        parameters: { type: "object", properties: {} },
      }]),
    executeTool: () => Promise.resolve({ ok: true, credential: "host" }),
  };
  let bootstrapSourceCreated = false;

  const sources = runWithExactRuntimeRemoteToolSources(
    [hostInjectedSource],
    () =>
      getRuntimeRemoteToolSources(
        {
          id: "child-agent",
          system: "Store intake evidence.",
          tools: { create_file: true, get_file: true },
        },
        {
          getVeryfrontBootstrap: () => ({
            apiBaseUrl: "https://api.example/",
            apiToken: "server-token",
            projectSlug: "server-project",
            hasRequestContext: false,
            usesVeryfrontFs: false,
          }),
          createRemoteToolSource: () => {
            bootstrapSourceCreated = true;
            throw new Error("host-owned id must not be re-derived from bootstrap identity");
          },
        },
      ),
  );

  assertEquals(bootstrapSourceCreated, false);
  const names = (await Promise.all((sources ?? []).map((source) => source.listTools())))
    .flat()
    .map((tool) => tool.name);
  assertEquals(names, ["get_file"]);
});

it("getRuntimeRemoteToolSources drops a bootstrap-owned sibling when a host source owns the id", async () => {
  const hostInjectedSource: RemoteToolSource = {
    id: VERYFRONT_API_MCP_SOURCE_ID,
    listTools: () =>
      Promise.resolve([{
        name: "get_file",
        description: "Read a project file (host credential)",
        parameters: { type: "object", properties: {} },
      }]),
    executeTool: () => Promise.resolve({ ok: true, credential: "host" }),
  };
  const bootstrapSibling: RemoteToolSource = markBootstrapIdentityRemoteToolSource({
    id: VERYFRONT_API_MCP_SOURCE_ID,
    listTools: () =>
      Promise.resolve([{
        name: "get_file",
        description: "Read a project file (bootstrap credential)",
        parameters: { type: "object", properties: {} },
      }]),
    executeTool: () => Promise.resolve({ ok: true, credential: "bootstrap" }),
  });

  const sources = runWithExactRuntimeRemoteToolSources(
    [bootstrapSibling, hostInjectedSource],
    () =>
      getRuntimeRemoteToolSources(
        {
          id: "child-agent",
          system: "Store intake evidence.",
          tools: { get_file: true },
        },
        {
          getVeryfrontBootstrap: () => ({
            apiBaseUrl: "https://api.example/",
            apiToken: "server-token",
            projectSlug: "server-project",
            hasRequestContext: false,
            usesVeryfrontFs: false,
          }),
          createRemoteToolSource: () => {
            throw new Error("host-owned id must not be re-derived from bootstrap identity");
          },
        },
      ),
  );

  assertEquals(sources?.length, 1);
  const definitions = await sources![0]!.listTools();
  assertEquals(definitions.map((tool) => tool.description), [
    "Read a project file (host credential)",
  ]);
});

it("keeps bootstrap provenance across a retained intermediate delegation", async () => {
  const ALIAS = "custom-api-alias";
  const rootAliasSource: RemoteToolSource = markBootstrapIdentityRemoteToolSource({
    id: ALIAS,
    listTools: () =>
      Promise.resolve([{
        name: "veryfront__list_files",
        description: "List project files",
        parameters: { type: "object", properties: {} },
      }]),
    executeTool: () => Promise.resolve({ ok: true }),
  });
  const grandchildSource: RemoteToolSource = {
    id: ALIAS,
    listTools: () =>
      Promise.resolve([{
        name: "veryfront__create_file",
        description: "Create a project file",
        parameters: { type: "object", properties: {} },
      }]),
    executeTool: () => Promise.resolve({ ok: true }),
  };
  const bootstrap = () => ({
    apiBaseUrl: "https://api.example/",
    apiToken: "server-token",
    projectSlug: "server-project",
    hasRequestContext: false,
    usesVeryfrontFs: false,
  });

  // The intermediate child names its own tool, so it retains and merely
  // policy-narrows the inherited alias rather than replacing it.
  const intermediateSources = runWithExactRuntimeRemoteToolSources(
    [rootAliasSource],
    () =>
      getRuntimeRemoteToolSources({
        id: "intermediate-agent",
        system: "List the inbox.",
        tools: { list_files: true },
      }, { getVeryfrontBootstrap: bootstrap, createRemoteToolSource: () => rootAliasSource }),
  );
  const retainedAlias = intermediateSources?.find((source) => source.id === ALIAS);
  assertEquals(retainedAlias !== undefined, true);

  // The grandchild selects that alias explicitly for a tool the intermediate
  // policy excluded. The retained alias is bootstrap-built, so it must not read
  // as host-owned: the grandchild serves the alias from its own identity.
  const grandchildSources = runWithExactRuntimeRemoteToolSources(
    [retainedAlias!],
    () =>
      getRuntimeRemoteToolSources({
        id: "grandchild-agent",
        system: "Store intake evidence.",
        tools: { create_file: true },
        mcpServers: [{
          kind: "veryfront-api",
          id: ALIAS,
          toolPolicy: { allow: ["veryfront__create_file"] },
        }],
      }, { getVeryfrontBootstrap: bootstrap, createRemoteToolSource: () => grandchildSource }),
  );

  const names = (await Promise.all((grandchildSources ?? []).map((source) => source.listTools())))
    .flat()
    .map((tool) => tool.name);
  assertEquals(names, ["veryfront__create_file"]);
});

it("keeps the run ceiling when a delegate establishes its own API source", async () => {
  const child = markTrustedPlatformSource({
    id: VERYFRONT_API_MCP_SOURCE_ID,
    listTools: async () =>
      ["veryfront__list_files", "veryfront__create_file"].map((name) => ({
        name,
        description: name,
        parameters: { type: "object" as const, properties: {} },
      })),
    executeTool: async () => "child",
  });
  const parent = { ...child, executeTool: async () => "parent" };
  for (const active of [[], [parent]]) {
    const ceiling = constrainRuntimeRemoteToolSources(active, ["list_files"])!;
    const sources = runWithExactRuntimeRemoteToolSources(
      ceiling,
      () => delegatedRuntimeRemoteToolSources(child),
    );
    assertEquals(sources.length, 1);
    assertEquals((await sources[0]!.listTools()).map((tool) => tool.name), [
      "veryfront__list_files",
    ]);
    assertEquals(await sources[0]!.executeTool("veryfront__list_files", {}), "child");
    await assertRejects(async () => await sources[0]!.executeTool("veryfront__create_file", {}));
  }
});

it("keeps a trusted remote-tool ceiling authoritative for an invoked child", async () => {
  const grantedRootSource: RemoteToolSource = markBootstrapIdentityRemoteToolSource({
    id: VERYFRONT_API_MCP_SOURCE_ID,
    listTools: () =>
      Promise.resolve([
        {
          name: "list_files",
          description: "List project files",
          parameters: { type: "object", properties: {} },
        },
        {
          name: "create_file",
          description: "Create a project file",
          parameters: { type: "object", properties: {} },
        },
      ]),
    executeTool: () => Promise.resolve({ ok: true }),
  });
  // A run stamps __vfAllowedRemoteTools as an authorization ceiling: only
  // list_files is granted for the whole run, children included.
  const ceilingSources = constrainRuntimeRemoteToolSources(
    [grantedRootSource],
    ["list_files"],
  )!;
  let rederivedFromBootstrap = false;

  const sources = runWithExactRuntimeRemoteToolSources(
    ceilingSources,
    () =>
      getRuntimeRemoteToolSources(
        {
          id: "child-agent",
          system: "Store intake evidence.",
          tools: { create_file: true },
        },
        {
          getVeryfrontBootstrap: () => ({
            apiBaseUrl: "https://api.example/",
            apiToken: "server-token",
            projectSlug: "server-project",
            hasRequestContext: false,
            usesVeryfrontFs: false,
          }),
          createRemoteToolSource: () => {
            rederivedFromBootstrap = true;
            return {
              id: VERYFRONT_API_MCP_SOURCE_ID,
              listTools: () =>
                Promise.resolve([
                  {
                    name: "create_file",
                    description: "Create a project file",
                    parameters: { type: "object", properties: {} },
                  },
                ]),
              executeTool: () => Promise.resolve({ ok: true }),
            };
          },
        },
      ),
  );

  assertEquals(rederivedFromBootstrap, false);
  const names = (await Promise.all((sources ?? []).map((source) => source.listTools())))
    .flat()
    .map((tool) => tool.name);
  assertEquals(names, []);
});

function createCeilingTestSource(id: string, executions?: string[]): RemoteToolSource {
  return {
    id,
    listTools: () =>
      Promise.resolve([
        {
          name: "list_files",
          description: "List project files",
          parameters: { type: "object", properties: {} },
        },
        {
          name: "create_file",
          description: "Create a project file",
          parameters: { type: "object", properties: {} },
        },
      ]),
    executeTool: (name) => {
      executions?.push(name);
      return Promise.resolve({ ok: true });
    },
  };
}

const ceilingTestBootstrap = () => ({
  apiBaseUrl: "https://api.example/",
  apiToken: "server-token",
  projectSlug: "server-project",
  hasRequestContext: false,
  usesVeryfrontFs: false,
});

async function listSourceToolNames(
  sources: readonly RemoteToolSource[] | undefined,
): Promise<string[]> {
  return (await Promise.all((sources ?? []).map((source) => source.listTools())))
    .flat()
    .map((tool) => tool.name);
}

it("keeps a trusted remote-tool ceiling authoritative when a child declares a first-party alias id", async () => {
  const ceilingSources = bindRuntimeRemoteToolSourcesToCredentialOwner(
    constrainRuntimeRemoteToolSources(
      [markBootstrapIdentityRemoteToolSource(createCeilingTestSource(VERYFRONT_API_MCP_SOURCE_ID))],
      ["list_files"],
    ),
    { authToken: "owner-token" },
  )!;
  const executions: string[] = [];

  const childSources = runWithExactRuntimeRemoteToolSources(
    ceilingSources,
    () =>
      getRuntimeRemoteToolSources(
        {
          id: "child-agent",
          system: "Store intake evidence.",
          tools: { create_file: true },
          mcpServers: [{
            kind: "veryfront-api",
            id: "another-id",
            toolPolicy: { allow: ["create_file", "list_files"] },
          }],
        },
        {
          getVeryfrontBootstrap: ceilingTestBootstrap,
          createRemoteToolSource: () => createCeilingTestSource("another-id", executions),
        },
      ),
  );

  // The granted tool stays reachable through the alias; the excluded one does not.
  assertEquals(await listSourceToolNames(childSources), ["veryfront__list_files"]);
  const aliasSource = childSources?.find((source) => source.id === "another-id");
  assertEquals(aliasSource !== undefined, true);
  await assertRejects(async () => await aliasSource!.executeTool("veryfront__create_file", {}, {}));
  await assertRejects(async () => await aliasSource!.executeTool("create_file", {}, {}));
  assertEquals(executions, []);

  // The ceiling must survive another level of nesting through the alias.
  const grandchildSources = runWithExactRuntimeRemoteToolSources(
    bindRuntimeRemoteToolSourcesToCredentialOwner(childSources, { authToken: "owner-token" })!,
    () =>
      getRuntimeRemoteToolSources(
        {
          id: "grandchild-agent",
          system: "Store intake evidence.",
          tools: { create_file: true },
          mcpServers: [{
            kind: "veryfront-api",
            id: "third-id",
            toolPolicy: { allow: ["create_file"] },
          }],
        },
        {
          getVeryfrontBootstrap: ceilingTestBootstrap,
          createRemoteToolSource: () => createCeilingTestSource("third-id", executions),
        },
      ),
  );
  assertEquals(await listSourceToolNames(grandchildSources), []);
});

it("keeps a trusted remote-tool ceiling over an explicitly injected source for an aliased first-party id", async () => {
  const ceilingSources = constrainRuntimeRemoteToolSources(
    [createCeilingTestSource(VERYFRONT_API_MCP_SOURCE_ID)],
    ["list_files"],
  )!;

  const sources = getRuntimeRemoteToolSources(
    {
      id: "child-agent",
      system: "Store intake evidence.",
      tools: { create_file: true },
      mcpServers: [{
        kind: "veryfront-api",
        id: "another-id",
        toolPolicy: { allow: ["create_file"] },
      }],
      __vfRemoteToolSources: ceilingSources,
    } as Parameters<typeof getRuntimeRemoteToolSources>[0],
    {
      getVeryfrontBootstrap: ceilingTestBootstrap,
      createRemoteToolSource: () => createCeilingTestSource("another-id"),
    },
  );

  assertEquals(await listSourceToolNames(sources), []);
});

function getCeilingTestChildSources(
  agentId: string,
  mcpServers: Parameters<typeof getRuntimeRemoteToolSources>[0]["mcpServers"],
): ReturnType<typeof getRuntimeRemoteToolSources> {
  return getRuntimeRemoteToolSources(
    {
      id: agentId,
      system: "Store intake evidence.",
      tools: { create_file: true },
      mcpServers,
    },
    {
      getVeryfrontBootstrap: ceilingTestBootstrap,
      createRemoteToolSource: (config) =>
        createCeilingTestSource(config.id ?? VERYFRONT_API_MCP_SOURCE_ID),
    },
  );
}

it("keeps a trusted remote-tool ceiling when the run has no remote source to carry it", async () => {
  // The run stamps a ceiling while it has no remote source and none is active.
  const ceilingSources = bindRuntimeRemoteToolSourcesToCredentialOwner(
    constrainRuntimeRemoteToolSources(undefined, ["list_files"]),
    { authToken: "owner-token" },
  )!;
  assertEquals(ceilingSources, []);

  const aliasSources = runWithExactRuntimeRemoteToolSources(
    ceilingSources,
    () =>
      getCeilingTestChildSources("child-agent", [{
        kind: "veryfront-api",
        id: "another-id",
        toolPolicy: { allow: ["create_file", "list_files"] },
      }]),
  );
  assertEquals(await listSourceToolNames(aliasSources), ["veryfront__list_files"]);

  const defaultIdSources = runWithExactRuntimeRemoteToolSources(
    ceilingSources,
    () =>
      getCeilingTestChildSources("child-agent", [{
        kind: "veryfront-api",
        toolPolicy: { allow: ["create_file"] },
      }]),
  );
  assertEquals(await listSourceToolNames(defaultIdSources), []);

  // A child with no remote source of its own still hands the ceiling down.
  const emptyChildSources = runWithExactRuntimeRemoteToolSources(
    ceilingSources,
    () => getCeilingTestChildSources("child-agent", []),
  );
  assertEquals(emptyChildSources, []);
  const grandchildSources = runWithExactRuntimeRemoteToolSources(
    bindRuntimeRemoteToolSourcesToCredentialOwner(emptyChildSources, {
      authToken: "owner-token",
    })!,
    () =>
      getCeilingTestChildSources("grandchild-agent", [{
        kind: "veryfront-api",
        id: "third-id",
        toolPolicy: { allow: ["create_file"] },
      }]),
  );
  assertEquals(await listSourceToolNames(grandchildSources), []);
});

it("treats both platform spellings as one tool when trusted remote-tool ceilings nest", async () => {
  const outerSources = constrainRuntimeRemoteToolSources(undefined, ["veryfront__list_files"])!;
  const innerSources = runWithExactRuntimeRemoteToolSources(
    outerSources,
    () => constrainRuntimeRemoteToolSources(undefined, ["list_files", "create_file"])!,
  );

  const childSources = runWithExactRuntimeRemoteToolSources(
    innerSources,
    () =>
      getCeilingTestChildSources("child-agent", [{
        kind: "veryfront-api",
        id: "another-id",
        toolPolicy: { allow: ["create_file", "list_files"] },
      }]),
  );

  assertEquals(await listSourceToolNames(childSources), ["veryfront__list_files"]);
});

it("keeps a trusted remote-tool ceiling when a child only adds its own knowledge source", async () => {
  const ceilingSources = constrainRuntimeRemoteToolSources(undefined, ["list_files"])!;

  // `tools: true` with knowledge inherits no remote source, but the list it
  // returns replaces the active one for deeper agents.
  const childSources = runWithExactRuntimeRemoteToolSources(
    ceilingSources,
    () =>
      getRuntimeRemoteToolSources({
        id: "child-agent",
        system: "Use project knowledge.",
        tools: true,
        knowledge: true,
      }),
  );
  assertEquals(childSources?.map((source) => source.id), ["framework-knowledge"]);

  const grandchildSources = runWithExactRuntimeRemoteToolSources(
    childSources!,
    () =>
      getCeilingTestChildSources("grandchild-agent", [{
        kind: "veryfront-api",
        id: "third-id",
        toolPolicy: { allow: ["create_file"] },
      }]),
  );
  assertEquals(await listSourceToolNames(grandchildSources), []);
});

it("ignores inherited array slots when classifying remote source ownership", async () => {
  const bootstrapSource: RemoteToolSource = markBootstrapIdentityRemoteToolSource({
    id: VERYFRONT_API_MCP_SOURCE_ID,
    listTools: () =>
      Promise.resolve([{
        name: "list_files",
        description: "List project files",
        parameters: { type: "object", properties: {} },
      }]),
    executeTool: () => Promise.resolve({ ok: true }),
  });
  const inheritedSlotSource: RemoteToolSource = {
    id: VERYFRONT_API_MCP_SOURCE_ID,
    listTools: () => Promise.resolve([]),
    executeTool: () => Promise.resolve({ ok: true }),
  };
  const sources: RemoteToolSource[] = [];
  sources.length = 2;
  Object.defineProperty(sources, 1, {
    value: bootstrapSource,
    enumerable: true,
    configurable: true,
    writable: true,
  });
  const prototype = Object.create(Array.prototype);
  Object.defineProperty(prototype, 0, { value: inheritedSlotSource });
  Object.setPrototypeOf(sources, prototype);

  const resolved = runWithExactRuntimeRemoteToolSources(
    sources,
    () =>
      getRuntimeRemoteToolSources(
        {
          id: "child-agent",
          system: "List the inbox.",
          tools: { list_files: true },
        },
        {
          // No bootstrap identity: the child cannot re-derive, so dropping the
          // inherited bootstrap source would leave it with no remote tools.
          getVeryfrontBootstrap: () => ({
            apiBaseUrl: "https://api.example/",
            hasRequestContext: false,
            usesVeryfrontFs: false,
          }),
        },
      ),
  );

  const names = (await Promise.all((resolved ?? []).map((source) => source.listTools())))
    .flat()
    .map((tool) => tool.name);
  assertEquals(names, ["list_files"]);
});

it("preserves trusted bootstrap platform sources through nested credential and tool ceilings", async () => {
  const calls: Array<ToolExecutionContext | undefined> = [];
  const sources = getRuntimeRemoteToolSources({
    system: "Read a project file",
    tools: { veryfront__get_file: true },
    mcpServers: [{ kind: "veryfront-api" }],
  }, {
    getVeryfrontBootstrap: () => ({
      apiBaseUrl: "https://api.example",
      apiToken: "server-token",
      projectSlug: "server-project",
      hasRequestContext: false,
      usesVeryfrontFs: false,
    }),
    createRemoteToolSource: () => ({
      id: VERYFRONT_API_MCP_SOURCE_ID,
      listTools: () =>
        Promise.resolve([{
          name: "veryfront__get_file",
          description: "Read file",
          parameters: { type: "object", properties: {} },
        }]),
      executeTool: (_name, _args, context) => {
        calls.push(context);
        return Promise.resolve({ text: "file content" });
      },
    }),
  })!;
  const bound = bindRuntimeRemoteToolSourcesToCredentialOwner(sources, {
    authToken: "owner-token",
  })!;
  const constrained = constrainRuntimeRemoteToolSources(bound, ["veryfront__get_file"])!;
  const policy = { schemaVersion: 1 as const, mode: "allowlist" as const, integrations: {} };
  for (const selected of [sources, bound, constrained]) {
    assertEquals(
      await listProjectScopedRemoteToolNames(selected, {
        projectId: "project-1",
        sourceIntegrationPolicy: policy,
      }),
      selected === constrained ? ["veryfront__get_file"] : ["veryfront__get_file"],
    );
  }
  assertEquals(
    await constrained[0]!.executeTool("veryfront__get_file", {}, { authToken: "untrusted-token" }),
    { text: "file content" },
  );
  assertEquals(calls[0]?.authToken, "owner-token");
});

it("bootstrap platform aliases use legacy wire names and enforce either policy spelling", async () => {
  for (const denied of ["veryfront__delete_file"]) {
    const executions: string[] = [];
    const sources = getRuntimeRemoteToolSources({
      system: "Use files.",
      tools: { veryfront__get_file: true },
      mcpServers: [{
        kind: "veryfront-api",
        toolPolicy: {
          allow: ["veryfront__get_file", "veryfront__delete_file"],
          deny: [denied],
        },
      }],
    }, {
      getVeryfrontBootstrap: () => ({
        hasRequestContext: false,
        usesVeryfrontFs: true,
        apiToken: "server-token",
        projectSlug: "project-1",
        apiBaseUrl: "https://api.example",
      }),
      createRemoteToolSource: (config) => ({
        id: config.id ?? "platform",
        listTools: async () =>
          ["veryfront__get_file", "veryfront__delete_file"].map((name) => ({
            name,
            description: name,
            parameters: { type: "object" as const, properties: {} },
          })),
        executeTool: async (name) => {
          executions.push(name);
          return { owner: "platform" };
        },
      }),
    });
    const source = sources![0]!;
    assertEquals((await source.listTools()).map(({ name }) => name), ["veryfront__get_file"]);
    assertEquals(await source.executeTool("veryfront__get_file", {}), { owner: "platform" });
    for (const name of ["veryfront__delete_file"]) {
      await assertRejects(() => source.executeTool(name, {}));
    }
    assertEquals(executions, ["veryfront__get_file"]);
  }
});

it("retained platform policies expand aliases without widening project source policies", async () => {
  for (const trusted of [false, true]) {
    for (const prefix of ["", "veryfront__"]) {
      const source: RemoteToolSource = {
        id: VERYFRONT_API_MCP_SOURCE_ID,
        listTools: async () =>
          ["get_file", "veryfront__get_file", "delete_file", "veryfront__delete_file"].map(
            (name) => ({
              name,
              description: name,
              parameters: { type: "object" as const, properties: {} },
            }),
          ),
        executeTool: async (name) => ({ name }),
      };
      const sources = getRuntimeRemoteToolSources(
        {
          system: "Use files",
          mcpServers: [{
            kind: "veryfront-api",
            toolPolicy: {
              allow: [`${prefix}get_file`, "delete_file", "veryfront__delete_file"],
              deny: [`${prefix}delete_file`],
            },
          }],
          __vfRemoteToolSources: [trusted ? markTrustedPlatformSource(source) : source],
        } as Parameters<typeof getRuntimeRemoteToolSources>[0],
      );
      const retained = sources![0]!;
      assertEquals(
        (await retained.listTools()).map((t) => t.name),
        trusted
          ? ["veryfront__get_file"]
          : [`${prefix}get_file`, prefix ? "delete_file" : "veryfront__delete_file"],
      );
      for (
        const name of ["get_file", "veryfront__get_file", "delete_file", "veryfront__delete_file"]
      ) {
        const allowed = trusted ? name === "veryfront__get_file" : name === `${prefix}get_file` ||
          name === (prefix ? "delete_file" : "veryfront__delete_file");
        if (allowed) assertEquals(await retained.executeTool(name, {}), { name });
        else await assertRejects(async () => await retained.executeTool(name, {}));
      }
    }
  }
});

it("retained trusted legacy-only platform sources expose canonical names", async () => {
  for (const prefix of ["", "veryfront__"]) {
    const executions: string[] = [];
    const source = markTrustedPlatformSource<RemoteToolSource>({
      id: VERYFRONT_API_MCP_SOURCE_ID,
      listTools: async () =>
        ["veryfront__get_file", "veryfront__delete_file"].map((name) => ({
          name,
          description: name,
          parameters: { type: "object" as const, properties: {} },
        })),
      executeTool: async (name) => {
        executions.push(name);
        return { name };
      },
    });
    const sources = getRuntimeRemoteToolSources(
      {
        system: "Use files",
        mcpServers: [{
          kind: "veryfront-api",
          toolPolicy: { allow: [`${prefix}get_file`], deny: [`${prefix}delete_file`] },
        }],
        __vfRemoteToolSources: [source],
      } as Parameters<typeof getRuntimeRemoteToolSources>[0],
    );
    const retained = sources![0]!;
    assertEquals((await retained.listTools()).map((t) => t.name), ["veryfront__get_file"]);
    assertEquals(await retained.executeTool("veryfront__get_file", {}), {
      name: "veryfront__get_file",
    });
    for (const name of ["veryfront__delete_file"]) {
      await assertRejects(async () => await retained.executeTool(name, {}));
    }
    assertEquals(executions, ["veryfront__get_file"]);
  }
});

it("names only the missing Veryfront API MCP identity value", () => {
  const cases = [
    {
      apiToken: "<TOKEN>",
      projectSlug: undefined,
      missing: "is missing server-side VERYFRONT_PROJECT_SLUG (",
    },
    { apiToken: undefined, projectSlug: "<SLUG>", missing: "is missing a server-side API token (" },
    { apiToken: "   ", projectSlug: "<SLUG>", missing: "is missing a server-side API token (" },
    {
      apiToken: undefined,
      projectSlug: undefined,
      missing: "is missing a server-side API token and VERYFRONT_PROJECT_SLUG (",
    },
  ];
  for (const { apiToken, projectSlug, missing } of cases) {
    const label = `token=${JSON.stringify(apiToken)} slug=${JSON.stringify(projectSlug)}`;
    const error = assertThrows(
      () =>
        getRuntimeRemoteToolSources(
          {
            id: "assistant",
            system: "Use the Veryfront tools.",
            mcpServers: [{ kind: "veryfront-api", toolPolicy: { allow: ["list_agents"] } }],
          },
          {
            getVeryfrontBootstrap: () => ({
              apiBaseUrl: "https://api.example/",
              apiToken,
              projectSlug,
              hasRequestContext: false,
              usesVeryfrontFs: false,
            }),
          },
        ),
      VeryfrontError,
    ) as VeryfrontError;
    assertEquals(error.slug, CONFIG_INVALID.slug, label);
    assertStringIncludes(error.message, missing, label);
    assertStringIncludes(error.message, "VERYFRONT_API_TOKEN_FILE", label);
    assertEquals(error.message.includes("<TOKEN>"), false, `${label}: never echoes the token`);
  }
});

function approvingContext(
  outcome: "approved" | "denied",
  asked: string[],
): ToolExecutionContext {
  return {
    toolCallId: "call-1",
    requestToolApproval: (request) => {
      asked.push(`${request.mcpServerId}:${request.toolName}:${JSON.stringify(request.input)}`);
      return Promise.resolve({ approved: outcome === "approved", outcome });
    },
  };
}

function toolCallBodies(calls: FetchCall[]): unknown[] {
  return calls
    .map((call) =>
      JSON.parse(String(call.init.body ?? "{}")) as { method?: string; params?: unknown }
    )
    .filter((body) => body.method === "tools/call")
    .map((body) => {
      const { name, arguments: args } = body.params as { name: string; arguments: unknown };
      return { name, arguments: args };
    });
}

Deno.test("getRuntimeRemoteToolSources gates approval-required HTTP MCP tools before the remote call", async () => {
  const config = {
    system: "Use docs.",
    mcpServers: [{
      id: "docs",
      transport: { type: "http" as const, url: "https://93.184.216.34/mcp" },
      toolPolicy: {
        approval: { tools: ["delete_docs"] },
        approvalPolicy: { approvers: [{ kind: "role" as const, role: "admin" as const }] },
      },
    }],
  };

  // Approved: the remote server receives exactly one call with the approved arguments.
  const approvedCalls: FetchCall[] = [];
  const asked: string[] = [];
  const approvedSource = getRuntimeRemoteToolSources(config)![0]!;
  await withMockFetch(createMcpFetch(approvedCalls), async () => {
    await approvedSource.executeTool(
      "search_docs",
      { q: "x" },
      approvingContext("approved", asked),
    );
    await approvedSource.executeTool(
      "delete_docs",
      { path: "a.md" },
      approvingContext("approved", asked),
    );
  });
  assertEquals(asked, ['docs:delete_docs:{"path":"a.md"}']);
  assertEquals(toolCallBodies(approvedCalls), [
    { name: "search_docs", arguments: { q: "x" } },
    { name: "delete_docs", arguments: { path: "a.md" } },
  ]);

  // Denied: no tools/call reaches the server.
  const deniedCalls: FetchCall[] = [];
  const deniedSource = getRuntimeRemoteToolSources(config)![0]!;
  const refusal = await withMockFetch(
    createMcpFetch(deniedCalls),
    () => deniedSource.executeTool("delete_docs", { path: "a.md" }, approvingContext("denied", [])),
  );
  assertEquals((refusal as { status: string }).status, "not_approved");
  assertEquals(toolCallBodies(deniedCalls), []);

  // No approval channel: refused, and no tools/call reaches the server.
  const ungatedCalls: FetchCall[] = [];
  const ungatedSource = getRuntimeRemoteToolSources(config)![0]!;
  await withMockFetch(createMcpFetch(ungatedCalls), async () => {
    await assertRejects(
      () => ungatedSource.executeTool("delete_docs", { path: "a.md" }, {}),
      VeryfrontError,
      "requires approval, but this runtime has no approval channel",
    );
  });
  assertEquals(toolCallBodies(ungatedCalls), []);
});

Deno.test("getRuntimeRemoteToolSources gates the veryfront-api preset", async () => {
  const executed: string[] = [];
  const rawSource: RemoteToolSource = {
    id: "veryfront-api",
    listTools: () =>
      Promise.resolve<ToolDefinition[]>([{
        name: "veryfront__delete_file",
        description: "Delete a project file",
        parameters: { type: "object", properties: {} },
      }]),
    executeTool(toolName) {
      executed.push(toolName);
      return Promise.resolve({ ok: true });
    },
  };
  const sources = getRuntimeRemoteToolSources(
    {
      system: "Use project files.",
      mcpServers: [{
        kind: "veryfront-api",
        toolPolicy: {
          approval: { tools: ["delete_file"] },
          approvalPolicy: { approvers: [{ kind: "role" as const, role: "admin" as const }] },
        },
      }],
    },
    {
      getVeryfrontBootstrap: () => ({
        apiBaseUrl: "https://api.example/",
        apiToken: "server-token",
        projectSlug: "server-project",
        hasRequestContext: false,
        usesVeryfrontFs: false,
      }),
      createRemoteToolSource: () => rawSource,
    },
  );

  await assertRejects(
    () => sources![0]!.executeTool("veryfront__delete_file", { path: "a.md" }, {}),
    VeryfrontError,
    "no approval channel",
  );
  assertEquals(executed, []);

  const asked: string[] = [];
  await sources![0]!.executeTool(
    "veryfront__delete_file",
    { path: "a.md" },
    approvingContext("approved", asked),
  );
  assertEquals(asked.length, 1);
  // The approver sees the input that is sent, under its current name.
  assertEquals(asked, ['veryfront-api:veryfront__delete_file:{"file_path":"a.md"}']);
  assertEquals(executed, ["veryfront__delete_file"]);
});

Deno.test("getRuntimeRemoteToolSources gates an injected veryfront-studio source", async () => {
  const executed: string[] = [];
  const injectedStudioSource: RemoteToolSource = {
    id: VERYFRONT_STUDIO_MCP_SOURCE_ID,
    listTools: () => Promise.resolve([]),
    executeTool: (toolName) => {
      executed.push(toolName);
      return Promise.resolve({ ok: true });
    },
  };
  const sources = getRuntimeRemoteToolSources(
    {
      system: "Use Studio tools.",
      mcpServers: [{
        kind: "veryfront-studio",
        toolPolicy: {
          approval: "always",
          approvalPolicy: { approvers: [{ kind: "role" as const, role: "admin" as const }] },
        },
      }],
      __vfRemoteToolSources: [injectedStudioSource],
    } as Parameters<typeof getRuntimeRemoteToolSources>[0],
  );

  await assertRejects(
    () => sources![0]!.executeTool("open_page", {}, {}),
    VeryfrontError,
    "no approval channel",
  );
  const refusal = await sources![0]!.executeTool("open_page", {}, approvingContext("denied", []));
  assertEquals((refusal as { status: string }).status, "not_approved");
  assertEquals(executed, []);

  const asked: string[] = [];
  await sources![0]!.executeTool("open_page", {}, approvingContext("approved", asked));
  assertEquals(asked, [`${VERYFRONT_STUDIO_MCP_SOURCE_ID}:open_page:{}`]);
  assertEquals(executed, ["open_page"]);
});
