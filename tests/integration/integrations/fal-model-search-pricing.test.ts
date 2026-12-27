import { describe, it } from "#veryfront/testing/bdd.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import "#veryfront/schemas/_test-setup.ts";
import { connectors } from "#veryfront/integrations/_data.ts";
import { executeLocalIntegrationEndpoint } from "../../../src/integrations/local-endpoint-executor.ts";

// fal is experimental, so the visible catalog hides it; read the generated one.
function falTool(toolId: string) {
  const fal = connectors.find((connector) => connector.name === "fal");
  return fal?.tools.find((tool) => tool.id === toolId);
}

async function send(toolId: string, args: Record<string, unknown>, reply: unknown) {
  const tool = falTool(toolId);
  assert(tool?.endpoint, `${toolId} is missing from the generated fal catalog`);
  assertEquals(tool.requiresWrite, false, `${toolId} spends nothing, so it is a read tool`);
  const requests: Array<{ url: URL; method: string | undefined; body: string }> = [];
  const result = await executeLocalIntegrationEndpoint({
    connectorName: "fal",
    toolId,
    endpoint: tool.endpoint,
    args,
    authHeaders: {},
    allowedOrigin: "https://api.fal.ai",
    transport: ({ url, init }) => {
      requests.push({ url, method: init.method, body: String(init.body ?? "") });
      return Promise.resolve(Response.json(reply));
    },
  });
  assertEquals(requests.length, 1);
  return { sent: requests[0]!, result };
}

describe("fal model search and pricing", () => {
  it("searches models with GET /v1/models", async () => {
    const { sent, result } = await send(
      "fal__search_models",
      { q: "flux", category: "text-to-image", limit: 5 },
      { models: [{ endpoint_id: "fal-ai/flux/dev" }], has_more: false },
    );
    assertEquals(sent.method, "GET");
    assertEquals(sent.url.pathname, "/v1/models");
    assertEquals(sent.url.searchParams.get("q"), "flux");
    assertEquals(sent.url.searchParams.get("category"), "text-to-image");
    assert(JSON.stringify(result).includes("fal-ai/flux/dev"));
  });

  it("reads unit prices with GET /v1/models/pricing", async () => {
    const { sent, result } = await send(
      "fal__get_model_pricing",
      { endpoint_id: "fal-ai/flux/dev" },
      { prices: [{ endpoint_id: "fal-ai/flux/dev", unit_price: 0.025, unit: "image" }] },
    );
    assertEquals(sent.method, "GET");
    assertEquals(sent.url.pathname, "/v1/models/pricing");
    assertEquals(sent.url.searchParams.get("endpoint_id"), "fal-ai/flux/dev");
    assert(JSON.stringify(result).includes("unit_price"));
  });

  it("prices a planned request with POST /v1/models/pricing/estimate", async () => {
    const items = [{ endpoint_id: "fal-ai/flux/dev", input: { prompt: "a fox", num_images: 2 } }];
    const { sent, result } = await send("fal__estimate_cost", { items }, {
      currency: "USD",
      status: "partial",
      confidence: "unavailable",
      cost_subtotal: null,
      cost_total: null,
      pricing: "public",
      items: [{ index: 0, endpoint_id: "fal-ai/flux/dev", cost_subtotal: "0.050000000" }],
    });
    assertEquals(sent.method, "POST");
    assertEquals(sent.url.pathname, "/v1/models/pricing/estimate");
    assertEquals(JSON.parse(sent.body), { items });
    // A partial estimate keeps its status and per-item prices for the agent.
    const text = JSON.stringify(result);
    assert(text.includes('"partial"'), text);
    assert(text.includes("0.050000000"), text);
  });
});
