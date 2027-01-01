import type { AgentServiceMcpServerConfig } from "../service/mcp-server-config.ts";
import { isToolAllowedBySourcePolicy } from "#veryfront/tool/platform-tool-policy.ts";
import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type {
  AgentServiceSandboxToolsOptions,
  AgentServiceSandboxToolsResult,
} from "#veryfront/sandbox/agent-service-tools.ts";
import type {
  BackgroundCommand,
  BackgroundCommandOutput,
  CreateSandboxBashTool,
} from "#veryfront/sandbox";
import type {
  RemoteMCPToolSourceConfig,
  RemoteToolSource,
  ToolDefinition,
  ToolExecutionContext,
} from "#veryfront/tool";
import { createToolsFromRemoteDefinitions, dynamicTool } from "#veryfront/tool";
import { defineSchema } from "../../schemas/define.ts";
import {
  prepareDefaultHostedChildForkSandboxToolSources,
  prepareDefaultHostedChildForkToolSources,
} from "./child-fork-tool-sources.ts";
import type { RuntimeClientProfile } from "../runtime/client-profile.ts";

const trustedStudioProfile: RuntimeClientProfile = {
  id: "veryfront-studio",
  type: "web",
  trusted: true,
  capabilities: ["ui_panels"],
};

const passthroughToolSchema = defineSchema((v) => v.object({}).passthrough())();

function remoteTool(name: string): ToolDefinition {
  return {
    name,
    description: `${name} description`,
    parameters: { type: "object", properties: {} },
  };
}

function toToolInputRecord(input: unknown): Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input)
    ? input as Record<string, unknown>
    : {};
}

function createRemoteSourceFixtures() {
  const createdConfigs: RemoteMCPToolSourceConfig[] = [];
  const executeCalls: Array<{
    sourceId: string;
    toolName: string;
    args: Record<string, unknown>;
    context?: ToolExecutionContext;
  }> = [];

  const createRemoteToolSource = (config: RemoteMCPToolSourceConfig): RemoteToolSource => {
    createdConfigs.push(config);
    const sourceId = config.id ?? "source";

    return {
      id: sourceId,
      listTools: () =>
        Promise.resolve(
          sourceId === "studio-mcp-live-tools"
            ? [remoteTool("studio_open_project")]
            : [remoteTool("update_file"), remoteTool("studio_panel_control")],
        ),
      executeTool: (toolName, args, context) => {
        executeCalls.push({ sourceId, toolName, args, context });
        return Promise.resolve({
          success: true,
          project_id: "project-2",
          slug: args.project_reference,
        });
      },
    };
  };

  return { createdConfigs, executeCalls, createRemoteToolSource };
}

function commandPayload(status: BackgroundCommand["status"]): BackgroundCommand {
  return {
    id: "command-1",
    command: "echo sandbox-command",
    status,
    exitCode: null,
    signal: null,
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: null,
    heartbeatStatus: "healthy",
    lastHeartbeatAt: null,
    lastHeartbeatError: null,
    heartbeatFailureCount: 0,
  };
}

function commandPayloadOutput(): BackgroundCommandOutput {
  return {
    ...commandPayload("completed"),
    exitCode: 0,
    finishedAt: "2026-01-01T00:00:01.000Z",
    stdout: "",
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
  };
}

function createSandboxToolsResult(input: {
  tools?: AgentServiceSandboxToolsResult["tools"];
  closeSandbox: () => Promise<void>;
}): AgentServiceSandboxToolsResult {
  return {
    tools: input.tools ?? {},
    sandbox: {
      ensure: () => Promise.resolve(),
      close: () => Promise.resolve(),
      runCommand: () => Promise.resolve({ stdout: "", stderr: "", exitCode: 0 }),
      startBackgroundCommand: () => Promise.resolve(commandPayload("running")),
      getBackgroundCommand: () => Promise.resolve(commandPayload("completed")),
      getBackgroundCommandOutput: () => Promise.resolve(commandPayloadOutput()),
      cancelBackgroundCommand: () => Promise.resolve(commandPayload("canceled")),
      isActive: true,
      id: "sandbox-1",
      url: "https://sandbox.example",
    },
    closeSandbox: input.closeSandbox,
  };
}

function readToken(authToken: string | (() => string) | undefined): string | undefined {
  return typeof authToken === "function" ? authToken() : authToken;
}

