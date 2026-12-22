import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { HostToolDefinition, RemoteToolSource, ToolDefinition } from "#veryfront/tool";
import { markTrustedHostToolProvenance } from "#veryfront/tool/host-tool-provenance.ts";
import { defineSchema } from "#veryfront/schemas";
import { createLivePlatformMcpSource } from "#veryfront/agent/platform-mcp-tool-source.ts";
import { markTrustedPlatformSource } from "#veryfront/tool/platform-source-provenance.ts";
import {
  prepareFacadedHostedChatRuntimeToolAssembly,
  prepareHostedChatRuntimeToolAssembly,
} from "./chat-runtime-tool-assembly.ts";
import {
  selectDefaultHostedChildForkRuntimeTools,
  selectHostedChildForkRuntimeTools,
} from "./child-requested-tools.ts";
import { createHostedProjectRemoteToolSources } from "./project-remote-tool-source.ts";

const PREVIOUS = "read_sandbox_file";
const CURRENT = "get_sandbox_file";
const OTHER = "get_file";
/** What the API lists, and the name the pair is served under for that listing. */
const LISTINGS: ReadonlyArray<readonly [string, readonly string[], string]> = [
  ["only the current name", [CURRENT, OTHER], CURRENT],
  ["both names", [PREVIOUS, CURRENT, OTHER], CURRENT],
  ["only the previous name", [PREVIOUS, OTHER], PREVIOUS],
];

function definition(name: string): ToolDefinition {
  return { name, description: name, parameters: { type: "object", properties: {} } };
}

function platformApi(names: readonly string[], calls: string[] = []): RemoteToolSource {
  return {
    id: "api-mcp",
    listTools: () => Promise.resolve(names.map(definition)),
    executeTool: (name) => {
      calls.push(name);
      return Promise.resolve({ ran: name });
    },
  };
}

function projectTool() {
  return {
    description: "Project tool",
    inputSchema: defineSchema((v) => v.object({}))(),
    execute: () => ({ ok: true }),
  };
}

type AssemblyInput = Parameters<typeof prepareHostedChatRuntimeToolAssembly>[0];

function assemble(
  listed: readonly string[],
  selection: Partial<AssemblyInput>,
  calls: string[] = [],
) {
  return prepareHostedChatRuntimeToolAssembly({
    sourceIntegrationPolicy: { schemaVersion: 1, mode: "unrestricted" },
    taskContext: {
      authToken: "token",
      projectId: "project-1",
      model: "mistral/mistral-small-2503",
    },
    instructions: "Read files.",
    localTools: {},
    apiUrl: "https://api.example.com",
    apiMcpUrl: "https://api.example.com/mcp",
    mcpServers: [{ kind: "veryfront-api" }],
    createRemoteToolSource: () => platformApi(listed, calls),
    preloadLatestConversationUserText: false,
    ...selection,
  } as AssemblyInput);
}

