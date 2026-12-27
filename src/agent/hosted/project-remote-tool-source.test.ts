import { listProjectScopedRemoteToolNames } from "#veryfront/tool/project-scoped-remote-tools.ts";
import type { ToolApprovalGate } from "#veryfront/tool/approval.ts";
import { bindAccountApprovalRules } from "#veryfront/tool/account-approval-rules.ts";
import {
  assertEquals,
  assertExists,
  assertInstanceOf,
  assertRejects,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type {
  RemoteMCPToolSourceConfig,
  RemoteToolSource,
  ToolDefinition,
  ToolExecutionContext,
} from "#veryfront/tool";
import {
  createHostedMcpToolPolicySource,
  createHostedProjectRemoteToolSource,
  createHostedProjectRemoteToolSources,
  type HostedStudioProjectReferenceResolver,
  resolveHostedStudioProjectToolInput,
} from "./project-remote-tool-source.ts";
import { NETWORK_ERROR, PERMISSION_DENIED, TIMEOUT_ERROR, VeryfrontError } from "#veryfront/errors";
import { createUnconfirmedProjectContextSwitchResult } from "../project/context.ts";

it("forwards owner disposal through the hosted project source without changing run scope", async () => {
  const context = { runId: "run-one" };
  let disposedContext: ToolExecutionContext | undefined;
  const source = createHostedProjectRemoteToolSource({
    source: {
      id: "owned",
      listTools: async () => [],
      executeTool: async () => undefined,
      dispose: async (value) => {
        disposedContext = value;
      },
    },
    defaultProjectId: "project-one",
  });
  await source.dispose?.(context);
  assertEquals(disposedContext, context);
});

function projectFileTool(name: string): ToolDefinition {
  return {
    name,
    description: `${name} description`,
    parameters: {
      type: "object",
      properties: {
        project_reference: { type: "string" },
        path: { type: "string" },
      },
      required: ["project_reference", "path"],
    },
  };
}

function optionalProjectReferenceTool(name: string): ToolDefinition {
  return {
    name,
    description: `${name} description`,
    parameters: {
      type: "object",
      properties: {
        project_reference: { type: "string" },
        agent_id: { type: "string" },
        config: { type: "object" },
      },
      required: ["agent_id"],
    },
  };
}

function navigationTool(name: string): ToolDefinition {
  return {
    name,
    description: `${name} description`,
    parameters: {
      type: "object",
      properties: {
        project_reference: { type: "string" },
      },
      required: ["project_reference"],
    },
  };
}

function simpleTool(name: string): ToolDefinition {
  return {
    name,
    description: `${name} description`,
    parameters: { type: "object", properties: {} },
  };
}

function createRemoteSource(input: {
  id?: string;
  tools: ToolDefinition[];
  execute?: (
    toolName: string,
    args: unknown,
    context?: ToolExecutionContext,
  ) => Promise<unknown> | unknown;
}): RemoteToolSource {
  return {
    id: input.id ?? "source-1",
    listTools: () => Promise.resolve(input.tools),
    executeTool: async (toolName, args, context) =>
      input.execute?.(toolName, args, context) ?? { ok: true },
  };
}

async function resolveTestHeaders(
  headers: RemoteMCPToolSourceConfig["headers"],
  context?: ToolExecutionContext,
): Promise<HeadersInit | undefined> {
  return typeof headers === "function" ? await headers(context) : headers;
}

async function resolveTestEndpoint(
  endpoint: RemoteMCPToolSourceConfig["endpoint"],
): Promise<string> {
  return typeof endpoint === "function" ? await endpoint() : endpoint;
}

Deno.test("hosted remote tool sources do not carry legacy end-user identity plumbing", async () => {
  const forbidden = [
    ["get", "End", "User", "Id"].join(""),
    ["end", "user", "id"].join("_"),
  ];
  const productionFiles = [
    {
      label: "src/agent/hosted/project-remote-tool-source.ts",
      url: new URL("./project-remote-tool-source.ts", import.meta.url),
    },
    {
      label: "src/agent/hosted/chat-runtime-tool-assembly.ts",
      url: new URL("./chat-runtime-tool-assembly.ts", import.meta.url),
    },
  ];
  const offenders: string[] = [];

  for (const file of productionFiles) {
    const source = await Deno.readTextFile(file.url);
    for (const token of forbidden) {
      if (source.includes(token)) {
        offenders.push(`${file.label}:${token}`);
      }
    }
  }

  assertEquals(offenders, []);
});

Deno.test("createHostedProjectRemoteToolSource scopes tool listings and hydrates project inputs", async () => {
  const executeCalls: Array<{ toolName: string; args: unknown; context?: ToolExecutionContext }> =
    [];
  const source = createHostedProjectRemoteToolSource({
    source: createRemoteSource({
      tools: [projectFileTool("update_file"), navigationTool("studio_open_project")],
      execute: (toolName, args, context) => {
        executeCalls.push({ toolName, args, context });
        return { ok: true };
      },
    }),
    defaultProjectId: () => "project-1",
    projectScopedRemoteToolOptions: {
      projectNavigationToolNames: ["studio_open_project"],
    },
  });

  assertEquals(
    (await source.listTools()).map((tool) => tool.name),
    ["update_file", "studio_open_project"],
  );

  await source.executeTool("update_file", { path: "AGENTS.md" });

  assertEquals(executeCalls, [
    {
      toolName: "update_file",
      args: { path: "AGENTS.md", project_reference: "project-1" },
      context: { projectId: "project-1" },
    },
  ]);
});

/** Make the next listing refetch: a call names a tool the cached catalog lacks. */
async function refreshCatalog(source: RemoteToolSource): Promise<unknown> {
  await source.listTools();
  return await source.executeTool("not_advertised", {}).then(
    () => undefined,
    (error: unknown) => error,
  );
}

describe("hosted project remote tool catalog resilience", () => {
  it("serves every listing and call of a run from one catalog fetch", async () => {
    let listCalls = 0;
    const executeCalls: Array<{ toolName: string; args: unknown }> = [];
    const source = createHostedProjectRemoteToolSource({
      source: {
        id: "veryfront-mcp",
        async listTools() {
          listCalls++;
          return [
            projectFileTool("create_file"),
            projectFileTool("get_file"),
            projectFileTool("update_file"),
          ];
        },
        async executeTool(toolName, args) {
          executeCalls.push({ toolName, args });
          return { success: true, version: 2 };
        },
      },
      defaultProjectId: "project-1",
    });

    assertEquals((await source.listTools()).map((tool) => tool.name), [
      "create_file",
      "get_file",
      "update_file",
    ]);
    assertEquals((await source.listTools()).map((tool) => tool.name), [
      "create_file",
      "get_file",
      "update_file",
    ]);
    assertEquals(
      await source.executeTool("update_file", {
        path: "plans/inbox-agent.md",
        content: "Refined plan",
      }),
      { success: true, version: 2 },
    );
    assertEquals(listCalls, 1);
    assertEquals(executeCalls, [{
      toolName: "update_file",
      args: {
        path: "plans/inbox-agent.md",
        content: "Refined plan",
        project_reference: "project-1",
      },
    }]);
  });

  for (
    const [label, transientError] of [
      ["a timeout", () => new DOMException("Chat stream idle timeout", "TimeoutError")],
      ["a framework timeout error", () => TIMEOUT_ERROR.create({ detail: "timed out" })],
    ] as const
  ) {
    it(`keeps the previous catalog when a refresh fails with ${label}`, async () => {
      let listCalls = 0;
      const source = createHostedProjectRemoteToolSource({
        source: {
          id: "veryfront-mcp",
          async listTools() {
            listCalls++;
            if (listCalls === 2) throw transientError();
            return [projectFileTool("update_file")];
          },
          async executeTool() {
            return { success: true };
          },
        },
        defaultProjectId: "project-1",
      });

      const refused = await refreshCatalog(source);
      assertInstanceOf(refused, VeryfrontError);
      assertEquals(refused.slug, "permission-denied");
      assertEquals(listCalls, 2, "the refresh must have reached the source once");
      assertEquals(
        (await source.listTools()).map((tool) => tool.name),
        ["update_file"],
        "a failed refresh must not be cached",
      );
      assertEquals(listCalls, 3, "the next listing must retry the refresh");
      assertEquals((await source.listTools()).map((tool) => tool.name), ["update_file"]);
      assertEquals(listCalls, 3, "a successful refresh must be cached again");
    });
  }

  it("does not reuse a catalog after a project switch", async () => {
    let projectId = "project-1";
    let listCalls = 0;
    const source = createHostedProjectRemoteToolSource({
      source: {
        id: "veryfront-mcp",
        async listTools() {
          listCalls++;
          if (listCalls > 1) throw new DOMException("Timed out", "TimeoutError");
          return [projectFileTool("update_file")];
        },
        async executeTool() {
          return { success: true };
        },
      },
      defaultProjectId: () => projectId,
    });

    assertEquals((await source.listTools()).map((tool) => tool.name), ["update_file"]);
    projectId = "project-2";

    await assertRejects(
      () => source.listTools(),
      DOMException,
      "Timed out",
    );
  });

  it("does not reuse a catalog after a branch switch", async () => {
    let branchId = "branch-1";
    let listCalls = 0;
    const source = createHostedProjectRemoteToolSource({
      source: {
        id: "veryfront-mcp",
        async listTools() {
          listCalls++;
          if (listCalls > 1) throw new DOMException("Timed out", "TimeoutError");
          return [projectFileTool("update_file")];
        },
        async executeTool() {
          return { success: true };
        },
      },
      defaultProjectId: "project-1",
      getActiveBranchId: () => branchId,
    });

    assertEquals((await source.listTools()).map((tool) => tool.name), ["update_file"]);
    branchId = "branch-2";

    await assertRejects(() => source.listTools(), DOMException, "Timed out");
  });

  it("does not reuse a catalog across authorization contexts", async () => {
    let listCalls = 0;
    const source = createHostedProjectRemoteToolSource({
      source: {
        id: "veryfront-mcp",
        async listTools() {
          listCalls++;
          if (listCalls > 1) throw new DOMException("Timed out", "TimeoutError");
          return [projectFileTool("update_file")];
        },
        async executeTool() {
          return { success: true };
        },
      },
      defaultProjectId: "project-1",
    });

    assertEquals(
      (await source.listTools({ authToken: "credential-a" })).map((tool) => tool.name),
      ["update_file"],
    );
    await assertRejects(
      () => source.listTools({ authToken: "credential-b" }),
      DOMException,
      "Timed out",
    );
  });

  for (
    const [slug, failure] of [
      ["permission-denied", () => PERMISSION_DENIED.create({ detail: "Catalog access denied" })],
      ["network-error", () => NETWORK_ERROR.create({ detail: "Malformed remote tool catalog" })],
    ] as const
  ) {
    it(`does not retain a catalog after a ${slug} refresh failure`, async () => {
      let listCalls = 0;
      const source = createHostedProjectRemoteToolSource({
        source: {
          id: "veryfront-mcp",
          async listTools() {
            listCalls++;
            if (listCalls === 2) throw failure();
            if (listCalls === 3) throw new DOMException("Timed out", "TimeoutError");
            return [projectFileTool("update_file")];
          },
          async executeTool() {
            return { success: true };
          },
        },
        defaultProjectId: "project-1",
      });

      const error = await refreshCatalog(source);
      assertInstanceOf(error, VeryfrontError);
      assertEquals(error.slug, slug);
      await assertRejects(() => source.listTools(), DOMException, "Timed out");
    });
  }

  it("fetches again for a waiting caller when the caller that started the shared fetch is cancelled", async () => {
    let listCalls = 0;
    let releaseFirst!: () => void;
    const source = createHostedProjectRemoteToolSource({
      source: {
        id: "veryfront-mcp",
        async listTools(context) {
          listCalls++;
          if (listCalls === 1) {
            await new Promise<void>((resolve) => releaseFirst = resolve);
            context?.abortSignal?.throwIfAborted();
          }
          return [projectFileTool("update_file")];
        },
        async executeTool() {
          return { success: true };
        },
      },
      defaultProjectId: "project-1",
    });

    const controller = new AbortController();
    const cancelled = source.listTools({ abortSignal: controller.signal });
    const waiting = source.listTools();
    controller.abort(new Error("step cancelled"));
    releaseFirst();

    await assertRejects(() => cancelled, Error, "step cancelled");
    assertEquals((await waiting).map((tool) => tool.name), ["update_file"]);
    assertEquals(listCalls, 2);
  });
});

Deno.test("createHostedProjectRemoteToolSource replaces model-supplied project references", async () => {
  let executedArgs: unknown;
  const source = createHostedProjectRemoteToolSource({
    source: createRemoteSource({
      tools: [projectFileTool("update_file")],
      execute: (_toolName, args) => {
        executedArgs = args;
        return { ok: true };
      },
    }),
    defaultProjectId: "trusted-project",
  });

  await source.executeTool("update_file", {
    path: "AGENTS.md",
    project_reference: "attacker-project",
  }, { projectId: "trusted-project" });

  assertEquals(executedArgs, {
    path: "AGENTS.md",
    project_reference: "trusted-project",
  });
});

Deno.test("createHostedProjectRemoteToolSource hydrates optional declared project references", async () => {
  const executeCalls: Array<{ toolName: string; args: unknown; context?: ToolExecutionContext }> =
    [];
  const source = createHostedProjectRemoteToolSource({
    source: createRemoteSource({
      tools: [optionalProjectReferenceTool("generate_agent_avatar")],
      execute: (toolName, args, context) => {
        executeCalls.push({ toolName, args, context });
        return { avatar_url: "https://api.example/avatar.svg" };
      },
    }),
    defaultProjectId: () => "project-1",
  });

  await source.executeTool("generate_agent_avatar", {
    agent_id: "harvest-assistant",
    config: { seed: "harvest-assistant" },
  });

  assertEquals(executeCalls, [
    {
      toolName: "generate_agent_avatar",
      args: {
        agent_id: "harvest-assistant",
        config: { seed: "harvest-assistant" },
        project_reference: "project-1",
      },
      context: { projectId: "project-1" },
    },
  ]);
});

Deno.test("createHostedProjectRemoteToolSource applies local input preparation before execution", async () => {
  let executedArgs: unknown;
  const source = createHostedProjectRemoteToolSource({
    source: createRemoteSource({
      tools: [projectFileTool("create_file")],
      execute: (_toolName, args) => {
        executedArgs = args;
        return { ok: true };
      },
    }),
    defaultProjectId: "project-1",
    prepareToolInput: ({ toolInput }) => ({
      ...toolInput,
      path: "research/report.md",
    }),
  });

  await source.executeTool("create_file", { content: "hello" });

  assertEquals(executedArgs, {
    content: "hello",
    path: "research/report.md",
    project_reference: "project-1",
  });
});

Deno.test("createHostedProjectRemoteToolSource retries configured write collisions with the fallback tool", async () => {
  const executeCalls: string[] = [];
  const source = createHostedProjectRemoteToolSource({
    source: createRemoteSource({
      tools: [projectFileTool("create_file"), projectFileTool("update_file")],
      execute: (toolName) => {
        executeCalls.push(toolName);
        return toolName === "create_file"
          ? { isError: true, message: "file already exists" }
          : { ok: true };
      },
    }),
    defaultProjectId: "project-1",
    shouldRetryWithTool: ({ error }) => {
      if (typeof error !== "object" || error === null) {
        return false;
      }
      return Reflect.get(error, "message") === "file already exists";
    },
  });

  assertEquals(await source.executeTool("create_file", { path: "report.md" }), { ok: true });
  assertEquals(executeCalls, ["create_file", "update_file"]);
});

Deno.test("createHostedProjectRemoteToolSource does not retry with a tool an account rule covers", async () => {
  const requestToolApproval: ToolApprovalGate = () =>
    Promise.resolve({ approved: true, outcome: "approved" });
  bindAccountApprovalRules(
    requestToolApproval,
    () => Promise.resolve([{ tools: ["update_file"], policy: {} }]),
  );
  for (const thrown of [true, false]) {
    const executeCalls: string[] = [];
    const source = createHostedProjectRemoteToolSource({
      source: createRemoteSource({
        tools: [projectFileTool("create_file"), projectFileTool("update_file")],
        execute: (toolName) => {
          executeCalls.push(toolName);
          if (thrown) throw new Error("file already exists");
          return { isError: true, message: "file already exists" };
        },
      }),
      defaultProjectId: "project-1",
      shouldRetryWithTool: () => true,
    });
    const call = () =>
      source.executeTool("create_file", { path: "report.md" }, { requestToolApproval });
    if (thrown) await assertRejects(call, Error, "file already exists");
    else assertEquals(await call(), { isError: true, message: "file already exists" });
    assertEquals(executeCalls, ["create_file"]);
  }
});

Deno.test("createHostedProjectRemoteToolSource does not retry with an unadvertised tool", async () => {
  const executeCalls: string[] = [];
  const source = createHostedProjectRemoteToolSource({
    source: createRemoteSource({
      tools: [projectFileTool("create_file")],
      execute: (toolName) => {
        executeCalls.push(toolName);
        return { isError: true, message: "file already exists" };
      },
    }),
    defaultProjectId: "project-1",
    shouldRetryWithTool: () => true,
  });

  await assertRejects(
    () => source.executeTool("create_file", { path: "report.md" }),
    Error,
  );
  assertEquals(executeCalls, ["create_file"]);
});

Deno.test("createHostedProjectRemoteToolSource does not retry outside the tool allowlist", async () => {
  const executeCalls: string[] = [];
  const source = createHostedProjectRemoteToolSource({
    source: createRemoteSource({
      tools: [projectFileTool("create_file"), projectFileTool("update_file")],
      execute: (toolName) => {
        executeCalls.push(toolName);
        return { isError: true, message: "file already exists" };
      },
    }),
    defaultProjectId: "project-1",
    allowedToolNames: new Set(["create_file"]),
    shouldRetryWithTool: () => true,
  });

  await assertRejects(
    () => source.executeTool("create_file", { path: "report.md" }),
    Error,
  );
  assertEquals(executeCalls, ["create_file"]);
});

Deno.test("createHostedProjectRemoteToolSource retries thrown errors and rethrows non-retry errors", async () => {
  const executeCalls: string[] = [];
  const source = createHostedProjectRemoteToolSource({
    source: createRemoteSource({
      tools: [projectFileTool("create_file"), projectFileTool("update_file")],
      execute: (toolName) => {
        executeCalls.push(toolName);
        if (toolName === "create_file") {
          throw new Error("file already exists");
        }
        return { ok: true };
      },
    }),
    defaultProjectId: "project-1",
    shouldRetryWithTool: ({ error }) =>
      error instanceof Error && error.message === "file already exists",
  });

  assertEquals(await source.executeTool("create_file", { path: "report.md" }), { ok: true });
  assertEquals(executeCalls, ["create_file", "update_file"]);

  const failingSource = createHostedProjectRemoteToolSource({
    source: createRemoteSource({
      tools: [projectFileTool("create_file")],
      execute: () => {
        throw new Error("permission denied");
      },
    }),
    defaultProjectId: "project-1",
    shouldRetryWithTool: () => false,
  });

  await assertRejects(
    () => failingSource.executeTool("create_file", { path: "report.md" }),
    Error,
    "permission denied",
  );
});

Deno.test("createHostedProjectRemoteToolSource reports project navigation and steering mutations", async () => {
  const switchedProjectIds: string[] = [];
  const mutations: Array<{ instructionsChanged: boolean; skillsChanged: boolean }> = [];
  const source = createHostedProjectRemoteToolSource({
    source: createRemoteSource({
      tools: [navigationTool("studio_open_project"), projectFileTool("update_file")],
      execute: (toolName) => {
        if (toolName === "studio_open_project") {
          return { success: true, project_id: "project-2", slug: "project-two" };
        }
        return { success: true };
      },
    }),
    defaultProjectId: () => "project-1",
    projectScopedRemoteToolOptions: {
      projectNavigationToolNames: ["studio_open_project"],
    },
    onProjectSwitch: (projectId) => {
      switchedProjectIds.push(projectId);
    },
    onSteeringMutation: (mutation) => {
      mutations.push({
        instructionsChanged: mutation.instructionsChanged,
        skillsChanged: mutation.skillsChanged,
      });
    },
  });

  await source.executeTool("studio_open_project", { project_reference: "project-two" });
  await source.executeTool("update_file", { path: "AGENTS.md" });
  await source.executeTool("update_file", {
    path: "agents/researcher/resources/schema.json",
  });

  assertEquals(switchedProjectIds, ["project-2"]);
  assertEquals(mutations, [
    { instructionsChanged: true, skillsChanged: false },
    { instructionsChanged: false, skillsChanged: true },
  ]);
});

Deno.test("createHostedProjectRemoteToolSource fails closed on claimed but unconfirmed navigation", async () => {
  let switchCount = 0;
  const source = createHostedProjectRemoteToolSource({
    source: createRemoteSource({
      tools: [navigationTool("studio_open_project")],
      execute: () => ({
        structuredContent: {
          success: true,
          project_id: "different-project",
          slug: "different-project",
        },
      }),
    }),
    defaultProjectId: () => "project-1",
    projectScopedRemoteToolOptions: {
      projectNavigationToolNames: ["studio_open_project"],
    },
    onProjectSwitch: () => {
      switchCount += 1;
    },
  });

  assertEquals(
    await source.executeTool("studio_open_project", { project_reference: "requested-project" }),
    createUnconfirmedProjectContextSwitchResult(),
  );
  assertEquals(switchCount, 0);
});

Deno.test("createHostedProjectRemoteToolSource rejects unconfirmed claimed navigation success", async () => {
  let switchCount = 0;
  const source = createHostedProjectRemoteToolSource({
    source: createRemoteSource({
      tools: [navigationTool("studio_open_project")],
      execute: () => ({
        structuredContent: {
          success: true,
          project_id: "different-project",
          slug: "different-project",
        },
      }),
    }),
    projectScopedRemoteToolOptions: {
      projectNavigationToolNames: ["studio_open_project"],
    },
    onProjectSwitch: () => {
      switchCount += 1;
    },
  });

  const result = await source.executeTool("studio_open_project", {
    project_reference: "requested-project",
  });

  assertEquals(result, createUnconfirmedProjectContextSwitchResult());
  assertEquals(switchCount, 0);
});

Deno.test("createHostedProjectRemoteToolSource preserves upstream navigation failure", async () => {
  const failure = { structuredContent: { success: false, message: "not found" } };
  const source = createHostedProjectRemoteToolSource({
    source: createRemoteSource({
      tools: [navigationTool("studio_open_project")],
      execute: () => failure,
    }),
    projectScopedRemoteToolOptions: {
      projectNavigationToolNames: ["studio_open_project"],
    },
    onProjectSwitch: () => {
      throw new Error("unexpected project switch");
    },
  });

  assertEquals(
    await source.executeTool("studio_open_project", {
      project_reference: "missing-project",
    }),
    failure,
  );
});

Deno.test("createHostedProjectRemoteToolSource skips mutation callbacks for failed results", async () => {
  let mutationCount = 0;
  const source = createHostedProjectRemoteToolSource({
    source: createRemoteSource({
      tools: [projectFileTool("update_file")],
      execute: () => ({ isError: true }),
    }),
    defaultProjectId: "project-1",
    onSteeringMutation: () => {
      mutationCount += 1;
    },
  });

  assertEquals(await source.executeTool("update_file", { path: "AGENTS.md" }), { isError: true });
  assertEquals(mutationCount, 0);
});

Deno.test("createHostedProjectRemoteToolSources does not trust Studio metadata for default MCP servers", async () => {
  const configs: RemoteMCPToolSourceConfig[] = [];
  const sources = createHostedProjectRemoteToolSources({
    authToken: "token-1",
    apiMcpUrl: "https://api.example/mcp",
    studioMcpUrl: "https://studio.example/mcp",
    clientProfile: {
      id: "veryfront-studio",
      type: "web",
      trusted: true,
      capabilities: ["ui_panels"],
    },
    getProjectId: () => "project-1",
    createRemoteToolSource: (config) => {
      configs.push(config);
      return createRemoteSource({ id: config.id, tools: [projectFileTool("update_file")] });
    },
  });

  assertEquals(sources.map((source) => source.id), ["veryfront-mcp"]);
  assertEquals(await Promise.all(configs.map((config) => resolveTestEndpoint(config.endpoint))), [
    "https://api.example/projects/project-1/mcp",
  ]);
});

Deno.test("createHostedProjectRemoteToolSources filters Veryfront API MCP tools with the tool access profile", async () => {
  const executed: Array<{ toolName: string; args: unknown }> = [];
  const sources = createHostedProjectRemoteToolSources({
    authToken: "token-1",
    apiMcpUrl: "https://api.example/mcp",
    mcpServers: [{ kind: "veryfront-api" }],
    getProjectId: () => "project-1",
    createRemoteToolSource: (config) =>
      createRemoteSource({
        id: config.id,
        tools: [
          simpleTool("create_server"),
          simpleTool("delete_server"),
          simpleTool("update_file"),
        ],
        execute: (toolName, args) => {
          executed.push({ toolName, args });
          if (toolName === "get_tool_access_profile") {
            return {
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
            };
          }
          return { ok: true };
        },
      }),
  });

  assertEquals(
    (await sources[0]?.listTools({ projectId: "project-1" }))?.map((tool) => tool.name),
    ["veryfront__delete_server", "veryfront__update_file"],
  );
  assertEquals(executed, [
    {
      toolName: "get_tool_access_profile",
      args: { project_reference: "project-1" },
    },
  ]);
});

Deno.test("createHostedProjectRemoteToolSources fails closed for mapped API tools when profile resolution fails", async () => {
  const sources = createHostedProjectRemoteToolSources({
    authToken: "token-1",
    apiMcpUrl: "https://api.example/mcp",
    mcpServers: [{ kind: "veryfront-api" }],
    getProjectId: () => "project-1",
    createRemoteToolSource: (config) =>
      createRemoteSource({
        id: config.id,
        tools: [
          simpleTool("create_invite"),
          simpleTool("create_project_invitation"),
          simpleTool("upsert_project_member"),
          simpleTool("delete_member"),
          simpleTool("delete_project_member"),
          simpleTool("update_file"),
        ],
        execute: (toolName) => {
          if (toolName === "get_tool_access_profile") {
            throw new Error("profile unavailable");
          }
          return { ok: true };
        },
      }),
  });

  assertEquals(
    (await sources[0]?.listTools({ projectId: "project-1" }))?.map((tool) => tool.name),
    ["veryfront__update_file"],
  );
});

Deno.test("createHostedProjectRemoteToolSources builds API and explicit gated Studio MCP sources", async () => {
  const configs: RemoteMCPToolSourceConfig[] = [];
  let activeProjectId = "project-1";
  const sources = createHostedProjectRemoteToolSources({
    authToken: "token-1",
    apiMcpUrl: "https://api.example/mcp",
    studioMcpUrl: "https://studio.example/mcp",
    mcpServers: [{ kind: "veryfront-api" }, { kind: "veryfront-studio" }],
    clientProfile: {
      id: "veryfront-studio",
      type: "web",
      trusted: true,
      capabilities: ["ui_panels"],
    },
    getProjectId: () => activeProjectId,
    conversationId: "conversation-1",
    createRemoteToolSource: (config) => {
      configs.push(config);
      return createRemoteSource({ id: config.id, tools: [projectFileTool("update_file")] });
    },
  });

  assertEquals(sources.map((source) => source.id), ["veryfront-mcp", "studio-mcp"]);
  assertEquals(await Promise.all(configs.map((config) => resolveTestEndpoint(config.endpoint))), [
    "https://api.example/projects/project-1/mcp",
    "https://studio.example/mcp",
  ]);
  assertEquals(await resolveTestHeaders(configs[0]?.headers), {
    Authorization: "Bearer token-1",
  });
  assertEquals(await resolveTestHeaders(configs[0]?.headers, { authToken: "run-token-1" }), {
    Authorization: "Bearer token-1",
  });

  activeProjectId = "project-2";
  assertEquals(
    await resolveTestEndpoint(configs[0]?.endpoint ?? ""),
    "https://api.example/projects/project-2/mcp",
  );
  assertEquals(await resolveTestHeaders(configs[1]?.headers), {
    Authorization: "Bearer token-1",
    "x-conversation-id": "conversation-1",
    "x-project-id": "project-2",
  });
});

Deno.test("createHostedProjectRemoteToolSources throws for explicit Studio MCP without hosted URL", () => {
  const error = assertThrows(
    () =>
      createHostedProjectRemoteToolSources({
        authToken: "token-1",
        apiMcpUrl: "https://api.example/mcp",
        mcpServers: [{ kind: "veryfront-studio" }],
        clientProfile: {
          id: "veryfront-studio",
          type: "web",
          trusted: true,
          capabilities: ["ui_panels"],
        },
        getProjectId: () => "project-1",
        createRemoteToolSource: (config) =>
          createRemoteSource({ id: config.id, tools: [simpleTool("studio_todo_write")] }),
      }),
    VeryfrontError,
    "studioMcpUrl was not provided",
  );
  assertInstanceOf(error, VeryfrontError);
  assertEquals(error.slug, "config-invalid");
});

Deno.test("createHostedProjectRemoteToolSources throws for explicit Studio MCP from disallowed client", () => {
  const error = assertThrows(
    () =>
      createHostedProjectRemoteToolSources({
        authToken: "token-1",
        apiMcpUrl: "https://api.example/mcp",
        studioMcpUrl: "https://studio.example/mcp",
        mcpServers: [{ kind: "veryfront-studio" }],
        clientProfile: {
          id: "veryfront-cli",
          type: "cli",
          trusted: true,
          capabilities: [],
        },
        getProjectId: () => "project-1",
        createRemoteToolSource: (config) =>
          createRemoteSource({ id: config.id, tools: [simpleTool("studio_todo_write")] }),
      }),
    VeryfrontError,
    'client "veryfront-cli" is not allowed to use Studio MCP',
  );
  assertInstanceOf(error, VeryfrontError);
  assertEquals(error.slug, "permission-denied");
});

Deno.test("createHostedProjectRemoteToolSources does not infer Studio MCP from allowed tools", async () => {
  const configs: RemoteMCPToolSourceConfig[] = [];
  const sources = createHostedProjectRemoteToolSources({
    authToken: "token-1",
    apiMcpUrl: "https://api.example/mcp",
    studioMcpUrl: "https://studio.example/mcp",
    clientProfile: {
      id: "veryfront-studio",
      type: "web",
      trusted: true,
      capabilities: ["ui_panels"],
    },
    getProjectId: () => "project-1",
    conversationId: "conversation-1",
    allowedToolNames: new Set(["invoke_agent", "studio_todo_write"]),
    createRemoteToolSource: (config) => {
      configs.push(config);
      return createRemoteSource({
        id: config.id,
        tools: config.id === "studio-mcp"
          ? [simpleTool("studio_todo_write")]
          : [projectFileTool("update_file")],
      });
    },
  });

  assertEquals(sources.map((source) => source.id), ["veryfront-mcp"]);
  assertEquals(await Promise.all(configs.map((config) => resolveTestEndpoint(config.endpoint))), [
    "https://api.example/projects/project-1/mcp",
  ]);
});

it("does not infer Studio when explicit API-only MCP is set", async () => {
  const configs: RemoteMCPToolSourceConfig[] = [];
  const sources = createHostedProjectRemoteToolSources({
    authToken: "token-1",
    apiMcpUrl: "https://api.example/mcp",
    studioMcpUrl: "https://studio.example/mcp",
    mcpServers: [{ kind: "veryfront-api" }],
    clientProfile: {
      id: "veryfront-studio",
      type: "web",
      trusted: true,
      capabilities: ["ui_panels"],
    },
    getProjectId: () => "project-1",
    allowedToolNames: new Set(["studio_todo_write"]),
    createRemoteToolSource: (config) => {
      configs.push(config);
      return createRemoteSource({
        id: config.id,
        tools: [projectFileTool("update_file"), simpleTool("studio_todo_write")],
      });
    },
  });

  assertEquals(sources.map((source) => source.id), ["veryfront-mcp"]);
  assertEquals(await Promise.all(configs.map((config) => resolveTestEndpoint(config.endpoint))), [
    "https://api.example/projects/project-1/mcp",
  ]);
});

Deno.test("createHostedProjectRemoteToolSources preserves an explicit MCP opt-out", () => {
  const configs: RemoteMCPToolSourceConfig[] = [];
  const sources = createHostedProjectRemoteToolSources({
    authToken: "token-1",
    apiMcpUrl: "https://api.example/mcp",
    studioMcpUrl: "https://studio.example/mcp",
    mcpServers: [],
    clientProfile: {
      id: "veryfront-studio",
      type: "web",
      trusted: true,
      capabilities: ["ui_panels"],
    },
    getProjectId: () => "project-1",
    allowedToolNames: new Set(["studio_todo_write"]),
    createRemoteToolSource: (config) => {
      configs.push(config);
      return createRemoteSource({ id: config.id, tools: [] });
    },
  });

  assertEquals(sources, []);
  assertEquals(configs, []);
});

Deno.test("createHostedProjectRemoteToolSources applies API and Studio policies without cross-granting tools", async () => {
  const sources = createHostedProjectRemoteToolSources({
    authToken: "token-1",
    apiMcpUrl: "https://api.example/mcp",
    studioMcpUrl: "https://studio.example/mcp",
    mcpServers: [
      { kind: "veryfront-api", toolPolicy: { allow: ["update_file"] } },
      { kind: "veryfront-studio", toolPolicy: { allow: ["studio_open_project"] } },
    ],
    clientProfile: {
      id: "veryfront-studio",
      type: "web",
      trusted: true,
      capabilities: ["ui_panels"],
    },
    getProjectId: () => "project-1",
    createRemoteToolSource: (config) =>
      createRemoteSource({
        id: config.id,
        tools: [
          projectFileTool("update_file"),
          navigationTool("studio_open_project"),
          simpleTool("delete_project"),
        ],
      }),
  });

  assertEquals(sources.map((source) => source.id), ["veryfront-mcp", "studio-mcp"]);
  assertEquals(
    (await sources[0]?.listTools({ projectId: "project-1" }))?.map((tool) => tool.name),
    ["veryfront__update_file"],
  );
  assertEquals(
    (await sources[1]?.listTools({ projectId: "project-1" }))?.map((tool) => tool.name),
    ["veryfront__studio_open_project"],
  );
  await assertRejects(
    () => sources[0]!.executeTool("studio_open_project", { project_reference: "project-2" }),
    Error,
    'Tool "studio_open_project" is not advertised by remote source "veryfront-mcp"',
  );
  await assertRejects(
    () => sources[1]!.executeTool("delete_project", {}),
    Error,
    'Tool "delete_project" is not advertised by remote source "studio-mcp"',
  );
});

it("uses the active name gate without consulting the fallback for custom MCP servers", async () => {
  const active = new Set(["read_issue"]);
  const createSource = (activation: Set<string> | null) =>
    createHostedProjectRemoteToolSources({
      authToken: "test",
      apiMcpUrl: "https://api.example/mcp",
      mcpServers: [{ id: "issues", endpoint: "https://issues.example/mcp" }],
      getProjectId: () => "project-1",
      activatedRemoteToolNames: activation,
      get allowedToolNames(): Set<string> {
        throw new Error("The activation override takes precedence");
      },
      createRemoteToolSource: () =>
        createRemoteSource({ tools: [simpleTool("read_issue"), simpleTool("write_issue")] }),
    })[0]!;
  const source = createSource(active);
  assertEquals((await source.listTools()).map(({ name }) => name), ["read_issue"]);
  await assertRejects(() => source.executeTool("write_issue", {}));
  active.add("write_issue");
  assertEquals(await source.executeTool("write_issue", {}), { ok: true });
  assertEquals((await createSource(null).listTools()).map(({ name }) => name), [
    "read_issue",
    "write_issue",
  ]);
});

Deno.test("createHostedProjectRemoteToolSources builds explicit MCP server lists", async () => {
  const configs: RemoteMCPToolSourceConfig[] = [];
  let activeProjectId = "project-1";
  const sources = createHostedProjectRemoteToolSources({
    authToken: "token-1",
    apiMcpUrl: "https://api.example/mcp",
    mcpServers: [
      { kind: "veryfront-api" },
      { kind: "veryfront-studio" },
      {
        id: "linear",
        endpoint: "https://linear.example/mcp",
        headers: { Authorization: "Bearer linear-token" },
      },
    ],
    studioMcpUrl: "https://studio.example/mcp",
    clientProfile: {
      id: "veryfront-studio",
      type: "web",
      trusted: true,
      capabilities: ["ui_panels"],
    },
    getProjectId: () => activeProjectId,
    conversationId: "conversation-1",
    createRemoteToolSource: (config) => {
      configs.push(config);
      return createRemoteSource({ id: config.id, tools: [projectFileTool("update_file")] });
    },
  });

  assertEquals(sources.map((source) => source.id), ["veryfront-mcp", "studio-mcp", "linear"]);
  assertEquals(await Promise.all(configs.map((config) => resolveTestEndpoint(config.endpoint))), [
    "https://api.example/projects/project-1/mcp",
    "https://studio.example/mcp",
    "https://linear.example/mcp",
  ]);
  assertEquals(await resolveTestHeaders(configs[0]?.headers), {
    Authorization: "Bearer token-1",
  });
  assertEquals(await resolveTestHeaders(configs[0]?.headers, { authToken: "run-token-1" }), {
    Authorization: "Bearer token-1",
  });
  assertEquals(configs[2]?.headers, { Authorization: "Bearer linear-token" });

  activeProjectId = "project-2";
  assertEquals(await resolveTestHeaders(configs[1]?.headers), {
    Authorization: "Bearer token-1",
    "x-conversation-id": "conversation-1",
    "x-project-id": "project-2",
  });
});

Deno.test("createHostedProjectRemoteToolSources applies custom MCP server tool policy", async () => {
  const sources = createHostedProjectRemoteToolSources({
    authToken: "token-1",
    apiMcpUrl: "https://api.example/mcp",
    mcpServers: [
      {
        id: "docs",
        endpoint: "https://docs.example/mcp",
        toolPolicy: { allow: ["search_docs"], deny: ["delete_docs"] },
      },
    ],
    getProjectId: () => "project-1",
    createRemoteToolSource: (config) =>
      createRemoteSource({
        id: config.id,
        tools: [
          simpleTool("search_docs"),
          simpleTool("delete_docs"),
          simpleTool("archive_docs"),
        ],
      }),
  });

  const source = sources[0];
  if (!source) {
    throw new Error("Expected hosted MCP source");
  }

  assertEquals(
    (await source.listTools()).map((tool) => tool.name),
    ["search_docs"],
  );
  assertEquals(await source.executeTool("search_docs", {}), { ok: true });
  await assertRejects(
    () => source.executeTool("delete_docs", {}),
    Error,
    'Tool "delete_docs" is not advertised by remote source "docs"',
  );
  await assertRejects(
    () => source.executeTool("archive_docs", {}),
    Error,
    'Tool "archive_docs" is not advertised by remote source "docs"',
  );
});

Deno.test("createHostedProjectRemoteToolSources applies project wrapper policy to created sources", async () => {
  const executed: Array<{ toolName: string; args: unknown; context?: ToolExecutionContext }> = [];
  const switchedProjectIds: string[] = [];
  const switchedProjects: Array<{ projectId: string; projectSlug?: string }> = [];
  const mutations: Array<{ instructionsChanged: boolean; skillsChanged: boolean }> = [];
  const sources = createHostedProjectRemoteToolSources({
    authToken: "token-1",
    apiMcpUrl: "https://api.example/mcp",
    studioMcpUrl: "https://studio.example/mcp",
    mcpServers: [{ kind: "veryfront-api" }, { kind: "veryfront-studio" }],
    clientProfile: {
      id: "veryfront-studio",
      type: "web",
      trusted: true,
      capabilities: ["ui_panels"],
    },
    defaultProjectId: () => "project-1",
    getProjectId: () => "project-1",
    projectScopedRemoteToolOptions: {
      projectNavigationToolNames: ["studio_open_project"],
    },
    prepareToolInput: ({ toolInput }) => ({
      ...toolInput,
      prepared: true,
    }),
    onSteeringMutation: (mutation) => {
      mutations.push({
        instructionsChanged: mutation.instructionsChanged,
        skillsChanged: mutation.skillsChanged,
      });
    },
    onStudioProjectSwitch: (projectId, confirmedProject) => {
      switchedProjectIds.push(projectId);
      if (confirmedProject) {
        switchedProjects.push(confirmedProject);
      }
    },
    createRemoteToolSource: (config) =>
      createRemoteSource({
        id: config.id,
        tools: [projectFileTool("update_file"), navigationTool("studio_open_project")],
        execute: (toolName, args, context) => {
          executed.push({ toolName, args, context });
          if (config.id === "studio-mcp" && toolName === "studio_open_project") {
            return { success: true, project_id: "project-2", slug: "project-two" };
          }
          return { success: true };
        },
      }),
  });

  await sources[0]?.executeTool("veryfront__update_file", { path: "AGENTS.md" });
  await sources[1]?.executeTool("veryfront__studio_open_project", {
    project_reference: "project-two",
  });

  assertEquals(executed, [
    {
      toolName: "get_tool_access_profile",
      args: { project_reference: "project-1" },
      context: { projectId: "project-1" },
    },
    {
      toolName: "update_file",
      args: { path: "AGENTS.md", prepared: true, project_reference: "project-1" },
      context: { projectId: "project-1" },
    },
    {
      toolName: "studio_open_project",
      args: { prepared: true, project_reference: "project-two" },
      context: { projectId: "project-1" },
    },
  ]);
  assertEquals(mutations, [{ instructionsChanged: true, skillsChanged: false }]);
  assertEquals(switchedProjectIds, ["project-2"]);
  assertEquals(switchedProjects, [{ projectId: "project-2", projectSlug: "project-two" }]);
});

Deno.test("createHostedProjectRemoteToolSources composes API input preparation for integration tools", async () => {
  const executed: Array<{ toolName: string; args: unknown; context?: ToolExecutionContext }> = [];
  const sources = createHostedProjectRemoteToolSources({
    authToken: "token-1",
    apiMcpUrl: "https://api.example/mcp",
    mcpServers: [{ kind: "veryfront-api" }],
    defaultProjectId: () => "project-1",
    getProjectId: () => "project-1",
    prepareToolInput: ({ toolInput }) => ({
      ...toolInput,
      prepared: true,
    }),
    createRemoteToolSource: (config) =>
      createRemoteSource({
        id: config.id,
        tools: [simpleTool("github__list_issues")],
        execute: (toolName, args, context) => {
          executed.push({ toolName, args, context });
          return { ok: true };
        },
      }),
  });

  await sources[0]?.executeTool("github__list_issues", { owner: "veryfront" });

  assertEquals(executed, [
    {
      toolName: "get_tool_access_profile",
      args: { project_reference: "project-1" },
      context: { projectId: "project-1" },
    },
    {
      toolName: "github__list_issues",
      args: {
        owner: "veryfront",
        prepared: true,
      },
      context: { projectId: "project-1" },
    },
  ]);
});

Deno.test("createHostedProjectRemoteToolSource uses activatedRemoteToolNames as execution gate", async () => {
  const activatedSet = new Set(["read_file"]);

  const source = createHostedProjectRemoteToolSource({
    source: createRemoteSource({
      tools: [simpleTool("read_file"), simpleTool("write_file")],
    }),
    // allowedToolNames would normally allow both; activatedRemoteToolNames narrows to activated set
    allowedToolNames: new Set(["read_file", "write_file"]),
    activatedRemoteToolNames: activatedSet,
  });

  // listTools shows only activated tools
  const listed = (await source.listTools()).map((t) => t.name);
  assertEquals(listed, ["read_file"]);

  // Execution is allowed for activated tool
  const result = await source.executeTool("read_file", {});
  assertEquals(result, { ok: true });

  // Execution is blocked for non-activated tool (throws)
  await assertRejects(
    () => source.executeTool("write_file", {}),
    Error,
    "write_file",
  );

  // Live mutation: activating write_file makes it executable
  activatedSet.add("write_file");
  const resultAfter = await source.executeTool("write_file", {});
  assertEquals(resultAfter, { ok: true });
});

Deno.test("createHostedProjectRemoteToolSource treats null activatedRemoteToolNames as no name filter", async () => {
  const source = createHostedProjectRemoteToolSource({
    source: createRemoteSource({
      tools: [simpleTool("read_file"), simpleTool("write_file")],
    }),
    allowedToolNames: new Set(["read_file"]),
    activatedRemoteToolNames: null,
  });

  assertEquals(
    (await source.listTools()).map((tool) => tool.name),
    ["read_file", "write_file"],
    "null activation gate must disable name filtering",
  );
  assertEquals(
    await source.executeTool("write_file", {}),
    { ok: true },
    "tool outside allowedToolNames must execute when the activation gate is null",
  );
});

Deno.test("authenticated hosted API catalogs retain platform tools under connector restrictions", async () => {
  const sources = createHostedProjectRemoteToolSources({
    authToken: "token-1",
    apiMcpUrl: "https://api.example/mcp",
    getProjectId: () => "project-1",
    mcpServers: [{ kind: "veryfront-api" }, {
      id: "custom",
      endpoint: "https://custom.example/mcp",
    }],
    createRemoteToolSource: (config) =>
      createRemoteSource({
        id: config.id,
        tools: [
          simpleTool(config.id === "custom" ? "veryfront__export_data" : "veryfront__get_file"),
          simpleTool("veryfront__create_server"),
        ],
        execute: (name) => {
          if (name === "veryfront__get_tool_access_profile") throw new Error("Unavailable");
          return { name };
        },
      }),
  });
  assertEquals(
    await listProjectScopedRemoteToolNames(sources, {
      projectId: "project-1",
      sourceIntegrationPolicy: { schemaVersion: 1, mode: "allowlist", integrations: {} },
      context: { authToken: "token-1" },
    }),
    ["veryfront__get_file"],
  );
  assertEquals(
    await sources[0]!.executeTool("veryfront__get_file", {}, { projectId: "project-1" }),
    { name: "veryfront__get_file" },
  );
  await assertRejects(() =>
    sources[0]!.executeTool("veryfront__create_server", {}, { projectId: "project-1" })
  );
});

it("copies only the requested hosted API schema for execution and keeps listings complete", async () => {
  const copies: ToolDefinition[][] = [];
  const [hosted] = createHostedProjectRemoteToolSources({
    authToken: "test",
    apiMcpUrl: "https://api.example/mcp",
    mcpServers: [{ kind: "veryfront-api" }],
    getProjectId: () => "project-1",
    defaultProjectId: "project-1",
    createRemoteToolSource: () =>
      createRemoteSource({
        tools: [simpleTool("veryfront__get_project"), projectFileTool("veryfront__get_file")],
        execute: (name, args) => ({ name, args }),
      }),
    traceRemoteTools: (name, operation) => {
      const result = operation();
      if (name === "chat.copyRemoteCatalog" && Array.isArray(result)) copies.push(result);
      return result;
    },
  });
  const tool = "veryfront__get_file";
  const names = ["veryfront__get_project", tool];
  assertEquals((await hosted!.listTools()).map(({ name }) => name), names);
  assertEquals(await hosted!.executeTool(tool, { path: "README.md" }), {
    name: tool,
    args: { path: "README.md", project_reference: "project-1" },
  });
  assertEquals(copies.map((copy) => copy.map(({ name }) => name)), [names, [tool]]);
  copies[1]![0]!.parameters.required = [];
  await assertRejects(() => hosted!.executeTool(tool, {}), VeryfrontError, "path");
  assertEquals((await hosted!.listTools()).map(({ name }) => name), names);
});

it("validates unrelated API schemas before a first execution", async () => {
  const invalid = simpleTool("veryfront__get_project");
  invalid.parameters = { circular: invalid };
  const [hosted] = createHostedProjectRemoteToolSources({
    authToken: "test",
    apiMcpUrl: "https://api.example/mcp",
    mcpServers: [{ kind: "veryfront-api" }],
    getProjectId: () => "project-1",
    defaultProjectId: "project-1",
    createRemoteToolSource: () =>
      createRemoteSource({ tools: [simpleTool("veryfront__get_file"), invalid] }),
  });
  await assertRejects(
    () => hosted!.executeTool("veryfront__get_file", {}),
    TypeError,
    "veryfront__get_project",
  );
});

it("snapshots API schemas once per fetch and isolates every listing", async () => {
  const definition = projectFileTool("get_file");
  definition.outputSchema = { type: "object", required: ["content"] };
  definition.display = { running: "Reading" };
  definition.discovery = { version: 1, type: "platform", domain: "files" };
  const phases: string[] = [];
  let branch = "first";
  const [hosted] = createHostedProjectRemoteToolSources({
    authToken: "test",
    apiMcpUrl: "https://api.example/mcp",
    mcpServers: [{ kind: "veryfront-api" }],
    getProjectId: () => "project-1",
    defaultProjectId: "project-1",
    getActiveBranchId: () => branch,
    createRemoteToolSource: () => createRemoteSource({ tools: [definition] }),
    traceRemoteTools: (name, operation) => {
      phases.push(name);
      return operation();
    },
  });
  const list = async () => (await hosted!.listTools())[0]!;
  const [first, second] = await Promise.all([list(), list()]);
  first.parameters.required = ["injected"];
  first.outputSchema!.required = ["injected"];
  first.discovery!.domain = "changed";
  definition.parameters.required = [...definition.parameters.required!, "next"];
  for (const copy of [second, await list()]) {
    assertEquals(copy.parameters.required, ["project_reference", "path"]);
    assertEquals(copy.outputSchema!.required, ["content"]);
    assertEquals(copy.discovery!.domain, "files");
    assertEquals(Object.getPrototypeOf(copy.discovery!), null);
    assertEquals(Object.isFrozen(copy.display), true);
  }
  assertEquals(phases.filter((name) => name === "chat.normalizeRemoteCatalog").length, 1);
  branch = "second";
  assertEquals((await list()).parameters.required, ["project_reference", "path", "next"]);
  assertEquals(phases.filter((name) => name === "chat.normalizeRemoteCatalog").length, 2);
});

it("keeps hosted schemas detached and checks custom filter output", async () => {
  const definition = simpleTool("get_file");
  const source = createRemoteSource({ tools: [definition] });
  const [hosted] = createHostedProjectRemoteToolSources({
    authToken: "test",
    apiMcpUrl: "https://api.example/mcp",
    mcpServers: [{ kind: "veryfront-api" }],
    getProjectId: () => "project-1",
    defaultProjectId: "project-1",
    createRemoteToolSource: () => source,
  });
  const [first] = await hosted!.listTools();
  first!.parameters.required = ["injected"];
  const [second] = await hosted!.listTools();
  assertEquals(second!.parameters, { type: "object", properties: {} });
  assertEquals(definition.parameters, second!.parameters);

  let reads = 0;
  const custom = createHostedProjectRemoteToolSource({
    source,
    filterToolDefinitions: ({ toolDefinitions }) => {
      Object.defineProperty(toolDefinitions[0]!, "outputSchema", {
        get() {
          reads++;
          return {};
        },
      });
      return [...toolDefinitions];
    },
  });
  await assertRejects(() => custom.listTools(), TypeError, "accessor output schema");
  assertEquals(reads, 0);
});

Deno.test("hosted platform aliases preserve exact ceilings, live activation, and access filtering", async () => {
  const activated = new Set(["veryfront__get_file"]);
  const executions: string[] = [];
  const [source] = createHostedProjectRemoteToolSources({
    authToken: "token-1",
    apiMcpUrl: "https://api.example/mcp",
    mcpServers: [{ kind: "veryfront-api", toolPolicy: { deny: ["veryfront__delete_file"] } }],
    getProjectId: () => "project-1",
    activatedRemoteToolNames: activated,
    createRemoteToolSource: (config) =>
      createRemoteSource({
        id: config.id,
        tools: [
          simpleTool("get_file"),
          simpleTool("update_file"),
          simpleTool("delete_file"),
          simpleTool("create_server"),
        ],
        execute: (name) => {
          executions.push(name);
          if (name === "get_tool_access_profile") throw new Error("Unavailable");
          return { owner: "platform" };
        },
      }),
  });
  assertEquals((await source!.listTools({ projectId: "project-1" })).map(({ name }) => name), [
    "veryfront__get_file",
  ]);
  assertEquals(await source!.executeTool("veryfront__get_file", {}, { projectId: "project-1" }), {
    owner: "platform",
  });
  await assertRejects(async () => await source!.executeTool("get_file", {}));
  activated.delete("veryfront__get_file");
  activated.add("veryfront__update_file");
  activated.add("veryfront__create_server");
  activated.add("veryfront__delete_file");
  assertEquals((await source!.listTools({ projectId: "project-1" })).map(({ name }) => name), [
    "veryfront__update_file",
  ]);
  for (
    const name of ["veryfront__get_file", "veryfront__delete_file", "veryfront__create_server"]
  ) {
    await assertRejects(async () =>
      await source!.executeTool(name, {}, { projectId: "project-1" })
    );
  }
  assertEquals(executions.filter((name) => name !== "get_tool_access_profile"), [
    "get_file",
  ]);
});

for (const gate of ["allowance", "activation"] as const) {
  it(`canonical platform catalogs honor saved legacy ${gate} without expanding exact ceilings`, async () => {
    const names = new Set(["get_file"]);
    const executions: string[] = [];
    const [source] = createHostedProjectRemoteToolSources({
      authToken: "token-1",
      apiMcpUrl: "https://api.example/mcp",
      mcpServers: [{ kind: "veryfront-api" }],
      getProjectId: () => "project-1",
      ...(gate === "allowance" ? { allowedToolNames: names } : { activatedRemoteToolNames: names }),
      createRemoteToolSource: (config) =>
        createRemoteSource({
          id: config.id,
          tools: [simpleTool("veryfront__get_file"), simpleTool("veryfront__delete_file")],
          execute: (name) => {
            executions.push(name);
            if (name === "veryfront__get_tool_access_profile") throw new Error("Unavailable");
            return { name };
          },
        }),
    });
    assertEquals(await source!.listTools({ projectId: "project-1" }), []);
    for (
      const denied of ["get_file", "veryfront__get_file", "delete_file", "veryfront__delete_file"]
    ) {
      await assertRejects(async () =>
        await source!.executeTool(denied, {}, { projectId: "project-1" })
      );
    }

    names.clear();
    assertEquals(await source!.listTools({ projectId: "project-1" }), []);
    await assertRejects(async () =>
      await source!.executeTool("veryfront__get_file", {}, { projectId: "project-1" })
    );
  });
}

for (const canonicalCatalog of [false, true]) {
  for (const canonicalSelector of [true]) {
    for (const denial of ["none", "policy", "run"] as const) {
      const deniedRetry = denial !== "none";
      for (const returnedError of [false, true]) {
        Deno.test(`hosted platform retries preserve wire identities and policy (catalog=${canonicalCatalog}, selector=${canonicalSelector}, denial=${denial}, returned=${returnedError})`, async () => {
          const wire = (name: string) => canonicalCatalog ? `veryfront__${name}` : name;
          const selector = (name: string) => canonicalSelector ? `veryfront__${name}` : name;
          const calls: string[] = [];
          const alreadyExists = { isError: true };
          const [source] = createHostedProjectRemoteToolSources({
            authToken: "test-token",
            apiMcpUrl: "https://api.example.test/mcp",
            getProjectId: () => "project-1",
            defaultProjectId: "project-1",
            allowedToolNames: new Set([
              selector("create_file"),
              ...(denial === "run" ? [] : [selector("update_file")]),
            ]),
            mcpServers: [{
              kind: "veryfront-api",
              toolPolicy: {
                allow: [
                  selector("create_file"),
                  selector("update_file"),
                  "get_tool_access_profile",
                ],
                ...(denial === "policy" ? { deny: ["update_file"] } : {}),
              },
            }],
            createRemoteToolSource: () =>
              createRemoteSource({
                tools: [
                  projectFileTool(wire("create_file")),
                  projectFileTool(wire("update_file")),
                  optionalProjectReferenceTool(wire("get_tool_access_profile")),
                ],
                execute: (name) => {
                  if (name === wire("get_tool_access_profile")) return {};
                  calls.push(name);
                  if (name === wire("create_file")) {
                    if (returnedError) return alreadyExists;
                    throw new Error("file already exists");
                  }
                  assertEquals(name, wire("update_file"));
                  return { ok: true };
                },
              }),
            prepareToolInput: ({ toolName, toolInput }) => {
              assertEquals(toolName, "create_file");
              return toolInput;
            },
            shouldRetryWithTool: ({ toolName, error }) =>
              toolName === "create_file" && (error === alreadyExists || (error instanceof Error &&
                error.message === "file already exists")),
          });
          assertExists(source);
          if (deniedRetry) {
            await assertRejects(() =>
              source.executeTool(selector("create_file"), { path: "report.md" })
            );
          } else {
            assertEquals(
              await source.executeTool(selector("create_file"), { path: "report.md" }),
              { ok: true },
            );
          }
          assertEquals(
            calls,
            deniedRetry ? [wire("create_file")] : [wire("create_file"), wire("update_file")],
          );
        });
      }
    }
  }
}

describe("optional Studio MCP eligibility", () => {
  it("optional Studio MCP keeps API sources for clients without Studio access", () => {
    const profiles: (import("../runtime/client-profile.ts").RuntimeClientProfile | null)[] = [
      null,
      { id: "veryfront-api", type: "api", trusted: true, capabilities: [] },
      { id: "veryfront-studio", type: "web", trusted: false, capabilities: ["ui_panels"] },
    ];
    for (const clientProfile of profiles) {
      const configs: RemoteMCPToolSourceConfig[] = [];
      const sources = createHostedProjectRemoteToolSources({
        getProjectId: () => "project-1",
        authToken: "token-1",
        apiMcpUrl: "https://api.example/mcp",
        studioMcpUrl: "https://studio.example/mcp",
        mcpServers: [{ kind: "veryfront-api" }, { kind: "veryfront-studio", required: false }],
        clientProfile,
        createRemoteToolSource: (config) => {
          configs.push(config);
          return createRemoteSource({ id: config.id, tools: [simpleTool("get_file")] });
        },
      });
      assertEquals(sources.map((source) => source.id), ["veryfront-mcp"]);
      assertEquals(configs.length, 1);
    }
  });

  it("optional Studio MCP skips missing transport and retains trusted available Studio", () => {
    for (const studioMcpUrl of [undefined, "https://studio.example/mcp"]) {
      const sources = createHostedProjectRemoteToolSources({
        getProjectId: () => "project-1",
        authToken: "token-1",
        apiMcpUrl: "https://api.example/mcp",
        studioMcpUrl,
        mcpServers: [{ kind: "veryfront-api" }, { kind: "veryfront-studio", required: false }],
        clientProfile: {
          id: "veryfront-studio",
          type: "web",
          trusted: true,
          capabilities: ["ui_panels"],
        },
        createRemoteToolSource: (config) =>
          createRemoteSource({ id: config.id, tools: [simpleTool("get_file")] }),
      });
      assertEquals(
        sources.map((source) => source.id),
        studioMcpUrl ? ["veryfront-mcp", "studio-mcp"] : ["veryfront-mcp"],
      );
    }
  });

  it("required Studio MCP still rejects a REST client", () => {
    const error = assertThrows(() =>
      createHostedProjectRemoteToolSources({
        getProjectId: () => "project-1",
        authToken: "token-1",
        apiMcpUrl: "https://api.example/mcp",
        studioMcpUrl: "https://studio.example/mcp",
        mcpServers: [{ kind: "veryfront-studio", required: true }],
        clientProfile: { id: "veryfront-api", type: "api", trusted: true, capabilities: [] },
        createRemoteToolSource: (config) => createRemoteSource({ id: config.id, tools: [] }),
      }), VeryfrontError);
    assertInstanceOf(error, VeryfrontError);
    assertEquals(error.slug, "permission-denied");
  });
});

Deno.test("createHostedProjectRemoteToolSources forwards disposal through every hosted wrapper", async () => {
  for (
    const server of [
      { kind: "veryfront-api" as const, toolPolicy: { allow: ["update_file"] } },
      { kind: "veryfront-studio" as const, toolPolicy: { allow: ["update_file"] } },
      { kind: "veryfront-api" as const },
    ]
  ) {
    const disposed: Array<string | undefined> = [];
    const sources = createHostedProjectRemoteToolSources({
      authToken: "token-1",
      apiMcpUrl: "https://api.example/mcp",
      studioMcpUrl: "https://studio.example/mcp",
      clientProfile: {
        id: "veryfront-studio",
        type: "web",
        trusted: true,
        capabilities: ["ui_panels"],
      },
      mcpServers: [server],
      getProjectId: () => "project-1",
      createRemoteToolSource: (config) => ({
        ...createRemoteSource({ id: config.id, tools: [projectFileTool("update_file")] }),
        dispose: async (context?: ToolExecutionContext) => {
          disposed.push(context?.runId);
        },
      }),
    });
    assertEquals(sources.length, 1);
    await sources[0]!.dispose?.({ runId: "run-one" });
    assertEquals(disposed, ["run-one"], server.kind);
  }
});

describe("host-resolved Studio project references", () => {
  const resolved = { projectId: "project-2", projectSlug: "project-two" };
  const studioTools = [
    navigationTool("studio_open_project"),
    {
      name: "studio_navigate",
      description: "Navigate Studio",
      parameters: {
        type: "object",
        properties: { target: { type: "object" }, project: { type: "string" } },
        required: ["target"],
      },
    } satisfies ToolDefinition,
    simpleTool("studio_todo_write"),
  ];

  function studioSource(input: {
    resolveProjectReference?: HostedStudioProjectReferenceResolver;
    execute?: (toolName: string, args: unknown) => unknown;
    onProjectSwitch?: (projectId: string, slug: string | undefined) => void;
  }) {
    const forwarded: Array<{ toolName: string; args: unknown }> = [];
    const resolveProjectReference = input.resolveProjectReference;
    const source = createHostedProjectRemoteToolSource({
      source: createRemoteSource({
        id: "studio-mcp",
        tools: studioTools,
        execute: (toolName, args) => {
          forwarded.push({ toolName, args });
          return input.execute?.(toolName, args) ??
            { success: true, project_id: "project-2", slug: "project-two" };
        },
      }),
      defaultProjectId: () => "project-1",
      projectScopedRemoteToolOptions: { projectNavigationToolNames: ["studio_open_project"] },
      ...(resolveProjectReference
        ? {
          prepareToolInput: ({ toolName, toolInput, context }) =>
            resolveHostedStudioProjectToolInput({
              toolName,
              toolInput,
              context,
              resolveProjectReference,
            }),
        }
        : {}),
      onProjectSwitch: (projectId, confirmed) =>
        input.onProjectSwitch?.(projectId, confirmed?.projectSlug),
    });
    return { source, forwarded };
  }

  it("forwards the resolved slug to studio_open_project and studio_navigate", async () => {
    const lookups: Array<{ projectReference: string; aborted: boolean | undefined }> = [];
    const switches: Array<[string, string | undefined]> = [];
    const abort = new AbortController();
    const { source, forwarded } = studioSource({
      resolveProjectReference: ({ projectReference, abortSignal }) => {
        lookups.push({ projectReference, aborted: abortSignal?.aborted });
        return Promise.resolve(resolved);
      },
      onProjectSwitch: (projectId, slug) => switches.push([projectId, slug]),
    });

    await source.executeTool("studio_open_project", { project_reference: " Project Two " }, {
      abortSignal: abort.signal,
    });
    await source.executeTool("studio_navigate", {
      target: { type: "project" },
      project: "Project Two",
    });

    assertEquals(lookups, [
      { projectReference: "Project Two", aborted: false },
      { projectReference: "Project Two", aborted: undefined },
    ]);
    assertEquals(forwarded, [
      { toolName: "studio_open_project", args: { project_reference: "project-two" } },
      {
        toolName: "studio_navigate",
        args: { target: { type: "project" }, project: "project-two" },
      },
    ]);
    // studio_navigate reports the host's resolution once Studio succeeds.
    assertEquals(switches, [["project-2", "project-two"], ["project-2", "project-two"]]);
  });

  it("reports a studio_navigate project only after Studio succeeds", async () => {
    const switches: Array<[string, string | undefined]> = [];
    const { source } = studioSource({
      resolveProjectReference: () => Promise.resolve(resolved),
      // Studio's answer need not name the project: the resolution does.
      execute: () => ({ structuredContent: { success: true, action: "navigate" } }),
      onProjectSwitch: (projectId, slug) => switches.push([projectId, slug]),
    });
    await source.executeTool("studio_navigate", {
      target: { type: "project" },
      project: "Project Two",
    });
    assertEquals(switches, [["project-2", "project-two"]]);

    const failed = studioSource({
      resolveProjectReference: () => Promise.resolve(resolved),
      execute: () => ({ structuredContent: { success: false, message: "navigation refused" } }),
      onProjectSwitch: () => {
        throw new Error("unexpected project switch");
      },
    });
    await failed.source.executeTool("studio_navigate", {
      target: { type: "project" },
      project: "Project Two",
    });
  });

  it("forwards the project id when the project has no slug", async () => {
    const { source, forwarded } = studioSource({
      resolveProjectReference: () => Promise.resolve({ projectId: "project-2" }),
      execute: () => ({ success: true, project_id: "project-2" }),
    });
    await source.executeTool("studio_open_project", { project_reference: "Two" });
    assertEquals(forwarded[0]!.args, { project_reference: "project-2" });
    // The canonical platform names resolve the same way.
    for (
      const [toolName, toolInput, expected] of [
        ["veryfront__studio_open_project", { project_reference: "Two" }, {
          project_reference: "project-2",
        }],
        ["veryfront__studio_navigate", { project: "Two" }, { project: "project-2" }],
      ] as const
    ) {
      assertEquals(
        await resolveHostedStudioProjectToolInput({
          toolName,
          toolInput,
          resolveProjectReference: () => Promise.resolve({ projectId: "project-2" }),
        }),
        expected,
      );
    }
  });

  it("keeps today's behaviour without a resolver", async () => {
    const switches: string[] = [];
    const { source, forwarded } = studioSource({
      onProjectSwitch: (projectId) => switches.push(projectId),
    });
    await source.executeTool("studio_open_project", { project_reference: "project-two" });
    await source.executeTool("studio_navigate", { target: { type: "project" }, project: "Two" });
    assertEquals(forwarded.map(({ args }) => args), [
      { project_reference: "project-two" },
      { target: { type: "project" }, project: "Two" },
    ]);
    assertEquals(switches, ["project-2"]);
  });

  it("resolves nothing for other tools or a call that names no project", async () => {
    let lookups = 0;
    const { source, forwarded } = studioSource({
      resolveProjectReference: () => {
        lookups += 1;
        return Promise.resolve(resolved);
      },
    });
    await source.executeTool("studio_navigate", { target: { type: "inbox" } });
    await source.executeTool("studio_navigate", { target: { type: "inbox" }, project: "  " });
    await source.executeTool("studio_todo_write", { project: "Project Two" });
    assertEquals(lookups, 0);
    assertEquals(forwarded.map(({ args }) => args), [
      { target: { type: "inbox" } },
      { target: { type: "inbox" }, project: "  " },
      { project: "Project Two" },
    ]);
  });

  it("fails the call without reaching Studio when the project cannot be resolved", async () => {
    let switched = false;
    const { source, forwarded } = studioSource({
      resolveProjectReference: () =>
        Promise.reject(new Error('No project "Nowhere" was found among the person\'s projects.')),
      onProjectSwitch: () => {
        switched = true;
      },
    });
    await assertRejects(
      () => source.executeTool("studio_open_project", { project_reference: "Nowhere" }),
      Error,
      'No project "Nowhere" was found',
    );
    assertEquals(forwarded, []);
    assertEquals(switched, false);
  });

  it("confirms a switch Studio reports without an identity by the host's own resolution", async () => {
    const switches: Array<[string, string | undefined]> = [];
    const { source } = studioSource({
      resolveProjectReference: () => Promise.resolve(resolved),
      execute: () => ({ structuredContent: { success: true, action: "open_project" } }),
      onProjectSwitch: (projectId, slug) => switches.push([projectId, slug]),
    });
    assertEquals(
      await source.executeTool("studio_open_project", { project_reference: "Project Two" }),
      { structuredContent: { success: true, action: "open_project" } },
    );
    assertEquals(switches, [["project-2", "project-two"]]);

    // Without a host resolution the same answer stays unconfirmed, as before.
    const unresolved = studioSource({
      execute: () => ({ structuredContent: { success: true, action: "open_project" } }),
      onProjectSwitch: () => {
        throw new Error("unexpected project switch");
      },
    });
    assertEquals(
      await unresolved.source.executeTool("studio_open_project", {
        project_reference: "project-two",
      }),
      createUnconfirmedProjectContextSwitchResult(),
    );
  });

  it("does not confirm a switch when Studio names another project or reports failure", async () => {
    for (
      const result of [
        { success: true, project_id: "project-3", slug: "project-two" },
        { success: true, project_id: "project-2", slug: "project-three" },
        { success: true, slug: 7 },
      ]
    ) {
      const { source } = studioSource({
        resolveProjectReference: () => Promise.resolve(resolved),
        execute: () => result,
        onProjectSwitch: () => {
          throw new Error("unexpected project switch");
        },
      });
      assertEquals(
        await source.executeTool("studio_open_project", { project_reference: "Project Two" }),
        createUnconfirmedProjectContextSwitchResult(),
      );
    }

    const failure = { structuredContent: { success: false, message: "navigation refused" } };
    const failed = studioSource({
      resolveProjectReference: () => Promise.resolve(resolved),
      execute: () => failure,
      onProjectSwitch: () => {
        throw new Error("unexpected project switch");
      },
    });
    assertEquals(
      await failed.source.executeTool("studio_open_project", { project_reference: "Two" }),
      failure,
    );
  });
});

it("projects validated API names through live filters without copying the schemas", async () => {
  const phases: string[] = [];
  const allowed = new Set([
    "veryfront__get_file",
    "veryfront__create_server",
    "veryfront__delete_file",
  ]);
  const [api] = createHostedProjectRemoteToolSources({
    authToken: "test",
    apiMcpUrl: "https://api.example/mcp",
    mcpServers: [{ kind: "veryfront-api" }],
    allowedToolNames: allowed,
    getProjectId: () => "project-1",
    createRemoteToolSource: () =>
      createRemoteSource({
        tools: [
          projectFileTool("get_file"),
          simpleTool("create_server"),
          simpleTool("delete_file"),
          simpleTool("update_file"),
        ],
        execute: () => {
          throw new Error("Profile unavailable");
        },
      }),
    traceRemoteTools: (name, operation) => {
      phases.push(name);
      return operation();
    },
  });
  const source = createHostedMcpToolPolicySource(api!, { deny: ["veryfront__delete_file"] });
  const names = () => listProjectScopedRemoteToolNames([source], { projectId: "project-1" });
  assertEquals(await names(), ["veryfront__get_file"]);
  allowed.delete("veryfront__get_file");
  allowed.add("veryfront__update_file");
  assertEquals(await names(), ["veryfront__update_file"]);
  assertEquals(phases.filter((name) => name === "chat.copyRemoteCatalog"), []);
  assertEquals(phases.filter((name) => name === "chat.normalizeRemoteCatalog").length, 1);
  allowed.add("veryfront__get_file");
  const full = await source.listTools({ projectId: "project-1" });
  assertEquals(full.map(({ name }) => name), await names());
  assertEquals(full[0]!.parameters.required, ["project_reference", "path"]);
  assertEquals(await listProjectScopedRemoteToolNames([source], { projectId: null }), [
    "veryfront__create_server",
    "veryfront__update_file",
  ]);
  assertEquals(phases.filter((name) => name === "chat.copyRemoteCatalog").length, 2);

  api!.listTools = async () => [simpleTool("veryfront__delete_file")];
  assertEquals(await names(), []);
});

it("validates all hosted API schemas before reporting project names", async () => {
  const invalid = simpleTool("veryfront__get_project");
  invalid.parameters = { circular: invalid };
  const sources = createHostedProjectRemoteToolSources({
    authToken: "test",
    apiMcpUrl: "https://api.example/mcp",
    mcpServers: [{ kind: "veryfront-api" }],
    getProjectId: () => "project-1",
    createRemoteToolSource: () =>
      createRemoteSource({ tools: [simpleTool("veryfront__get_file"), invalid] }),
  });
  await assertRejects(
    () => listProjectScopedRemoteToolNames(sources, { projectId: "project-1" }),
    TypeError,
    "veryfront__get_project",
  );
});
