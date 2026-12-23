import { describe, it } from "#veryfront/testing/bdd.ts";
import { VeryfrontError } from "#veryfront/errors";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import "#veryfront/schemas/_test-setup.ts";
import { getCatalogToolDefinition } from "#veryfront/integrations/catalog-tool-definition.ts";
import { toolMayBeDestructive } from "#veryfront/agent/tool-approval-rules.ts";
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
  const tool = notionTool(toolId);
  const endpoint = tool?.endpoint;
  assert(endpoint, `${toolId} is missing from the generated Notion catalog`);
  const requests: Request[] = [];
  const result = await executeLocalIntegrationEndpoint({
    connectorName: "notion",
    toolId,
    endpoint,
    requiresWrite: tool.requiresWrite,
    args,
    authHeaders: {},
    allowedOrigin: "https://api.notion.com",
    transport: ({ url, init }) => {
      requests.push(new Request(url, init));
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
    assert(guide.includes("insert comments"));
  });
});

describe("Notion data sources, comments and markdown", () => {
  it("distinguishes reads (including POST queries) from writes", async () => {
    const manifest = JSON.parse(
      await Deno.readTextFile(new URL("../../../templates/manifest.json", import.meta.url)),
    );
    const files = manifest.templates["integration:notion"].files;
    for (
      const [kind, ids] of Object.entries({
        read: [
          "list_comments",
          "get_page_markdown",
          "list_data_sources",
          "get_data_source",
          "query_data_source",
          "list_data_source_templates",
        ],
        write: [
          "create_data_source",
          "update_data_source",
          "create_comment",
          "update_comment",
          "update_page_markdown",
        ],
      })
    ) {
      for (const id of ids) {
        const tool = notionTool(`notion__${id}`);
        assertEquals(tool?.kind, kind, id);
        assertEquals(tool?.requiresWrite, kind === "write", id);
        const annotations = getCatalogToolDefinition(`notion__${id}`)?.annotations;
        assertEquals(
          annotations,
          kind === "write"
            ? { readOnlyHint: false }
            : { readOnlyHint: true, destructiveHint: false },
          id,
        );
        assertEquals(toolMayBeDestructive(annotations), kind === "write", id);
        const scaffold = files[`tools/${id.replaceAll("_", "-")}.ts`];
        assert(scaffold?.includes(`readOnlyHint: ${kind === "read"}`), id);
      }
    }
  });

  it("discovers source IDs without changing legacy database callers", async () => {
    const args = { databaseId: "db" };
    const sources = { data_sources: [{ id: "ds", name: "Tasks" }] };
    const { request, result } = await call("notion__list_data_sources", args, sources);
    assertEquals(request.url, "https://api.notion.com/v1/databases/db");
    assertEquals(request.headers.get("Notion-Version"), "2026-03-11");
    assertEquals(result, sources);
    const legacy = await call("notion__get_database", args);
    assertEquals(legacy.request.headers.get("Notion-Version"), "2022-06-28");
    const source = await call("notion__get_data_source", { dataSourceId: "ds" });
    assertEquals(source.request.url, "https://api.notion.com/v1/data_sources/ds");
    assertEquals(source.request.method, "GET");
  });

  it("paginates templates using the templates key and a query cursor", async () => {
    const response = { templates: [{ id: "tmpl" }], has_more: true, next_cursor: "B" };
    const { request, result } = await call("notion__list_data_source_templates", {
      dataSourceId: "ds",
      start_cursor: "A",
      page_size: 4,
    }, response);
    const url = new URL(request.url);
    assertEquals(url.pathname, "/v1/data_sources/ds/templates");
    assertEquals(url.searchParams.get("start_cursor"), "A");
    assertEquals(url.searchParams.get("page_size"), "4");
    assertEquals(result, response);
  });

  it("sends repeated property filters and preserves query results and cursors", async () => {
    const body = {
      filter: { property: "Done", checkbox: { equals: false } },
      sorts: [{ property: "Task", direction: "ascending" }],
      start_cursor: "A",
      page_size: 5,
    };
    const response = { results: [{ id: "task" }], has_more: true, next_cursor: "B" };
    const { request, result } = await call("notion__query_data_source", {
      dataSourceId: "ds",
      filter_properties: ["Task", "Due date"],
      ...body,
    }, response);
    const url = new URL(request.url);
    assertEquals(request.method, "POST");
    assertEquals(url.pathname, "/v1/data_sources/ds/query");
    assertEquals(url.searchParams.getAll("filter_properties"), ["Task", "Due date"]);
    assertEquals(request.headers.get("Notion-Version"), "2026-03-11");
    assertEquals(await request.json(), body);
    assertEquals(result, response);
  });

  it("supports repeated markdown matches in the packaged scaffold and catalog", async () => {
    const manifest = JSON.parse(
      await Deno.readTextFile(new URL("../../../templates/manifest.json", import.meta.url)),
    );
    const files = manifest.templates["integration:notion"].files;
    const scaffold = files["tools/update-page-markdown.ts"];
    assert(scaffold.includes("replace_all_matches: v.boolean().optional()"));

    const edit = { old_str: "draft", new_str: "published", replace_all_matches: true };
    const body = { type: "update_content", update_content: { content_updates: [edit] } };
    const { request } = await call("notion__update_page_markdown", { pageId: "p", ...body });
    assertEquals(await request.json(), body);
  });

  it("rejects the unsupported replace_all flag before sending a markdown edit", async () => {
    const edit = { old_str: "draft", new_str: "published", replace_all: true };
    const error = await assertRejects(() =>
      call("notion__update_page_markdown", {
        pageId: "p",
        type: "update_content",
        update_content: { content_updates: [edit] },
      }), VeryfrontError);
    assert(error instanceof VeryfrontError);
    assertEquals(error.slug, "local-integration-request-invalid");
  });

  const rich_text = [{ text: { content: "Note" } }];
  for (
    const [tool, method, path, ids, body] of [
      ["create_data_source", "POST", "data_sources", {}, {
        parent: { database_id: "db" },
        title: rich_text,
        properties: { Name: { title: {} } },
      }],
      ["update_data_source", "PATCH", "data_sources/ds", { dataSourceId: "ds" }, {
        parent: { database_id: "db2" },
        properties: { Old: null, Name: { name: "Task" } },
      }],
      ["create_comment", "POST", "comments", {}, { parent: { page_id: "p" }, rich_text }],
      ["create_comment", "POST", "comments", {}, {
        parent: { block_id: "b" },
        rich_text,
        attachments: [{ type: "file_upload", file_upload_id: "f" }],
      }],
      ["create_comment", "POST", "comments", {}, { discussion_id: "d", rich_text }],
      ["update_comment", "PATCH", "comments/c", { commentId: "c" }, { rich_text }],
      ...Object.entries({
        insert_content: { content: "# New" },
        replace_content: { new_str: "# Replacement" },
        update_content: { content_updates: [{ old_str: "old", new_str: "new" }] },
      }).map(([type, value]) =>
        ["update_page_markdown", "PATCH", "pages/p/markdown", { pageId: "p" }, {
          type,
          [type]: value,
        }] as const
      ),
    ] as const
  ) {
    it(`sends ${tool} to ${method} ${path} with ${Object.keys(body).join(", ")}`, async () => {
      const { request } = await call(`notion__${tool}`, { ...ids, ...body });
      assertEquals(request.method, method);
      assertEquals(request.url, `https://api.notion.com/v1/${path}`);
      assertEquals(request.headers.get("Notion-Version"), "2026-03-11");
      assertEquals(await request.json(), body);
    });
  }
});