describe("renamed platform tools in hosted tool assembly", () => {
  for (const [label, listed, served] of LISTINGS) {
    for (const stored of [PREVIOUS, CURRENT]) {
      it(`admits only the listed tool for an allowed ${stored} when the API lists ${label}`, async () => {
        const calls: string[] = [];
        const assembly = await assemble(
          listed,
          { allowedToolNames: [`veryfront__${stored}`] },
          calls,
        );
        assertEquals(assembly.availableToolNames, [`veryfront__${served}`]);
        assertEquals(assembly.compatibleRemoteToolNames, [`veryfront__${served}`]);
        // The model calls the tool it is shown, and a call under the previous name still works.
        for (const called of [`veryfront__${served}`, `veryfront__${PREVIOUS}`]) {
          assertEquals(await assembly.remoteToolSources[0]!.executeTool(called, {}), {
            ran: served,
          });
        }
        assertEquals(calls.filter((name) => name !== "get_tool_access_profile"), [
          served,
          served,
        ]);
        await assertRejects(
          async () => await assembly.remoteToolSources[0]!.executeTool(`veryfront__${OTHER}`, {}),
        );
      });

      it(`denies the listed tool for a denied ${stored} when the API lists ${label}`, async () => {
        for (const denied of [stored, `veryfront__${stored}`]) {
          const assembly = await assemble(listed, { deniedToolNames: [denied] });
          assertEquals(assembly.remoteToolNames, [`veryfront__${OTHER}`]);
          await assertRejects(
            async () =>
              await assembly.remoteToolSources[0]!.executeTool(`veryfront__${served}`, {}),
          );
        }
        const byPolicy = await assemble(listed, {
          mcpServers: [{ kind: "veryfront-api", toolPolicy: { deny: [stored] } }],
        });
        assertEquals(byPolicy.remoteToolNames, [`veryfront__${OTHER}`]);
        // A denial of either name wins over an allow of the other.
        const allowedAndDenied = await assemble(listed, {
          allowedToolNames: [`veryfront__${stored === PREVIOUS ? CURRENT : PREVIOUS}`],
          deniedToolNames: [`veryfront__${stored}`],
        });
        assertEquals(allowedAndDenied.remoteToolNames, []);
      });

      it(`accepts startup tools stored as ${stored} when the API lists ${label}`, async () => {
        const required = await assemble(listed, {
          toolLoading: "deferred",
          bootstrapTools: [`veryfront__${stored}`],
        });
        assertEquals(required.modelVisibleToolNames, [
          `veryfront__${served}`,
          "veryfront__tool_search",
        ]);
        const optional = await assemble(listed, {
          toolLoading: "deferred",
          optionalBootstrapTools: [`veryfront__${stored}`, "veryfront__read_missing"],
        });
        assertEquals(optional.modelVisibleToolNames, [
          `veryfront__${served}`,
          "veryfront__tool_search",
        ]);
      });
    }

    it(`returns selectors the listed catalog covers when the API lists ${label}`, async () => {
      for (const stored of [PREVIOUS, CURRENT]) {
        const assembly = await prepareFacadedHostedChatRuntimeToolAssembly(
          {
            sourceIntegrationPolicy: { schemaVersion: 1, mode: "unrestricted" },
            taskContext: { projectId: "project-1", model: "mistral/mistral-small-2503" },
            instructions: "Read files.",
            localTools: {},
            signal: new AbortController().signal,
            allowedToolNames: [`veryfront__${stored}`, PREVIOUS, CURRENT],
            remoteToolSources: [
              markTrustedPlatformSource(createLivePlatformMcpSource(platformApi(listed))),
            ],
          } as Parameters<typeof prepareFacadedHostedChatRuntimeToolAssembly>[0],
        );
        // Bare selectors stay exactly as written.
        assertEquals([...assembly.normalizedAllowedToolNames!].sort(), [
          CURRENT,
          PREVIOUS,
          `veryfront__${served}`,
        ]);
        assertEquals(assembly.authorizedToolNames, [`veryfront__${served}`]);
      }
    });
  }

  for (const [denied, other] of [[PREVIOUS, CURRENT], [CURRENT, PREVIOUS]]) {
    it(`keeps a project tool named ${other} when ${denied} is denied`, async () => {
      const assembly = await assemble([PREVIOUS, CURRENT, OTHER], {
        localTools: { [other!]: projectTool() },
        deniedToolNames: [denied!],
      });
      // The denial removes the platform tool under both names and nothing else.
      assertEquals(Object.keys(assembly.runtimeTools).includes(other!), true);
      assertEquals(assembly.remoteToolNames, [`veryfront__${OTHER}`]);
    });

    it(`denies the platform tool when ${denied} is denied and also names a project tool`, async () => {
      const assembly = await assemble([PREVIOUS, CURRENT, OTHER], {
        localTools: { [denied!]: projectTool() },
        deniedToolNames: [denied!],
      });
      assertEquals(Object.keys(assembly.runtimeTools).includes(denied!), false);
      assertEquals(assembly.remoteToolNames, [`veryfront__${OTHER}`]);
    });

    it(`holds another server to the exact names when ${denied} is denied or allowed`, async () => {
      const facaded = (selection: Partial<AssemblyInput>) =>
        prepareFacadedHostedChatRuntimeToolAssembly(
          {
            signal: new AbortController().signal,
            taskContext: { projectId: "project-1", model: "veryfront-cloud/openai/gpt-5.4" },
            instructions: "Read files.",
            localTools: {},
            sourceIntegrationPolicy: { schemaVersion: 1, mode: "unrestricted" },
            remoteToolSources: [
              { ...platformApi([PREVIOUS, CURRENT]), id: "external" },
              markTrustedPlatformSource(
                platformApi([`veryfront__${CURRENT}`, `veryfront__${OTHER}`]),
              ),
            ],
            ...selection,
          } as Parameters<typeof prepareFacadedHostedChatRuntimeToolAssembly>[0],
        );
      // A denial removes the exact name there and the platform tool under both names.
      assertEquals((await facaded({ deniedToolNames: [denied!] })).remoteToolNames, [
        other!,
        `veryfront__${OTHER}`,
      ]);
      // A bare selector admits the exact name there and no tool of the other name.
      assertEquals((await facaded({ allowedToolNames: [denied!] })).remoteToolNames, [denied!]);
    });
  }

  for (const allowed of [`veryfront__${PREVIOUS}`, `veryfront__${CURRENT}`]) {
    it(`keeps the tool an API lists only under the previous name when ${allowed} is allowed`, async () => {
      const calls: string[] = [];
      const viaFactory = await assemble([PREVIOUS, OTHER], { allowedToolNames: [allowed] }, calls);
      assertEquals(viaFactory.availableToolNames, [`veryfront__${PREVIOUS}`]);
      const viaSources = await assemble([], {
        allowedToolNames: [allowed],
        createRemoteToolSource: undefined,
        mcpServers: undefined,
        remoteToolSources: [
          markTrustedPlatformSource(
            platformApi([`veryfront__${PREVIOUS}`, `veryfront__${OTHER}`], calls),
          ),
        ],
      } as Partial<AssemblyInput>);
      assertEquals(viaSources.availableToolNames, [`veryfront__${PREVIOUS}`]);
    });
  }

  for (const [label, listed, served] of LISTINGS) {
    it(`holds a denial of either name against an explicit selection when the API lists ${label}`, async () => {
      for (const allowed of [`veryfront__${PREVIOUS}`, `veryfront__${CURRENT}`]) {
        for (
          const denied of [PREVIOUS, CURRENT, `veryfront__${PREVIOUS}`, `veryfront__${CURRENT}`]
        ) {
          const selection = { allowedToolNames: [allowed], deniedToolNames: [denied] };
          const calls: string[] = [];
          const assembly = await assemble(listed, selection, calls);
          assertEquals(assembly.remoteToolNames, [], `${allowed} without ${denied}`);
          for (const called of [`veryfront__${PREVIOUS}`, `veryfront__${CURRENT}`]) {
            await assertRejects(
              async () => await assembly.remoteToolSources[0]!.executeTool(called, {}),
            );
          }
          assertEquals(calls.filter((name) => name !== "get_tool_access_profile"), []);
          const facaded = await prepareFacadedHostedChatRuntimeToolAssembly(
            {
              sourceIntegrationPolicy: { schemaVersion: 1, mode: "unrestricted" },
              taskContext: { projectId: "project-1", model: "mistral/mistral-small-2503" },
              instructions: "Read files.",
              localTools: {},
              signal: new AbortController().signal,
              remoteToolSources: [
                markTrustedPlatformSource(createLivePlatformMcpSource(platformApi(listed))),
              ],
              ...selection,
            } as Parameters<typeof prepareFacadedHostedChatRuntimeToolAssembly>[0],
          );
          assertEquals(facaded.remoteToolNames, [], `${allowed} without ${denied}`);
        }
      }
      // Any other platform tool keeps the rule that an explicit selection of
      // the reserved name stands against a denial of the bare name.
      const other = await assemble(listed, {
        allowedToolNames: [`veryfront__${OTHER}`],
        deniedToolNames: [OTHER],
      });
      assertEquals(other.remoteToolNames, [`veryfront__${OTHER}`]);
      assertEquals(served.length > 0, true);
    });
  }

  for (const bound of [PREVIOUS, CURRENT]) {
    it(`serves a trusted host binding named ${bound} under the name it carries`, async () => {
      const binding = markTrustedHostToolProvenance<HostToolDefinition>({
        id: `veryfront__${bound}`,
        description: "Host binding",
        inputSchemaJson: { type: "object" },
        execute: () => ({ ok: true }),
      });
      for (const [label, listed] of LISTINGS) {
        for (const allowed of [`veryfront__${PREVIOUS}`, `veryfront__${CURRENT}`]) {
          const assembly = await assemble(listed, {
            localTools: { [`veryfront__${bound}`]: binding },
            allowedToolNames: [allowed],
          });
          const selected = `${allowed} when the API lists ${label}`;
          assertEquals(assembly.localToolNames, [`veryfront__${bound}`], selected);
          // The binding serves the tool, so the catalog does not serve it again.
          assertEquals(assembly.availableToolNames, [`veryfront__${bound}`], selected);
        }
        for (const denied of [PREVIOUS, CURRENT]) {
          const assembly = await assemble(listed, {
            localTools: { [`veryfront__${bound}`]: binding },
            allowedToolNames: [`veryfront__${bound}`],
            deniedToolNames: [`veryfront__${denied}`],
          });
          assertEquals(assembly.availableToolNames, [], `${denied} when the API lists ${label}`);
        }
      }
    });
  }

  it("keeps the configuration error for a startup tool no catalog lists", async () => {
    await assertRejects(
      () =>
        assemble([CURRENT, OTHER], {
          toolLoading: "deferred",
          bootstrapTools: ["veryfront__read_tool_source"],
        }),
      Error,
      "bootstrapTools contains a tool outside the authorized executable catalog",
    );
  });

  for (const [label, listed, served] of LISTINGS) {
    it(`admits the listed tool through directly created hosted sources when the API lists ${label}`, async () => {
      for (const allowed of [`veryfront__${PREVIOUS}`, `veryfront__${CURRENT}`]) {
        const calls: string[] = [];
        const [source] = createHostedProjectRemoteToolSources({
          authToken: "token",
          apiMcpUrl: "https://api.example.com/mcp",
          mcpServers: [{ kind: "veryfront-api" }],
          getProjectId: () => "project-1",
          allowedToolNames: new Set([allowed]),
          createRemoteToolSource: () => platformApi(listed, calls),
        });
        assertEquals((await source!.listTools()).map(({ name }) => name), [
          `veryfront__${served}`,
        ]);
        assertEquals(await source!.executeTool(`veryfront__${PREVIOUS}`, {}), { ran: served });
        await assertRejects(async () => await source!.executeTool(`veryfront__${OTHER}`, {}));
      }
    });
  }
});

