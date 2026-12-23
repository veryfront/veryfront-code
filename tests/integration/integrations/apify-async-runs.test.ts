import { describe, it } from "#veryfront/testing/bdd.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import "#veryfront/schemas/_test-setup.ts";
import { connectors } from "#veryfront/integrations/_data.ts";
import { executeLocalIntegrationEndpoint } from "../../../src/integrations/local-endpoint-executor.ts";

const RUN_ID = "HG7ML7M8z78YcAPEB";

// Apify is experimental, so the visible catalog hides it; read the generated one.
function apifyTool(toolId: string) {
  const apify = connectors.find((connector) => connector.name === "apify");
  return apify?.tools.find((tool) => tool.id === toolId);
}

async function send(toolId: string, args: Record<string, unknown>, reply: unknown) {
  const endpoint = apifyTool(toolId)?.endpoint;
  assert(endpoint, `${toolId} is missing from the generated Apify catalog`);
  const requests: Array<{ url: URL; method: string | undefined; body: string }> = [];
  const result = await executeLocalIntegrationEndpoint({
    connectorName: "apify",
    toolId,
    endpoint,
    args,
    authHeaders: {},
    allowedOrigin: "https://api.apify.com",
    transport: ({ url, init }) => {
      requests.push({ url, method: init.method, body: String(init.body ?? "") });
      return Promise.resolve(Response.json(reply, { status: 201 }));
    },
  });
  return { requests, result };
}

describe("Apify asynchronous actor runs", () => {
  it("starts a run with POST /v2/actors/{actorId}/runs and the input as the body", async () => {
    const tool = apifyTool("apify__start_actor_run");
    assert(tool, "apify__start_actor_run is missing");
    assertEquals(tool.requiresWrite, true);

    const { requests, result } = await send(
      "apify__start_actor_run",
      {
        actorId: "apify~web-scraper",
        input: { startUrls: [{ url: "https://example.com" }] },
        maxItems: 100,
        maxTotalChargeUsd: 2,
      },
      { data: { id: RUN_ID, status: "READY", defaultDatasetId: "ds-1" } },
    );
    assertEquals(requests.length, 1);
    const sent = requests[0]!;
    assertEquals(sent.method, "POST");
    assertEquals(sent.url.pathname, "/v2/actors/apify~web-scraper/runs");
    // The cost caps travel as query parameters so a run cannot spend past them.
    assertEquals(sent.url.searchParams.get("maxItems"), "100");
    assertEquals(sent.url.searchParams.get("maxTotalChargeUsd"), "2");
    assertEquals(JSON.parse(sent.body), { startUrls: [{ url: "https://example.com" }] });
    assert(JSON.stringify(result).includes(RUN_ID));
  });

  it("refuses waitForFinish, since a wait past the tool timeout loses the paid run's ID", async () => {
    const endpoint = apifyTool("apify__start_actor_run")?.endpoint;
    assert(endpoint);
    let reached = false;
    await executeLocalIntegrationEndpoint({
      connectorName: "apify",
      toolId: "apify__start_actor_run",
      endpoint,
      args: { actorId: "apify~web-scraper", input: {}, waitForFinish: 60 },
      authHeaders: {},
      allowedOrigin: "https://api.apify.com",
      transport: () => {
        reached = true;
        return Promise.resolve(Response.json({}));
      },
    }).then(
      () => assert(false, "waitForFinish should be refused"),
      (error: Error) => assert(error.message.includes("waitForFinish"), error.message),
    );
    assertEquals(reached, false);
  });

  it("aborts a run with POST /v2/actor-runs/{runId}/abort", async () => {
    const tool = apifyTool("apify__abort_run");
    assert(tool, "apify__abort_run is missing");
    assertEquals(tool.requiresWrite, true);

    const { requests, result } = await send(
      "apify__abort_run",
      { runId: RUN_ID, gracefully: true },
      { data: { id: RUN_ID, status: "ABORTING" } },
    );
    assertEquals(requests.length, 1);
    assertEquals(requests[0]!.method, "POST");
    assertEquals(requests[0]!.url.pathname, `/v2/actor-runs/${RUN_ID}/abort`);
    assertEquals(requests[0]!.url.searchParams.get("gracefully"), "true");
    assert(JSON.stringify(result).includes("ABORTING"));
  });
});
