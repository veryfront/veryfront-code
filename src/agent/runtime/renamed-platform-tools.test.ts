import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  type RemoteToolSource,
  role,
  type Tool,
  tool,
  type ToolApprovalRequest,
  type ToolDefinition,
} from "#veryfront/tool";
import { toolRegistry } from "#veryfront/tool/registry.ts";
import { defineSchema } from "#veryfront/schemas";
import { markTrustedPlatformSource } from "#veryfront/tool/platform-source-provenance.ts";
import { createHostedProjectRemoteToolSource } from "../hosted/project-remote-tool-source.ts";
import { createMcpToolPolicyGate } from "../mcp-tool-policy.ts";
import {
  createLivePlatformMcpSource,
  createPlatformMcpCatalogSource,
  withPlatformMcpPolicyAliases,
} from "../platform-mcp-tool-source.ts";
import { snapshotAgentToolApprovalRules } from "../tool-approval-rules.ts";
import type { AgentConfig } from "../types.ts";
import { prepareAgentRuntimeStep } from "./agent-runtime-step.ts";
import {
  bindRemoteToolSourceToProject,
  constrainRuntimeRemoteToolSources,
} from "./mcp-server-tool-sources.ts";
import {
  createToolExposureState,
  loadToolExposureNames,
  readListedToolExposureContract,
  restoreToolExposureState,
  searchToolExposure,
  searchToolExposureMetadata,
} from "./tool-exposure.ts";
import { executeConfiguredTool, getAvailableTools } from "./tool-helpers.ts";
import type { RuntimeAgentConfig } from "../runtime-agent-config.ts";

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

/** A platform API that lists bare wire names and records the wire name of each call. */
function platformApi(names: readonly string[], calls: string[] = []): RemoteToolSource {
  return {
    id: "veryfront-api",
    listTools: () => Promise.resolve(names.map(definition)),
    executeTool: (name) => {
      calls.push(name);
      return Promise.resolve({ ran: name });
    },
  };
}

function names(definitions: readonly { name: string }[]): string[] {
  return definitions.map(({ name }) => name).sort();
}

describe("renamed platform tools in the platform catalog", () => {
  for (const [label, listed] of LISTINGS) {
    it(`publishes the pair once under the current name when the API lists ${label}`, async () => {
      const calls: string[] = [];
      const source = createLivePlatformMcpSource(platformApi(listed, calls));
      assertEquals(names(await source.listTools()), [
        `veryfront__${OTHER}`,
        `veryfront__${CURRENT}`,
      ]);
      const catalog = createPlatformMcpCatalogSource(
        platformApi(listed, calls),
        listed.map(definition),
      );
      assertEquals(names(catalog.definitions), [`veryfront__${OTHER}`, `veryfront__${CURRENT}`]);

      // A call under the previous name reaches the current tool.
      await source.executeTool(`veryfront__${PREVIOUS}`, {});
      await catalog.source.executeTool(`veryfront__${PREVIOUS}`, {});
      assertEquals(calls, [CURRENT, CURRENT]);
    });
  }

  it("keeps a previous name the API lists alone and still refuses unknown names", async () => {
    const calls: string[] = [];
    const source = createLivePlatformMcpSource(platformApi([PREVIOUS], calls));
    assertEquals(names(await source.listTools()), [`veryfront__${PREVIOUS}`]);
    await source.executeTool(`veryfront__${PREVIOUS}`, {});
    assertEquals(calls, [PREVIOUS]);

    const current = createLivePlatformMcpSource(platformApi([CURRENT], calls));
    await assertRejects(
      () => current.executeTool("veryfront__read_missing", {}),
      Error,
      'Tool "veryfront__read_missing" is not in the platform catalog',
    );
    const catalog = createPlatformMcpCatalogSource(platformApi([OTHER]), [definition(OTHER)]);
    await assertRejects(
      async () => await catalog.source.executeTool(`veryfront__${PREVIOUS}`, {}),
      Error,
      `Tool "veryfront__${PREVIOUS}" is not in the platform catalog`,
    );
  });

  for (const stored of [PREVIOUS, `veryfront__${PREVIOUS}`]) {
    it(`applies a ${stored} policy entry to both names of the pair and nothing else`, () => {
      const allow = createMcpToolPolicyGate(withPlatformMcpPolicyAliases({ allow: [stored] }));
      for (const name of [PREVIOUS, CURRENT, `veryfront__${PREVIOUS}`, `veryfront__${CURRENT}`]) {
        assertEquals(allow.allows(name), true, name);
      }
      for (const name of [OTHER, `veryfront__${OTHER}`, "get_sandbox_files", "read_tool_source"]) {
        assertEquals(allow.allows(name), false, name);
      }
      const deny = createMcpToolPolicyGate(withPlatformMcpPolicyAliases({ deny: [stored] }));
      for (const name of [PREVIOUS, CURRENT, `veryfront__${PREVIOUS}`, `veryfront__${CURRENT}`]) {
        assertEquals(deny.allows(name), false, name);
      }
      assertEquals(deny.allows(`veryfront__${OTHER}`), true);
    });

    it(`asks for approval under both names of the pair when ${stored} needs approval`, () => {
      const gate = createMcpToolPolicyGate(
        withPlatformMcpPolicyAliases({ approval: { tools: [stored] } }),
      );
      for (const name of [PREVIOUS, CURRENT, `veryfront__${PREVIOUS}`, `veryfront__${CURRENT}`]) {
        assertEquals(gate.requiresApproval(name), true, name);
      }
      assertEquals(gate.requiresApproval(`veryfront__${OTHER}`), false);
    });
  }
});

