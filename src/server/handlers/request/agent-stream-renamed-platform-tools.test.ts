import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { agent as createAgent } from "#veryfront/agent";
import type { AgentConfig } from "#veryfront/agent/types.ts";
import { applyAgUiRuntimeRestrictions } from "#veryfront/agent/ag-ui/runtime-restrictions.ts";
import { executeConfiguredTool, getAvailableTools } from "#veryfront/agent/runtime/tool-helpers.ts";
import { AgentRunSessionManager } from "#veryfront/internal-agents/session-manager.ts";
import {
  buildMergedTools,
  type createRuntimeAgentStreamResponse,
} from "#veryfront/internal-agents/run-stream.ts";
import { defineSchema } from "#veryfront/schemas";
import { type RemoteToolSource, tool, type ToolDefinition } from "#veryfront/tool";
import { toolRegistry } from "#veryfront/tool/registry.ts";
import { withVeryfrontPlatformRemoteTools } from "./agent-stream.handler.ts";

type RunInput = Parameters<typeof createRuntimeAgentStreamResponse>[0];
type RuntimeConfig = AgentConfig & {
  __vfAllowedRemoteTools?: string[];
  __vfRemoteToolSources?: RemoteToolSource[];
};

const PREVIOUS = "read_sandbox_file";
const CURRENT = "get_sandbox_file";
const OTHER = "get_file";
/** What the API lists, and the name the pair is served under for that listing. */
const LISTINGS: ReadonlyArray<readonly [string, readonly string[], string]> = [
  ["only the current name", [CURRENT, OTHER], CURRENT],
  ["both names", [PREVIOUS, CURRENT, OTHER], CURRENT],
  ["only the previous name", [PREVIOUS, OTHER], PREVIOUS],
];

const PLATFORM_NAMES = [PREVIOUS, CURRENT, OTHER].flatMap((
  name,
) => [name, `veryfront__${name}`]);

function projectTool(id: string) {
  return tool({
    id,
    description: "Project tool",
    inputSchema: defineSchema((v) => v.object({}))(),
    execute: () => ({ ok: true }),
  });
}

function definition(name: string): ToolDefinition {
  return { name, description: name, parameters: { type: "object", properties: {} } };
}

function platformApi(names: readonly string[], calls: string[]): RemoteToolSource {
  return {
    id: "veryfront-api",
    listTools: () => Promise.resolve(names.map(definition)),
    executeTool: (name) => {
      calls.push(name);
      return Promise.resolve({ ran: name });
    },
  };
}

const runInput = {
  agentId: "reader",
  threadId: "thread-1",
  runId: "run-1",
  messages: [{ id: "user-1", role: "user", content: "Read the file." }],
  tools: [],
  context: [],
} as unknown as RunInput;

/** Assemble the platform tools of a run the way a request does and list what the model sees. */
async function assemble(
  config: Partial<AgentConfig>,
  listed: readonly string[],
): Promise<{
  merged: string[];
  allowed: string[];
  visible: string[];
  source?: RemoteToolSource;
  calls: string[];
}> {
  const calls: string[] = [];
  const prepared = await withVeryfrontPlatformRemoteTools({
    agent: createAgent({
      id: "reader",
      model: "hosted/renamed-tools-model",
      system: "Read files.",
      skills: false,
      ...config,
    }),
    token: "synthetic-token",
    projectId: "project-1",
    ownRemoteToolSource: () => platformApi(listed, calls),
  });
  const runtimeConfig = prepared.config as RuntimeConfig;
  const merged = buildMergedTools(prepared, runInput, new AgentRunSessionManager());
  const visible = await getAvailableTools(merged, {
    includeIntegrationTools: false,
    allowedRemoteToolNames: runtimeConfig.__vfAllowedRemoteTools,
    remoteToolSources: runtimeConfig.__vfRemoteToolSources,
    remoteToolContext: { projectId: "project-1" },
  });
  return {
    merged: Object.keys(merged || {}),
    allowed: runtimeConfig.__vfAllowedRemoteTools ?? [],
    visible: visible.map(({ name }) => name).filter((name) => PLATFORM_NAMES.includes(name))
      .sort(),
    source: runtimeConfig.__vfRemoteToolSources?.[0],
    calls,
  };
}

