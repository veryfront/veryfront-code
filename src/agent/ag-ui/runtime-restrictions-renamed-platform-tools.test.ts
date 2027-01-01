import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import type { AgentConfig } from "#veryfront/agent/types.ts";
import { getRuntimeRemoteToolSources } from "#veryfront/agent/runtime/mcp-server-tool-sources.ts";
import { getRuntimeAllowedRemoteTools } from "#veryfront/agent/runtime/runtime-tool-config.ts";
import { getAvailableTools } from "#veryfront/agent/runtime/tool-helpers.ts";
import { type RemoteToolSource, type Tool, type ToolDefinition } from "#veryfront/tool";
import { toolRegistry } from "#veryfront/tool/registry.ts";
import { markTrustedHostToolProvenance } from "#veryfront/tool/host-tool-provenance.ts";
import { applyAgUiRuntimeRestrictions } from "./runtime-restrictions.ts";

const PREVIOUS = "veryfront__read_sandbox_file";
const CURRENT = "veryfront__get_sandbox_file";
const OTHER = "veryfront__get_file";
/** What the API lists, and the name the pair is served under for that listing. */
const LISTINGS: ReadonlyArray<readonly [string, readonly string[], string]> = [
  ["only the current name", ["get_sandbox_file", "get_file"], CURRENT],
  ["both names", ["read_sandbox_file", "get_sandbox_file", "get_file"], CURRENT],
  ["only the previous name", ["read_sandbox_file", "get_file"], PREVIOUS],
];

function definition(name: string): ToolDefinition {
  return { name, description: name, parameters: { type: "object", properties: {} } };
}

function config(overrides: Partial<AgentConfig>): AgentConfig {
  return {
    id: "reader",
    system: "Read files.",
    model: "anthropic/claude-sonnet-4-6",
    skills: false,
    mcpServers: [{ kind: "veryfront-api" }],
    ...overrides,
  };
}

/** List the platform tools a restricted configuration exposes to the model. */
async function visiblePlatformTools(
  restricted: AgentConfig,
  listed: readonly string[],
): Promise<string[]> {
  const api: RemoteToolSource = {
    id: "veryfront-api",
    listTools: () => Promise.resolve(listed.map(definition)),
    executeTool: (name) => Promise.resolve({ ran: name }),
  };
  const sources = getRuntimeRemoteToolSources(restricted, {
    getVeryfrontBootstrap: () => ({
      apiBaseUrl: "https://api.example/",
      apiToken: "synthetic-token",
      projectSlug: "project",
      hasRequestContext: false,
      usesVeryfrontFs: false,
    }),
    createRemoteToolSource: () => api,
  });
  const tools = await getAvailableTools(restricted.tools, {
    includeIntegrationTools: false,
    allowedRemoteToolNames: getRuntimeAllowedRemoteTools(restricted),
    remoteToolSources: sources,
  });
  return tools.map(({ name }) => name).filter((name) => [PREVIOUS, CURRENT, OTHER].includes(name))
    .sort();
}