describe("renamed platform tools in child tool selection", () => {
  function hostTool(id: string, trusted: boolean): HostToolDefinition {
    const tool: HostToolDefinition = {
      id,
      description: id,
      inputSchemaJson: { type: "object" },
      execute: () => ({ ok: true }),
    };
    return trusted ? markTrustedHostToolProvenance(tool) : tool;
  }
  // The platform tool is bound under whichever name the API lists.
  const bindings = (served: string) => ({
    provider: "openai",
    forkModel: "gpt-4.1",
    forkTools: {
      [`veryfront__${served}`]: hostTool(`veryfront__${served}`, true),
      [`veryfront__${OTHER}`]: hostTool(`veryfront__${OTHER}`, true),
    },
  });
  const selection = bindings(CURRENT);

  for (const served of [CURRENT, PREVIOUS]) {
    for (
      const requested of [PREVIOUS, `veryfront__${PREVIOUS}`, CURRENT, `veryfront__${CURRENT}`]
    ) {
      it(`selects the tool bound as ${served} for a requested ${requested}`, () => {
        const selected = selectHostedChildForkRuntimeTools({
          ...bindings(served),
          requestedTools: [requested],
        });
        assertEquals(selected.ok && Object.keys(selected.forkTools), [`veryfront__${served}`]);
      });
    }

    it(`intersects a parent request and a child selector that use different names when the tool is bound as ${served}`, () => {
      for (
        const [requested, allowed] of [
          [`veryfront__${PREVIOUS}`, `veryfront__${CURRENT}`],
          [`veryfront__${CURRENT}`, `veryfront__${PREVIOUS}`],
        ]
      ) {
        const selected = selectDefaultHostedChildForkRuntimeTools({
          ...bindings(served),
          effectivePrompt: "Read the file.",
          requestedTools: [requested!],
          allowedTools: [allowed!],
        });
        assertEquals(selected.ok && Object.keys(selected.forkTools), [`veryfront__${served}`]);
      }
    });
  }

  it("does not admit a project tool named like the other name of an allowed tool", () => {
    for (const [allowed, served] of [[PREVIOUS, CURRENT], [CURRENT, PREVIOUS]]) {
      const selected = selectDefaultHostedChildForkRuntimeTools({
        provider: "openai",
        forkModel: "gpt-4.1",
        forkTools: { [served!]: hostTool(served!, false) },
        effectivePrompt: "Read the file.",
        requestedTools: [served!],
        allowedTools: [allowed!],
      });
      assertEquals(selected.ok ? Object.keys(selected.forkTools) : [], []);
    }
  });

  it("keeps the unavailable error for other names and untrusted bindings", () => {
    const missing = selectHostedChildForkRuntimeTools({
      ...selection,
      requestedTools: ["veryfront__read_tool_source"],
    });
    assertEquals(
      !missing.ok && missing.errorMessage.startsWith(
        "Requested fork tools not available in runtime: veryfront__read_tool_source.",
      ),
      true,
    );
    const untrusted = selectHostedChildForkRuntimeTools({
      ...selection,
      forkTools: { [CURRENT]: hostTool(CURRENT, false) },
      requestedTools: [PREVIOUS],
    });
    assertEquals(untrusted.ok, false);
  });
});
