import { describe, it } from "#veryfront/testing/bdd.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import "#veryfront/schemas/_test-setup.ts";
import { connectors } from "#veryfront/integrations/_data.ts";
import { executeLocalIntegrationEndpoint } from "../../../src/integrations/local-endpoint-executor.ts";

// Replicate is experimental, so the visible catalog hides it; read the generated one.
function replicateTool(toolId: string) {
  const replicate = connectors.find((connector) => connector.name === "replicate");
  return replicate?.tools.find((tool) => tool.id === toolId);
}

async function send(toolId: string, args: Record<string, unknown>, reply: unknown) {
  const endpoint = replicateTool(toolId)?.endpoint;
  assert(endpoint, `${toolId} is missing from the generated Replicate catalog`);
  const requests: Array<{ url: URL; method?: string; headers: Headers; body: string }> = [];
  const result = await executeLocalIntegrationEndpoint({
    connectorName: "replicate",
    toolId,
    endpoint,
    args,
    authHeaders: {},
    allowedOrigin: "https://api.replicate.com",
    transport: ({ url, init }) => {
      requests.push({
        url,
        method: init.method,
        headers: new Headers(init.headers),
        body: String(init.body ?? ""),
      });
      return Promise.resolve(Response.json(reply, { status: 201 }));
    },
  });
  assertEquals(requests.length, 1);
  return { sent: requests[0]!, result };
}

describe("Replicate official models", () => {
  it("runs an official model by name with POST /v1/models/{owner}/{name}/predictions", async () => {
    const tool = replicateTool("replicate__create_model_prediction");
    assert(tool);
    assertEquals(tool.requiresWrite, true);

    const { sent, result } = await send(
      "replicate__create_model_prediction",
      {
        model_owner: "black-forest-labs",
        model_name: "flux-schnell",
        input: { prompt: "an astronaut" },
        cancelAfter: "5m",
      },
      { id: "p1", status: "starting" },
    );
    assertEquals(sent.method, "POST");
    assertEquals(sent.url.pathname, "/v1/models/black-forest-labs/flux-schnell/predictions");
    assertEquals(JSON.parse(sent.body), { input: { prompt: "an astronaut" } });
    assertEquals(sent.headers.get("Prefer"), "wait=25");
    assertEquals(sent.headers.get("Cancel-After"), "5m");
    assert(JSON.stringify(result).includes("starting"));
  });

  it("refuses a wait the 30-second tool timeout would cut off", async () => {
    assert(replicateTool("replicate__create_model_prediction"));
    let refusal = "";
    await send(
      "replicate__create_model_prediction",
      { model_owner: "o", model_name: "m", input: {}, wait: "wait=60" },
      {},
    ).catch((error: Error) => {
      refusal = error.message;
    });
    assert(refusal.includes("wait"), `expected a refusal naming wait, got "${refusal}"`);
  });

  it("searches models with GET /v1/search", async () => {
    const tool = replicateTool("replicate__search_models");
    assertEquals(tool?.requiresWrite, false);
    const { sent } = await send("replicate__search_models", { query: "upscale image", limit: 5 }, {
      models: [],
    });
    assertEquals(sent.method, "GET");
    assertEquals(sent.url.pathname, "/v1/search");
    assertEquals(sent.url.searchParams.get("query"), "upscale image");
    assertEquals(sent.url.searchParams.get("limit"), "5");
  });

  it("lists versions with GET /v1/models/{owner}/{name}/versions", async () => {
    const tool = replicateTool("replicate__list_model_versions");
    assertEquals(tool?.requiresWrite, false);
    const { sent } = await send(
      "replicate__list_model_versions",
      { model_owner: "stability-ai", model_name: "sdxl" },
      { results: [{ id: "a".repeat(64) }] },
    );
    assertEquals(sent.method, "GET");
    assertEquals(sent.url.pathname, "/v1/models/stability-ai/sdxl/versions");
  });
});