describe("renamed platform tools in agent tool selection", () => {
  for (const stored of [PREVIOUS, CURRENT]) {
    it(`asks under an approval rule that names ${stored}, whichever name of the pair is called`, async () => {
      const calls: string[] = [];
      const source = createLivePlatformMcpSource(platformApi([CURRENT, OTHER], calls));
      const rules = snapshotAgentToolApprovalRules(
        [{ tools: [`veryfront__${stored}`], approvers: [role("admin")] }],
        "agent",
      );
      const asked: ToolApprovalRequest[] = [];
      const deny = (request: ToolApprovalRequest) => {
        asked.push(request);
        return Promise.resolve({ approved: false, outcome: "denied" as const });
      };
      const tools = { [`veryfront__${PREVIOUS}`]: true, [`veryfront__${OTHER}`]: true };
      for (const called of [`veryfront__${PREVIOUS}`, `veryfront__${CURRENT}`]) {
        const refused = await executeConfiguredTool(
          called,
          {},
          tools,
          { toolCallId: called, requestToolApproval: deny },
          undefined,
          [source],
          undefined,
          { toolApprovalRules: rules },
        );
        assertEquals((refused as { status: string }).status, "not_approved", called);
      }
      assertEquals(asked.length, 2);
      assertEquals(calls, []);
      // A tool outside the pair is not covered by the rule.
      assertEquals(
        await executeConfiguredTool(
          `veryfront__${OTHER}`,
          {},
          tools,
          { toolCallId: "other", requestToolApproval: deny },
          undefined,
          [source],
          undefined,
          { toolApprovalRules: rules },
        ),
        { ran: OTHER },
      );
      assertEquals(asked.length, 2);
    });
  }

  it("covers a platform tool by its name with or without the prefix, unless that is a project tool", async () => {
    const calls: string[] = [];
    const source = createLivePlatformMcpSource(platformApi([OTHER], calls));
    const project = tool({
      id: OTHER,
      description: "The project's own tool",
      inputSchema: defineSchema((v) => v.object({}))(),
      execute: () => ({ ran: "project" }),
    });
    const called = `veryfront__${OTHER}`;
    const run = async (pattern: string, own?: typeof project) => {
      let asked = 0;
      await executeConfiguredTool(
        called,
        {},
        { [called]: true, ...(own ? { [OTHER]: own } : {}) },
        {
          toolCallId: "call",
          requestToolApproval: () => {
            asked++;
            return Promise.resolve({ approved: false, outcome: "denied" as const });
          },
        },
        undefined,
        [source],
        undefined,
        {
          toolApprovalRules: snapshotAgentToolApprovalRules(
            [{ tools: [pattern], approvers: [role("admin")] }],
            "agent",
          ),
        },
      );
      return asked;
    };
    assertEquals(await run(OTHER), 1);
    assertEquals(await run(called), 1);
    assertEquals(await run(OTHER, project), 0);
    assertEquals(await run(called, project), 1);
  });

  it("matches a rule that names the other name of a pair only for the platform tool", async () => {
    const calls: string[] = [];
    const external: RemoteToolSource = {
      id: "external",
      listTools: () => Promise.resolve([definition(CURRENT)]),
      executeTool: (name) => {
        calls.push(name);
        return Promise.resolve({ ran: name });
      },
    };
    const rules = snapshotAgentToolApprovalRules(
      [{ tools: [PREVIOUS], approvers: [role("admin")] }],
      "agent",
    );
    const asked: ToolApprovalRequest[] = [];
    const result = await executeConfiguredTool(
      CURRENT,
      {},
      { [CURRENT]: true },
      {
        toolCallId: "external",
        requestToolApproval: (request) => {
          asked.push(request);
          return Promise.resolve({ approved: false, outcome: "denied" as const });
        },
      },
      undefined,
      [external],
      undefined,
      { toolApprovalRules: rules },
    );
    assertEquals(result, { ran: CURRENT });
    assertEquals(asked, []);
    assertEquals(calls, [CURRENT]);
  });

  it("calls an external tool with a previous name when the platform catalog cannot be listed", async () => {
    const calls: string[] = [];
    const external: RemoteToolSource = {
      id: "external",
      listTools: () => Promise.resolve([definition(PREVIOUS)]),
      executeTool: (name) => {
        calls.push(name);
        return Promise.resolve({ ran: name });
      },
    };
    const unavailable = markTrustedPlatformSource<RemoteToolSource>({
      id: "veryfront-api",
      listTools: () => Promise.reject(new Error("platform catalog unavailable")),
      executeTool: () => Promise.reject(new Error("must not run")),
    });
    assertEquals(
      await executeConfiguredTool(PREVIOUS, {}, { [PREVIOUS]: true }, undefined, undefined, [
        external,
        unavailable,
      ]),
      { ran: PREVIOUS },
    );
    assertEquals(calls, [PREVIOUS]);
  });

  it("reads the called tool's own annotations from a source that is not the platform catalog", async () => {
    const calls: string[] = [];
    const external: RemoteToolSource = {
      id: "external",
      listTools: () =>
        Promise.resolve([
          { ...definition(PREVIOUS), annotations: { readOnlyHint: true } },
          { ...definition(CURRENT), annotations: { destructiveHint: true } },
        ]),
      executeTool: (name) => {
        calls.push(name);
        return Promise.resolve({ ran: name });
      },
    };
    const rules = snapshotAgentToolApprovalRules(
      [{ destructive: true, approvers: [role("admin")] }],
      "agent",
    );
    const asked: ToolApprovalRequest[] = [];
    const refused = await executeConfiguredTool(
      CURRENT,
      {},
      { [CURRENT]: true },
      {
        toolCallId: "destructive",
        requestToolApproval: (request) => {
          asked.push(request);
          return Promise.resolve({ approved: false, outcome: "denied" as const });
        },
      },
      undefined,
      [external],
      undefined,
      { toolApprovalRules: rules },
    );
    assertEquals((refused as { status: string }).status, "not_approved");
    assertEquals(asked.length, 1);
    assertEquals(calls, []);
  });

  for (const [label, listed] of LISTINGS) {
    it(`resolves a stored previous name when the API lists ${label}`, async () => {
      const calls: string[] = [];
      const source = createLivePlatformMcpSource(platformApi(listed, calls));
      const tools = { [`veryfront__${PREVIOUS}`]: true };
      assertEquals(
        names(
          await getAvailableTools(tools, {
            includeIntegrationTools: false,
            remoteToolSources: [source],
          }),
        ),
        [`veryfront__${CURRENT}`],
      );
      // The model calls the tool it is shown, and a call under the stored name still works.
      for (const called of [`veryfront__${CURRENT}`, `veryfront__${PREVIOUS}`]) {
        assertEquals(
          await executeConfiguredTool(called, {}, tools, undefined, undefined, [source]),
          { ran: CURRENT },
        );
      }
      assertEquals(calls, [CURRENT, CURRENT]);
    });

    it(`keeps a ceiling that names the previous name to that one tool when the API lists ${label}`, async () => {
      const source = createLivePlatformMcpSource(platformApi(listed));
      const ceiling = [`veryfront__${PREVIOUS}`];
      assertEquals(
        names(
          await getAvailableTools(true, {
            includeIntegrationTools: false,
            allowedRemoteToolNames: ceiling,
            remoteToolSources: [source],
          }),
        ).filter((name) => name.startsWith("veryfront__")),
        [`veryfront__${CURRENT}`],
      );
      assertEquals(
        await executeConfiguredTool(`veryfront__${CURRENT}`, {}, true, undefined, ceiling, [
          source,
        ]),
        { ran: CURRENT },
      );
      await assertRejects(
        () => executeConfiguredTool(`veryfront__${OTHER}`, {}, true, undefined, ceiling, [source]),
        Error,
        `Tool "veryfront__${OTHER}" is not allowed for this run`,
      );
      const constrained = constrainRuntimeRemoteToolSources([source], ceiling)!;
      assertEquals(names(await constrained[0]!.listTools()), [`veryfront__${CURRENT}`]);
      await assertRejects(
        async () => await constrained[0]!.executeTool(`veryfront__${OTHER}`, {}),
      );
    });
  }

  it("does not select a tool that the configuration switches off under its other name", async () => {
    const source = createLivePlatformMcpSource(platformApi([CURRENT]));
    const tools = await getAvailableTools(
      { [`veryfront__${CURRENT}`]: false, [`veryfront__${PREVIOUS}`]: true },
      { includeIntegrationTools: false, remoteToolSources: [source] },
    );
    assertEquals(tools.filter(({ name }) => name.endsWith(CURRENT)), []);
    for (const off of [PREVIOUS, `veryfront__${PREVIOUS}`]) {
      const listedName = await getAvailableTools(
        { [`veryfront__${CURRENT}`]: true, [off]: false },
        { includeIntegrationTools: false, remoteToolSources: [source] },
      );
      assertEquals(listedName.filter(({ name }) => name.endsWith(CURRENT)), [], off);
    }
  });

  for (
    const [selected, off] of [
      [`veryfront__${PREVIOUS}`, CURRENT],
      [`veryfront__${PREVIOUS}`, `veryfront__${CURRENT}`],
      [`veryfront__${PREVIOUS}`, PREVIOUS],
    ]
  ) {
    it(`does not select or call a tool selected as ${selected} and switched off as ${off}`, async () => {
      const calls: string[] = [];
      const source = createLivePlatformMcpSource(platformApi([CURRENT], calls));
      const tools = await getAvailableTools({ [selected!]: true, [off!]: false }, {
        includeIntegrationTools: false,
        remoteToolSources: [source],
      });
      assertEquals(tools.filter(({ name }) => name.endsWith(CURRENT)), []);
      await assertRejects(
        () =>
          executeConfiguredTool(selected!, {}, { [selected!]: true, [off!]: false }, undefined, [
            `veryfront__${CURRENT}`,
          ], [source]),
      );
      assertEquals(calls, []);
    });
  }

  for (const [label, listed] of [...LISTINGS, ["only the previous name", [PREVIOUS, OTHER]]]) {
    it(`holds a switched-off entry against a ceiling and a call when the API lists ${label}`, async () => {
      const served = (listed as readonly string[]).includes(CURRENT) ? CURRENT : PREVIOUS;
      for (const selected of [`veryfront__${PREVIOUS}`, `veryfront__${CURRENT}`]) {
        for (const off of [PREVIOUS, CURRENT, `veryfront__${PREVIOUS}`, `veryfront__${CURRENT}`]) {
          if (off === selected) continue;
          const calls: string[] = [];
          const source = createLivePlatformMcpSource(
            platformApi(listed as readonly string[], calls),
          );
          const tools = { [selected]: true, [off]: false };
          for (const ceiling of [[`veryfront__${PREVIOUS}`], [`veryfront__${CURRENT}`]]) {
            const scenario = `${selected} without ${off} under ${ceiling[0]}`;
            assertEquals(
              names(
                await getAvailableTools(tools, {
                  includeIntegrationTools: false,
                  allowedRemoteToolNames: ceiling,
                  remoteToolSources: [source],
                }),
              ),
              [],
              scenario,
            );
            for (const called of [`veryfront__${served}`, `veryfront__${PREVIOUS}`]) {
              await assertRejects(
                () => executeConfiguredTool(called, {}, tools, undefined, ceiling, [source]),
                Error,
                undefined,
                scenario,
              );
            }
          }
          assertEquals(calls, []);
        }
      }
    });
  }

  it("runs a project tool whose name is the other name of a switched-off platform tool", async () => {
    toolRegistry.clear();
    try {
      toolRegistry.register(PREVIOUS, {
        id: PREVIOUS,
        type: "function",
        description: "Project tool",
        inputSchema: { type: "object", properties: {} },
        execute: () => Promise.resolve({ project: true }),
      } as unknown as Tool);
      const source = createLivePlatformMcpSource(platformApi([CURRENT, OTHER]));
      const tools = { [PREVIOUS]: true, [`veryfront__${CURRENT}`]: false };
      assertEquals(
        await executeConfiguredTool(PREVIOUS, {}, tools, undefined, undefined, [source]),
        { project: true },
      );
    } finally {
      toolRegistry.clear();
    }
  });

  it("keeps the unknown tool error for a name no listed tool serves", async () => {
    const source = createLivePlatformMcpSource(platformApi([CURRENT]));
    for (const stored of ["read_missing", "read_tool_source"]) {
      await assertRejects(
        () =>
          getAvailableTools({ [stored]: true }, {
            includeIntegrationTools: false,
            remoteToolSources: [source],
          }),
        Error,
        `Unknown tool reference: ${stored}.`,
      );
    }
  });

  it("does not resolve a stored previous name to a tool outside the platform catalog", async () => {
    const custom: RemoteToolSource = {
      id: "custom",
      listTools: () => Promise.resolve([definition(CURRENT)]),
      executeTool: () => Promise.resolve({ ran: "custom" }),
    };
    await assertRejects(
      () =>
        getAvailableTools({ [PREVIOUS]: true }, {
          includeIntegrationTools: false,
          remoteToolSources: [custom],
        }),
      Error,
      `Unknown tool reference: ${PREVIOUS}.`,
    );
    assertEquals(
      await getAvailableTools(true, {
        includeIntegrationTools: false,
        allowedRemoteToolNames: [PREVIOUS],
        remoteToolSources: [custom],
      }).then((tools) => tools.filter(({ name }) => name === CURRENT)),
      [],
    );
  });

  it("does not redirect a call the configuration or the ceiling denies", async () => {
    const calls: string[] = [];
    const source = createLivePlatformMcpSource(platformApi([CURRENT, OTHER], calls));
    await assertRejects(
      () =>
        executeConfiguredTool(
          `veryfront__${PREVIOUS}`,
          {},
          { [`veryfront__${CURRENT}`]: false },
          undefined,
          undefined,
          [source],
        ),
    );
    await assertRejects(
      () =>
        executeConfiguredTool(`veryfront__${PREVIOUS}`, {}, true, undefined, [
          `veryfront__${OTHER}`,
        ], [source]),
      Error,
      `Tool "veryfront__${CURRENT}" is not allowed for this run`,
    );
    assertEquals(calls, []);
  });

  it("dispatches a project-bound call under the previous name to the current tool", async () => {
    const calls: string[] = [];
    const bound = bindRemoteToolSourceToProject(
      createLivePlatformMcpSource(platformApi([CURRENT], calls)),
      "project-1",
    );
    assertEquals(await bound.executeTool(`veryfront__${PREVIOUS}`, {}), { ran: CURRENT });
    const custom = bindRemoteToolSourceToProject({
      id: "custom",
      listTools: () => Promise.resolve([definition(CURRENT)]),
      executeTool: () => Promise.resolve({ ran: "custom" }),
    }, "project-1");
    await assertRejects(
      () => custom.executeTool(PREVIOUS, {}),
      Error,
      `Tool "${PREVIOUS}" is not advertised by remote source "custom"`,
    );
    assertEquals(calls, [CURRENT]);
  });
});

