import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

// Synthetic fixtures following https://apidocs.chargebee.com/docs/api (API v2).
const details = [
  ["get_customer", "customers", "customerId", "customer"],
  ["get_item", "items", "itemId", "item"],
  ["get_item_family", "item_families", "itemFamilyId", "item_family"],
  ["get_item_price", "item_prices", "itemPriceId", "item_price"],
  ["get_coupon", "coupons", "couponId", "coupon"],
  ["get_credit_note", "credit_notes", "creditNoteId", "credit_note"],
  ["get_event", "events", "eventId", "event"],
] as const;
const lists = [
  ["list_items", "items", "item"],
  ["list_item_families", "item_families", "item_family"],
  ["list_coupons", "coupons", "coupon"],
  ["list_credit_notes", "credit_notes", "credit_note"],
  ["list_comments", "comments", "comment"],
  ["list_events", "events", "event"],
  ["list_payment_sources", "payment_sources", "payment_source"],
] as const;

async function read(id: string, args: Record<string, unknown>, path: string, payload: unknown) {
  const connector = connectors.find((candidate) => candidate.name === "chargebee");
  const tool = connector?.tools.find((candidate) => candidate.id === `chargebee__${id}`);
  assert(tool?.endpoint, `Missing Chargebee endpoint: ${id}`);
  assertEquals(tool.id, `chargebee__${id}`);
  assertEquals(tool.kind, "read");
  const site = tool.endpoint.params?.site;
  assert(site, `Missing Chargebee site parameter: ${id}`);
  assert(!/[\u2013\u2014]/u.test(site.description ?? ""));
  assertEquals(tool.requiresWrite, false);
  assertEquals(toolDefinition({ ...tool, id: `chargebee__${id}` }, tool.endpoint, []).annotations, {
    readOnlyHint: true,
    destructiveHint: false,
  });
  const result = await executeLocalIntegrationEndpoint({
    connectorName: "chargebee",
    toolId: `chargebee__${id}`,
    endpoint: tool.endpoint,
    args: { site: "synthetic-test", ...args },
    authHeaders: {},
    allowedOrigin: "https://synthetic-test.chargebee.com",
    transport: ({ url, init }) => {
      assertEquals(init.method, "GET");
      assertEquals(url.href, `https://synthetic-test.chargebee.com/api/v2/${path}`);
      assertEquals(init.body, undefined);
      return Promise.resolve(Response.json(payload));
    },
  });
  assertEquals(result, payload);
}

describe("Chargebee safe read gaps", () => {
  for (const [id, resource, parameter, key] of details) {
    it(`retrieves ${resource} and encodes the identifier`, async () => {
      await read(id, { [parameter]: "synthetic/id" }, `${resource}/synthetic%2Fid`, {
        [key]: { id: "synthetic/id", object: key },
      });
    });
    it(`requires the identifier for ${id}`, async () => {
      await assertRejects(() => read(id, {}, "", {}), Error, `"${parameter}" is required`);
    });
  }
  for (const [id, resource, key] of lists) {
    it(`paginates ${resource} with the opaque next_offset`, async () => {
      const cursor = '["next page+1"]';
      await read(id, { limit: 1 }, `${resource}?limit=1`, {
        list: [{ [key]: { id: "synthetic-id", object: key } }],
        next_offset: cursor,
      });
      await read(
        id,
        { limit: 1, offset: cursor },
        `${resource}?limit=1&offset=${new URLSearchParams({ offset: cursor }).toString().slice(7)}`,
        { list: [] },
      );
    });
  }
  it("keeps comment entity filters across pages", async () => {
    await read(
      "list_comments",
      {
        "entity_type": "customer",
        "entity_id": "synthetic-id",
        limit: 1,
        offset: "next",
      },
      "comments?entity_type=customer&entity_id=synthetic-id&limit=1&offset=next",
      { list: [] },
    );
  });
});