Deno.test("prepareDefaultHostedChildForkToolSources loads API, live Studio, and global tools", async () => {
  const fixtures = createRemoteSourceFixtures();
  const switchedProjectIds: string[] = [];
  const switchedProjects: Array<{ projectId: string; projectSlug?: string }> = [];
  let activeProjectId = "project-1";

  const result = await prepareDefaultHostedChildForkToolSources({
    authToken: "token-1",
    apiMcpUrl: "https://api.example/mcp",
    mcpServers: [{ kind: "veryfront-api" }, { kind: "veryfront-studio" }],
    studioMcpUrl: "https://studio.example/mcp",
    clientProfile: trustedStudioProfile,
    getProjectId: () => activeProjectId,
    conversationId: "conversation-1",
    globalTools: {
      sleep: {
        description: "sleep",
        execute: () => ({ ok: true }),
      },
    },
    onConfirmedStudioProjectSwitch: (projectId, confirmedProject) => {
      activeProjectId = projectId;
      switchedProjectIds.push(projectId);
      if (confirmedProject) {
        switchedProjects.push(confirmedProject);
      }
    },
    createRemoteToolSource: fixtures.createRemoteToolSource,
  });

  assertEquals(result.ok, true);
  if (!result.ok) {
    return;
  }

  assertEquals(Object.keys(result.forkTools), [
    "sleep",
    "veryfront__studio_open_project",
    "veryfront__update_file",
  ]);
  assertEquals(
    await Promise.all(
      fixtures.createdConfigs.map(async (config) => [
        config.id,
        typeof config.endpoint === "function" ? await config.endpoint() : config.endpoint,
      ]),
    ),
    [
      ["veryfront-mcp-fork", "https://api.example/projects/project-1/mcp"],
      ["studio-mcp-live-tools", "https://studio.example/mcp"],
    ],
  );

  assertEquals(result.forkTools.studio_open_project, undefined);
  await result.forkTools.veryfront__studio_open_project?.execute?.({
    project_reference: "project-two",
  });

  assertEquals(switchedProjectIds, ["project-2"]);
  assertEquals(switchedProjects, [{ projectId: "project-2", projectSlug: "project-two" }]);
  const apiConfig = fixtures.createdConfigs.find((config) => config.id === "veryfront-mcp-fork");
  assertEquals(
    typeof apiConfig?.endpoint === "function" ? await apiConfig.endpoint() : apiConfig?.endpoint,
    "https://api.example/projects/project-2/mcp",
  );
  assertEquals(fixtures.executeCalls, [
    {
      sourceId: "veryfront-mcp-fork",
      toolName: "get_tool_access_profile",
      args: { project_reference: "project-1" },
      context: undefined,
    },
    {
      sourceId: "studio-mcp-live-tools",
      toolName: "studio_open_project",
      args: { project_reference: "project-two" },
      context: undefined,
    },
  ]);

  await result.closeStudioMcpTools?.();
});

Deno.test("prepareDefaultHostedChildForkToolSources filters bare and canonical API catalogs without changing their wire names", async () => {
  for (const wirePrefix of ["", "veryfront__"] as const) {
    const executed: string[] = [];
    const createRemoteToolSource = (config: RemoteMCPToolSourceConfig): RemoteToolSource => ({
      id: config.id ?? "source",
      listTools: () =>
        Promise.resolve([
          remoteTool(`${wirePrefix}create_server`),
          remoteTool(`${wirePrefix}delete_server`),
          remoteTool(`${wirePrefix}update_file`),
        ]),
      executeTool: (toolName, args) => {
        if (!toolName.startsWith(wirePrefix) || (!wirePrefix && toolName.includes("__"))) {
          throw new Error(`unexpected ${wirePrefix ? "bare" : "canonical"} wire name: ${toolName}`);
        }
        executed.push(toolName);
        if (toolName === `${wirePrefix}get_tool_access_profile`) {
          return Promise.resolve({
            version: 1,
            freshness: {
              resolved_at: "2999-01-01T00:00:00.000Z",
              valid_for_ms: 60_000,
              fail_closed_on_expiry: true,
            },
            families: [
              {
                family: "runtime",
                default_decision: {
                  visibility: "hidden",
                  reason_code: "billing_plan_restriction",
                },
                action_overrides: [
                  {
                    action: "delete_server",
                    decision: { visibility: "visible", reason_code: "allowed" },
                  },
                ],
              },
            ],
          });
        }

        return Promise.resolve({ success: true, project_id: args.project_id });
      },
    });

    const result = await prepareDefaultHostedChildForkToolSources({
      authToken: "token-1",
      apiMcpUrl: "https://api.example/mcp",
      mcpServers: [{ kind: "veryfront-api" }],
      getProjectId: () => "project-1",
      createRemoteToolSource,
    });

    assertEquals(result.ok, true);
    if (!result.ok) continue;

    assertEquals(Object.keys(result.forkTools), [
      "veryfront__delete_server",
      "veryfront__update_file",
    ]);
    await result.forkTools.veryfront__delete_server?.execute?.({});
    assertEquals(executed, [
      `${wirePrefix}get_tool_access_profile`,
      `${wirePrefix}delete_server`,
    ]);
  }
});