describe("renamed platform tool inputs in a project-bound call", () => {
  const listed = (name: string, required: string[], optional: string[] = []): ToolDefinition => ({
    name,
    description: name,
    parameters: {
      type: "object",
      properties: Object.fromEntries(
        [...required, ...optional].map((key) => [key, { type: "string" }]),
      ),
      required,
    },
  });
  const platform = (tools: ToolDefinition[], calls: unknown[]) =>
    createLivePlatformMcpSource({
      id: "platform",
      listTools: () => Promise.resolve(tools),
      executeTool: (name, args) => {
        calls.push([name, args]);
        if (name === "create_file") throw new Error("file already exists");
        return Promise.resolve({ ok: true });
      },
    });

  it("renames a previous name before the check for required inputs", async () => {
    const calls: unknown[] = [];
    const bound = bindRemoteToolSourceToProject(
      platform([listed("get_file", ["project_reference", "file_path"], ["branch"])], calls),
      "project-1",
    );
    await bound.executeTool("veryfront__get_file", { path: "a.ts", branch_id: "b" });
    assertEquals(calls, [["get_file", {
      project_reference: "project-1",
      file_path: "a.ts",
      branch: "b",
    }]]);
  });

  it("never replaces the bound project with a previous project selector", async () => {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const bound = bindRemoteToolSourceToProject(
      platform([listed("list_runs", ["project_reference"])], calls),
      "project-1",
    );
    await bound.executeTool("veryfront__list_runs", { project_id: "other" });
    assertEquals(calls[0]?.[1].project_reference, "project-1");
  });

  it("retries an existing file under the names update_file lists, current or previous", async () => {
    for (const path of ["file_path", "path"]) {
      const calls: unknown[] = [];
      const source = createHostedProjectRemoteToolSource({
        source: platform([
          listed("create_file", ["project_reference", "path"]),
          listed("update_file", ["project_reference", path]),
        ], calls),
        defaultProjectId: "project-1",
        shouldRetryWithTool: () => true,
      });
      await source.executeTool("veryfront__create_file", { path: "a.md" });
      assertEquals(calls[1], ["update_file", { project_reference: "project-1", [path]: "a.md" }]);
    }
  });
});

