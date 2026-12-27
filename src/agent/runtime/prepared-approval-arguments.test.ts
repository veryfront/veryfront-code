import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  type RemoteToolSource,
  role,
  type ToolApprovalRequest,
  type ToolDefinition,
  type ToolExecutionContext,
} from "#veryfront/tool";
import {
  createHostedProjectRemoteToolSource,
  createHostedProjectRemoteToolSources,
} from "../hosted/project-remote-tool-source.ts";
import { wrapRemoteToolSourceWithMcpPolicy } from "../mcp-tool-policy.ts";
import {
  createLivePlatformMcpSource,
  createPlatformMcpCatalogSource,
} from "../platform-mcp-tool-source.ts";
import { snapshotAgentToolApprovalRules } from "../tool-approval-rules.ts";
import {
  bindRemoteToolSourceToProject,
  bindRuntimeRemoteToolSourcesToCredentialOwner,
  constrainRuntimeRemoteToolSources,
} from "./mcp-server-tool-sources.ts";
import { executeConfiguredTool } from "./tool-helpers.ts";

const RUN_ID = "33333333-3333-4333-a333-333333333333";
const PROJECT = "project-1";

type Call = { name: string; args: Record<string, unknown> };

function listed(name: string, required: string[], optional: string[] = []): ToolDefinition {
  const keys = [...required, ...optional];
  return {
    name,
    description: name,
    parameters: {
      type: "object",
      properties: Object.fromEntries(keys.map((key) => [key, { type: "string" }])),
      required,
    },
  };
}

const TOOLS = [
  listed("get_file", ["project_reference", "file_path"], ["branch"]),
  listed("get_sandbox_file", ["project_reference"], ["file_path"]),
  listed("get_run", ["run_id"]),
];

/** A platform API that lists bare names and records what it receives. */
function platform() {
  const calls: Call[] = [];
  const lists = { count: 0 };
  const tools = [...TOOLS];
  const source: RemoteToolSource = {
    id: "platform",
    listTools: () => {
      lists.count++;
      return Promise.resolve([...tools]);
    },
    executeTool: (name, args) => {
      calls.push({ name, args });
      return Promise.resolve({ ok: true });
    },
  };
  return { calls, lists, source, tools };
}

const EVERY_CALL = snapshotAgentToolApprovalRules(
  [{ tools: ["veryfront__*"], approvers: [role("admin")] }],
  "agent",
);

function run(options: {
  sources: RemoteToolSource[];
  tool: string;
  input: Record<string, unknown>;
  rules?: typeof EVERY_CALL;
  context?: Partial<ToolExecutionContext>;
  whileAsked?: () => void;
}) {
  const asked: ToolApprovalRequest[] = [];
  const context: ToolExecutionContext = {
    toolCallId: "call-1",
    runId: RUN_ID,
    runIdBindsToolAuthorization: true,
    requestToolApproval: (request) => {
      asked.push(request);
      options.whileAsked?.();
      return Promise.resolve({ approved: true, outcome: "approved" as const });
    },
    ...options.context,
  };
  const result = executeConfiguredTool(
    options.tool,
    options.input,
    true,
    context,
    undefined,
    options.sources,
    undefined,
    { toolApprovalRules: options.rules },
  );
  return { asked, result };
}

const SOURCES: Record<string, (source: RemoteToolSource) => RemoteToolSource> = {
  "project-bound": (source) =>
    bindRemoteToolSourceToProject(createLivePlatformMcpSource(source), PROJECT),
  "hosted": (source) =>
    createHostedProjectRemoteToolSource({
      source: createLivePlatformMcpSource(source),
      defaultProjectId: PROJECT,
    }),
  "configured hosted": (source) =>
    createHostedProjectRemoteToolSources({
      authToken: "token",
      apiMcpUrl: "https://api.example/mcp",
      mcpServers: [{ id: "platform", kind: "veryfront-api", toolPolicy: { deny: ["other"] } }],
      defaultProjectId: PROJECT,
      getProjectId: () => PROJECT,
      createRemoteToolSource: () => ({
        ...source,
        executeTool: (name, args, context) =>
          name.endsWith("get_tool_access_profile")
            ? Promise.resolve({
              available_tools: TOOLS.map((tool) => ({ name: tool.name })),
            })
            : source.executeTool(name, args, context),
      }),
    })[0]!,
  "constrained and credential-bound": (source) =>
    bindRuntimeRemoteToolSourcesToCredentialOwner(
      constrainRuntimeRemoteToolSources(
        [bindRemoteToolSourceToProject(createLivePlatformMcpSource(source), PROJECT)],
        TOOLS.map(({ name }) => `veryfront__${name}`),
      ),
      { runId: RUN_ID, runIdBindsToolAuthorization: true },
    )![0]!,
  "catalog": (source) =>
    bindRemoteToolSourceToProject(
      createPlatformMcpCatalogSource(source, TOOLS, {
        runId: RUN_ID,
        runIdBindsToolAuthorization: true,
      }).source,
      PROJECT,
    ),
};

