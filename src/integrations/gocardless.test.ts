import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

// Synthetic fixtures following https://docs.gocardless.com/docs/api-reference.
const connector = connectors.find((candidate) => candidate.name === "gocardless");

async function request(id: string, args: Record<string, unknown>, path: string, payload: unknown) {
  const toolId = `gocardless__${id}`;
  const tool = connector?.tools.find((candidate) => candidate.id === toolId);
  assert(tool?.endpoint, `Missing GoCardless endpoint for ${id}`);
  assertEquals(tool.kind, "read");
  assertEquals(tool.requiresWrite, false);
  assertEquals(toolDefinition({ ...tool, id: toolId }, tool.endpoint, []).annotations, {
    readOnlyHint: true,
    destructiveHint: false,
  });
  let calls = 0;
  const result = await executeLocalIntegrationEndpoint({
    connectorName: "gocardless",
    toolId,
    endpoint: tool.endpoint,
    args,
    authHeaders: {},
    allowedOrigin: "https://api.gocardless.com",
    transport: ({ url, init }) => {
      calls++;
      assertEquals(url.href, `https://api.gocardless.com/${path}`);
      assertEquals(init.method, "GET");
      assertEquals(init.body, undefined);
      assertEquals(new Headers(init.headers).get("GoCardless-Version"), "2015-07-06");
      return Promise.resolve(Response.json(payload));
    },
  });
  assertEquals(calls, 1);
  assertEquals(result, payload);
}

describe("GoCardless support reads", () => {
  for (
    const [id, key, resource] of [
      ["get_customer", "customerId", "customers"],
      ["get_customer_bank_account", "bankAccountId", "customer_bank_accounts"],
      ["get_mandate", "mandateId", "mandates"],
      ["get_subscription", "subscriptionId", "subscriptions"],
      ["get_refund", "refundId", "refunds"],
      ["get_payout", "payoutId", "payouts"],
      ["get_event", "eventId", "events"],
    ] as const
  ) {
    it(`requires and encodes the identifier for ${id}`, async () => {
      await request(id, { [key]: "test/id" }, `${resource}/test%2Fid`, {
        [resource]: { id: "synthetic" },
      });
      await assertRejects(() => request(id, {}, "", {}), Error, `"${key}" is required`);
      await assertRejects(
        () => request(id, { [key]: 123 }, "", {}),
        Error,
        `"${key}" must have type "string"`,
      );
    });
  }
});

describe("GoCardless reconciliation pages", () => {
  for (
    const [id, resource, filters] of [
      ["list_customer_bank_accounts", "customer_bank_accounts", { customer: "CU_test" }],
      ["list_subscriptions", "subscriptions", {
        customer: "CU_test",
        mandate: "MD_test",
        status: "active",
      }],
      ["list_refunds", "refunds", {
        payment: "PM_test",
        mandate: "MD_test",
        refund_type: "mandate",
      }],
      ["list_payouts", "payouts", {
        creditor: "CR_test",
        creditor_bank_account: "BA_test",
        currency: "GBP",
        status: "paid",
      }],
      ["list_payout_items", "payout_items", { payout: "PO_test" }],
    ] as const
  ) {
    it(`preserves cursor metadata and filters for ${id}`, async () => {
      const payload = {
        [resource]: [{ id: "synthetic" }],
        meta: { cursors: { before: "prev/id", after: "next/id" }, limit: 2 },
      };
      const query = new URLSearchParams({ limit: "2", after: "cursor/a", ...filters });
      await request(
        id,
        { limit: 2, after: "cursor/a", ...filters },
        `${resource}?${query}`,
        payload,
      );
      const previous = new URLSearchParams({ limit: "2", before: "cursor/b", ...filters });
      await request(
        id,
        { limit: 2, before: "cursor/b", ...filters },
        `${resource}?${previous}`,
        payload,
      );
    });
    it(`returns an empty page without losing metadata for ${id}`, async () => {
      const required = id === "list_payout_items" ? { payout: "PO_test" } : {};
      const query = id === "list_payout_items" ? "?payout=PO_test" : "";
      await request(id, required, `${resource}${query}`, {
        [resource]: [],
        meta: { cursors: { before: null, after: null }, limit: 50 },
      });
    });
  }
  it("requires a payout before reading its items", async () => {
    await assertRejects(
      () => request("list_payout_items", {}, "", {}),
      Error,
      '"payout" is required',
    );
  });
  it("retains the payment classification of existing money-moving tools", () => {
    for (const id of ["create_payment", "create_subscription", "retry_payment"]) {
      const tool = connector?.tools.find((candidate) => candidate.id === `gocardless__${id}`);
      assert(tool);
      assertEquals(tool.kind, "payment");
      assertEquals(tool.requiresWrite, true);
    }
  });
});