describe("renamed platform tools in tool exposure", () => {
  const authorized = [definition(`veryfront__${CURRENT}`), definition(`veryfront__${OTHER}`)];

  it("restores a checkpoint that saved the previous name as the current tool", () => {
    for (
      const saved of [
        [`veryfront__${PREVIOUS}`],
        [`veryfront__${PREVIOUS}`, `veryfront__${CURRENT}`],
      ]
    ) {
      assertEquals(
        [
          ...restoreToolExposureState({ version: 2, loadedToolNames: saved }, authorized)
            .loadedToolNames,
        ],
        [`veryfront__${CURRENT}`],
      );
    }
    assertEquals(
      [
        ...restoreToolExposureState(
          { version: 2, loadedToolNames: ["veryfront__read_missing"] },
          authorized,
        ).loadedToolNames,
      ],
      [],
    );
  });

  for (const [served, asked] of [[CURRENT, PREVIOUS], [PREVIOUS, CURRENT]]) {
    const listed = [definition(`veryfront__${served}`), definition(`veryfront__${OTHER}`)];

    it(`finds the tool listed as ${served} by a search for ${asked}`, () => {
      for (const query of [`veryfront__${asked}`, asked!]) {
        const found = searchToolExposureMetadata({ query, authorized: listed });
        assertEquals(found.matches.map(({ name }) => name), [`veryfront__${served}`], query);
        const loaded = searchToolExposure({
          query,
          authorized: listed,
          state: createToolExposureState(),
        });
        assertEquals(loaded.matches.map(({ name }) => name), [`veryfront__${served}`], query);
      }
    });

    it(`reads the schema of the tool listed as ${served} for ${asked}`, () => {
      assertEquals(
        readListedToolExposureContract({ name: `veryfront__${asked}`, authorized: listed })?.name,
        `veryfront__${served}`,
      );
      assertEquals(
        readListedToolExposureContract({ name: asked!, authorized: listed }),
        readListedToolExposureContract({ name: `veryfront__${served}`, authorized: listed }),
      );
      // Prefixing a name never exposes a tool outside the platform namespace.
      assertEquals(
        readListedToolExposureContract({
          name: `veryfront__${asked}`,
          authorized: [definition(served!), definition(`veryfront__${OTHER}`)],
        }),
        undefined,
      );
    });
  }

  it("reads the schema of a platform tool by its bare name, and a literal bare tool wins", () => {
    const platform = definition("veryfront__studio_suggestions");
    assertEquals(
      readListedToolExposureContract({ name: "studio_suggestions", authorized: [platform] })?.name,
      "veryfront__studio_suggestions",
    );
    assertEquals(
      readListedToolExposureContract({
        name: "studio_suggestions",
        authorized: [platform, definition("studio_suggestions")],
      })?.name,
      "studio_suggestions",
    );
    assertEquals(
      readListedToolExposureContract({ name: "studio_missing", authorized: [platform] }),
      undefined,
    );
  });

  it("does not find a project tool by the reserved other name of its bare name", () => {
    const projectCatalog = [definition(CURRENT), definition(`veryfront__${OTHER}`)];
    assertEquals(
      searchToolExposureMetadata({ query: `veryfront__${PREVIOUS}`, authorized: projectCatalog })
        .matches,
      [],
    );
  });

  it("matches a bare name outside the platform namespace exactly", () => {
    // A tool that only carries the other name is not a platform tool.
    const projectCatalog = [definition(CURRENT), definition(`veryfront__${OTHER}`)];
    assertEquals(
      [
        ...restoreToolExposureState(
          { version: 2, loadedToolNames: [PREVIOUS] },
          projectCatalog,
        ).loadedToolNames,
      ],
      [],
    );
    const state = createToolExposureState();
    const result = loadToolExposureNames({
      names: [PREVIOUS, `veryfront__${PREVIOUS}`],
      authorized: projectCatalog,
      state,
    });
    assertEquals(result.matches, []);
    assertEquals(result.notFound, [PREVIOUS, `veryfront__${PREVIOUS}`]);
    assertEquals([...state.loadedToolNames], []);
  });

  for (const requested of [PREVIOUS, `veryfront__${PREVIOUS}`]) {
    it(`loads the current tool when the model asks for ${requested}`, () => {
      const state = createToolExposureState();
      const result = loadToolExposureNames({
        names: [requested, "veryfront__read_missing"],
        authorized,
        state,
      });
      assertEquals(result.matches.map((match) => [match.name, match.status]), [
        [`veryfront__${CURRENT}`, "loaded"],
      ]);
      assertEquals(result.notFound, ["veryfront__read_missing"]);
      assertEquals([...state.loadedToolNames], [`veryfront__${CURRENT}`]);
    });
  }
});

