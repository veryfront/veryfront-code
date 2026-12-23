import { describe, it } from "#veryfront/testing/bdd.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import "#veryfront/schemas/_test-setup.ts";
import { getConnector } from "../../../src/integrations/index.ts";
import { executeLocalIntegrationEndpoint } from "../../../src/integrations/local-endpoint-executor.ts";

function notionTool(id: string) {
  return getConnector("notion")?.tools.find((tool) => tool.id === id);
}

async function call(
  toolId: string,
  args: Record<string, unknown>,
  body: unknown = { results: [], markdown: "# Title" },
) {
  const endpoint = notionTool(toolId)?.endpoint;
  assert(endpoint, `${toolId} is missing from the generated Notion catalog`);
  const requests: Request[] = [];
  const result = await executeLocalIntegrationEndpoint({
    connectorName: "notion",
    toolId,
    endpoint,
    args,
    authHeaders: {},
    allowedOrigin: "https://api.notion.com",
    transport: ({ url, init }) => {
      requests.push(new Request(url, { method: init.method, headers: init.headers }));
      return Promise.resolve(Response.json(body));
    },
  });
  return { request: requests[0]!, result };
}

describe("Notion comments and page markdown reads", () => {
  it("lists comments as a read on /v1/comments", async () => {
    const tool = notionTool("notion__list_comments");
    assert(tool);
    assertEquals(tool.requiresWrite, false);
    assertEquals(tool.endpoint?.method, "GET");

    const { request } = await call("notion__list_comments", { block_id: "page-example" });
    assertEquals(request.method, "GET");
    const url = new URL(request.url);
    assertEquals(url.pathname, "/v1/comments");
    assertEquals(url.searchParams.get("block_id"), "page-example");
  });

  it("reads page markdown with the Notion-Version that supports it", async () => {
    const tool = notionTool("notion__get_page_markdown");
    assert(tool);
    assertEquals(tool.requiresWrite, false);

    const { request } = await call("notion__get_page_markdown", { pageId: "page-example" });
    assertEquals(new URL(request.url).pathname, "/v1/pages/page-example/markdown");
    assertEquals(request.headers.get("Notion-Version"), "2026-03-11");
  });

  it("keeps next_cursor and has_more so callers can page through comments", async () => {
    const { request, result } = await call(
      "notion__list_comments",
      { block_id: "page-example", start_cursor: "CUR0" },
      { results: [{ id: "c1" }], has_more: true, next_cursor: "CUR1" },
    );
    assertEquals(new URL(request.url).searchParams.get("start_cursor"), "CUR0");
    const body = result as { results?: unknown; next_cursor?: unknown; has_more?: unknown };
    assertEquals(body.next_cursor, "CUR1");
    assertEquals(body.has_more, true);
    assertEquals(JSON.stringify(body.results).includes("c1"), true);
  });

  it("documents the Read comments capability in the setup guide", () => {
    const guide = JSON.stringify(getConnector("notion")?.setupGuide);
    assert(guide.includes("read comments"));
  });
});
