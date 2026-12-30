import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

// Synthetic fixtures following https://developer.paddle.com/api-reference/overview.
const connector = connectors.find((candidate) => candidate.name === "paddle");

describe("Paddle detail reads", () => {
  for (const resource of ["product", "price", "customer", "transaction"] as const) {
    const toolId = `paddle__get_${resource}`;
    const key = `${resource}Id`;
    it(`reads ${resource} details and unwraps data`, async () => {
      const tool = connector?.tools.find((candidate) => candidate.id === toolId);
      assert(tool?.endpoint, `Missing Paddle endpoint for ${resource}`);
      const endpoint = tool.endpoint;
      assertEquals(tool.kind, "read");
      assertEquals(tool.requiresWrite, false);
      assertEquals(toolDefinition({ ...tool, id: toolId }, tool.endpoint, []).annotations, {
        readOnlyHint: true,
        destructiveHint: false,
      });
      const data = { id: "synthetic", status: "active" };
      let calls = 0;
      const invoke = (args: Record<string, unknown>, query = "") =>
        executeLocalIntegrationEndpoint({
          connectorName: "paddle",
          toolId,
          endpoint,
          args,
          authHeaders: {},
          allowedOrigin: "https://api.paddle.com",
          transport: ({ url, init }) => {
            calls++;
            assertEquals(url.href, `https://api.paddle.com/${resource}s/test%2Fid${query}`);
            assertEquals(init.method, "GET");
            assertEquals(init.body, undefined);
            return Promise.resolve(Response.json({ data, meta: { request_id: "synthetic" } }));
          },
        });
      assertEquals(await invoke({ [key]: "test/id" }), data);
      if (resource !== "customer") {
        const include = {
          product: "prices",
          price: "product",
          transaction: "customer,address",
        }[resource];
        assertEquals(
          await invoke({ [key]: "test/id", include }, `?include=${encodeURIComponent(include)}`),
          data,
        );
      }
      const validCalls = calls;
      await assertRejects(() => invoke({}), Error, `"${key}" is required`);
      await assertRejects(() => invoke({ [key]: 123 }), Error, `"${key}" must have type "string"`);
      assertEquals(calls, validCalls);
    });
  }
});
