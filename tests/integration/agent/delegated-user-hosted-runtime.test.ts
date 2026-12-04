import { clearModelProviders, registerModelProvider } from "#veryfront/provider";
import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { useServedCatalogForTests } from "#veryfront/provider/veryfront-cloud/catalog-client.test-helpers.ts";
import type { CreateSandboxBashTool } from "#veryfront/sandbox";
import {
  type RemoteMCPToolSourceConfig,
  type RemoteToolSource,
  tool,
  type ToolDefinition,
} from "#veryfront/tool";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import type { RuntimeClientProfile } from "#veryfront/agent/runtime/client-profile.ts";
import {
  veryfrontApiMcpServer,
  veryfrontStudioMcpServer,
} from "#veryfront/agent/hosted/veryfront-cloud-agent-service.ts";
import { createAgentRuntime } from "#veryfront/agent/hosted/cloud-agent-chat-execution.ts";
import type { ParsedHostedChatRequest } from "#veryfront/agent/hosted/chat-request-parser.ts";
import { registerHostedDelegatedUserCredential } from "#veryfront/agent/hosted/delegated-user-credential.ts";
import { HOSTED_DELEGATED_USER_TOOL_NAMES } from "#veryfront/agent/hosted/delegated-user-tools.ts";
import { STUDIO_PROJECT_REFERENCES_HEADER } from "#veryfront/agent/project/live-studio-mcp-tools.ts";

const API_URL = "https://93.184.216.34";
const RUN_ID = "run_root_1";
const RUN_TOKEN = "vf-run-invocation-token-p7q8r9";
const GRANT = (() => {
  const encode = (value: unknown) =>
    btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  return `${encode({ alg: "EdDSA", typ: "JWT" })}.${
    encode({ sub: "user-1", exp: Math.floor(Date.now() / 1000) + 900 })
  }.c2lnbmF0dXJl`;
})();
const DELEGATED_TOOL_NAMES = HOSTED_DELEGATED_USER_TOOL_NAMES.flatMap((name) => [
  name,
  `veryfront__${name}`,
]);

const createBashTool: CreateSandboxBashTool = () => Promise.resolve({ tools: {} });
const clientProfile: RuntimeClientProfile = {
  id: "veryfront-studio",
  type: "web",
  trusted: true,
  capabilities: ["ui_panels"],
};

type StudioCall = { toolName: string; args: unknown };

function createContext(input: {
  studioCalls: StudioCall[];
  createdConfigs: RemoteMCPToolSourceConfig[];
  onSkillRefresh: (taskContext: { projectId: string }) => void;
}) {
  const injectedFactory = (config: RemoteMCPToolSourceConfig): RemoteToolSource => {
    input.createdConfigs.push(config);
    return {
      id: config.id ?? "injected",
      listTools: () =>
        Promise.resolve<ToolDefinition[]>(
          config.id === "studio-mcp"
            ? [{
              name: "studio_open_project",
              description: "Open a project.",
              parameters: {
                type: "object",
                properties: { project_reference: { type: "string" } },
                required: ["project_reference"],
              },
            }, {
              name: "studio_navigate",
              description: "Navigate Studio.",
              parameters: {
                type: "object",
                properties: { target: { type: "object" }, project: { type: "string" } },
                required: ["target"],
              },
            }]
            : [],
        ),
      executeTool: (toolName, args) => {
        if (config.id !== "studio-mcp") return Promise.resolve(null);
        input.studioCalls.push({ toolName, args });
        return Promise.resolve({ success: true, project_id: "project-2", slug: "project-two" });
      },
    };
  };
  return {
    options: {
      createBashTool,
      createRemoteToolSource: injectedFactory,
      mcpServers: [veryfrontApiMcpServer(), veryfrontStudioMcpServer()],
    },
    infrastructure: {
      getConfig: () => ({
        VERYFRONT_API_URL: API_URL,
        VERYFRONT_MCP_URL: `${API_URL}/mcp`,
        VERYFRONT_STUDIO_MCP_URL: "https://studio.example/mcp",
        VERYFRONT_ENABLE_DURABLE_INVOKE_AGENT: false,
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
      refreshProjectSkillIds: (taskContext: { projectId: string }) => {
        input.onSkillRefresh(taskContext);
        return Promise.resolve();
      },
    }]]),
    trace: (_name: string, operation: () => unknown) => operation(),
  } as never;
}

type RunResult = {
  modelPrompts: unknown[];
  modelToolNames: string[][];
  studioCalls: StudioCall[];
  apiCalls: Array<{ path: string; authorization: string | null }>;
  refreshedProjectIds: string[];
  apiMcpEndpoint: string;
  /** The headers of the run's Studio MCP requests. */
  studioHeaders: Record<string, string>;
  streamed: string;
};

