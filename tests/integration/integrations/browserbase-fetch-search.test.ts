import { describe, it } from "#veryfront/testing/bdd.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import "#veryfront/schemas/_test-setup.ts";
import { connectors } from "#veryfront/integrations/_data.ts";
import { executeLocalIntegrationEndpoint } from "../../../src/integrations/local-endpoint-executor.ts";
import { toolDefinition } from "../../../src/integrations/local-tool-source.ts";

// Browserbase is experimental, so the visible catalog hides it; read the generated one.
function browserbaseTool(toolId: string) {
  const browserbase = connectors.find((connector) => connector.name === "browserbase");
  return browserbase?.tools.find((tool) => tool.id === toolId);
}

async function send(toolId: string, args: Record<string, unknown>, reply: unknown) {
  const endpoint = browserbaseTool(toolId)?.endpoint;
  assert(endpoint, `${toolId} is missing from the generated Browserbase catalog`);
  const requests: Array<{ url: URL; method: string | undefined; body: string }> = [];
  const result = await executeLocalIntegrationEndpoint({
    connectorName: "browserbase",
    toolId,
    endpoint,
    args,
    authHeaders: {},
    allowedOrigin: "https://api.browserbase.com",
    transport: ({ url, init }) => {
      requests.push({ url, method: init.method, body: String(init.body ?? "") });
      return Promise.resolve(Response.json(reply));
    },
  });
  return { requests, result };
}

describe("Browserbase fetch and search", () => {
  it("fetches a page as markdown with POST /v1/fetch and TLS checks on", async () => {
    const tool = browserbaseTool("browserbase__fetch_page");
    assert(tool, "browserbase__fetch_page is missing");
    assertEquals(tool.requiresWrite, false);

    const { requests, result } = await send(
      "browserbase__fetch_page",
      { url: "https://example.com", allowedDomains: ["example.com"] },
      { id: "f1", statusCode: 200, content: "# Example Domain" },
    );
    assertEquals(requests.length, 1);
    assertEquals(requests[0]!.method, "POST");
    assertEquals(requests[0]!.url.pathname, "/v1/fetch");
    assertEquals(JSON.parse(requests[0]!.body), {
      url: "https://example.com",
      format: "markdown",
      allowedDomains: ["example.com"],
      allowInsecureSsl: false,
    });
    assert(JSON.stringify(result).includes("Example Domain"));
  });

  it("keeps TLS checks on even when the caller asks to skip them", async () => {
    const { requests } = await send(
      "browserbase__fetch_page",
      { url: "https://example.com", allowInsecureSsl: true },
      { id: "f2", statusCode: 200, content: "" },
    );
    assertEquals(requests.length, 1);
    assertEquals(JSON.parse(requests[0]!.body).allowInsecureSsl, false);
  });

  it("searches the web with POST /v1/search", async () => {
    const tool = browserbaseTool("browserbase__search_web");
    assert(tool, "browserbase__search_web is missing");
    assertEquals(tool.requiresWrite, false);

    const { requests, result } = await send(
      "browserbase__search_web",
      { query: "browser agents", numResults: 3, includeDomains: ["docs.browserbase.com"] },
      { results: [{ title: "Agents", url: "https://docs.browserbase.com/agents" }] },
    );
    assertEquals(requests.length, 1);
    assertEquals(requests[0]!.method, "POST");
    assertEquals(requests[0]!.url.pathname, "/v1/search");
    assertEquals(JSON.parse(requests[0]!.body), {
      query: "browser agents",
      numResults: 3,
      includeDomains: ["docs.browserbase.com"],
    });
    assert(JSON.stringify(result).includes("docs.browserbase.com/agents"));
  });

  it("gives the model string items for every domain list, so providers accept the tool", () => {
    const lists: Array<[string, string]> = [
      ["browserbase__fetch_page", "allowedDomains"],
      ["browserbase__search_web", "includeDomains"],
      ["browserbase__search_web", "excludeDomains"],
    ];
    for (const [toolId, input] of lists) {
      const tool = browserbaseTool(toolId);
      assert(tool?.endpoint);
      const definition = toolDefinition({ ...tool, id: toolId }, tool.endpoint, []);
      const properties = (definition.parameters as { properties: Record<string, unknown> })
        .properties;
      assertEquals(
        (properties[input] as { items?: unknown }).items,
        { type: "string" },
        `${toolId}.${input}`,
      );
    }
  });
});