describe("renamed platform tools in request tool assembly", () => {
  beforeEach(() => toolRegistry.clear());

  for (const [label, listed, served] of LISTINGS) {
    for (
      const stored of [PREVIOUS, `veryfront__${PREVIOUS}`, CURRENT, `veryfront__${CURRENT}`]
    ) {
      it(`selects the listed tool for a stored ${stored} entry when the API lists ${label}`, async () => {
        const run = await assemble({ tools: { [stored]: true } }, listed);
        assertEquals(run.allowed, [`veryfront__${served}`]);
        assertEquals(run.visible, [`veryfront__${served}`]);
        assertEquals(
          await run.source!.executeTool(`veryfront__${PREVIOUS}`, {}, { projectId: "project-1" }),
          { ran: served },
        );
        assertEquals(run.calls, [served]);
      });

      it(`selects the listed tool for a ${stored} server allow entry when the API lists ${label}`, async () => {
        const run = await assemble({
          tools: true,
          mcpServers: [{ kind: "veryfront-api", toolPolicy: { allow: [stored] } }],
        }, listed);
        assertEquals(run.allowed, [`veryfront__${served}`]);
        assertEquals(run.visible, [`veryfront__${served}`]);
      });

      it(`denies the listed tool for a ${stored} denial when the API lists ${label}`, async () => {
        const byPolicy = await assemble({
          tools: true,
          mcpServers: [{ kind: "veryfront-api", toolPolicy: { deny: [stored] } }],
        }, listed);
        assertEquals(byPolicy.allowed, [`veryfront__${OTHER}`]);
        assertEquals(byPolicy.visible, [`veryfront__${OTHER}`]);
        const byEntry = await assemble({
          tools: { [stored]: false, [OTHER]: true },
          mcpServers: [{ kind: "veryfront-api" }],
        }, listed);
        assertEquals(byEntry.allowed, [`veryfront__${OTHER}`]);
        assertEquals(byEntry.visible, [`veryfront__${OTHER}`]);
      });
    }

    it(`lists the pair once for an agent that names neither when the API lists ${label}`, async () => {
      const run = await assemble({ tools: true, mcpServers: [{ kind: "veryfront-api" }] }, listed);
      assertEquals(run.visible, [`veryfront__${OTHER}`, `veryfront__${served}`]);
    });
  }

  for (const [written, other] of [[PREVIOUS, CURRENT], [CURRENT, PREVIOUS]]) {
    it(`denies the platform tool for a false ${written} entry that also names a project tool`, async () => {
      toolRegistry.register(written!, projectTool(written!));
      const run = await assemble({
        tools: { [written!]: false, [OTHER]: true },
        mcpServers: [{ kind: "veryfront-api" }],
      }, [PREVIOUS, CURRENT, OTHER]);
      assertEquals(run.allowed, [`veryfront__${OTHER}`]);
      assertEquals(run.merged.includes(written!), false);
    });

    it(`does not select a project tool named ${other} for a stored ${written} entry`, async () => {
      toolRegistry.register(other!, projectTool(other!));
      const run = await assemble({ tools: { [written!]: true } }, [CURRENT, OTHER]);
      assertEquals(run.merged, [`veryfront__${CURRENT}`]);
      assertEquals(run.allowed, [`veryfront__${CURRENT}`]);
    });
  }

  it("denies a tool selected under one name and switched off under the other in any spelling", async () => {
    for (
      const [selected, off] of [
        [`veryfront__${PREVIOUS}`, CURRENT],
        [`veryfront__${CURRENT}`, PREVIOUS],
        [PREVIOUS, `veryfront__${CURRENT}`],
        [CURRENT, `veryfront__${PREVIOUS}`],
        [`veryfront__${CURRENT}`, CURRENT],
        [`veryfront__${PREVIOUS}`, PREVIOUS],
      ]
    ) {
      for (const [label, listed] of LISTINGS) {
        const run = await assemble(
          { tools: { [selected!]: true, [off!]: false, [OTHER]: true } },
          listed,
        );
        assertEquals(run.allowed, [`veryfront__${OTHER}`], label);
        assertEquals(run.visible, [`veryfront__${OTHER}`], label);
      }
    }
  });

  for (const [label, listed, served] of LISTINGS) {
    for (const declared of [`veryfront__${PREVIOUS}`, `veryfront__${CURRENT}`]) {
      it(`captures a source for a wrapper dependency on ${declared} when the API lists ${label}`, async () => {
        const calls: string[] = [];
        const prepare = async (tools: AgentConfig["tools"]) => {
          const captured: RemoteToolSource[] = [];
          await withVeryfrontPlatformRemoteTools({
            agent: createAgent({
              id: "reader",
              model: "hosted/renamed-tools-model",
              system: "Read files.",
              skills: false,
              tools,
            }),
            token: "synthetic-token",
            projectId: "project-1",
            programmaticPlatformToolNames: [declared],
            programmaticPlatformRunId: "run-1",
            captureProgrammaticPlatformSource: (source) => captured.push(source),
            ownRemoteToolSource: () => platformApi(listed, calls),
          });
          return captured;
        };
        const captured = await prepare({});
        assertEquals(captured.length, 1);
        assertEquals((await captured[0]!.listTools()).map(({ name }) => name), [
          `veryfront__${served}`,
        ]);
        assertEquals(await captured[0]!.executeTool(`veryfront__${served}`, {}), { ran: served });
        assertEquals(calls, [served]);
        // A denial of either name still withholds the dependency.
        for (const off of [PREVIOUS, CURRENT, `veryfront__${PREVIOUS}`, `veryfront__${CURRENT}`]) {
          assertEquals((await prepare({ [off]: false })).length, 0, off);
        }
      });
    }
  }

  for (const [label, listed] of LISTINGS) {
    it(`does not offer or run a switched-off tool behind a narrowed bare reference when the API lists ${label}`, async () => {
      for (
        const [selected, off] of [
          [PREVIOUS, `veryfront__${CURRENT}`],
          [PREVIOUS, CURRENT],
          [CURRENT, `veryfront__${PREVIOUS}`],
          [CURRENT, PREVIOUS],
        ]
      ) {
        const restricted = applyAgUiRuntimeRestrictions(
          {
            id: "reader",
            model: "hosted/renamed-tools-model",
            system: "Read files.",
            skills: false,
            tools: { [selected!]: true, [off!]: false, [OTHER]: true },
            // An explicit platform server is what lets a narrowed bare
            // reference still reach the platform catalog.
            mcpServers: [{ kind: "veryfront-api" }],
          },
          { allowedTools: [selected!] },
        );
        const run = await assemble(
          { tools: restricted.tools, mcpServers: restricted.mcpServers },
          listed,
        );
        const scenario = `${selected} without ${off}`;
        assertEquals(run.allowed, [], scenario);
        assertEquals(run.visible, [], scenario);
        for (const called of [`veryfront__${PREVIOUS}`, `veryfront__${CURRENT}`]) {
          await assertRejects(
            async () =>
              await executeConfiguredTool(
                called,
                {},
                restricted.tools,
                { projectId: "project-1" },
                run.allowed,
                run.source ? [run.source] : [],
              ),
            Error,
            undefined,
            scenario,
          );
        }
        assertEquals(run.calls, [], scenario);
      }
    });
  }

  it("keeps a stored selection for an external MCP server and resolves the platform one", () => {
    const prepared = createAgent({
      id: "reader",
      model: "hosted/renamed-tools-model",
      system: "Read files.",
      skills: false,
      tools: { [PREVIOUS]: true, read_tool_source: true },
      mcpServers: [{ id: "external", transport: { type: "http", url: "https://mcp.example" } }],
    });
    (prepared.config as RuntimeConfig).__vfAllowedRemoteTools = [`veryfront__${CURRENT}`];
    assertEquals(buildMergedTools(prepared, runInput, new AgentRunSessionManager()), {
      [`veryfront__${CURRENT}`]: true,
      read_tool_source: true,
    });
  });
});