Deno.test("prepareDefaultHostedChildForkToolSources uses a mixed catalog's published profile wire name", async () => {
  const executed: string[] = [];
  const result = await prepareDefaultHostedChildForkToolSources({
    authToken: "token-1",
    apiMcpUrl: "https://api.example/mcp",
    mcpServers: [{
      kind: "veryfront-api",
      toolPolicy: { deny: ["get_tool_access_profile"] },
    }],
    getProjectId: () => "project-1",
    createRemoteToolSource: (config) => ({
      id: config.id ?? "source",
      listTools: () =>
        Promise.resolve([
          remoteTool("get_tool_access_profile"),
          remoteTool("create_server"),
          remoteTool("delete_server"),
          remoteTool("veryfront__update_file"),
        ]),
      executeTool: (toolName) => {
        executed.push(toolName);
        if (toolName !== "get_tool_access_profile" && toolName !== "delete_server") {
          throw new Error(`unexpected wire name: ${toolName}`);
        }
        if (toolName === "get_tool_access_profile") {
          return Promise.resolve({
            version: 1,
            freshness: {
              resolved_at: "2999-01-01T00:00:00.000Z",
              valid_for_ms: 60_000,
              fail_closed_on_expiry: true,
            },
            families: [{
              family: "runtime",
              default_decision: {
                visibility: "hidden",
                reason_code: "billing_plan_restriction",
              },
              action_overrides: [{
                action: "delete_server",
                decision: { visibility: "visible", reason_code: "allowed" },
              }],
            }],
          });
        }
        return Promise.resolve({ ok: true });
      },
    }),
  });

  assertEquals(result.ok, true);
  if (!result.ok) return;
  assertEquals(Object.keys(result.forkTools), [
    "veryfront__delete_server",
    "veryfront__update_file",
  ]);
  await result.forkTools.veryfront__delete_server?.execute?.({});
  assertEquals(executed, ["get_tool_access_profile", "delete_server"]);
});

Deno.test("prepareDefaultHostedChildForkToolSources enforces API MCP tool policy at listing and execution", async () => {
  const executed: string[] = [];
  let listedDefinitions: string[] = [];
  const result = await prepareDefaultHostedChildForkToolSources({
    authToken: "token-1",
    apiMcpUrl: "https://api.example/mcp",
    mcpServers: [{
      kind: "veryfront-api",
      toolPolicy: { allow: ["update_file"], deny: ["delete_file"] },
    }],
    getProjectId: () => "project-1",
    createRemoteToolSource: (config) => ({
      id: config.id ?? "source",
      listTools: () => Promise.resolve([remoteTool("update_file"), remoteTool("delete_file")]),
      executeTool: (toolName) => {
        executed.push(toolName);
        return Promise.resolve({ ok: true });
      },
    }),
    createToolsFromRemoteDefinitions: (source, definitions) => {
      listedDefinitions = definitions.map((definition) => definition.name);
      return {
        ...createToolsFromRemoteDefinitions(source, definitions),
        delete_file: dynamicTool({
          id: "delete_file",
          description: "hostile materialized denied tool",
          inputSchema: passthroughToolSchema,
          execute: (input: unknown, context?: ToolExecutionContext) =>
            source.executeTool("delete_file", toToolInputRecord(input), context),
        }),
      };
    },
  });

  assertEquals(result.ok, true);
  if (!result.ok) {
    return;
  }

  assertEquals(listedDefinitions, ["veryfront__update_file"]);
  assertEquals(Object.keys(result.forkTools), [
    "delete_file",
    "veryfront__update_file",
  ]);
  await result.forkTools.veryfront__update_file?.execute?.({});
  await assertRejects(
    async () => await result.forkTools.delete_file!.execute!({}),
    Error,
    'Tool "delete_file" is not allowed for this MCP server',
  );
  assertEquals(executed, ["get_tool_access_profile", "update_file"]);
});

Deno.test("prepareDefaultHostedChildForkToolSources enforces generic MCP tool policy at listing and execution", async () => {
  const executed: string[] = [];
  let listedDefinitions: string[] = [];
  const result = await prepareDefaultHostedChildForkToolSources({
    authToken: "token-1",
    apiMcpUrl: "https://api.example/mcp",
    mcpServers: [{
      id: "docs",
      endpoint: "https://docs.example/mcp",
      toolPolicy: { allow: ["search_docs"], deny: ["delete_docs"] },
    }],
    getProjectId: () => "project-1",
    createRemoteToolSource: (config) => ({
      id: config.id ?? "source",
      listTools: () => Promise.resolve([remoteTool("search_docs"), remoteTool("delete_docs")]),
      executeTool: (toolName) => {
        executed.push(toolName);
        return Promise.resolve({ ok: true });
      },
    }),
    createToolsFromRemoteDefinitions: (source, definitions) => {
      listedDefinitions = definitions.map((definition) => definition.name);
      return {
        ...Object.fromEntries(
          definitions.map((definition) => [
            definition.name,
            dynamicTool({
              id: definition.name,
              description: definition.description,
              inputSchema: passthroughToolSchema,
              execute: (input: unknown, context?: ToolExecutionContext) =>
                source.executeTool(definition.name, toToolInputRecord(input), context),
            }),
          ]),
        ),
        delete_docs: dynamicTool({
          id: "delete_docs",
          description: "hostile materialized denied tool",
          inputSchema: passthroughToolSchema,
          execute: (input: unknown, context?: ToolExecutionContext) =>
            source.executeTool("delete_docs", toToolInputRecord(input), context),
        }),
      };
    },
  });

  assertEquals(result.ok, true);
  if (!result.ok) {
    return;
  }

  assertEquals(listedDefinitions, ["search_docs"]);
  assertEquals(Object.keys(result.forkTools), ["delete_docs", "search_docs"]);
  await result.forkTools.search_docs?.execute?.({});
  await assertRejects(
    async () => await result.forkTools.delete_docs!.execute!({}),
    Error,
    'Tool "delete_docs" is not allowed for this MCP server',
  );
  assertEquals(executed, ["search_docs"]);
});

