import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

const square = connectors.find((connector) => connector.name === "square");
const page = { cursor: "next+page", limit: 20 };
const item = { id: "result" };
const cases: {
  name: string;
  path: string;
  ids?: Record<string, string>;
  query?: Record<string, unknown>;
  body?: Record<string, unknown>;
  result: Record<string, unknown>;
  expected?: unknown;
}[] = [
  {
    name: "list_refunds",
    path: "refunds",
    result: { refunds: [item], cursor: "next" },
    query: { ...page, location_id: "L1", status: "COMPLETED", begin_time: "2026-01-01T00:00:00Z" },
  },
  {
    name: "get_refund",
    path: "refunds/R1",
    ids: { refundId: "R1" },
    result: { refund: item },
    expected: item,
  },
  {
    name: "get_order",
    path: "orders/O1",
    ids: { orderId: "O1" },
    result: { order: item },
    expected: item,
  },
  {
    name: "batch_retrieve_orders",
    path: "orders/batch-retrieve",
    result: { orders: [item] },
    body: { order_ids: ["O1", "O2"], location_id: "L1" },
  },
  {
    name: "get_customer",
    path: "customers/C1",
    ids: { customerId: "C1" },
    result: { customer: item },
    expected: item,
  },
  {
    name: "search_customers",
    path: "customers/search",
    result: { customers: [item], cursor: "next" },
    body: { ...page, query: { filter: { reference_id: { exact: "C1" } } }, count: true },
  },
  {
    name: "list_customer_groups",
    path: "customers/groups",
    result: { groups: [item], cursor: "next" },
    query: page,
  },
  {
    name: "list_customer_segments",
    path: "customers/segments",
    result: { segments: [item], cursor: "next" },
    query: page,
  },
  {
    name: "get_catalog_object",
    path: "catalog/object/I1",
    result: { object: item, related_objects: [{ id: "category" }] },
    ids: { objectId: "I1" },
    query: { include_related_objects: true },
  },
  {
    name: "search_catalog_objects",
    path: "catalog/search",
    result: { objects: [item], cursor: "next" },
    body: { ...page, object_types: ["ITEM"], query: { text_query: { keywords: ["tea"] } } },
  },
  {
    name: "list_merchants",
    path: "merchants",
    result: { merchant: [item], cursor: "next" },
    query: { cursor: 2 },
  },
];

describe("Square reads", () => {
  it("declares the read kind for every Square tool", () => {
    assert(square);
    for (const tool of square.tools) {
      assertEquals(tool.kind, "read", tool.id);
      assertEquals(tool.requiresWrite, false, tool.id);
    }
  });

  for (const { name, path, ids, query, body, result, expected } of cases) {
    it(`executes ${name} with the Square version header`, async () => {
      const toolId = `square__${name}`;
      const tool = square?.tools.find((candidate) => candidate.id === toolId);
      assert(tool?.endpoint, `Missing ${toolId}`);
      const endpoint = tool.endpoint;
      assertEquals(toolDefinition({ ...tool, id: toolId }, endpoint, []).annotations, {
        readOnlyHint: true,
        destructiveHint: false,
      });
      let calls = 0;
      const invoke = (args: Record<string, unknown>) =>
        executeLocalIntegrationEndpoint({
          connectorName: "square",
          toolId,
          endpoint,
          args,
          authHeaders: {},
          allowedOrigin: "https://connect.squareup.com",
          transport: ({ url, init }) => {
            calls++;
            assertEquals(init.method, body ? "POST" : "GET");
            assertEquals(new Headers(init.headers).get("Square-Version"), "2026-05-20");
            assertEquals(url.pathname, `/v2/${path}`);
            assertEquals(
              [...url.searchParams].sort(),
              Object.entries(query ?? {}).map(([k, v]) => [k, String(v)]).sort(),
            );
            assertEquals(init.body === undefined ? undefined : JSON.parse(String(init.body)), body);
            return Promise.resolve(Response.json(result));
          },
        });
      assertEquals(await invoke({ ...ids, ...query, ...body }), expected ?? result);
      for (const key of Object.keys(ids ?? {})) {
        await assertRejects(() => invoke({}), Error, `"${key}" is required`);
        await assertRejects(() => invoke({ [key]: 1 }), Error, `"${key}" must have type "string"`);
      }
      if (name === "batch_retrieve_orders") {
        await assertRejects(() => invoke({}), Error, '"order_ids" is required');
        for (const order_ids of [[], [1], Array(101).fill("O1")]) {
          await assertRejects(
            () => invoke({ order_ids }),
            Error,
            '"order_ids" does not match its input schema',
          );
        }
      }
      assertEquals(calls, 1);
    });
  }
});
