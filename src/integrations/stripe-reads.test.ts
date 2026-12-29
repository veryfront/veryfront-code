import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

// Synthetic fixtures following https://docs.stripe.com/api (v1).
const details = [
  ["get_product", "products", "productId"],
  ["get_price", "prices", "priceId"],
  ["get_refund", "refunds", "refundId"],
  ["get_dispute", "disputes", "disputeId"],
  ["get_event", "events", "eventId"],
  ["get_invoice", "invoices", "invoiceId"],
  ["get_subscription", "subscriptions", "subscriptionId"],
] as const;
const lists = [
  ["list_products", "products"],
  ["list_prices", "prices"],
  ["list_refunds", "refunds"],
  ["list_disputes", "disputes"],
  ["list_events", "events"],
] as const;

async function read(id: string, args: Record<string, unknown>, path: string, payload: unknown) {
  const connector = connectors.find((candidate) => candidate.name === "stripe");
  const tool = connector?.tools.find((candidate) => candidate.id === `stripe__${id}`);
  assert(tool?.endpoint, `Missing Stripe endpoint: ${id}`);
  assertEquals(tool.kind, "read");
  assertEquals(tool.requiresWrite, false);
  assertEquals(toolDefinition({ ...tool, id: `stripe__${id}` }, tool.endpoint, []).annotations, {
    readOnlyHint: true,
    destructiveHint: false,
  });
  const result = await executeLocalIntegrationEndpoint({
    connectorName: "stripe",
    toolId: `stripe__${id}`,
    endpoint: tool.endpoint,
    args,
    authHeaders: {},
    allowedOrigin: "https://api.stripe.com",
    transport: ({ url, init }) => {
      assertEquals(init.method, "GET");
      assertEquals(url.href, `https://api.stripe.com/v1/${path}`);
      assertEquals(init.body, undefined);
      return Promise.resolve(Response.json(payload));
    },
  });
  assertEquals(result, payload);
}

describe("Stripe safe read gaps", () => {
  for (const [id, resource, parameter] of details) {
    it(`retrieves ${resource} and encodes the identifier`, async () => {
      await read(id, { [parameter]: "synthetic/id" }, `${resource}/synthetic%2Fid`, {
        id: "synthetic/id",
        object: "synthetic",
      });
    });
    it(`requires the identifier for ${id}`, async () => {
      await assertRejects(() => read(id, {}, "", {}), Error, `"${parameter}" is required`);
    });
  }
  for (const [id, resource] of lists) {
    it(`paginates ${resource} by object ID`, async () => {
      await read(id, { limit: 1 }, `${resource}?limit=1`, {
        data: [{ id: "synthetic-id" }],
        has_more: true,
      });
      await read(
        id,
        { limit: 1, starting_after: "synthetic-id" },
        `${resource}?limit=1&starting_after=synthetic-id`,
        { data: [], has_more: false },
      );
      await read(
        id,
        { ending_before: "synthetic+id" },
        `${resource}?ending_before=synthetic%2Bid&limit=25`,
        { data: [], has_more: false },
      );
    });
  }
  it("searches customers with a query and opaque page token", async () => {
    const query = "name:'Synthetic Customer'";
    await read(
      "search_customers",
      { query, limit: 1 },
      `customers/search?query=${
        encodeURIComponent(query).replaceAll("%20", "+").replaceAll("'", "%27")
      }&limit=1`,
      { data: [{ id: "synthetic-id" }], has_more: true, next_page: "next+page" },
    );
    await read(
      "search_customers",
      { query, limit: 1, page: "next+page" },
      `customers/search?query=${
        new URLSearchParams({ query }).toString().slice(6)
      }&limit=1&page=next%2Bpage`,
      { data: [], has_more: false },
    );
  });
  it("requires the customer search query", async () => {
    await assertRejects(() => read("search_customers", {}, "", {}), Error, '"query" is required');
  });
  it("preserves list filters", async () => {
    await read(
      "list_prices",
      { product: "synthetic-product", active: false, currency: "eur", limit: 1 },
      "prices?active=false&currency=eur&product=synthetic-product&limit=1",
      { data: [] },
    );
    for (const id of ["list_disputes", "list_refunds"]) {
      await read(
        id,
        { charge: "synthetic-charge", payment_intent: "synthetic-intent", limit: 1 },
        `${id.slice(5)}?charge=synthetic-charge&payment_intent=synthetic-intent&limit=1`,
        { data: [] },
      );
    }
  });
});