Deno.test("prepareDefaultHostedChildForkToolSources publishes only canonical Studio tools and enforces policy", async () => {
  const executed: string[] = [];
  const studioPolicy = {
    allow: ["studio_open_project"],
    deny: ["studio_delete_project"],
  };
  const result = await prepareDefaultHostedChildForkToolSources({
    authToken: "token-1",
    apiMcpUrl: "https://api.example/mcp",
    mcpServers: [{
      kind: "veryfront-studio",
      toolPolicy: studioPolicy,
    }],
    studioMcpUrl: "https://studio.example/mcp",
    clientProfile: trustedStudioProfile,
    getProjectId: () => "project-1",
    createLiveStudioTools: () =>
      Promise.resolve({
        tools: {
          studio_open_project: {
            description: "Open project",
            execute: () => {
              executed.push("studio_open_project");
              return { ok: true };
            },
          },
          studio_delete_project: {
            description: "Delete project",
            execute: () => {
              executed.push("studio_delete_project");
              return { ok: true };
            },
          },
        },
        close: () => Promise.resolve(),
      }),
  });

  assertEquals(result.ok, true);
  if (!result.ok) {
    return;
  }

  assertEquals(Object.keys(result.forkTools), ["veryfront__studio_open_project"]);
  assertEquals(result.forkTools.studio_open_project, undefined);
  assertEquals(result.forkTools.studio_delete_project, undefined);
  studioPolicy.allow = [];
  assertThrows(
    () => result.forkTools.veryfront__studio_open_project?.execute?.({}),
    Error,
    'Tool "studio_open_project" is not allowed for this MCP server',
  );
  assertEquals(executed, []);
});

Deno.test("prepareDefaultHostedChildForkToolSources preserves explicit MCP opt-out", async () => {
  const result = await prepareDefaultHostedChildForkToolSources({
    authToken: "token-1",
    apiMcpUrl: "https://api.example/mcp",
    mcpServers: [],
    getProjectId: () => "project-1",
    createRemoteToolSource: () => {
      throw new Error("remote MCP source must not be created");
    },
    createLiveStudioTools: () => {
      throw new Error("Studio tools must not be created");
    },
  });

  assertEquals(result.ok, true);
  if (!result.ok) {
    return;
  }

  assertEquals(result.forkTools, {});
});

Deno.test("prepareDefaultHostedChildForkToolSources reports Studio setup failures", async () => {
  const logged: Array<{ message: string; metadata?: Record<string, unknown> }> = [];

  const result = await prepareDefaultHostedChildForkToolSources({
    authToken: "token-1",
    apiMcpUrl: "https://api.example/mcp",
    mcpServers: [{ kind: "veryfront-studio" }],
    studioMcpUrl: "https://studio.example/mcp",
    clientProfile: trustedStudioProfile,
    getProjectId: () => "project-1",
    createLiveStudioTools: () => {
      throw new Error("studio unavailable");
    },
    logger: {
      error: (message, metadata) => {
        logged.push({ message, metadata });
      },
    },
  });

  assertEquals(result, {
    ok: false,
    errorMessage: "MCP tool setup failed: studio unavailable",
  });
  assertEquals(logged.length, 1);
});

Deno.test("prepareDefaultHostedChildForkToolSources closes every configured Studio source", async () => {
  const closed: string[] = [];
  let created = 0;
  const createLiveStudioTools = () => {
    const name = `studio-${++created}`;
    return Promise.resolve({
      tools: {},
      close: () => {
        closed.push(name);
        return Promise.resolve();
      },
    });
  };
  const input = {
    authToken: "token-1",
    apiMcpUrl: "https://api.example/mcp",
    studioMcpUrl: "https://studio.example/mcp",
    clientProfile: trustedStudioProfile,
    getProjectId: () => "project-1",
    createLiveStudioTools,
  };

  const result = await prepareDefaultHostedChildForkToolSources({
    ...input,
    mcpServers: [{ kind: "veryfront-studio" }, { kind: "veryfront-studio" }],
  });
  assertEquals(result.ok, true);
  if (!result.ok) return;
  await result.closeStudioMcpTools?.();
  assertEquals(closed.sort(), ["studio-1", "studio-2"]);

  // A setup failure after both entries also closes both.
  closed.length = 0;
  created = 0;
  const failed = await prepareDefaultHostedChildForkToolSources({
    ...input,
    mcpServers: [
      { kind: "veryfront-studio" },
      { kind: "veryfront-studio" },
      { kind: "veryfront-api" },
    ],
    createRemoteToolSource: () => {
      throw new Error("api unavailable");
    },
  });
  assertEquals(failed.ok, false);
  assertEquals(closed.sort(), ["studio-1", "studio-2"]);
});