describe("renamed platform tools in startup tool selection", () => {
  function stepInput(
    config: Partial<RuntimeAgentConfig>,
  ): Parameters<typeof prepareAgentRuntimeStep>[0] {
    return {
      agentId: "agent_1",
      activeSkillToolAvailability: undefined,
      allowedRemoteToolNames: undefined,
      config: {
        model: "auto",
        system: "Base",
        tools: true,
        skills: false,
        toolLoading: "deferred",
        ...config,
      } as AgentConfig,
      forwardedRemoteToolDefinitions: undefined,
      getAvailableTools: () =>
        Promise.resolve([
          definition(`veryfront__${CURRENT}`),
          definition(`veryfront__${OTHER}`),
          definition("write_state"),
        ]),
      supportsToolCalling: true,
      messages: [],
      mode: "generate",
      remoteToolSources: undefined,
      resolveRuntimeState: () => Promise.resolve({ systemPrompt: "Base" }),
      runtimeContext: undefined,
      step: 0,
      systemPrompt: "Base",
      toolContextBase: undefined,
    };
  }

  it("accepts a bootstrap tool stored under the previous name", async () => {
    const prepared = await prepareAgentRuntimeStep(
      stepInput({ bootstrapTools: [`veryfront__${PREVIOUS}`] }),
    );
    assertEquals(names(prepared.tools), [`veryfront__${CURRENT}`, "veryfront__tool_search"]);
    await assertRejects(
      () => prepareAgentRuntimeStep(stepInput({ bootstrapTools: ["veryfront__read_missing"] })),
      Error,
      "bootstrapTools contains a tool outside the authorized executable catalog",
    );
  });

  it("matches a bare startup name outside the platform namespace exactly", async () => {
    // `write_state` style tools are not platform tools, so a bare startup name
    // is never read as the other name of a renamed pair.
    const input = (config: Partial<RuntimeAgentConfig>) => ({
      ...stepInput(config),
      getAvailableTools: () =>
        Promise.resolve([definition(CURRENT), definition(`veryfront__${OTHER}`)]),
    });
    await assertRejects(
      () => prepareAgentRuntimeStep(input({ bootstrapTools: [PREVIOUS] })),
      Error,
      "bootstrapTools contains a tool outside the authorized executable catalog",
    );
    const prepared = await prepareAgentRuntimeStep(input({ optionalBootstrapTools: [PREVIOUS] }));
    assertEquals(names(prepared.tools), ["veryfront__tool_search"]);
  });

  it("accepts startup tools stored under either name when only the previous name is listed", async () => {
    const input = (config: Partial<RuntimeAgentConfig>) => ({
      ...stepInput(config),
      getAvailableTools: () =>
        Promise.resolve([definition(`veryfront__${PREVIOUS}`), definition(`veryfront__${OTHER}`)]),
    });
    for (const stored of [`veryfront__${PREVIOUS}`, `veryfront__${CURRENT}`]) {
      const required = await prepareAgentRuntimeStep(input({ bootstrapTools: [stored] }));
      assertEquals(names(required.tools), [`veryfront__${PREVIOUS}`, "veryfront__tool_search"]);
      const optional = await prepareAgentRuntimeStep(input({ optionalBootstrapTools: [stored] }));
      assertEquals(names(optional.tools), [`veryfront__${PREVIOUS}`, "veryfront__tool_search"]);
    }
  });

  it("shows an optional bootstrap tool stored under the previous name", async () => {
    const prepared = await prepareAgentRuntimeStep(
      stepInput({ optionalBootstrapTools: [`veryfront__${PREVIOUS}`, "veryfront__read_missing"] }),
    );
    assertEquals(names(prepared.tools), [`veryfront__${CURRENT}`, "veryfront__tool_search"]);
  });
});

