import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

const shopware = connectors.find((connector) => connector.name === "shopware");
const origin = "https://shop.example.com";
const criteria = {
  term: "blue",
  filter: [{ type: "equals", field: "active", value: true }],
  sort: [{ field: "createdAt", order: "DESC" }],
  limit: 25,
  page: 2,
  associations: { media: {} },
};
const searches: [name: string, entity: string][] = [
  ["search_categories", "category"],
  ["search_manufacturers", "product-manufacturer"],
  ["search_media", "media"],
  ["search_order_deliveries", "order-delivery"],
  ["search_order_documents", "document"],
  ["search_product_reviews", "product-review"],
  ["search_sales_channels", "sales-channel"],
];
const lookups: [name: string, param: string, path: string][] = [
  ["get_customer", "customerId", "/api/customer/{id}"],
  ["get_category", "categoryId", "/api/category/{id}"],
  ["get_media", "mediaId", "/api/media/{id}"],
  ["get_order_transitions", "orderId", "/api/_action/state-machine/order/{id}/state"],
];

function readTool(name: string) {
  const toolId = `shopware__${name}`;
  const tool = shopware?.tools.find((candidate) => candidate.id === toolId);
  assert(tool?.endpoint, `Missing ${toolId}`);
  assertEquals(tool.kind, "read", toolId);
  assertEquals(tool.requiresWrite, false, toolId);
  assertEquals(toolDefinition({ ...tool, id: toolId }, tool.endpoint, []).annotations, {
    readOnlyHint: true,
    destructiveHint: false,
  });
  assert(tool.endpoint.url.startsWith("https://{{env.SHOPWARE_SHOP_DOMAIN}}/api/"), toolId);
  // The tool source resolves the shop host from the connection; a fixed host stands in for it.
  const endpoint = {
    ...tool.endpoint,
    url: tool.endpoint.url.replace("{{env.SHOPWARE_SHOP_DOMAIN}}", "shop.example.com"),
  };
  return { toolId, endpoint };
}

describe("Shopware reads", () => {
  for (const [name, entity] of searches) {
    it(`posts ${name} criteria to the ${entity} search route`, async () => {
      const { toolId, endpoint } = readTool(name);
      let calls = 0;
      const result = await executeLocalIntegrationEndpoint({
        connectorName: "shopware",
        toolId,
        endpoint,
        args: criteria,
        requiresWrite: false,
        authHeaders: { Authorization: "Bearer shop-token" },
        allowedOrigin: origin,
        transport: ({ url, init }) => {
          calls++;
          assertEquals(init.method, "POST");
          assertEquals(url.href, `${origin}/api/search/${entity}`);
          assertEquals(new Headers(init.headers).get("Authorization"), "Bearer shop-token");
          assertEquals(JSON.parse(String(init.body)), criteria);
          return Promise.resolve(Response.json({ total: 1, data: [{ id: "record" }] }));
        },
      });
      assertEquals(result, [{ id: "record" }]);
      assertEquals(calls, 1);
    });
  }

  for (const [name, param, path] of lookups) {
    it(`reads ${name} by an encoded ${param}`, async () => {
      const { toolId, endpoint } = readTool(name);
      const response = name === "get_order_transitions"
        ? {
          transitions: [{
            actionName: "process",
            fromStateName: "open",
            toStateName: "in_progress",
          }],
        }
        : { data: { id: "record" } };
      let calls = 0;
      const invoke = (args: Record<string, unknown>) =>
        executeLocalIntegrationEndpoint({
          connectorName: "shopware",
          toolId,
          endpoint,
          args,
          requiresWrite: false,
          authHeaders: { Authorization: "Bearer shop-token" },
          allowedOrigin: origin,
          transport: ({ url, init }) => {
            calls++;
            assertEquals(init.method, "GET");
            assertEquals(init.body, undefined);
            assertEquals(url.pathname, path.replace("{id}", encodeURIComponent("a/b?c")));
            assertEquals(url.search, "");
            return Promise.resolve(Response.json(response));
          },
        });
      const expected = name === "get_order_transitions" ? response : { id: "record" };
      assertEquals(await invoke({ [param]: "a/b?c" }), expected);
      await assertRejects(() => invoke({}), Error, `"${param}" is required`);
      assertEquals(calls, 1);
    });
  }
});