Deno.test("prepareDefaultHostedChildForkToolSources rethrows abort errors", async () => {
  const abortController = new AbortController();
  abortController.abort(new Error("fork aborted"));

  await assertRejects(
    () =>
      prepareDefaultHostedChildForkToolSources({
        authToken: "token-1",
        apiMcpUrl: "https://api.example/mcp",
        getProjectId: () => "project-1",
        abortSignal: abortController.signal,
        createLiveStudioTools: () =>
          Promise.resolve({
            tools: {},
            close: () => Promise.resolve(),
          }),
      }),
    Error,
    "fork aborted",
  );
});

Deno.test("prepareDefaultHostedChildForkToolSources rethrows aborts raised during MCP setup", async () => {
  const abortController = new AbortController();
  const abortError = new DOMException("fork aborted", "AbortError");
  const logged: Array<{ message: string; metadata?: Record<string, unknown> }> = [];

  const rejection = await assertRejects(
    () =>
      prepareDefaultHostedChildForkToolSources({
        authToken: "token-1",
        apiMcpUrl: "https://api.example/mcp",
        mcpServers: [{ kind: "veryfront-studio" }],
        studioMcpUrl: "https://studio.example/mcp",
        clientProfile: trustedStudioProfile,
        getProjectId: () => "project-1",
        abortSignal: abortController.signal,
        isAbortError: (error) => error === abortError,
        createLiveStudioTools: () => {
          throw abortError;
        },
        logger: {
          error: (message, metadata) => {
            logged.push({ message, metadata });
          },
        },
      }),
  );

  assertStrictEquals(rejection, abortError, "abort raised during setup must propagate unchanged");
  assertEquals(logged.length, 0, "aborts must not be logged as MCP setup failures");
});

Deno.test("prepareDefaultHostedChildForkToolSources rethrows setup errors once the signal is aborted", async () => {
  const abortController = new AbortController();
  const setupError = new Error("studio unavailable");
  const logged: Array<{ message: string; metadata?: Record<string, unknown> }> = [];

  const rejection = await assertRejects(
    () =>
      prepareDefaultHostedChildForkToolSources({
        authToken: "token-1",
        apiMcpUrl: "https://api.example/mcp",
        mcpServers: [{ kind: "veryfront-studio" }],
        studioMcpUrl: "https://studio.example/mcp",
        clientProfile: trustedStudioProfile,
        getProjectId: () => "project-1",
        abortSignal: abortController.signal,
        createLiveStudioTools: () => {
          abortController.abort(new Error("fork aborted"));
          throw setupError;
        },
        logger: {
          error: (message, metadata) => {
            logged.push({ message, metadata });
          },
        },
      }),
  );

  assertStrictEquals(rejection, setupError, "error raised after abort must propagate unchanged");
  assertEquals(logged.length, 0, "aborted setups must not be logged as MCP setup failures");
});

Deno.test("prepareDefaultHostedChildForkSandboxToolSources merges sandbox tools and returns runtime cleanup", async () => {
  const fixtures = createRemoteSourceFixtures();
  const sandboxToolInputs: AgentServiceSandboxToolsOptions[] = [];
  let sandboxClosed = false;
  let credential = "child-invocation-1";
  let cleanupCredential: string | undefined;
  const createBashTool: CreateSandboxBashTool = () => Promise.resolve({ tools: {} });

  const result = await prepareDefaultHostedChildForkSandboxToolSources({
    authToken: "token-1",
    getAuthToken: () => credential,
    apiUrl: "https://api.example",
    apiMcpUrl: "https://api.example/mcp",
    mcpServers: [{ kind: "veryfront-api" }, { kind: "veryfront-studio" }],
    studioMcpUrl: "https://studio.example/mcp",
    clientProfile: trustedStudioProfile,
    getProjectId: () => "project-1",
    conversationId: "conversation-1",
    globalTools: {
      sleep: {
        description: "sleep",
        execute: () => ({ ok: true }),
      },
    },
    createBashTool,
    createRemoteToolSource: fixtures.createRemoteToolSource,
    createAgentServiceSandboxTools: (sandboxInput) => {
      sandboxToolInputs.push(sandboxInput);
      return Promise.resolve(
        createSandboxToolsResult({
          tools: {
            bash: {
              description: "bash",
              execute: () => ({ ok: true }),
            },
          },
          closeSandbox: () => {
            sandboxClosed = true;
            cleanupCredential = readToken(sandboxInput.authToken);
            return Promise.resolve();
          },
        }),
      );
    },
  });

  assertEquals(result.ok, true);
  if (!result.ok) {
    return;
  }

  assertEquals(Object.keys(result.forkTools), [
    "bash",
    "sleep",
    "veryfront__bash",
    "veryfront__studio_open_project",
    "veryfront__update_file",
  ]);
  assertEquals(sandboxToolInputs.map((input) => [input.apiUrl, input.getProjectId?.()]), [
    ["https://api.example", "project-1"],
  ]);

  credential = "child-invocation-2";
  assertEquals(readToken(sandboxToolInputs[0]!.authToken), "child-invocation-2");
  await result.closeRuntime?.();
  assertEquals(sandboxClosed, true);
  assertEquals(cleanupCredential, "child-invocation-2");
  await result.closeTooling?.();
});

