import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withMockHostTransport } from "#veryfront/testing/mock-fetch.ts";
import { runWithTrustedProjectEnv } from "#veryfront/server/project-env/storage.ts";
import { applyAgUiRuntimeRestrictions } from "../ag-ui/runtime-restrictions.ts";
import type { AgentConfig, AgentMcpServerConfig } from "../types.ts";
import { limitWorkerMcpListing } from "./listing-limits.ts";
import { getRuntimeRemoteToolSources } from "./mcp-server-tool-sources.ts";

const IMPLICIT: AgentConfig = { system: "Use files.", tools: { get_file: true } };
const EXPLICIT: AgentConfig = { ...IMPLICIT, mcpServers: [{ kind: "veryfront-api" }] };

function countSources(config: AgentConfig): number {
  return getRuntimeRemoteToolSources(config, {
    getVeryfrontBootstrap: () => ({
      apiBaseUrl: "https://api.example.test",
      apiToken: "synthetic",
      projectSlug: "acme",
      hasRequestContext: false,
      usesVeryfrontFs: false,
    }),
  })?.length ?? 0;
}

describe("the server's own platform connection", () => {
  it("serves runs without a project identity", () => {
    assertEquals([countSources(IMPLICIT), countSources(EXPLICIT)], [1, 1]);
  });

  it("serves runs of the server's own project", () => {
    runWithTrustedProjectEnv({}, { projectId: "id-1", projectSlug: "acme" }, () => {
      assertEquals([countSources(IMPLICIT), countSources(EXPLICIT)], [1, 1]);
    });
  });

  it("does not serve runs of another project", () => {
    for (const identity of [{ projectId: "id-2", projectSlug: "other" }, { projectId: "id-2" }]) {
      runWithTrustedProjectEnv({}, identity, () => {
        assertEquals(countSources(IMPLICIT), 0);
        assertThrows(() => countSources(EXPLICIT), Error, "set up for another project");
      });
    }
  });
});

const MEBIBYTE = 1024 * 1024;

/** A server that lists one tool per page, with pages of the given size. */
function pagedServer(pages: number, pageBytes: number): typeof fetch {
  return async (input, init) => {
    const { id, params } = await new Request(input, init as RequestInit).json();
    const page = Number(params?.cursor ?? 0);
    return Response.json({
      jsonrpc: "2.0",
      id,
      result: {
        resultType: "complete",
        tools: [{
          name: `tool_${page}`,
          description: "",
          inputSchema: { type: "object", properties: {} },
        }],
        ...(page + 1 < pages ? { nextCursor: String(page + 1) } : {}),
        _meta: { filler: "x".repeat(pageBytes) },
      },
    });
  };
}

function listTools(
  limited: boolean,
  pages: number,
  pageBytes: number,
  change = (config: AgentConfig) => config,
) {
  const server: AgentMcpServerConfig = {
    id: "docs",
    transport: { type: "http", url: "https://docs.example.test/mcp" },
  };
  if (limited) limitWorkerMcpListing(server);
  const [source] = getRuntimeRemoteToolSources(
    change({ system: "Help.", tools: { tool_0: true }, mcpServers: [server] }),
  )!;
  return withMockHostTransport(
    pagedServer(pages, pageBytes),
    async () => (await source!.listTools()).length,
  );
}

describe("listing limits of MCP servers from a project worker", () => {
  it("lists a large catalog", async () => {
    assertEquals(await listTools(true, 3, MEBIBYTE), 3);
  });

  it("limits one page and the whole listing", async () => {
    await assertRejects(() => listTools(true, 1, 2 * MEBIBYTE), Error, "byte response limit");
    await assertRejects(() => listTools(true, 5, MEBIBYTE), Error, "exceeded 4194304 characters");
  });

  it("keeps the limits when a run allows only some tools", async () => {
    const restrict = (config: AgentConfig) =>
      applyAgUiRuntimeRestrictions(config, { allowedTools: ["tool_0"] });
    assertEquals(await listTools(true, 1, MEBIBYTE, restrict), 1);
    assertEquals(await listTools(false, 1, 3 * MEBIBYTE, restrict), 1);
    await assertRejects(
      () => listTools(true, 1, 2 * MEBIBYTE, restrict),
      Error,
      "byte response limit",
    );
  });

  it("keeps the limits of other servers", async () => {
    assertEquals(await listTools(false, 1, 3 * MEBIBYTE), 1);
    assertEquals(await listTools(false, 5, MEBIBYTE), 5);
  });
});
