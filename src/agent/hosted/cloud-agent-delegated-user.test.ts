import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { CreateSandboxBashTool } from "#veryfront/sandbox";
import {
  type HostToolSet,
  type RemoteMCPToolSourceConfig,
  type RemoteToolSource,
  tool,
  type ToolDefinition,
} from "#veryfront/tool";
import { clearModelProviders, registerModelProvider } from "#veryfront/provider";
import { useServedCatalogForTests } from "#veryfront/provider/veryfront-cloud/catalog-client.test-helpers.ts";
import { hasTrustedHostToolProvenance } from "#veryfront/tool/host-tool-provenance.ts";
import { toolRegistryInternal } from "#veryfront/tool/registry.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { __runWithOutboundFetchTransportForTests } from "#veryfront/security/http/outbound-fetch.ts";
import { createStdYamlSkillDocumentParserProvider } from "../../../extensions/ext-yaml/src/adapter.ts";
import {
  buildLocalTools,
  createAgentRuntime,
  platformDependencyMcpServers,
} from "./cloud-agent-chat-execution.ts";
import { withPlatformMcpPolicyAliases } from "#veryfront/agent/platform-mcp-tool-source.ts";
import { wrapRemoteToolSourceWithMcpPolicy } from "#veryfront/agent/mcp-tool-policy.ts";
import type { AgentServiceMcpServerConfig } from "../service/mcp-server-config.ts";
import { veryfrontApiMcpServer } from "./veryfront-cloud-agent-service.ts";
import { createNodeVeryfrontCloudAgentServiceContext } from "./cloud-agent-config.ts";
import type { ParsedHostedChatRequest } from "./chat-request-parser.ts";
import {
  createHostedDelegatedUserApiClient,
  registerHostedDelegatedUserCredential,
} from "./delegated-user-credential.ts";
import {
  createHostedDelegatedUserTools,
  HOSTED_DELEGATED_USER_TOOL_NAMES,
} from "./delegated-user-tools.ts";

const API_URL = "https://api.veryfront.example";
const RUN_TOKEN = "vf-run-invocation-token-p7q8r9";
const DELEGATED_TOOL_NAMES = HOSTED_DELEGATED_USER_TOOL_NAMES.flatMap((name) => [
  name,
  `veryfront__${name}`,
]);

function localTools(delegatedUserTools?: HostToolSet): HostToolSet {
  const createBashTool: CreateSandboxBashTool = () => Promise.resolve({ tools: {} });
  const context = createNodeVeryfrontCloudAgentServiceContext({
    serviceName: "test-agent-service",
    createBashTool,
    env: {
      VERYFRONT_API_URL: API_URL,
      NODE_ENV: "test",
      PORT: "3180",
      ALLOWED_ORIGINS: "https://studio.example.test",
    },
  });
  context.skillDocumentParserProvider = createStdYamlSkillDocumentParserProvider();
  return buildLocalTools(
    context,
    {
      projectId: "project-1",
      authToken: "token-1",
      instructions: "Use the available tools.",
      allowDelegation: false,
    },
    {
      authToken: "token-1",
      agentId: "agent-1",
      projectId: "project-1",
      branchId: null,
      model: "anthropic/claude-sonnet-4-6",
    },
    undefined,
    delegatedUserTools,
  );
}

