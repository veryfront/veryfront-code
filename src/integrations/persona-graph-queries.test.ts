import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import {
  executeLocalIntegrationEndpoint,
  type LocalIntegrationEndpointTransport,
} from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

// https://docs.withpersona.com/2026-09-29/running-graph-queries
const create = "persona__create_graph_query";
const get = "persona__get_graph_query";
const graphQueryId = "grphq_test123";
const url = "https://api.withpersona.com/api/v1/graph-queries";
const args = {
  data: {
    attributes: {
      "graph-query-template-id": "grphqt_test123",
      "parameter-map": { "account-id": "act_test123" },
    },
  },
};

async function read(
  id: string,
  input: Record<string, unknown>,
  transport: LocalIntegrationEndpointTransport,
) {
  const persona = connectors.find((connector) => connector.name === "persona");
  const tool = persona?.tools.find((candidate) => candidate.id === id);
  assert(tool?.endpoint, `Missing Persona endpoint for ${id}`);
  assertEquals(tool.kind, "read");
  assertEquals(tool.requiresWrite, false);
  assertEquals(toolDefinition({ ...tool, id }, tool.endpoint, []).annotations, {
    readOnlyHint: true,
    destructiveHint: false,
  });
  return await executeLocalIntegrationEndpoint({
    connectorName: "persona",
    toolId: id,
    endpoint: tool.endpoint,
    requiresWrite: tool.requiresWrite,
    args: input,
    authHeaders: {},
    allowedOrigin: "https://api.withpersona.com",
    transport,
  });
}

describe("Persona graph queries", () => {
  it("submits a template and parameters and returns the query ID and status", async () => {
    const submitted = {
      data: {
        type: "graph-query",
        id: graphQueryId,
        attributes: { status: "submitted", nodes: [] },
      },
    };
    const result = await read(create, args, (request) => {
      assertEquals(request.init.method, "POST");
      assertEquals(request.url.href, url);
      assert(typeof request.init.body === "string");
      assertEquals(JSON.parse(request.init.body), args);
      return Promise.resolve(Response.json(submitted, { status: 201 }));
    });
    assertEquals(result, submitted);
  });

  it("gets the query by ID and preserves the completed nodes and limit flag", async () => {
    const completed = {
      data: {
        type: "graph-query",
        id: graphQueryId,
        attributes: {
          status: "completed",
          nodes: [{ type: "account", value: "act_test123" }],
          "node-limit-reached": true,
        },
      },
    };
    const result = await read(get, { graphQueryId }, (request) => {
      assertEquals(request.init.method, "GET");
      assertEquals(request.url.href, `${url}/${graphQueryId}`);
      assertEquals(request.init.body, undefined);
      return Promise.resolve(Response.json(completed));
    });
    assertEquals(result, completed);
  });

  it("requires the template ID, parameter map and a valid lookup ID", async () => {
    const unexpected = () => Promise.reject(new Error("Unexpected request"));
    for (
      const attributes of [{ "parameter-map": {} }, { "graph-query-template-id": "grphqt_test123" }]
    ) {
      await assertRejects(
        () => read(create, { data: { attributes } }, unexpected),
        Error,
        '"data" does not match its input schema',
      );
    }
    await assertRejects(
      () => read(get, { graphQueryId: "inq_other" }, unexpected),
      Error,
      '"graphQueryId" does not match',
    );
  });

  it("reports the provider status without exposing the error body", async () => {
    const error = await assertRejects(
      () =>
        read(get, { graphQueryId }, () =>
          Promise.resolve(Response.json({
            errors: [{ title: "Not Found", detail: "private detail" }],
          }, { status: 404 }))),
      Error,
      "HTTP status 404",
    );
    assert(error instanceof Error);
    assert(!error.message.includes("private detail"));
  });
});
