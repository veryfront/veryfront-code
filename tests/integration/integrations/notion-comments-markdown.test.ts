import { describe, it } from "#veryfront/testing/bdd.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import "#veryfront/schemas/_test-setup.ts";
import { getConnector } from "../../../src/integrations/index.ts";
import { executeLocalIntegrationEndpoint } from "../../../src/integrations/local-endpoint-executor.ts";

function notionTool(id: string) {
  return getConnector("notion")?.tools.find((tool) => tool.id === id);
}

async function call(toolId: string, args: Record<string, unknown>) {
  const endpoint = notionTool(toolId)?.endpoint;
  assert(endpoint, `${toolId} is missing from the generated Notion catalog`);
  const requests: Request[] = [];
  await executeLocalIntegrationEndpoint({
    connectorName: "notion",
    toolId,
    endpoint,
    args,
    authHeaders: {},
    allowedOrigin: "https://api.notion.com",
    transport: ({ url, init }) => {
      requests.push(new Request(url, { headers: init.headers }));
      return Promise.resolve(Response.json({ results: [], markdown: "# Title" }));
    },
  });
  return requests[0]!;
}

describe("Notion comments and page markdown reads", () => {
  it("lists comments as a read on /v1/comments", async () => {
    const tool = notionTool("notion__list_comments");
    assert(tool);
    assertEquals(tool.requiresWrite, false);
    assertEquals(tool.endpoint?.method, "GET");

    const request = await call("notion__list_comments", { block_id: "page-example" });
    const url = new URL(request.url);
    assertEquals(url.pathname, "/v1/comments");
    assertEquals(url.searchParams.get("block_id"), "page-example");
  });

  it("reads page markdown with the Notion-Version that supports it", async () => {
    const tool = notionTool("notion__get_page_markdown");
    assert(tool);
    assertEquals(tool.requiresWrite, false);

    const request = await call("notion__get_page_markdown", { pageId: "page-example" });
    assertEquals(new URL(request.url).pathname, "/v1/pages/page-example/markdown");
    assertEquals(request.headers.get("Notion-Version"), "2026-03-11");
  });
});