describe("hosted local tools with a delegated user grant", () => {
  it("has no delegated tool for a run without a grant", () => {
    const request = { authToken: RUN_TOKEN } as ParsedHostedChatRequest;
    // No grant was bound to the request, so there is no client to build tools on.
    assertEquals(createHostedDelegatedUserApiClient(request, { apiBaseUrl: API_URL }), undefined);
    const tools = localTools();
    assertEquals(DELEGATED_TOOL_NAMES.filter((name) => name in tools), []);
  });

  it("has every delegated tool, as a trusted platform tool, for a run with a grant", () => {
    const request = { authToken: RUN_TOKEN } as ParsedHostedChatRequest;
    registerHostedDelegatedUserCredential(request, "vf-delegated-user-token-j1k2l3", "run_1");
    const client = createHostedDelegatedUserApiClient(request, { apiBaseUrl: API_URL })!;
    const tools = localTools(createHostedDelegatedUserTools(client));
    assertEquals(DELEGATED_TOOL_NAMES.filter((name) => !(name in tools)), []);
    for (const name of HOSTED_DELEGATED_USER_TOOL_NAMES) {
      assertEquals(hasTrustedHostToolProvenance(tools[`veryfront__${name}`]), true, name);
      assertEquals(tools[`veryfront__${name}`]?.id, `veryfront__${name}`);
    }
  });

  it("lets a project tool keep a colliding bare name beside the platform tool", () => {
    const projectTool = tool({
      id: "user_projects_search",
      description: "Project-owned search",
      inputSchema: defineSchema((v) => v.object({}))(),
      execute: () => ({ owner: "project" }),
    });
    toolRegistryInternal.registerShared("user_projects_search", projectTool);
    try {
      const request = { authToken: RUN_TOKEN } as ParsedHostedChatRequest;
      registerHostedDelegatedUserCredential(request, "vf-delegated-user-token-j1k2l3", "run_1");
      const client = createHostedDelegatedUserApiClient(request, { apiBaseUrl: API_URL })!;
      const tools = localTools(createHostedDelegatedUserTools(client));
      assertEquals(tools.user_projects_search, projectTool);
      assertEquals(hasTrustedHostToolProvenance(tools.user_projects_search), false);
      assertEquals(hasTrustedHostToolProvenance(tools.veryfront__user_projects_search), true);
    } finally {
      toolRegistryInternal.clearAll();
    }
  });
});

