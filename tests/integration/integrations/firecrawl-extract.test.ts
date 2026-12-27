import { describe, it } from "#veryfront/testing/bdd.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import "#veryfront/schemas/_test-setup.ts";
import { connectors } from "#veryfront/integrations/_data.ts";
import { executeLocalIntegrationEndpoint } from "../../../src/integrations/local-endpoint-executor.ts";
import { toolDefinition } from "../../../src/integrations/local-tool-source.ts";

const JOB_ID = "2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d";

// Firecrawl is experimental, so the visible catalog hides it; read the generated one.
function firecrawlTool(toolId: string) {
  const firecrawl = connectors.find((connector) => connector.name === "firecrawl");
  return firecrawl?.tools.find((tool) => tool.id === toolId);
}

async function send(toolId: string, args: Record<string, unknown>, reply: unknown) {
  const endpoint = firecrawlTool(toolId)?.endpoint;
  assert(endpoint, `${toolId} is missing from the generated Firecrawl catalog`);
  const requests: Array<{ url: URL; method?: string; body: string }> = [];
  const result = await executeLocalIntegrationEndpoint({
    connectorName: "firecrawl",
    toolId,
    endpoint,
    args,
    authHeaders: {},
    allowedOrigin: "https://api.firecrawl.dev",
    transport: ({ url, init }) => {
      requests.push({ url, method: init.method, body: String(init.body ?? "") });
      return Promise.resolve(Response.json(reply));
    },
  });
  assertEquals(requests.length, 1);
  return { sent: requests[0]!, result };
}

describe("Firecrawl extract", () => {
  it("starts an extract job with POST /v2/extract as a write tool", async () => {
    const tool = firecrawlTool("firecrawl__start_extract");
    assert(tool?.endpoint, "firecrawl__start_extract is missing");
    assertEquals(tool.requiresWrite, true);
    const schema = { type: "object", properties: { price: { type: "string" } } };

    const { sent, result } = await send(
      "firecrawl__start_extract",
      { urls: ["https://example.com/pricing"], prompt: "List the plan prices", schema },
      { success: true, id: JOB_ID, invalidURLs: [] },
    );
    assertEquals(sent.method, "POST");
    assertEquals(sent.url.pathname, "/v2/extract");
    assertEquals(JSON.parse(sent.body), {
      urls: ["https://example.com/pricing"],
      prompt: "List the plan prices",
      schema,
    });
    assert(JSON.stringify(result).includes(JOB_ID));

    const definition = toolDefinition({ ...tool, id: "firecrawl__start_extract" }, tool.endpoint, []);
    const properties = (definition.parameters as { properties: Record<string, { items?: unknown }> })
      .properties;
    assertEquals(properties.urls?.items, { type: "string" });
  });

  it("reads an extract job from GET /v2/extract/{id}", async () => {
    const tool = firecrawlTool("firecrawl__get_extract_status");
    assertEquals(tool?.requiresWrite, false);
    const { sent, result } = await send(
      "firecrawl__get_extract_status",
      { id: JOB_ID },
      { success: true, status: "completed", data: { price: "$19" }, tokensUsed: 812 },
    );
    assertEquals(sent.method, "GET");
    assertEquals(sent.url.pathname, `/v2/extract/${JOB_ID}`);
    assert(JSON.stringify(result).includes("$19"));
  });
});