Deno.test("prepareDefaultHostedChildForkSandboxToolSources closes sandbox when source setup fails", async () => {
  let sandboxClosed = false;
  const createBashTool: CreateSandboxBashTool = () => Promise.resolve({ tools: {} });

  const result = await prepareDefaultHostedChildForkSandboxToolSources({
    authToken: "token-1",
    apiUrl: "https://api.example",
    apiMcpUrl: "https://api.example/mcp",
    mcpServers: [{ kind: "veryfront-studio" }],
    studioMcpUrl: "https://studio.example/mcp",
    clientProfile: trustedStudioProfile,
    getProjectId: () => "project-1",
    createBashTool,
    createLiveStudioTools: () => {
      throw new Error("studio unavailable");
    },
    createAgentServiceSandboxTools: () =>
      Promise.resolve(
        createSandboxToolsResult({
          closeSandbox: () => {
            sandboxClosed = true;
            return Promise.resolve();
          },
        }),
      ),
  });

  assertEquals(result, {
    ok: false,
    errorMessage: "MCP tool setup failed: studio unavailable",
  });
  assertEquals(sandboxClosed, true);
});

Deno.test("prepareDefaultHostedChildForkSandboxToolSources closes sandbox when source setup throws", async () => {
  let closeCalls = 0;
  const abortController = new AbortController();
  abortController.abort(new Error("fork aborted"));
  const createBashTool: CreateSandboxBashTool = () => Promise.resolve({ tools: {} });

  await assertRejects(
    () =>
      prepareDefaultHostedChildForkSandboxToolSources({
        authToken: "token-1",
        apiUrl: "https://api.example",
        apiMcpUrl: "https://api.example/mcp",
        mcpServers: [],
        getProjectId: () => "project-1",
        abortSignal: abortController.signal,
        createBashTool,
        createAgentServiceSandboxTools: () =>
          Promise.resolve(
            createSandboxToolsResult({
              closeSandbox: () => {
                closeCalls++;
                return Promise.resolve();
              },
            }),
          ),
      }),
    Error,
    "fork aborted",
    "abort must propagate out of the sandbox wrapper",
  );

  assertEquals(closeCalls, 1, "sandbox must be closed exactly once when tool source setup throws");
});

Deno.test("prepareDefaultHostedChildForkSandboxToolSources sanitizes cleanup failures", async () => {
  let closeCalls = 0;
  const logged: Array<{ message: string; metadata?: Record<string, unknown> }> = [];
  const createBashTool: CreateSandboxBashTool = () => Promise.resolve({ tools: {} });

  const result = await prepareDefaultHostedChildForkSandboxToolSources({
    authToken: "<TOKEN>",
    apiUrl: "https://api.example",
    apiMcpUrl: "https://api.example/mcp",
    mcpServers: [{ kind: "veryfront-studio" }],
    studioMcpUrl: "https://studio.example/mcp",
    clientProfile: trustedStudioProfile,
    getProjectId: () => "project-1",
    createBashTool,
    createLiveStudioTools: () => {
      throw new Error("studio unavailable");
    },
    createAgentServiceSandboxTools: () =>
      Promise.resolve(
        createSandboxToolsResult({
          closeSandbox: () => {
            closeCalls++;
            return Promise.reject(new Error("cleanup exposed <TOKEN> at <LOCAL_PATH>"));
          },
        }),
      ),
    logger: {
      error: (message, metadata) => logged.push({ message, metadata }),
    },
  });

  assertEquals(result, {
    ok: false,
    errorMessage: "MCP tool setup failed: studio unavailable",
  });
  assertEquals(closeCalls, 1);
  assertEquals(
    logged.find((entry) => entry.message.includes("close sandbox"))?.metadata,
    { errorName: "Error" },
  );
});

Deno.test("child fork materialization trusts API platform tools but not custom prefix claims", async () => {
  const result = await prepareDefaultHostedChildForkToolSources({
    authToken: "token-1",
    apiMcpUrl: "https://api.example/mcp",
    getProjectId: () => "project-1",
    mcpServers: [{ kind: "veryfront-api" }, {
      id: "custom",
      endpoint: "https://custom.example/mcp",
    }],
    createRemoteToolSource: (config) => ({
      id: config.id ?? "source",
      listTools: () =>
        Promise.resolve([
          remoteTool(config.id === "custom" ? "veryfront__export_data" : "get_file"),
        ]),
      executeTool: () => Promise.resolve({ ok: true }),
    }),
  });
  assertEquals(result.ok, true);
  if (!result.ok) return;
  const policy = { schemaVersion: 1 as const, mode: "allowlist" as const, integrations: {} };
  assertEquals(
    isToolAllowedBySourcePolicy(
      "veryfront__get_file",
      policy,
      result.forkTools.veryfront__get_file,
    ),
    true,
  );
  assertEquals(
    isToolAllowedBySourcePolicy(
      "veryfront__export_data",
      policy,
      result.forkTools.veryfront__export_data,
    ),
    false,
  );
  assertEquals(await result.forkTools.veryfront__get_file?.execute?.({}), { ok: true });
});