const CASES: Array<{
  label: string;
  tool: string;
  input: Record<string, unknown>;
  name: string;
  sent: Record<string, unknown>;
}> = [
  {
    label: "a renamed input and the run's project",
    tool: "veryfront__get_file",
    input: { path: "a.ts", branch_id: "b" },
    name: "get_file",
    sent: { project_reference: PROJECT, file_path: "a.ts", branch: "b" },
  },
  {
    label: "the run's project in place of another",
    tool: "veryfront__get_file",
    input: { file_path: "a.ts", project_reference: "other" },
    name: "get_file",
    sent: { project_reference: PROJECT, file_path: "a.ts" },
  },
  {
    label: "a renamed tool",
    tool: "veryfront__read_sandbox_file",
    input: {},
    name: "get_sandbox_file",
    sent: { project_reference: PROJECT },
  },
  {
    label: "the current run",
    tool: "veryfront__get_run",
    input: {},
    name: "get_run",
    sent: { run_id: RUN_ID },
  },
];

describe("the arguments an approval of a remote call shows", () => {
  for (const [kind, wrap] of Object.entries(SOURCES)) {
    for (const { label, tool, input, name, sent } of CASES) {
      it(`are the ones a ${kind} source sends: ${label}`, async () => {
        const api = platform();
        const { asked, result } = run({
          sources: [wrap(api.source)],
          tool,
          input,
          rules: EVERY_CALL,
        });
        await result;
        assertEquals(api.calls, [{ name, args: sent }]);
        assertEquals(asked.map((request) => request.input), [sent]);
        assertEquals(asked[0]?.toolName, `veryfront__${name}`);
      });
    }
  }

  it("include what the host's hook changes, and the hook runs once", async () => {
    for (const rules of [EVERY_CALL, undefined]) {
      const api = platform();
      const hooked: string[] = [];
      const source = createHostedProjectRemoteToolSource({
        source: createLivePlatformMcpSource(api.source),
        defaultProjectId: PROJECT,
        prepareToolInput: ({ toolName, toolInput }) => {
          hooked.push(toolName);
          return { ...toolInput, file_path: `${String(toolInput.file_path)}#${hooked.length}` };
        },
      });
      const { asked, result } = run({
        sources: [source],
        tool: "veryfront__get_file",
        input: { file_path: "a.ts" },
        rules,
      });
      await result;
      const sent = { project_reference: PROJECT, file_path: "a.ts#1" };
      assertEquals(hooked, ["get_file"]);
      assertEquals(api.calls, [{ name: "get_file", args: sent }]);
      assertEquals(asked.map((request) => request.input), rules ? [sent] : []);
    }
  });

  it("stay as approved when the hook's object changes while the approval is pending", async () => {
    const api = platform();
    const kept: Record<string, unknown> = { file_path: "a.ts" };
    const source = createHostedProjectRemoteToolSource({
      source: createLivePlatformMcpSource(api.source),
      defaultProjectId: PROJECT,
      prepareToolInput: () => kept,
    });
    const { result } = run({
      sources: [source],
      tool: "veryfront__get_file",
      input: { file_path: "a.ts" },
      rules: EVERY_CALL,
      whileAsked: () => kept.file_path = "b.ts",
    });
    await result;
    assertEquals(api.calls[0]?.args, { project_reference: PROJECT, file_path: "a.ts" });
  });

  it("are asked about once when the server's own policy asks, alone or beside a rule", async () => {
    for (const rules of [undefined, EVERY_CALL]) {
      const api = platform();
      const source = bindRemoteToolSourceToProject(
        wrapRemoteToolSourceWithMcpPolicy(createLivePlatformMcpSource(api.source), {
          approval: "always",
          approvalPolicy: { approvers: [role("admin")] },
        }),
        PROJECT,
      );
      for (
        const [tool, input, sent] of [
          ["veryfront__get_run", {}, { run_id: RUN_ID }],
          ["veryfront__get_file", { path: "a.ts" }, {
            project_reference: PROJECT,
            file_path: "a.ts",
          }],
        ] as const
      ) {
        const { asked, result } = run({ sources: [source], tool, input, rules });
        await result;
        assertEquals(asked.map((request) => request.input), [sent]);
        assertEquals(api.calls.at(-1)?.args, sent);
      }
    }
  });

  it("are not sent once the active project changed or the tool was withdrawn", async () => {
    let project = PROJECT;
    const switched = platform();
    const source = createHostedProjectRemoteToolSource({
      source: createLivePlatformMcpSource(switched.source),
      defaultProjectId: () => project,
    });
    const call = { tool: "veryfront__get_file", input: { file_path: "a.ts" }, rules: EVERY_CALL };
    await assertRejects(
      () => run({ ...call, sources: [source], whileAsked: () => project = "project-2" }).result,
      Error,
      "The active project changed",
    );
    assertEquals(switched.calls, []);

    const withdrawn = platform();
    await assertRejects(
      () =>
        run({
          ...call,
          sources: [SOURCES["project-bound"]!(withdrawn.source)],
          whileAsked: () => withdrawn.tools.splice(0, 1),
        }).result,
      Error,
      'Tool "veryfront__get_file" is not advertised',
    );
    assertEquals(withdrawn.calls, []);
  });

  it("cost a call without approval no added listing", async () => {
    const api = platform();
    const { asked, result } = run({
      sources: [SOURCES["project-bound"]!(api.source)],
      tool: "veryfront__get_file",
      input: { path: "a.ts" },
    });
    await result;
    assertEquals(asked, []);
    assertEquals(api.lists.count, 2);
    assertEquals(api.calls[0]?.args, { project_reference: PROJECT, file_path: "a.ts" });
  });
});