/** One hosted turn in which the model asks Studio to open `projectReference`. */
async function runProjectSwitchTurn(input: {
  projectReference: string;
  request?: ParsedHostedChatRequest;
  projectId?: string;
  /** The Studio tool the model calls; studio_open_project by default. */
  via?: "studio_open_project" | "studio_navigate";
}): Promise<RunResult> {
  const via = input.via ?? "studio_open_project";
  using _catalog = useServedCatalogForTests();
  const studioCalls: StudioCall[] = [];
  const createdConfigs: RemoteMCPToolSourceConfig[] = [];
  const refreshedProjectIds: string[] = [];
  const modelPrompts: unknown[] = [];
  const modelToolNames: string[][] = [];
  const apiCalls: RunResult["apiCalls"] = [];
  const context = createContext({
    studioCalls,
    createdConfigs,
    onSkillRefresh: (taskContext) => refreshedProjectIds.push(taskContext.projectId),
  });

  clearModelProviders();
  registerModelProvider("test", () => ({
    provider: "test",
    modelId: "test/delegated-project-switch",
    doGenerate: () => Promise.reject(new Error("unused")),
    doStream: (options: unknown) => {
      const call = options as { prompt?: unknown; tools?: Array<{ name?: string }> };
      modelPrompts.push(call.prompt);
      modelToolNames.push((call.tools ?? []).map((definition) => String(definition.name)));
      const first = modelPrompts.length === 1;
      return Promise.resolve({
        stream: new ReadableStream<unknown>({
          start(controller) {
            if (first) {
              controller.enqueue({
                type: "tool-call",
                toolCallId: "open-project-1",
                toolName: `veryfront__${via}`,
                input: via === "studio_navigate"
                  ? { target: { type: "project" }, project: input.projectReference }
                  : { project_reference: input.projectReference },
              });
              controller.enqueue({ type: "finish", finishReason: "tool-calls", usage: {} });
            } else {
              controller.enqueue({ type: "text-delta", text: "opened" });
              controller.enqueue({ type: "finish", finishReason: "stop", usage: {} });
            }
            controller.close();
          },
        }),
      });
    },
  }));

  let streamed = "";
  try {
    // The runtime binds its API transport when it is created, so creation
    // runs under the same stub as the turn.
    await withMockFetch(
      (request, init) => {
        const url = new URL(request instanceof Request ? request.url : String(request));
        const headers = new Headers(
          request instanceof Request ? request.headers : (init as RequestInit | undefined)?.headers,
        );
        if (url.origin !== API_URL || !url.pathname.startsWith("/projects")) {
          return Promise.resolve(Response.json({ tools: [] }));
        }
        apiCalls.push({
          path: `${url.pathname}${url.search}`,
          authorization: headers.get("authorization"),
        });
        if (url.pathname !== "/projects") {
          return Promise.resolve(Response.json({ error: "not found" }, { status: 404 }));
        }
        return Promise.resolve(Response.json({
          data: [{ id: "project-2", slug: "project-two", name: "Project Two" }],
          page_info: { next: null },
        }));
      },
      async () => {
        const runtime = await createAgentRuntime(
          context,
          {
            projectId: input.projectId ?? "project-1",
            branchId: "branch-1",
            authToken: "token-1",
            instructions: "Use the available tools.",
            agentId: "root-agent",
            model: "test/delegated-project-switch",
            allowedTools: [
              "veryfront__studio_open_project",
              "veryfront__studio_navigate",
              ...DELEGATED_TOOL_NAMES,
            ],
            allowDelegation: false,
            clientProfile,
          },
          undefined,
          input.request,
        );
        try {
          const stream = await runtime.agent.stream({
            messages: [],
            abortSignal: new AbortController().signal,
          });
          for await (const chunk of stream.toUIMessageStream()) streamed += JSON.stringify(chunk);
        } finally {
          await runtime.cleanup();
        }
      },
    );
  } finally {
    clearModelProviders();
  }
  const apiConfig = createdConfigs.find((config) => config.id === "veryfront-mcp");
  const studioConfig = createdConfigs.find((config) => config.id === "studio-mcp");
  assert(studioConfig, "the run has a Studio MCP source");
  const studioHeaders = typeof studioConfig.headers === "function"
    ? await studioConfig.headers()
    : studioConfig.headers ?? {};
  return {
    modelPrompts,
    modelToolNames,
    studioCalls,
    apiCalls,
    refreshedProjectIds,
    apiMcpEndpoint: typeof apiConfig?.endpoint === "function"
      ? await apiConfig.endpoint()
      : String(apiConfig?.endpoint),
    studioHeaders: { ...studioHeaders },
    streamed,
  };
}

function grantedRequest(): ParsedHostedChatRequest {
  const request = { authToken: RUN_TOKEN } as ParsedHostedChatRequest;
  registerHostedDelegatedUserCredential(request, GRANT, RUN_ID, RUN_TOKEN);
  return request;
}

