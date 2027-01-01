import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

const billbee = connectors.find((connector) => connector.name === "billbee");
const origin = "https://api.billbee.io";

type ReadCase = {
  name: string;
  args: Record<string, unknown>;
  path: string;
  query?: [key: string, value: string][];
  required?: string;
};

const reads: ReadCase[] = [
  {
    name: "get_customer",
    args: { customerId: 42 },
    path: "/api/v1/customers/42",
    required: "customerId",
  },
  {
    name: "list_customer_orders",
    args: { customerId: 42, page: 2, pageSize: 25 },
    path: "/api/v1/customers/42/orders",
    query: [["page", "2"], ["pageSize", "25"]],
    required: "customerId",
  },
  {
    name: "list_customer_addresses",
    args: { customerId: 42, page: 1, pageSize: 10 },
    path: "/api/v1/customers/42/addresses",
    query: [["page", "1"], ["pageSize", "10"]],
    required: "customerId",
  },
  {
    name: "get_customer_address",
    args: { addressId: 7 },
    path: "/api/v1/customer-addresses/7",
    required: "addressId",
  },
  {
    name: "find_order_by_external_ref",
    args: { extRef: "A/100?x" },
    path: `/api/v1/orders/findbyextref/${encodeURIComponent("A/100?x")}`,
    required: "extRef",
  },
  {
    name: "get_product",
    args: { productId: "SKU/1", lookupBy: "sku" },
    path: `/api/v1/products/${encodeURIComponent("SKU/1")}`,
    query: [["lookupBy", "sku"]],
    required: "productId",
  },
  {
    name: "get_reserved_amount",
    args: { id: "SKU-1", lookupBy: "sku", stockId: 3 },
    path: "/api/v1/products/reservedamount",
    query: [["id", "SKU-1"], ["lookupBy", "sku"], ["stockId", "3"]],
    required: "id",
  },
  { name: "list_stock_locations", args: {}, path: "/api/v1/products/stocks" },
  { name: "list_product_categories", args: {}, path: "/api/v1/products/category" },
  {
    name: "list_product_custom_fields",
    args: { page: 1, pageSize: 50 },
    path: "/api/v1/products/custom-fields",
    query: [["page", "1"], ["pageSize", "50"]],
  },
  {
    name: "list_product_images",
    args: { productId: 9 },
    path: "/api/v1/products/9/images",
    required: "productId",
  },
  {
    name: "list_shipments",
    args: { orderId: 11, createdAtMin: "2026-12-01T00:00:00Z", page: 1, pageSize: 50 },
    path: "/api/v1/shipment/shipments",
    query: [["orderId", "11"], ["createdAtMin", "2026-12-01T00:00:00Z"], ["page", "1"], [
      "pageSize",
      "50",
    ]],
  },
  { name: "list_shipping_providers", args: {}, path: "/api/v1/shipment/shippingproviders" },
  {
    name: "list_events",
    args: { orderId: 11, typeId: ["2", "5"], minDate: "2026-12-01T00:00:00Z", page: 1 },
    path: "/api/v1/events",
    query: [
      ["orderId", "11"],
      ["typeId", "2"],
      ["typeId", "5"],
      [
        "minDate",
        "2026-12-01T00:00:00Z",
      ],
      ["page", "1"],
      ["pageSize", "50"],
    ],
  },
  {
    name: "list_shop_accounts",
    args: { page: 1, pageSize: 20 },
    path: "/api/v1/shopaccounts",
    query: [["page", "1"], ["pageSize", "20"]],
  },
];

function readTool(name: string) {
  const toolId = `billbee__${name}`;
  const tool = billbee?.tools.find((candidate) => candidate.id === toolId);
  assert(tool?.endpoint, `Missing ${toolId}`);
  assertEquals(tool.kind, "read", toolId);
  assertEquals(tool.requiresWrite, false, toolId);
  assertEquals(tool.endpoint.method, "GET", toolId);
  assertEquals(toolDefinition({ ...tool, id: toolId }, tool.endpoint, []).annotations, {
    readOnlyHint: true,
    destructiveHint: false,
  });
  return { toolId, endpoint: tool.endpoint };
}

describe("Billbee reads", () => {
  for (const { name, args, path, query = [], required } of reads) {
    it(`reads ${name} from ${path.split("?")[0]}`, async () => {
      const { toolId, endpoint } = readTool(name);
      let calls = 0;
      const invoke = (input: Record<string, unknown>) =>
        executeLocalIntegrationEndpoint({
          connectorName: "billbee",
          toolId,
          endpoint,
          args: input,
          requiresWrite: false,
          authHeaders: { Authorization: "Basic dXNlcjpwYXNz", "X-Billbee-Api-Key": "app-key" },
          allowedOrigin: origin,
          transport: ({ url, init }) => {
            calls++;
            assertEquals(init.method, "GET");
            assertEquals(init.body, undefined);
            assertEquals(url.origin, origin);
            assertEquals(url.pathname, path);
            assertEquals([...url.searchParams].sort(), [...query].sort());
            assertEquals(new Headers(init.headers).get("X-Billbee-Api-Key"), "app-key");
            return Promise.resolve(Response.json({ ErrorCode: 0, Data: { Id: 1 } }));
          },
        });
      assertEquals(await invoke(args), { ErrorCode: 0, Data: { Id: 1 } });
      assertEquals(calls, 1);
      if (required) {
        const { [required]: _omitted, ...rest } = args;
        await assertRejects(() => invoke(rest), Error, `"${required}" is required`);
        assertEquals(calls, 1);
      }
    });
  }
});