describe("hosted runtime with a delegated user grant that carries deployments.promote", () => {
  /** A grant shaped like the control plane's: a JWT whose RFC 9396 details list the capabilities. */
  function grantWith(actions: readonly string[]): string {
    const encode = (value: unknown) =>
      btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
    return `${encode({ alg: "EdDSA", typ: "JWT" })}.${
      encode({
        sub: "30000000-3000-4000-8000-300000000001",
        authorization_details: [{ type: "veryfront_delegated_actions", actions }],
        exp: Math.floor(Date.now() / 1000) + 900,
      })
    }.c2lnbmF0dXJl`;
  }

  /** The tool names the model is offered on its first step, and the platform tools that ran. */
  async function offeredTools(
    capabilities: readonly string[],
    renewedCapabilities?: readonly string[],
  ): Promise<{ offered: string[]; executed: string[]; renewals: Headers[] }> {
    // The API the run binds its grant with right after dispatch. Without
    // renewed capabilities it has no renewal route, so the dispatch grant stays.
    const renewals: Headers[] = [];
    const api = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith("/runs/run_1/delegated-grant/renew")) {
        renewals.push(new Headers(init?.headers));
        if (renewedCapabilities) {
          return Promise.resolve(Response.json({ token: grantWith(renewedCapabilities) }));
        }
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    }) as typeof globalThis.fetch;
    // Only the run's API transport is replaced; global fetch is never patched.
    const result = await __runWithOutboundFetchTransportForTests(
      {
        fetch: api,
        pinnedFetch: (url, _addresses, init) => api(url, init),
        resolveHost: () => Promise.resolve(["192.0.2.1"]),
      },
      () => offeredToolsWithApi(capabilities),
      { allowedResolvedAddresses: ["192.0.2.1"] },
    );
    return { ...result, renewals };
  }

  const EVAL_START_NAMES = [
    "veryfront__create_eval_run",
    "create_eval_run",
    "veryfront__run_eval",
    "run_eval",
  ];

  async function offeredToolsWithApi(
    capabilities: readonly string[],
  ): Promise<{ offered: string[]; executed: string[] }> {
    using _catalog = useServedCatalogForTests();
    const executed: string[] = [];
    const definition = (name: string): ToolDefinition => ({
      name,
      description: name,
      parameters: { type: "object", properties: {} },
    });
    const context = {
      options: {
        createBashTool: (() => Promise.resolve({ tools: {} })) as CreateSandboxBashTool,
        createRemoteToolSource: (config: RemoteMCPToolSourceConfig): RemoteToolSource => ({
          id: config.id ?? "injected",
          listTools: () =>
            Promise.resolve(
              config.id === "veryfront-mcp"
                ? [
                  definition("veryfront__create_deployment"),
                  definition("veryfront__create_eval_run"),
                  definition("veryfront__run_eval"),
                  definition("veryfront__list_deployments"),
                ]
                : [],
            ),
          executeTool: (toolName) => {
            executed.push(toolName);
            return Promise.resolve({ ok: true });
          },
        }),
        mcpServers: [veryfrontApiMcpServer()],
      },
      infrastructure: {
        getConfig: () => ({
          VERYFRONT_API_URL: "https://93.184.216.34",
          VERYFRONT_MCP_URL: "https://93.184.216.34/mcp",
          VERYFRONT_STUDIO_MCP_URL: "https://studio.example/mcp",
        }),
        logger: {
          debug: () => undefined,
          info: () => undefined,
          warn: () => undefined,
          error: () => undefined,
        },
        tracer: {
          trace: (_name: string, operation: () => unknown) => operation(),
          scope: () => ({ active: () => undefined }),
        },
        setActiveSpanAttributes: () => undefined,
      },
      discoveryResult: {
        agents: new Map(),
        tools: new Map(),
        sourceIntegrationPolicy: { schemaVersion: 1, mode: "unrestricted" },
      },
      defaultAgentId: "root-agent",
      projectSteeringByAgentId: new Map([["root-agent", {
        createLoadSkillTool: () =>
          tool({
            id: "load_skill",
            description: "Load a skill.",
            inputSchema: defineSchema((v) => v.object({}))(),
            execute: () => ({ ok: true }),
          }),
        refreshProjectSkillIds: () => Promise.resolve(),
        getProjectInstructions: () => Promise.resolve(""),
        getSkillsConfig: () => Promise.resolve([]),
      }]]),
      trace: (_name: string, operation: () => unknown) => operation(),
    } as never;

    const offered: string[] = [];
    let modelCallCount = 0;
    clearModelProviders();
    registerModelProvider("test", () => ({
      provider: "test",
      modelId: "test/delegated-promote",
      doGenerate: () => Promise.reject(new Error("unused")),
      doStream: (options: { tools?: Array<{ name: string }> }) => {
        modelCallCount++;
        if (modelCallCount === 1) offered.push(...(options.tools ?? []).map((tool) => tool.name));
        return Promise.resolve({
          stream: new ReadableStream<unknown>({
            start(controller) {
              if (modelCallCount === 1) {
                // A model that calls the closed tools anyway, under every name.
                for (
                  const toolName of [
                    "veryfront__create_deployment",
                    "create_deployment",
                    ...EVAL_START_NAMES,
                  ]
                ) {
                  controller.enqueue({
                    type: "tool-call",
                    toolCallId: `call-${toolName}`,
                    toolName,
                    input: {},
                  });
                }
                controller.enqueue({ type: "finish", finishReason: "tool-calls", usage: {} });
              } else {
                controller.enqueue({ type: "text-delta", text: "done" });
                controller.enqueue({ type: "finish", finishReason: "stop", usage: {} });
              }
              controller.close();
            },
          }),
        });
      },
    }));

    const request = { authToken: RUN_TOKEN } as ParsedHostedChatRequest;
    registerHostedDelegatedUserCredential(request, grantWith(capabilities), "run_1", RUN_TOKEN);
    const runtime = await createAgentRuntime(
      context,
      {
        projectId: "project-1",
        branchId: "branch-1",
        authToken: "token-1",
        instructions: "Use the available tools.",
        agentId: "root-agent",
        model: "test/delegated-promote",
        toolLoading: "eager",
        allowDelegation: false,
      },
      undefined,
      request,
    );
    try {
      const stream = await runtime.agent.stream({
        messages: [],
        abortSignal: new AbortController().signal,
      });
      for await (const _chunk of stream.toUIMessageStream()) {
        // Consume the tool round trip.
      }
    } finally {
      await runtime.cleanup();
      clearModelProviders();
    }
    return { offered, executed };
  }

  it("does not offer or run create_deployment under either name", async () => {
    const { offered, executed } = await offeredTools([
      "projects.search",
      "deployments.promote",
      "approvals.read",
    ]);
    assert(offered.includes("veryfront__list_deployments"), offered.join(","));
    assert(offered.includes("veryfront__user_deployment_promote"), offered.join(","));
    assertEquals(
      offered.filter((name) =>
        name === "create_deployment" || name === "veryfront__create_deployment"
      ),
      [],
    );
    assertEquals(executed.filter((name) => name.endsWith("create_deployment")), []);
  });

  it("does not offer or run create_eval_run or run_eval under any name", async () => {
    const startsEvals = (name: string) => EVAL_START_NAMES.includes(name);
    const { offered, executed } = await offeredTools(["evals.run", "approvals.read"]);
    assert(offered.includes("veryfront__list_deployments"), offered.join(","));
    assertEquals(offered.filter(startsEvals), []);
    assertEquals(executed.filter(startsEvals), []);

    // Without evals.run they stay, so the check above can fail.
    const open = await offeredTools(["deployments.promote", "approvals.read"]);
    assert(open.offered.some(startsEvals), open.offered.join(","));
    assert(open.executed.some(startsEvals), open.executed.join(","));
  });

  it("offers user_eval_run for the run's own project when the grant carries evals.run", async () => {
    const { offered } = await offeredTools(["evals.run", "approvals.read"]);
    assert(offered.includes("veryfront__user_eval_run"), offered.join(","));
    const { offered: without } = await offeredTools(["deployments.promote", "approvals.read"]);
    assertEquals(without.includes("veryfront__user_eval_run"), false);
  });

  it("binds the grant before any tool is offered, so the tools follow the bound grant", async () => {
    const { offered, renewals } = await offeredTools(["projects.search", "approvals.read"], [
      "projects.search",
      "deployments.promote",
      "approvals.read",
    ]);
    assertEquals(renewals.length, 1);
    assertEquals(renewals[0]!.get("authorization"), `Bearer ${RUN_TOKEN}`);
    assert(renewals[0]!.get("dpop"), "the binding renewal carries no DPoP proof");
    assert(offered.includes("veryfront__user_deployment_promote"), offered.join(","));
    assertEquals(offered.includes("veryfront__create_deployment"), false);
  });

  it("offers the account admin tools only from the bound grant that carries them", async () => {
    const admin = [
      "account.members.role.update",
      "account.members.remove",
      "account.seats.update",
      "account.budgets.read",
      "account.budgets.update",
    ];
    const names = [
      "veryfront__user_account_member_role_update",
      "veryfront__user_account_member_remove",
      "veryfront__user_account_seats_reduce",
      "veryfront__user_account_budgets_list",
      "veryfront__user_account_budget_update",
    ];
    // The dispatch grant is unbound and carries no phase 4 capability; the binding renewal adds them.
    const { offered } = await offeredTools(["billing.read", "approvals.read"], [
      "billing.read",
      "approvals.read",
      ...admin,
    ]);
    for (const name of names) assert(offered.includes(name), `${name}: ${offered.join(",")}`);
    const { offered: unbound } = await offeredTools(["billing.read", "approvals.read"]);
    for (const name of names) assertEquals(unbound.includes(name), false, name);
  });

  it("keeps create_deployment for a grant without deployments.promote", async () => {
    const { offered } = await offeredTools(["projects.search", "approvals.read"]);
    assert(offered.includes("veryfront__create_deployment"), offered.join(","));
    assertEquals(offered.includes("veryfront__user_deployment_promote"), false);
  });
});