describe("renamed platform tools under an allowed tools restriction", () => {
  beforeEach(() => toolRegistry.clear());

  for (const [label, listed, served] of LISTINGS) {
    for (
      const [stored, allowed] of [
        [PREVIOUS, PREVIOUS],
        [PREVIOUS, CURRENT],
        [CURRENT, PREVIOUS],
        [CURRENT, CURRENT],
      ]
    ) {
      it(`keeps a stored ${stored} entry for an allowed ${allowed} when the API lists ${label}`, async () => {
        const restricted = applyAgUiRuntimeRestrictions(
          config({ tools: { [stored!]: true, [OTHER]: true } }),
          { allowedTools: [allowed!] },
        );
        assertEquals(restricted.tools, { [stored!]: true });
        assertEquals(await visiblePlatformTools(restricted, listed), [served]);
      });
    }

    it(`keeps a server policy that names the previous name when the API lists ${label}`, async () => {
      const allowedByServer = applyAgUiRuntimeRestrictions(
        config({
          tools: { [CURRENT]: true, [OTHER]: true },
          mcpServers: [{ kind: "veryfront-api", toolPolicy: { allow: [PREVIOUS, OTHER] } }],
        }),
        { allowedTools: [CURRENT] },
      );
      assertEquals(await visiblePlatformTools(allowedByServer, listed), [served]);
      const allowedByCurrent = applyAgUiRuntimeRestrictions(
        config({
          tools: { [PREVIOUS]: true, [OTHER]: true },
          mcpServers: [{ kind: "veryfront-api", toolPolicy: { allow: [CURRENT, OTHER] } }],
        }),
        { allowedTools: [PREVIOUS] },
      );
      assertEquals(await visiblePlatformTools(allowedByCurrent, listed), [served]);
      const deniedByServer = applyAgUiRuntimeRestrictions(
        config({
          tools: { [CURRENT]: true, [OTHER]: true },
          mcpServers: [{ kind: "veryfront-api", toolPolicy: { deny: [PREVIOUS] } }],
        }),
        { allowedTools: [CURRENT, OTHER] },
      );
      assertEquals(await visiblePlatformTools(deniedByServer, listed), [OTHER]);
    });
  }

  it("matches a reference that a project tool serves by its exact name only", () => {
    for (
      const [served, allowed] of [["get_sandbox_file", "read_sandbox_file"], [
        "read_sandbox_file",
        "get_sandbox_file",
      ]]
    ) {
      toolRegistry.clear();
      toolRegistry.register(served!, {
        id: served,
        type: "function",
        description: "Project tool",
        inputSchema: { type: "object", properties: {} },
        execute: () => Promise.resolve({ ok: true }),
      } as unknown as Tool);
      const tools = { [served!]: true as const };
      assertEquals(
        applyAgUiRuntimeRestrictions(config({ tools }), { allowedTools: [allowed!] }).tools,
        {},
      );
      assertEquals(
        applyAgUiRuntimeRestrictions(config({ tools }), { allowedTools: [served!] }).tools,
        tools,
      );
    }
    toolRegistry.clear();
  });

  it("does not keep a trusted host binding that is switched off under either name", () => {
    for (const bound of [CURRENT, PREVIOUS]) {
      const binding = markTrustedHostToolProvenance({
        id: bound,
        type: "function",
        description: "Host binding",
        inputSchema: { type: "object", properties: {} },
        execute: () => Promise.resolve({ ok: true }),
      } as unknown as Tool);
      for (const off of [CURRENT, PREVIOUS, "get_sandbox_file", "read_sandbox_file"]) {
        if (off === bound) continue;
        assertEquals(
          applyAgUiRuntimeRestrictions(
            config({ tools: { [bound]: binding, [off]: false, [OTHER]: true } }),
            { allowedTools: [bound] },
          ).tools,
          {},
          `${bound} without ${off}`,
        );
      }
      // Without a denial the binding is kept.
      assertEquals(
        Object.keys(
          applyAgUiRuntimeRestrictions(
            config({ tools: { [bound]: binding, [OTHER]: true } }),
            { allowedTools: [bound] },
          ).tools as Record<string, unknown>,
        ),
        [bound],
      );
    }
  });

  it("keeps a project tool when the platform tool of the other name is switched off", () => {
    for (
      const [served, off] of [
        ["read_sandbox_file", CURRENT],
        ["read_sandbox_file", "get_sandbox_file"],
        ["get_sandbox_file", PREVIOUS],
        ["get_sandbox_file", "read_sandbox_file"],
      ]
    ) {
      toolRegistry.clear();
      toolRegistry.register(served!, {
        id: served,
        type: "function",
        description: "Project tool",
        inputSchema: { type: "object", properties: {} },
        execute: () => Promise.resolve({ ok: true }),
      } as unknown as Tool);
      assertEquals(
        applyAgUiRuntimeRestrictions(
          config({ tools: { [served!]: true, [off!]: false } }),
          { allowedTools: [served!] },
        ).tools,
        { [served!]: true, [off!]: false },
        `${served} with ${off} switched off`,
      );
    }
    toolRegistry.clear();
  });

  const BARE_SELECTIONS = [
    ["read_sandbox_file", CURRENT],
    ["read_sandbox_file", "get_sandbox_file"],
    ["get_sandbox_file", PREVIOUS],
    ["get_sandbox_file", "read_sandbox_file"],
  ];

  it("keeps a bare reference another server may serve and the server that serves it", () => {
    for (const [selected, off] of BARE_SELECTIONS) {
      const external = { id: "external", transport: { type: "http", url: "https://mcp.example" } };
      const restricted = applyAgUiRuntimeRestrictions(
        config({
          tools: { [selected!]: true, [off!]: false, [OTHER]: true },
          mcpServers: [external] as AgentConfig["mcpServers"],
        }),
        { allowedTools: [selected!] },
      );
      // The entry that switches the platform tool off is carried through as written.
      assertEquals(restricted.tools, { [selected!]: true, [off!]: false }, `${selected}: ${off}`);
      assertEquals(restricted.mcpServers?.map((server) => server.id), ["external"]);
    }
  });

  for (const [label, listed] of LISTINGS) {
    it(`does not offer a platform tool behind a bare reference that is switched off when the API lists ${label}`, async () => {
      for (const [selected, off] of BARE_SELECTIONS) {
        const restricted = applyAgUiRuntimeRestrictions(
          config({ tools: { [selected!]: true, [off!]: false, [OTHER]: true } }),
          { allowedTools: [selected!] },
        );
        // A bare reference that nothing serves is reported as unknown, which
        // also offers nothing.
        const visible = await visiblePlatformTools(restricted, listed).catch((error) => {
          assertEquals(String(error).includes("Unknown tool reference"), true, String(error));
          return [];
        });
        assertEquals(visible, [], `${selected}: ${off}`);
      }
    });
  }

  for (const [label, listed] of LISTINGS) {
    for (const off of [CURRENT, "get_sandbox_file", "read_sandbox_file"]) {
      it(`does not enable a tool switched off as ${off} when the API lists ${label}`, async () => {
        // Narrowing to the selected name must not lose the entry that
        // switches the same tool off under another name or spelling.
        const restricted = applyAgUiRuntimeRestrictions(
          config({ tools: { [PREVIOUS]: true, [off]: false, [OTHER]: true } }),
          { allowedTools: [PREVIOUS] },
        );
        assertEquals(restricted.tools, {});
        assertEquals(await visiblePlatformTools(restricted, listed), []);
      });
    }

    for (const off of [PREVIOUS, "get_sandbox_file", "read_sandbox_file"]) {
      it(`does not enable a current name switched off as ${off} when the API lists ${label}`, async () => {
        const restricted = applyAgUiRuntimeRestrictions(
          config({ tools: { [CURRENT]: true, [off]: false, [OTHER]: true } }),
          { allowedTools: [CURRENT] },
        );
        assertEquals(restricted.tools, {});
        assertEquals(await visiblePlatformTools(restricted, listed), []);
      });
    }
  }

  it("matches a bare reference by its exact name only", () => {
    // A bare reference may be served by a project tool or by another server.
    const tools = { get_sandbox_file: true as const };
    assertEquals(
      applyAgUiRuntimeRestrictions(config({ tools }), { allowedTools: ["read_sandbox_file"] })
        .tools,
      {},
    );
  });

  it("matches the policy of any other server by exact name", () => {
    const restricted = applyAgUiRuntimeRestrictions(
      config({
        tools: true,
        mcpServers: [{
          id: "docs",
          transport: { type: "http", url: "https://docs.example.test/mcp" },
          toolPolicy: { allow: ["get_sandbox_file"] },
        }],
      }),
      { allowedTools: ["read_sandbox_file"] },
    );
    assertEquals(restricted.mcpServers, []);
    assertEquals(getRuntimeAllowedRemoteTools(restricted), []);
  });
});