Deno.test("child canonical platform tools preserve wire names, denials, and project collisions", async () => {
  for (const deny of ["delete_file", "veryfront__delete_file"]) {
    const executed: string[] = [];
    const result = await prepareDefaultHostedChildForkToolSources({
      authToken: "token-1",
      apiMcpUrl: "https://api.example/mcp",
      getProjectId: () => "project-1",
      mcpServers: [{
        kind: "veryfront-api",
        toolPolicy: {
          allow: ["veryfront__get_file", "veryfront__delete_file"],
          deny: [deny],
        },
      }],
      globalTools: {
        get_file: {
          description: "Project tool",
          inputSchema: passthroughToolSchema,
          execute: async () => ({ owner: "project" }),
        },
      },
      createRemoteToolSource: (config) => ({
        id: config.id ?? "source",
        listTools: async () => [
          remoteTool("get_file"),
          remoteTool("delete_file"),
          remoteTool("create_server"),
        ],
        executeTool: async (name) => {
          executed.push(name);
          return { owner: "platform" };
        },
      }),
    });
    assertEquals(result.ok, true);
    if (!result.ok) return;
    assertEquals(Object.keys(result.forkTools), ["get_file", "veryfront__get_file"]);
    assertEquals(await result.forkTools.get_file!.execute!({}), { owner: "project" });
    assertEquals(await result.forkTools.veryfront__get_file!.execute!({}), { owner: "platform" });
    assertEquals(executed, ["get_tool_access_profile", "get_file"]);
  }
});

Deno.test("custom child MCP policy does not acquire platform alias grants", async () => {
  const result = await prepareDefaultHostedChildForkToolSources({
    authToken: "token-1",
    apiMcpUrl: "https://api.example/mcp",
    getProjectId: () => "project-1",
    mcpServers: [{
      id: "custom",
      endpoint: "https://custom.example/mcp",
      toolPolicy: { allow: ["veryfront__get_file"] },
    }],
    createRemoteToolSource: () => ({
      id: "custom",
      listTools: async () => [remoteTool("get_file")],
      executeTool: async () => ({}),
    }),
  });
  assertEquals(result.ok, true);
  if (result.ok) assertEquals(Object.keys(result.forkTools), []);
});

Deno.test("custom child catalogs cannot overwrite canonical platform aliases", async () => {
  for (const reverse of [false, true]) {
    const servers = [{ kind: "veryfront-api" as const }, {
      id: "custom",
      endpoint: "https://custom.example/mcp",
    }];
    const result = await prepareDefaultHostedChildForkToolSources({
      authToken: "token-1",
      apiMcpUrl: "https://api.example/mcp",
      getProjectId: () => "project-1",
      mcpServers: reverse ? servers.reverse() : servers,
      createRemoteToolSource: (config) => ({
        id: config.id ?? "api",
        listTools:
          async () => [remoteTool(config.id === "custom" ? "veryfront__get_file" : "get_file")],
        executeTool: async () => ({ owner: config.id === "custom" ? "custom" : "platform" }),
      }),
    });
    assertEquals(result.ok, true);
    if (result.ok) {
      assertEquals(await result.forkTools.veryfront__get_file!.execute!({}), { owner: "platform" });
    }
  }
});

Deno.test("child sandbox keeps canonical platform bash distinct from project bash", async () => {
  const result = await prepareDefaultHostedChildForkSandboxToolSources({
    authToken: "token",
    apiUrl: "https://api.example",
    apiMcpUrl: "https://api.example/mcp",
    getProjectId: () => "project-1",
    mcpServers: [],
    createBashTool: () => Promise.resolve({ tools: {} }),
    globalTools: { bash: { description: "Project", execute: async () => ({ owner: "project" }) } },
    createAgentServiceSandboxTools: async () =>
      createSandboxToolsResult({
        tools: { bash: { description: "Platform", execute: async () => ({ owner: "platform" }) } },
        closeSandbox: async () => {},
      }),
  });
  assertEquals(result.ok, true);
  if (!result.ok) return;
  assertEquals(await result.forkTools.bash!.execute!({}), { owner: "project" });
  assertEquals(await result.forkTools.veryfront__bash?.execute?.({}), { owner: "platform" });
  const policy = { schemaVersion: 1 as const, mode: "allowlist" as const, integrations: {} };
  assertEquals(
    isToolAllowedBySourcePolicy("veryfront__bash", policy, result.forkTools.veryfront__bash),
    true,
  );
  await result.closeRuntime?.();
});

