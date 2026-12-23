import { describe, it } from "#veryfront/testing/bdd.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import "#veryfront/schemas/_test-setup.ts";
import { connectors } from "#veryfront/integrations/_data.ts";
import { executeLocalIntegrationEndpoint } from "../../../src/integrations/local-endpoint-executor.ts";

const CRAWL_ID = "1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4a5b";

// Firecrawl is experimental, so the visible catalog hides it; read the generated one.
function firecrawlTool(toolId: string) {
  const firecrawl = connectors.find((connector) => connector.name === "firecrawl");
  return firecrawl?.tools.find((tool) => tool.id === toolId);
}

async function send(toolId: string, args: Record<string, unknown>, reply: unknown) {
  const endpoint = firecrawlTool(toolId)?.endpoint;
  assert(endpoint, `${toolId} is missing from the generated Firecrawl catalog`);
  const requests: Array<{ url: URL; method: string | undefined }> = [];
  const result = await executeLocalIntegrationEndpoint({
    connectorName: "firecrawl",
    toolId,
    endpoint,
    args,
    authHeaders: {},
    allowedOrigin: "https://api.firecrawl.dev",
    transport: ({ url, init }) => {
      requests.push({ url, method: init.method });
      return Promise.resolve(Response.json(reply));
    },
  });
  return { requests, result };
}

describe("Firecrawl crawl control", () => {
  it("cancels a crawl with DELETE /v2/crawl/{id} as a write tool", async () => {
    const tool = firecrawlTool("firecrawl__cancel_crawl");
    assert(tool, "firecrawl__cancel_crawl is missing");
    assertEquals(tool.requiresWrite, true);
    assertEquals(tool.endpoint?.params?.id?.required, true);

    const { requests, result } = await send(
      "firecrawl__cancel_crawl",
      { id: CRAWL_ID },
      { status: "cancelled" },
    );
    assertEquals(requests.length, 1);
    assertEquals(requests[0]!.method, "DELETE");
    assertEquals(requests[0]!.url.pathname, `/v2/crawl/${CRAWL_ID}`);
    assert(JSON.stringify(result).includes("cancelled"));
  });

  it("reads a crawl's failed pages from GET /v2/crawl/{id}/errors", async () => {
    const tool = firecrawlTool("firecrawl__get_crawl_errors");
    assert(tool, "firecrawl__get_crawl_errors is missing");
    assertEquals(tool.requiresWrite, false);

    const { requests, result } = await send(
      "firecrawl__get_crawl_errors",
      { id: CRAWL_ID },
      {
        errors: [{ id: "job-1", url: "https://example.com/a", error: "timeout" }],
        robotsBlocked: ["https://example.com/private"],
      },
    );
    assertEquals(requests.length, 1);
    assertEquals(requests[0]!.method, "GET");
    assertEquals(requests[0]!.url.pathname, `/v2/crawl/${CRAWL_ID}/errors`);
    assert(JSON.stringify(result).includes("robotsBlocked"));
  });

  it("lists the team's running crawls from GET /v2/crawl/active", async () => {
    const tool = firecrawlTool("firecrawl__list_active_crawls");
    assert(tool, "firecrawl__list_active_crawls is missing");
    assertEquals(tool.requiresWrite, false);

    const { requests, result } = await send("firecrawl__list_active_crawls", {}, {
      success: true,
      crawls: [{ id: CRAWL_ID, teamId: "team-1", url: "https://example.com", options: {} }],
    });
    assertEquals(requests.length, 1);
    assertEquals(requests[0]!.method, "GET");
    assertEquals(requests[0]!.url.pathname, "/v2/crawl/active");
    assert(JSON.stringify(result).includes(CRAWL_ID));
  });
});
