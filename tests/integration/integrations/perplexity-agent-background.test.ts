import { describe, it } from "#veryfront/testing/bdd.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import "#veryfront/schemas/_test-setup.ts";
import { connectors } from "#veryfront/integrations/_data.ts";
import { executeLocalIntegrationEndpoint } from "../../../src/integrations/local-endpoint-executor.ts";

const RESPONSE_ID = "resp_0f6e5d4c3b2a";

// Perplexity is experimental, so the visible catalog hides it; read the generated one.
function perplexityTool(toolId: string) {
  const perplexity = connectors.find((connector) => connector.name === "perplexity");
  return perplexity?.tools.find((tool) => tool.id === toolId);
}

async function send(toolId: string, args: Record<string, unknown>, reply: unknown) {
  const endpoint = perplexityTool(toolId)?.endpoint;
  assert(endpoint, `${toolId} is missing from the generated Perplexity catalog`);
  const requests: Array<{ url: URL; method: string | undefined; body: string }> = [];
  const result = await executeLocalIntegrationEndpoint({
    connectorName: "perplexity",
    toolId,
    endpoint,
    args,
    authHeaders: {},
    allowedOrigin: "https://api.perplexity.ai",
    transport: ({ url, init }) => {
      requests.push({ url, method: init.method, body: String(init.body ?? "") });
      return Promise.resolve(Response.json(reply));
    },
  });
  return { requests, result };
}

describe("Perplexity Agent API background runs", () => {
  it("starts a background run with POST /v1/agent and background true", async () => {
    const { requests, result } = await send(
      "perplexity__create_agent_response",
      { effort: "high", input: "Compare EU and US stablecoin rules", background: true },
      { id: RESPONSE_ID, status: "queued" },
    );
    assertEquals(requests.length, 1);
    assertEquals(requests[0]!.url.pathname, "/v1/agent");
    assertEquals(JSON.parse(requests[0]!.body), {
      effort: "high",
      input: "Compare EU and US stablecoin rules",
      background: true,
    });
    assert(JSON.stringify(result).includes(RESPONSE_ID));
  });

  it("polls a run with GET /v1/agent/{id}", async () => {
    const tool = perplexityTool("perplexity__get_agent_response");
    assert(tool, "perplexity__get_agent_response is missing");
    assertEquals(tool.requiresWrite, false);

    const { requests, result } = await send(
      "perplexity__get_agent_response",
      { id: RESPONSE_ID },
      { id: RESPONSE_ID, status: "completed", output: [] },
    );
    assertEquals(requests[0]!.method, "GET");
    assertEquals(requests[0]!.url.pathname, `/v1/agent/${RESPONSE_ID}`);
    assert(JSON.stringify(result).includes("completed"));
  });

  it("cancels a run with POST /v1/agent/{id}/cancel as a write tool", async () => {
    const tool = perplexityTool("perplexity__cancel_agent_response");
    assert(tool, "perplexity__cancel_agent_response is missing");
    assertEquals(tool.requiresWrite, true);

    const { requests, result } = await send(
      "perplexity__cancel_agent_response",
      { id: RESPONSE_ID },
      // Cancel only acknowledges; the run reaches cancelled later, seen by polling.
      { response_id: RESPONSE_ID, status: "cancelling" },
    );
    assertEquals(requests[0]!.method, "POST");
    assertEquals(requests[0]!.url.pathname, `/v1/agent/${RESPONSE_ID}/cancel`);
    assert(JSON.stringify(result).includes("cancelling"));
  });

  it("runs on a provider model alone, now that model is no longer required", async () => {
    const create = perplexityTool("perplexity__create_agent_response");
    assertEquals(create?.endpoint?.body?.model?.required, undefined);
    const { requests } = await send(
      "perplexity__create_agent_response",
      { model: "openai/gpt-5.6-terra", input: "x", max_steps: 5 },
      { id: RESPONSE_ID, status: "completed" },
    );
    assertEquals(JSON.parse(requests[0]!.body), {
      model: "openai/gpt-5.6-terra",
      input: "x",
      max_steps: 5,
    });
  });
});