describe("hosted chat runtime with a delegated user grant", () => {
  it("offers no delegated tool and keeps today's project switch without a grant", async () => {
    for (const request of [undefined, { authToken: RUN_TOKEN } as ParsedHostedChatRequest]) {
      const result = await runProjectSwitchTurn({ projectReference: "project-two", request });

      for (const names of result.modelToolNames) {
        assertEquals(names.filter((name) => name.includes("user_")), []);
      }
      // Studio gets the reference as the model wrote it and looks it up itself.
      assertEquals(result.studioCalls, [{
        toolName: "studio_open_project",
        args: { project_reference: "project-two" },
      }]);
      assertEquals(result.apiCalls, []);
      // The run moves to the new project and the model is called again.
      assertEquals(result.modelPrompts.length, 2);
      assertEquals(result.refreshedProjectIds, ["project-2"]);
      assertEquals(result.apiMcpEndpoint, `${API_URL}/projects/project-2/mcp`);
      // Studio is not told the references are resolved, so it resolves them.
      assertEquals(result.studioHeaders[STUDIO_PROJECT_REFERENCES_HEADER], undefined);
    }
  });

  it("offers the delegated tools, resolves the project as the person and ends the turn", async () => {
    const result = await runProjectSwitchTurn({
      projectReference: "Project Two",
      request: grantedRequest(),
    });

    const offered = result.modelToolNames[0]!;
    for (const name of HOSTED_DELEGATED_USER_TOOL_NAMES) {
      assert(
        offered.includes(name) || offered.includes(`veryfront__${name}`),
        `${name} is offered to the model`,
      );
    }
    // The name is resolved with the grant: a direct read, then the name search.
    assertEquals(result.apiCalls, [
      { path: "/projects/Project%20Two", authorization: `Bearer ${GRANT}` },
      { path: "/projects?search=Project+Two&limit=100", authorization: `Bearer ${GRANT}` },
    ]);
    // Studio receives the resolved slug and only navigates.
    assertEquals(result.studioCalls, [{
      toolName: "studio_open_project",
      args: { project_reference: "project-two" },
    }]);
    // The turn ends after the confirmed switch: no second model call, and the
    // run is not re-scoped, so its token never acts in the new project.
    assertEquals(result.modelPrompts.length, 1);
    assertEquals(result.refreshedProjectIds, []);
    assertEquals(result.apiMcpEndpoint, `${API_URL}/projects/project-1/mcp`);
    // The stream finishes normally, without an error part.
    assert(result.streamed.includes('{"type":"finish","finishReason":"stop"}'));
    assertEquals(result.streamed.includes("tool-output-error"), false);
    assertEquals(result.streamed.includes('"type":"error"'), false);
    // The switch still reaches the client as a completed tool call.
    assert(result.streamed.includes("open-project-1"));
    assert(result.streamed.includes("project-two"));

    const visible = JSON.stringify([result.modelPrompts, result.modelToolNames, result.streamed]);
    assertEquals(visible.includes(GRANT), false);
    assertEquals(visible.includes(RUN_TOKEN), false);
  });

  it("tells Studio the project references are resolved, and never sends it the grant", async () => {
    const result = await runProjectSwitchTurn({
      projectReference: "Project Two",
      request: grantedRequest(),
    });
    // veryfront-studio server/mcp/context.ts reads exactly this header and value.
    assertEquals(STUDIO_PROJECT_REFERENCES_HEADER, "x-veryfront-project-references");
    assertEquals(result.studioHeaders, {
      Authorization: "Bearer token-1",
      "x-project-id": "project-1",
      [STUDIO_PROJECT_REFERENCES_HEADER]: "resolved",
    });
    assertEquals(JSON.stringify(result.studioHeaders).includes(GRANT), false);
    assertEquals(JSON.stringify(result.studioHeaders).includes(RUN_TOKEN), false);
  });

  it("does not end the turn when the open project is opened again", async () => {
    const result = await runProjectSwitchTurn({
      projectReference: "Project Two",
      request: grantedRequest(),
      projectId: "project-2",
    });
    assertEquals(result.studioCalls.length, 1);
    assertEquals(result.modelPrompts.length, 2);
    assertEquals(result.refreshedProjectIds, []);
  });

  it("ends the turn after studio_navigate moves Studio to another project", async () => {
    const result = await runProjectSwitchTurn({
      projectReference: "Project Two",
      request: grantedRequest(),
      via: "studio_navigate",
    });
    assertEquals(result.studioCalls, [{
      toolName: "studio_navigate",
      args: { target: { type: "project" }, project: "project-two" },
    }]);
    assertEquals(result.modelPrompts.length, 1);
    assertEquals(result.refreshedProjectIds, []);
    assertEquals(result.apiMcpEndpoint, `${API_URL}/projects/project-1/mcp`);
    assert(result.streamed.includes('{"type":"finish","finishReason":"stop"}'));
  });

  it("does not end the turn when studio_navigate stays in the run's project", async () => {
    const result = await runProjectSwitchTurn({
      projectReference: "Project Two",
      request: grantedRequest(),
      projectId: "project-2",
      via: "studio_navigate",
    });
    assertEquals(result.studioCalls.length, 1);
    assertEquals(result.modelPrompts.length, 2);
    assertEquals(result.refreshedProjectIds, []);
  });
});
