import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

// Synthetic fixtures for https://developer.woocommerce.com/docs/apis/rest-api/v3/.
const connector = connectors.find((candidate) => candidate.name === "woocommerce");
const page = { page: 2, per_page: 15 };
const cases: [string, string, Record<string, number>, Record<string, unknown>][] = [
  ["list_order_notes", "orders/42/notes", { orderId: 42 }, { type: "internal" }],
  ["get_order_note", "orders/42/notes/7", { orderId: 42, noteId: 7 }, {}],
  ["list_refunds", "refunds", {}, page],
  ["list_order_refunds", "orders/42/refunds", { orderId: 42 }, page],
  ["get_order_refund", "orders/42/refunds/9", { orderId: 42, refundId: 9 }, {}],
  ["get_customer", "customers/31", { customerId: 31 }, {}],
  ["list_product_categories", "products/categories", {}, {
    ...page,
    search: "tea & coffee",
    parent: 0,
  }],
  ["list_product_tags", "products/tags", {}, { ...page, search: "tea" }],
  ["list_product_attributes", "products/attributes", {}, {}],
  ["list_product_shipping_classes", "products/shipping_classes", {}, { ...page, search: "bulk" }],
  ["list_coupons", "coupons", {}, { ...page, code: "SAVE+10" }],
  ["get_coupon", "coupons/23", { couponId: 23 }, {}],
];

describe("WooCommerce support and catalog reads", () => {
  for (const [name, path, ids, query] of cases) {
    const toolId = `woocommerce__${name}`;
    it(`reads ${name} from the configured store`, async () => {
      const tool = connector?.tools.find((candidate) => candidate.id === toolId);
      assert(tool?.endpoint, `Missing ${toolId}`);
      const endpoint = tool.endpoint;
      assertEquals(tool.kind, "read");
      assertEquals(tool.requiresWrite, false);
      assertEquals(toolDefinition({ ...tool, id: toolId }, endpoint, []).annotations, {
        readOnlyHint: true,
        destructiveHint: false,
      });
      const data = name.startsWith("list_") ? [{ id: 1 }] : { id: 1 };
      let calls = 0;
      const invoke = (args: Record<string, unknown>) =>
        executeLocalIntegrationEndpoint({
          connectorName: "woocommerce",
          toolId,
          endpoint: {
            ...endpoint,
            url: endpoint.url.replace("{{env.WOOCOMMERCE_STORE_DOMAIN}}", "shop.example.com"),
          },
          args,
          authHeaders: {},
          allowedOrigin: "https://shop.example.com",
          transport: ({ url, init }) => {
            calls++;
            assertEquals(init.method, "GET");
            assertEquals(init.body, undefined);
            assertEquals(url.pathname, `/wp-json/wc/v3/${path}`);
            assertEquals(
              [...url.searchParams].sort(),
              Object.entries(query).map(([k, v]) => [k, String(v)]).sort(),
            );
            return Promise.resolve(Response.json(data));
          },
        });
      const args = { ...ids, ...query };
      assertEquals(await invoke(args), data);
      for (const key of Object.keys(ids)) {
        const missing = { ...args };
        delete missing[key];
        await assertRejects(() => invoke(missing), Error, `"${key}" is required`);
        await assertRejects(
          () => invoke({ ...args, [key]: "abc" }),
          Error,
          `"${key}" must have type "number"`,
        );
      }
      assertEquals(calls, 1);
    });
  }
});
