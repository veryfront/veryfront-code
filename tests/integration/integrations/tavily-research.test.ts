import { describe, it } from "#veryfront/testing/bdd.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import "#veryfront/schemas/_test-setup.ts";
import { connectors } from "#veryfront/integrations/_data.ts";
import { executeLocalIntegrationEndpoint } from "../../../src/integrations/local-endpoint-executor.ts";
import { toolDefinition } from "../../../src/integrations/local-tool-source.ts";

const REQUEST_ID = "123e4567-e89b-12d3-a456-426614174111";

// Tavily is experimental, so the visible catalog hides it; read the generated one.
function tavilyTool(toolId: string) {
  const tavily = connectors.find((connector) => connector.name === "tavily");
  return tavily?.tools.find((tool) => tool.id === toolId);
}

async function send(toolId: string, args: Record<string, unknown>, reply: unknown) {
  const endpoint = tavilyTool(toolId)?.endpoint;
  assert(endpoint, `${toolId} is missing from the generated Tavily catalog`);
  const requests: Array<{ url: URL; method: string | undefined; body: string }> = [];
  const result = await executeLocalIntegrationEndpoint({
    connectorName: "tavily",
    toolId,
    endpoint,
    args,
    authHeaders: {},
    allowedOrigin: "https://api.tavily.com",
    transport: ({ url, init }) => {
      requests.push({ url, method: init.method, body: String(init.body ?? "") });
      return Promise.resolve(Response.json(reply));
    },
  });
  return { requests, result };
}

describe("Tavily research tasks", () => {
  it("starts a research task with POST /research as a write tool", async () => {
    const tool = tavilyTool("tavily__create_research");
    assert(tool, "tavily__create_research is missing");
    assertEquals(tool.requiresWrite, true);
    assertEquals(tool.endpoint?.body?.input?.required, true);
    assertEquals(tool.endpoint?.body?.stream, undefined);

    const { requests, result } = await send(
      "tavily__create_research",
      {
        input: "Who regulates stablecoins in the EU?",
        model: "mini",
        include_domains: ["ec.europa.eu"],
      },
      { request_id: REQUEST_ID, status: "pending", input: "x", model: "mini" },
    );
    assertEquals(requests.length, 1);
    assertEquals(requests[0]!.method, "POST");
    assertEquals(requests[0]!.url.pathname, "/research");
    const body = JSON.parse(requests[0]!.body) as Record<string, unknown>;
    assertEquals(body.input, "Who regulates stablecoins in the EU?");
    assertEquals(body.model, "mini");
    assertEquals(body.include_domains, ["ec.europa.eu"]);
    assertEquals("stream" in body, false);
    assert(JSON.stringify(result).includes(REQUEST_ID));
  });

  it("sends only the inputs given, so Tavily applies its own defaults", async () => {
    const outputSchema = {
      properties: { regulator: { type: "string", description: "Who regulates it" } },
      required: ["regulator"],
    };
    const { requests } = await send(
      "tavily__create_research",
      { input: "Who regulates stablecoins in the EU?", output_schema: outputSchema },
      { request_id: REQUEST_ID, status: "pending" },
    );
    assertEquals(JSON.parse(requests[0]!.body), {
      input: "Who regulates stablecoins in the EU?",
      output_schema: outputSchema,
    });
  });

  it("refuses a stream argument before sending, since an SSE reply is not a tool result", async () => {
    const endpoint = tavilyTool("tavily__create_research")?.endpoint;
    assert(endpoint);
    let reached = false;
    await executeLocalIntegrationEndpoint({
      connectorName: "tavily",
      toolId: "tavily__create_research",
      endpoint,
      args: { input: "x", stream: true },
      authHeaders: {},
      allowedOrigin: "https://api.tavily.com",
      transport: () => {
        reached = true;
        return Promise.resolve(Response.json({}));
      },
    }).then(
      () => assert(false, "stream should be refused"),
      (error: Error) => assert(error.message.includes("stream"), error.message),
    );
    assertEquals(reached, false);
  });

  it("reads a research task's status and report from GET /research/{request_id}", async () => {
    const tool = tavilyTool("tavily__get_research");
    assert(tool, "tavily__get_research is missing");
    assertEquals(tool.requiresWrite, false);

    const { requests, result } = await send(
      "tavily__get_research",
      { request_id: REQUEST_ID },
      { request_id: REQUEST_ID, status: "completed", content: "Report", sources: [] },
    );
    assertEquals(requests.length, 1);
    assertEquals(requests[0]!.method, "GET");
    assertEquals(requests[0]!.url.pathname, `/research/${REQUEST_ID}`);
    assert(JSON.stringify(result).includes("completed"));
  });

  it("gives the model string items for both domain lists, so providers accept the tool", () => {
    const tool = tavilyTool("tavily__create_research");
    assert(tool?.endpoint);
    const definition = toolDefinition({ ...tool, id: "tavily__create_research" }, tool.endpoint, []);
    const properties = (definition.parameters as { properties: Record<string, unknown> }).properties;
    for (const input of ["include_domains", "exclude_domains"]) {
      assertEquals((properties[input] as { items?: unknown }).items, { type: "string" }, input);
    }
  });
});