describe("renamed platform tools an API lists only under the previous name", () => {
  const listed = [PREVIOUS, OTHER];
  const served = `veryfront__${PREVIOUS}`;

  for (const stored of [`veryfront__${PREVIOUS}`, `veryfront__${CURRENT}`]) {
    it(`selects the listed tool for a stored ${stored}`, async () => {
      const calls: string[] = [];
      const source = createLivePlatformMcpSource(platformApi(listed, calls));
      const tools = { [stored]: true };
      assertEquals(
        names(
          await getAvailableTools(tools, {
            includeIntegrationTools: false,
            remoteToolSources: [source],
          }),
        ),
        [served],
      );
      assertEquals(
        await executeConfiguredTool(served, {}, tools, undefined, undefined, [source]),
        { ran: PREVIOUS },
      );
      assertEquals(calls, [PREVIOUS]);
    });

    it(`keeps a ceiling that names ${stored} to the listed tool`, async () => {
      const source = createLivePlatformMcpSource(platformApi(listed));
      const ceiling = [stored];
      assertEquals(
        names(
          await getAvailableTools(true, {
            includeIntegrationTools: false,
            allowedRemoteToolNames: ceiling,
            remoteToolSources: [source],
          }),
        ).filter((name) => name.startsWith("veryfront__")),
        [served],
      );
      assertEquals(
        await executeConfiguredTool(served, {}, true, undefined, ceiling, [source]),
        { ran: PREVIOUS },
      );
      await assertRejects(
        () => executeConfiguredTool(`veryfront__${OTHER}`, {}, true, undefined, ceiling, [source]),
        Error,
        `Tool "veryfront__${OTHER}" is not allowed for this run`,
      );
      const constrained = constrainRuntimeRemoteToolSources([source], ceiling)!;
      assertEquals(names(await constrained[0]!.listTools()), [served]);
      await assertRejects(
        async () => await constrained[0]!.executeTool(`veryfront__${OTHER}`, {}),
      );
    });

    it(`loads and restores the listed tool for ${stored}`, () => {
      const authorized = [definition(served), definition(`veryfront__${OTHER}`)];
      assertEquals(
        [
          ...restoreToolExposureState({ version: 2, loadedToolNames: [stored] }, authorized)
            .loadedToolNames,
        ],
        [served],
      );
      const state = createToolExposureState();
      const result = loadToolExposureNames({ names: [stored], authorized, state });
      assertEquals(result.matches.map((match) => [match.name, match.status]), [[
        served,
        "loaded",
      ]]);
      assertEquals(result.notFound, []);
    });

    it(`does not select the listed tool when ${stored} is switched off`, async () => {
      const source = createLivePlatformMcpSource(platformApi(listed));
      const other = stored === served ? `veryfront__${CURRENT}` : served;
      for (const off of [stored, stored.slice("veryfront__".length)]) {
        const tools = { [other]: true, [off]: false };
        assertEquals(
          names(
            await getAvailableTools(tools, {
              includeIntegrationTools: false,
              remoteToolSources: [source],
            }),
          ),
          [],
          off,
        );
      }
    });
  }
});
