import { describe, it } from "#veryfront/testing/bdd.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import "#veryfront/schemas/_test-setup.ts";
import { connectors } from "#veryfront/integrations/_data.ts";
import { executeLocalIntegrationEndpoint } from "../../../src/integrations/local-endpoint-executor.ts";

const TOOL_ID = "brave-search__get_llm_context";

// Brave Search is experimental, so the visible catalog hides it; read the generated one.
function llmContextTool() {
  const brave = connectors.find((connector) => connector.name === "brave-search");
  return brave?.tools.find((tool) => tool.id === TOOL_ID);
}

describe("Brave Search LLM Context", () => {
  it("reads extracted page text with GET /res/v1/llm/context", async () => {
    const tool = llmContextTool();
    assert(tool?.endpoint, `${TOOL_ID} is missing from the generated Brave Search catalog`);
    assertEquals(tool.requiresWrite, false);

    const requests: Array<{ url: URL; method: string | undefined }> = [];
    const result = await executeLocalIntegrationEndpoint({
      connectorName: "brave-search",
      toolId: TOOL_ID,
      endpoint: tool.endpoint,
      args: { q: "how deep is the mediterranean sea", maximum_number_of_tokens: 2048 },
      authHeaders: {},
      allowedOrigin: "https://api.search.brave.com",
      transport: ({ url, init }) => {
        requests.push({ url, method: init.method });
        return Promise.resolve(Response.json({
          grounding: {
            generic: [{ url: "https://example.com/sea", title: "Sea", snippets: ["5,267 m"] }],
            map: [],
          },
          sources: {},
        }));
      },
    });

    assertEquals(requests.length, 1);
    const sent = requests[0]!;
    assertEquals(sent.method, "GET");
    assertEquals(sent.url.pathname, "/res/v1/llm/context");
    assertEquals(sent.url.searchParams.get("q"), "how deep is the mediterranean sea");
    assertEquals(sent.url.searchParams.get("maximum_number_of_tokens"), "2048");
    assert(JSON.stringify(result).includes("5,267 m"));
  });
});