describe("platform dependency sources of a run with a delegated user grant", () => {
  const OPTIONS = { mcpServers: [veryfrontApiMcpServer()] };

  /** The names a platform catalog with create_deployment keeps under the servers' policy. */
  async function kept(servers: readonly AgentServiceMcpServerConfig[]): Promise<string[]> {
    const names = ["create_deployment", "veryfront__create_deployment", "veryfront__list_runs"];
    let source: RemoteToolSource = {
      id: "veryfront-mcp",
      listTools: () =>
        Promise.resolve(
          names.map((name): ToolDefinition => ({
            name,
            description: name,
            parameters: { type: "object", properties: {} },
          })),
        ),
      executeTool: () => Promise.resolve({ ok: true }),
    };
    for (const server of servers) {
      source = wrapRemoteToolSourceWithMcpPolicy(
        source,
        withPlatformMcpPolicyAliases(server.toolPolicy),
      );
    }
    return (await source.listTools()).map((definition) => definition.name);
  }

  it("closes create_deployment to a wrapper of the run whose grant carries deployments.promote", async () => {
    const servers = platformDependencyMcpServers(
      OPTIONS,
      { deniedTools: ["veryfront__delete_file"] },
      ["deployments.promote", "approvals.read"],
    );
    assertEquals(servers.length, 1);
    assertEquals(await kept(servers), ["veryfront__list_runs"]);
    // The agent's own denials stay.
    assert(servers[0]!.toolPolicy?.deny?.includes("veryfront__delete_file"));
  });

  it("keeps create_deployment without deployments.promote", async () => {
    for (const capabilities of [[], ["projects.search", "approvals.read"]]) {
      const servers = platformDependencyMcpServers(OPTIONS, {}, capabilities);
      assertEquals(await kept(servers), [
        "create_deployment",
        "veryfront__create_deployment",
        "veryfront__list_runs",
      ]);
    }
  });
});
