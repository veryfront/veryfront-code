import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { observeFetchRequestInit, withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { createRemoteMCPToolSource } from "#veryfront/tool/remote-mcp.ts";
import { createRunPlatformToolSource } from "#veryfront/server/handlers/request/run-terminal-tool-source.ts";

Deno.test("keeps finalize discoverable when a sibling input exceeds the reader limit", async () => {
  const source = createRunPlatformToolSource(
    {
      endpoint: "https://api.example/mcp",
      headers: {},
      listMeta: { "veryfront/tool-names": "current" },
    },
    null,
    createRemoteMCPToolSource,
  );
  const pages: unknown[] = [];
  await withMockFetch(async (_url, init) => {
    const { id, params } = JSON.parse(String(observeFetchRequestInit(init).body));
    const meta = params?._meta;
    pages.push([meta?.["veryfront/tool-names"], meta?.["veryfront/max-tool-schema-bytes"]]);
    const bounded = meta?.["veryfront/max-tool-schema-bytes"] === 16_384;
    const inputSchema = bounded
      ? { type: "object", properties: {} }
      : { type: "object", description: "x".repeat(16_385) };
    return Response.json({
      jsonrpc: "2.0",
      id,
      result: params?.cursor
        ? { tools: [{ name: "create_agent", description: "Create", inputSchema }] }
        : {
          tools: [{ name: "veryfront__finalize_run", description: "Finalize", inputSchema: {} }],
          nextCursor: "next",
        },
    });
  }, async () => {
    assertEquals((await source.listTools()).map((tool) => tool.name), [
      "veryfront__finalize_run",
      "create_agent",
    ]);
  });
  assertEquals(pages, [["current", 16_384], ["current", 16_384]]);
});
