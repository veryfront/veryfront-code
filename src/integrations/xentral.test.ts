import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

const xentral = connectors.find((connector) => connector.name === "xentral");
const origin = "https://shop.xentral.example";
const odd = "a/b?c";
const encoded = encodeURIComponent(odd);

const documents: [list: string, get: string, param: string, path: string][] = [
  ["list_invoices", "get_invoice", "invoiceId", "invoices"],
  ["list_credit_notes", "get_credit_note", "creditNoteId", "creditNotes"],
  ["list_delivery_notes", "get_delivery_note", "deliveryNoteId", "deliveryNotes"],
  ["list_offers", "get_offer", "offerId", "offers"],
  ["list_return_orders", "get_return_order", "returnOrderId", "returnOrders"],
  ["list_purchase_orders", "get_purchase_order", "purchaseOrderId", "purchaseOrders"],
];

function readTool(name: string) {
  const toolId = `xentral__${name}`;
  const tool = xentral?.tools.find((candidate) => candidate.id === toolId);
  assert(tool?.endpoint, `Missing ${toolId}`);
  assertEquals(tool.kind, "read", toolId);
  assertEquals(tool.requiresWrite, false, toolId);
  assertEquals(tool.endpoint.method, "GET", toolId);
  assertEquals(toolDefinition({ ...tool, id: toolId }, tool.endpoint, []).annotations, {
    readOnlyHint: true,
    destructiveHint: false,
  });
  assert(tool.endpoint.url.startsWith("https://{{env.XENTRAL_INSTANCE_HOST}}/api/v3/"), toolId);
  // The tool source resolves the instance host from the connection; a fixed host stands in for it.
  const endpoint = {
    ...tool.endpoint,
    url: tool.endpoint.url.replace("{{env.XENTRAL_INSTANCE_HOST}}", "shop.xentral.example"),
  };
  return { toolId, endpoint };
}

function call(
  name: string,
  args: Record<string, unknown>,
  expect: { path: string; query: [string, string][] },
  response: unknown,
  counter: { calls: number },
) {
  const { toolId, endpoint } = readTool(name);
  return executeLocalIntegrationEndpoint({
    connectorName: "xentral",
    toolId,
    endpoint,
    args,
    requiresWrite: false,
    authHeaders: { Authorization: "Bearer xentral-pat" },
    allowedOrigin: origin,
    transport: ({ url, init }) => {
      counter.calls++;
      assertEquals(init.method, "GET");
      assertEquals(init.body, undefined);
      assertEquals(url.origin, origin);
      assertEquals(url.pathname, expect.path);
      assertEquals([...url.searchParams].sort(), [...expect.query].sort());
      assertEquals(new Headers(init.headers).get("Authorization"), "Bearer xentral-pat");
      return Promise.resolve(Response.json(response));
    },
  });
}

describe("Xentral V3 reads", () => {
  for (const [list, get, param, path] of documents) {
    it(`searches, filters, sorts and pages ${list}`, async () => {
      const counter = { calls: 0 };
      const page = { data: [{ id: "1" }], extra: { page: 2 } };
      const result = await call(
        list,
        {
          search: "RE-1001",
          "filter[0][key]": "documentDate",
          "filter[0][op]": "greaterThan",
          "filter[0][value]": "2026-12-01",
          sort: "-documentDate,documentNumber",
          include: "lineItems,address",
          perPage: 50,
          page: 2,
        },
        {
          path: `/api/v3/${path}`,
          query: [
            ["search", "RE-1001"],
            ["filter[0][key]", "documentDate"],
            ["filter[0][op]", "greaterThan"],
            ["filter[0][value]", "2026-12-01"],
            ["sort", "-documentDate,documentNumber"],
            ["include", "lineItems,address"],
            ["perPage", "50"],
            ["page", "2"],
          ],
        },
        page,
        counter,
      );
      assertEquals(result, page);
      assertEquals(counter.calls, 1);
    });

    it(`reads ${get} by an encoded ${param}`, async () => {
      const counter = { calls: 0 };
      const expect = { path: `/api/v3/${path}/${encoded}`, query: [] as [string, string][] };
      const result = await call(get, { [param]: odd }, expect, { data: { id: "1" } }, counter);
      assertEquals(result, { id: "1" });
      await assertRejects(
        () => call(get, {}, expect, {}, counter),
        Error,
        `"${param}" is required`,
      );
      assertEquals(counter.calls, 1);
    });
  }

  it("lists shipments and stock movements with filters and paging", async () => {
    const counter = { calls: 0 };
    for (
      const [name, path, key, sort] of [
        ["list_shipments", "shipments", "salesOrder.id", "-createdAt,id"],
        ["list_stock_movements", "stockMovements", "product.id", "-postedAt,id"],
      ] as const
    ) {
      const args = {
        "filter[0][key]": key,
        "filter[0][op]": "equals",
        "filter[0][value]": "7",
        sort,
        perPage: 100,
      };
      const query: [string, string][] = [
        ["filter[0][key]", key],
        ["filter[0][op]", "equals"],
        ["filter[0][value]", "7"],
        ["sort", sort],
        ["perPage", "100"],
      ];
      const page = { data: [], meta: {}, links: {} };
      assertEquals(await call(name, args, { path: `/api/v3/${path}`, query }, page, counter), page);
    }
    assertEquals(counter.calls, 2);
  });

  it("reads a product's stock by an encoded productId", async () => {
    const counter = { calls: 0 };
    const expect = {
      path: `/api/v3/products/${encoded}/stock`,
      query: [["filter[0][key]", "warehouse.id"], ["filter[0][op]", "equals"], [
        "filter[0][value]",
        "3",
      ]] as [string, string][],
    };
    const args = {
      productId: odd,
      "filter[0][key]": "warehouse.id",
      "filter[0][op]": "equals",
      "filter[0][value]": "3",
    };
    assertEquals(await call("get_product_stock", args, expect, { data: [{ id: "s" }] }, counter), [
      { id: "s" },
    ]);
    await assertRejects(
      () => call("get_product_stock", {}, expect, {}, counter),
      Error,
      `"productId" is required`,
    );
    assertEquals(counter.calls, 1);
  });
});
