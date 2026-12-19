import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { HostToolDefinition, RemoteToolSource, ToolDefinition } from "#veryfront/tool";
import { markTrustedHostToolProvenance } from "#veryfront/tool/host-tool-provenance.ts";
import { defineSchema } from "#veryfront/schemas";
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
const LISTINGS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["only the current name", [CURRENT, OTHER]],
  ["both names", [PREVIOUS, CURRENT, OTHER]],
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
  for (const [label, listed] of LISTINGS) {
    it(`admits only the current tool for an allowed previous name when the API lists ${label}`, async () => {
      const calls: string[] = [];
      const assembly = await assemble(
        listed,
        { allowedToolNames: [`veryfront__${PREVIOUS}`] },
        calls,
      );
      assertEquals(assembly.availableToolNames, [`veryfront__${CURRENT}`]);
      assertEquals(assembly.compatibleRemoteToolNames, [`veryfront__${CURRENT}`]);
      // The model calls the tool it is shown, and a call under the stored name still works.
      for (const called of [`veryfront__${CURRENT}`, `veryfront__${PREVIOUS}`]) {
        assertEquals(await assembly.remoteToolSources[0]!.executeTool(called, {}), {
          ran: CURRENT,
        });
      }
      assertEquals(calls.filter((name) => name !== "get_tool_access_profile"), [
        CURRENT,
        CURRENT,
      ]);
      await assertRejects(
        async () => await assembly.remoteToolSources[0]!.executeTool(`veryfront__${OTHER}`, {}),
      );
    });

    it(`denies the current tool for a denied previous name when the API lists ${label}`, async () => {
      for (const denied of [PREVIOUS, `veryfront__${PREVIOUS}`]) {
        const assembly = await assemble(listed, { deniedToolNames: [denied] });
        assertEquals(assembly.remoteToolNames, [`veryfront__${OTHER}`]);
        await assertRejects(
          async () => await assembly.remoteToolSources[0]!.executeTool(`veryfront__${CURRENT}`, {}),
        );
      }
      const byPolicy = await assemble(listed, {
        mcpServers: [{ kind: "veryfront-api", toolPolicy: { deny: [PREVIOUS] } }],
      });
      assertEquals(byPolicy.remoteToolNames, [`veryfront__${OTHER}`]);
    });

    it(`accepts startup tools stored under the previous name when the API lists ${label}`, async () => {
      const required = await assemble(listed, {
        toolLoading: "deferred",
        bootstrapTools: [`veryfront__${PREVIOUS}`],
      });
      assertEquals(required.modelVisibleToolNames, [
        `veryfront__${CURRENT}`,
        "veryfront__tool_search",
      ]);
      const optional = await assemble(listed, {
        toolLoading: "deferred",
        optionalBootstrapTools: [`veryfront__${PREVIOUS}`, "veryfront__read_missing"],
      });
      assertEquals(optional.modelVisibleToolNames, [
        `veryfront__${CURRENT}`,
        "veryfront__tool_search",
      ]);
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

  it("admits the current tool through directly created hosted sources", async () => {
    const calls: string[] = [];
    const [source] = createHostedProjectRemoteToolSources({
      authToken: "token",
      apiMcpUrl: "https://api.example.com/mcp",
      mcpServers: [{ kind: "veryfront-api" }],
      getProjectId: () => "project-1",
      allowedToolNames: new Set([`veryfront__${PREVIOUS}`]),
      createRemoteToolSource: () => platformApi([CURRENT, OTHER], calls),
    });
    assertEquals((await source!.listTools()).map(({ name }) => name), [`veryfront__${CURRENT}`]);
    assertEquals(await source!.executeTool(`veryfront__${PREVIOUS}`, {}), { ran: CURRENT });
    await assertRejects(async () => await source!.executeTool(`veryfront__${OTHER}`, {}));
  });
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
  const forkTools = {
    [`veryfront__${CURRENT}`]: hostTool(`veryfront__${CURRENT}`, true),
    [`veryfront__${OTHER}`]: hostTool(`veryfront__${OTHER}`, true),
  };
  const selection = { provider: "openai", forkModel: "gpt-4.1", forkTools };

  for (const requested of [PREVIOUS, `veryfront__${PREVIOUS}`]) {
    it(`selects the current tool for a requested ${requested}`, () => {
      const selected = selectHostedChildForkRuntimeTools({
        ...selection,
        requestedTools: [requested],
      });
      assertEquals(selected.ok && Object.keys(selected.forkTools), [`veryfront__${CURRENT}`]);
    });
  }

  it("intersects a parent request and a child selector that use different names", () => {
    for (
      const [requested, allowed] of [
        [`veryfront__${PREVIOUS}`, `veryfront__${CURRENT}`],
        [`veryfront__${CURRENT}`, `veryfront__${PREVIOUS}`],
      ]
    ) {
      const selected = selectDefaultHostedChildForkRuntimeTools({
        ...selection,
        effectivePrompt: "Read the file.",
        requestedTools: [requested!],
        allowedTools: [allowed!],
      });
      assertEquals(selected.ok && Object.keys(selected.forkTools), [`veryfront__${CURRENT}`]);
    }
  });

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
