import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

const wix = connectors.find((connector) => connector.name === "wix");
const origin = "https://www.wixapis.com";
const odd = "a/b?c";
const encoded = encodeURIComponent(odd);

type ReadCase = {
  name: string;
  method: "GET" | "POST";
  args: Record<string, unknown>;
  path: string;
  query?: [key: string, value: string][];
  body?: Record<string, unknown>;
  response: Record<string, unknown>;
  result: unknown;
  required?: string;
};

const query = { filter: '{"name":{"$startsWith":"Summer"}}', paging: { limit: 25, offset: 0 } };

const reads: ReadCase[] = [
  {
    name: "list_order_fulfillments",
    method: "GET",
    args: { orderId: odd },
    path: `/ecom/v1/fulfillments/orders/${encoded}`,
    response: { orderWithFulfillments: { orderId: odd, fulfillments: [] } },
    result: { orderId: odd, fulfillments: [] },
    required: "orderId",
  },
  {
    name: "list_order_transactions",
    method: "GET",
    args: { orderId: odd },
    path: `/ecom/v1/payments/orders/${encoded}`,
    response: { orderTransactions: { orderId: odd, payments: [], refunds: [] } },
    result: { orderId: odd, payments: [], refunds: [] },
    required: "orderId",
  },
  {
    name: "list_order_invoices",
    method: "POST",
    args: { orderIds: ["o-1", "o-2"] },
    path: "/ecom/v1/invoices/list-by-ids",
    body: { orderIds: ["o-1", "o-2"] },
    response: { invoicesForOrder: [{ orderId: "o-1", invoicesInfo: [] }] },
    result: [{ orderId: "o-1", invoicesInfo: [] }],
    required: "orderIds",
  },
  {
    name: "get_contact",
    method: "GET",
    args: { contactId: odd },
    path: `/contacts/v4/contacts/${encoded}`,
    response: { contact: { id: "c-1" } },
    result: { id: "c-1" },
    required: "contactId",
  },
  {
    name: "get_product",
    method: "GET",
    args: { productId: odd },
    path: `/stores-reader/v1/products/${encoded}`,
    response: { product: { id: "p-1" } },
    result: { id: "p-1" },
    required: "productId",
  },
  {
    name: "get_collection",
    method: "GET",
    args: { collectionId: odd, includeNumberOfProducts: true },
    path: `/stores-reader/v1/collections/${encoded}`,
    query: [["includeNumberOfProducts", "true"]],
    response: { collection: { id: "col-1" } },
    result: { id: "col-1" },
    required: "collectionId",
  },
  {
    name: "query_collections",
    method: "POST",
    args: { query, includeNumberOfProducts: true },
    path: "/stores-reader/v1/collections/query",
    body: { query, includeNumberOfProducts: true },
    response: { collections: [{ id: "col-1" }], metadata: { items: 1, offset: 0 } },
    result: { collections: [{ id: "col-1" }], metadata: { items: 1, offset: 0 } },
  },
  {
    name: "query_inventory",
    method: "POST",
    args: { query },
    path: "/stores-reader/v2/inventoryItems/query",
    body: { query },
    response: { inventoryItems: [{ id: "inv-1" }], metadata: { items: 1 } },
    result: { inventoryItems: [{ id: "inv-1" }], metadata: { items: 1 } },
  },
];

function readTool(name: string) {
  const toolId = `wix__${name}`;
  const tool = wix?.tools.find((candidate) => candidate.id === toolId);
  assert(tool?.endpoint, `Missing ${toolId}`);
  assertEquals(tool.kind, "read", toolId);
  assertEquals(tool.requiresWrite, false, toolId);
  assertEquals(toolDefinition({ ...tool, id: toolId }, tool.endpoint, []).annotations, {
    readOnlyHint: true,
    destructiveHint: false,
  });
  return { toolId, endpoint: tool.endpoint };
}

describe("Wix reads", () => {
  for (const read of reads) {
    it(`reads ${read.name} from ${read.method} ${read.path}`, async () => {
      const { toolId, endpoint } = readTool(read.name);
      assertEquals(endpoint.method, read.method);
      let calls = 0;
      const invoke = (input: Record<string, unknown>) =>
        executeLocalIntegrationEndpoint({
          connectorName: "wix",
          toolId,
          endpoint,
          args: input,
          requiresWrite: false,
          authHeaders: { Authorization: "wix-key", "wix-site-id": "site-1" },
          allowedOrigin: origin,
          transport: ({ url, init }) => {
            calls++;
            assertEquals(init.method, read.method);
            assertEquals(url.origin, origin);
            assertEquals(url.pathname, read.path);
            assertEquals([...url.searchParams].sort(), [...(read.query ?? [])].sort());
            assertEquals(
              init.body === undefined ? undefined : JSON.parse(String(init.body)),
              read.body,
            );
            assertEquals(new Headers(init.headers).get("wix-site-id"), "site-1");
            return Promise.resolve(Response.json(read.response));
          },
        });
      assertEquals(await invoke(read.args), read.result);
      assertEquals(calls, 1);
      if (read.required) {
        const { [read.required]: _omitted, ...rest } = read.args;
        await assertRejects(() => invoke(rest), Error, `"${read.required}" is required`);
        assertEquals(calls, 1);
      }
    });
  }
});
