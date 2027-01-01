import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

const sendcloud = connectors.find((connector) => connector.name === "sendcloud");
const origin = "https://panel.sendcloud.sc";
const api = "/api/v3";
const odd = "a/b?c";
const encoded = encodeURIComponent(odd);

type ReadCase = {
  name: string;
  args: Record<string, unknown>;
  path: string;
  query?: [key: string, value: string][];
  response: unknown;
  result: unknown;
  link?: string;
  required?: string;
};

const record = { id: "1" };
const nextLink = (path: string) =>
  `<${origin}${api}${path}?cursor=next-page&page_size=50>; rel="next", <${origin}${api}${path}?cursor=prev-page>; rel="prev"`;

const reads: ReadCase[] = [
  {
    name: "list_orders",
    args: { status: "unshipped", order_created_at_min: "2026-12-01", sort: "-order_created_at" },
    path: `${api}/orders`,
    query: [["status", "unshipped"], ["order_created_at_min", "2026-12-01"], [
      "sort",
      "-order_created_at",
    ]],
    response: { data: [record] },
    link: nextLink("/orders"),
    result: { data: [record], cursor: "next-page" },
  },
  {
    name: "get_order",
    args: { orderId: odd },
    path: `${api}/orders/${encoded}`,
    response: { data: record },
    result: record,
    required: "orderId",
  },
  {
    name: "list_returns",
    args: { from_date: "2026-12-01 00:00:00", to_date: "2026-12-31 23:59:59", page_size: 40 },
    path: `${api}/returns`,
    query: [["from_date", "2026-12-01 00:00:00"], ["to_date", "2026-12-31 23:59:59"], [
      "page_size",
      "40",
    ]],
    response: { next: null, previous: null, data: [record] },
    result: { next: null, previous: null, data: [record] },
    required: "from_date",
  },
  {
    name: "get_return",
    args: { returnId: odd },
    path: `${api}/returns/${encoded}`,
    response: { status: "announced" },
    result: { status: "announced" },
    required: "returnId",
  },
  {
    name: "list_pickups",
    args: { cursor: "prev-page" },
    path: `${api}/pickups/`,
    query: [["cursor", "prev-page"]],
    response: { data: [record] },
    link: nextLink("/pickups/"),
    result: { data: [record], cursor: "next-page" },
  },
  {
    name: "get_pickup",
    args: { pickupId: odd },
    path: `${api}/pickups/${encoded}`,
    response: { data: record },
    result: record,
    required: "pickupId",
  },
  {
    name: "list_sender_addresses",
    args: { page_size: 50 },
    path: `${api}/addresses/sender-addresses/`,
    query: [["page_size", "50"]],
    response: { data: [record] },
    link: nextLink("/addresses/sender-addresses/"),
    result: { data: [record], cursor: "next-page" },
  },
  {
    name: "get_sender_address",
    args: { senderAddressId: odd },
    path: `${api}/addresses/sender-addresses/${encoded}`,
    response: { data: record },
    result: record,
    required: "senderAddressId",
  },
  {
    name: "list_brands",
    args: { cursor: "prev-page" },
    path: `${api}/brands`,
    query: [["cursor", "prev-page"]],
    response: { data: [record] },
    link: nextLink("/brands"),
    result: { data: [record], cursor: "next-page" },
  },
  {
    name: "list_brands",
    args: {},
    path: `${api}/brands`,
    response: { data: [record] },
    result: [record],
  },
  {
    name: "list_contracts",
    args: { carrier_code: "dhl", is_active: true },
    path: `${api}/contracts/`,
    query: [["carrier_code", "dhl"], ["is_active", "true"]],
    response: { data: [record] },
    link: nextLink("/contracts/"),
    result: { data: [record], cursor: "next-page" },
  },
  {
    name: "list_parcel_statuses",
    args: {},
    path: `${api}/parcels/statuses`,
    response: { data: [{ code: "announced" }] },
    result: [{ code: "announced" }],
  },
  {
    name: "list_service_points",
    args: {
      country_code: "NL",
      carrier_code: ["dhl", "postnl"],
      address: "Eindhoven",
      radius: 5000,
    },
    path: `${api}/service-points`,
    query: [["country_code", "NL"], ["carrier_code", "dhl"], ["carrier_code", "postnl"], [
      "address",
      "Eindhoven",
    ], [
      "radius",
      "5000",
    ]],
    response: { data: { results: [record] } },
    result: { results: [record] },
    required: "carrier_code",
  },
];

function readTool(name: string) {
  const toolId = `sendcloud__${name}`;
  const tool = sendcloud?.tools.find((candidate) => candidate.id === toolId);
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

describe("Sendcloud v3 reads", () => {
  for (const read of reads) {
    it(`reads ${read.name} from ${read.path}`, async () => {
      const { toolId, endpoint } = readTool(read.name);
      let calls = 0;
      const invoke = (input: Record<string, unknown>) =>
        executeLocalIntegrationEndpoint({
          connectorName: "sendcloud",
          toolId,
          endpoint,
          args: input,
          requiresWrite: false,
          authHeaders: { Authorization: "Basic cHViOnNlY3JldA==" },
          allowedOrigin: origin,
          transport: ({ url, init }) => {
            calls++;
            assertEquals(init.method, "GET");
            assertEquals(init.body, undefined);
            assertEquals(url.origin, origin);
            assertEquals(url.pathname, read.path);
            assertEquals([...url.searchParams].sort(), [...(read.query ?? [])].sort());
            return Promise.resolve(
              Response.json(read.response, read.link ? { headers: { Link: read.link } } : {}),
            );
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