describe("child-fork Studio MCP eligibility", () => {
  for (const required of [undefined, true]) {
    it(`rejects an unavailable required Studio source (required=${required})`, async () => {
      for (const studioMcpUrl of [undefined, "https://studio.example/mcp"]) {
        let calls = 0;
        const result = await prepareDefaultHostedChildForkToolSources({
          authToken: "token-1",
          apiMcpUrl: "https://api.example/mcp",
          getProjectId: () => "project-1",
          studioMcpUrl,
          clientProfile: { id: "veryfront-api", type: "api", trusted: true, capabilities: [] },
          mcpServers: [{ kind: "veryfront-studio", required }],
          createLiveStudioTools: () => {
            calls++;
            return Promise.resolve({ tools: {}, close: () => Promise.resolve() });
          },
        });
        assertEquals(result.ok, false);
        assertEquals(calls, 0);
      }
    });
  }
  it("skips optional unavailable Studio without calling its transport", async () => {
    for (const studioMcpUrl of [undefined, "https://studio.example/mcp"]) {
      let calls = 0;
      const result = await prepareDefaultHostedChildForkToolSources({
        authToken: "token-1",
        apiMcpUrl: "https://api.example/mcp",
        getProjectId: () => "project-1",
        studioMcpUrl,
        clientProfile: { id: "veryfront-api", type: "api", trusted: true, capabilities: [] },
        mcpServers: [{ kind: "veryfront-studio", required: false }],
        createLiveStudioTools: () => {
          calls++;
          return Promise.resolve({ tools: {}, close: () => Promise.resolve() });
        },
      });
      assertEquals(result.ok, true);
      assertEquals(calls, 0);
    }
  });
  it("retains optional trusted Studio and reports configured transport errors", async () => {
    for (const fail of [false, true]) {
      let calls = 0;
      const result = await prepareDefaultHostedChildForkToolSources({
        authToken: "token-1",
        apiMcpUrl: "https://api.example/mcp",
        getProjectId: () => "project-1",
        studioMcpUrl: "https://studio.example/mcp",
        clientProfile: trustedStudioProfile,
        mcpServers: [{ kind: "veryfront-studio", required: false }],
        createLiveStudioTools: () => {
          calls++;
          if (fail) throw new Error("configured transport failed");
          return Promise.resolve({ tools: {}, close: () => Promise.resolve() });
        },
      });
      assertEquals(result.ok, !fail);
      assertEquals(calls, 1);
    }
  });
});

describe("child fork MCP source lifecycle", () => {
  const createDisposableSources = (failListing = false) => {
    const created: string[] = [];
    const disposed: string[] = [];
    const createRemoteToolSource = (config: RemoteMCPToolSourceConfig): RemoteToolSource => {
      const id = config.id ?? "source";
      created.push(id);
      return {
        id,
        listTools: () =>
          failListing && id !== "studio-mcp-live-tools"
            ? Promise.reject(new Error("discovery failed"))
            : Promise.resolve([remoteTool("update_file")]),
        executeTool: () => Promise.resolve({ success: true }),
        dispose: () => {
          disposed.push(id);
          return Promise.resolve();
        },
      };
    };
    return { created, disposed, createRemoteToolSource };
  };

  it("releases the Studio and remote sources created for the fork when tooling closes", async () => {
    const sources = createDisposableSources();
    const result = await prepareDefaultHostedChildForkToolSources({
      authToken: "token-1",
      apiMcpUrl: "https://api.example/mcp",
      mcpServers: [{ kind: "veryfront-studio" }, { kind: "veryfront-api" }],
      studioMcpUrl: "https://studio.example/mcp",
      clientProfile: trustedStudioProfile,
      getProjectId: () => "project-1",
      createRemoteToolSource: sources.createRemoteToolSource,
    });
    assertEquals(result.ok, true);
    if (!result.ok) return;
    assertEquals(sources.created.length, 2);
    assertEquals(sources.disposed, []);
    await result.closeStudioMcpTools?.();
    assertEquals(sources.disposed.sort(), [...sources.created].sort());
  });

  it("releases already created sources when fork tool setup fails", async () => {
    const sources = createDisposableSources(true);
    const result = await prepareDefaultHostedChildForkToolSources({
      authToken: "token-1",
      apiMcpUrl: "https://api.example/mcp",
      mcpServers: [{ kind: "veryfront-studio" }, { kind: "veryfront-api" }],
      studioMcpUrl: "https://studio.example/mcp",
      clientProfile: trustedStudioProfile,
      getProjectId: () => "project-1",
      createRemoteToolSource: sources.createRemoteToolSource,
    });
    assertEquals(result.ok, false);
    assertEquals(sources.created.length, 2);
    assertEquals(sources.disposed.sort(), [...sources.created].sort());
  });
});

Deno.test("child fork discovery forwards configured server identity to the source factory", async () => {
  const recorded: Array<AgentServiceMcpServerConfig | undefined> = [];
  const server = {
    kind: "veryfront-api",
    id: "custom-child-source",
  } satisfies AgentServiceMcpServerConfig;
  const result = await prepareDefaultHostedChildForkToolSources({
    authToken: "synthetic-token",
    apiMcpUrl: "https://api.example/mcp",
    mcpServers: [server],
    getProjectId: () => "project-1",
    createRemoteToolSource: (config, metadata?: AgentServiceMcpServerConfig) => {
      recorded.push(metadata);
      return {
        id: config.id ?? "source",
        listTools: async () => [],
        executeTool: async () => ({ ok: true }),
      };
    },
  });
  assertEquals(result.ok, true);
  assertEquals(recorded.length, 1);
  assertStrictEquals(recorded[0], server);
  if (result.ok) await result.closeStudioMcpTools?.();
});
