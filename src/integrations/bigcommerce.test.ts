import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

// Synthetic fixtures for https://docs.bigcommerce.com/developer/api-reference/rest/admin/management/orders/.
const connector = connectors.find((candidate) => candidate.name === "bigcommerce");
const page = { page: 2, limit: 15 };
const cases: [string, string, Record<string, number>, Record<string, unknown>][] = [
  ["list_order_shipments", "orders/42/shipments", { orderId: 42 }, page],
  ["get_order_shipment", "orders/42/shipments/7", { orderId: 42, shipmentId: 7 }, {}],
  ["list_order_shipping_addresses", "orders/42/shipping_addresses", { orderId: 42 }, page],
  [
    "get_order_shipping_address",
    "orders/42/shipping_addresses/9",
    { orderId: 42, addressId: 9 },
    {},
  ],
  ["get_order_product", "orders/42/products/31", { orderId: 42, orderProductId: 31 }, {}],
  ["list_order_statuses", "order_statuses", {}, {}],
];

describe("BigCommerce order support reads", () => {
  for (const [name, path, ids, query] of cases) {
    const toolId = `bigcommerce__${name}`;
    it(`reads ${name} from the requested store`, async () => {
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
          connectorName: "bigcommerce",
          toolId,
          endpoint,
          args,
          authHeaders: {},
          allowedOrigin: "https://api.bigcommerce.com",
          transport: ({ url, init }) => {
            calls++;
            assertEquals(init.method, "GET");
            assertEquals(init.body, undefined);
            assertEquals(url.pathname, `/stores/test-store/v2/${path}`);
            assertEquals(
              [...url.searchParams].sort(),
              Object.entries(query).map(([k, v]) => [k, String(v)]).sort(),
            );
            return Promise.resolve(Response.json(data));
          },
        });
      const args: Record<string, unknown> = { storeHash: "test-store", ...ids, ...query };
      assertEquals(await invoke(args), data);
      const { storeHash: _storeHash, ...withoutStore } = args;
      await assertRejects(
        () => invoke(withoutStore),
        Error,
        '"storeHash" is required',
      );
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
