import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

// Synthetic responses following https://razorpay.com/docs/api/.
const razorpay = connectors.find((connector) => connector.name === "razorpay");
const record = { id: "synthetic" };
const collection = { entity: "collection", count: 1, items: [record] };

async function request(
  id: string,
  args: Record<string, unknown>,
  path: string,
  response: unknown = record,
  write?: { method: "POST" | "PUT"; body: Record<string, unknown> },
) {
  const toolId = `razorpay__${id}`;
  const tool = razorpay?.tools.find((candidate) => candidate.id === toolId);
  assert(tool?.endpoint, `Missing Razorpay endpoint for ${id}`);
  assertEquals(tool.kind, write ? "write" : "read");
  assertEquals(tool.requiresWrite, Boolean(write));
  assertEquals(
    toolDefinition({ ...tool, id: toolId }, tool.endpoint, []).annotations,
    write ? { readOnlyHint: false } : { readOnlyHint: true, destructiveHint: false },
  );
  const result = await executeLocalIntegrationEndpoint({
    connectorName: "razorpay",
    toolId,
    endpoint: tool.endpoint,
    args,
    authHeaders: {},
    allowedOrigin: "https://api.razorpay.com",
    transport: ({ url, init }) => {
      assertEquals(init.method, write?.method ?? "GET");
      assertEquals(url.href, `https://api.razorpay.com/v1/${path}`);
      if (write) {
        assertEquals(new Headers(init.headers).get("content-type"), "application/json");
        assertEquals(JSON.parse(String(init.body)), write.body);
      } else {
        assertEquals(init.body, undefined);
      }
      return Promise.resolve(Response.json(response));
    },
  });
  assertEquals(result, response);
}

describe("Razorpay customers", () => {
  it("pages customers and looks up a customer", async () => {
    await request("list_customers", { count: 2, skip: 4 }, "customers?count=2&skip=4", collection);
    await request("get_customer", { customerId: "cust/a" }, "customers/cust%2Fa");
  });

  it("creates a customer and updates only the supplied fields", async () => {
    const body = { name: "Test Customer", email: "customer@example.com", contact: "+12025550123" };
    await request("create_customer", body, "customers", record, { method: "POST", body });
    await request(
      "update_customer",
      { customerId: "cust/a", contact: body.contact },
      "customers/cust%2Fa",
      record,
      { method: "PUT", body: { contact: body.contact } },
    );
  });

  it("rejects a missing customer ID and a numeric contact that would clear the phone", async () => {
    const write = { method: "PUT" as const, body: {} };
    await assertRejects(
      () => request("update_customer", { name: "Test Customer" }, "", record, write),
      Error,
      '"customerId" is required',
    );
    await assertRejects(
      () => request("update_customer", { customerId: "cust_a", contact: 123 }, "", record, write),
      Error,
      '"contact" must have type "string"',
    );
  });
});

describe("Razorpay reconciliation", () => {
  for (
    const [id, key, path, payload] of [
      ["list_order_payments", "orderId", "orders/id%2F1/payments", collection],
      ["list_payment_refunds", "paymentId", "payments/id%2F1/refunds", collection],
      ["get_refund", "refundId", "refunds/id%2F1", record],
      ["get_settlement", "settlementId", "settlements/id%2F1", record],
    ] as const
  ) {
    it(`requires and encodes the identifier for ${id}`, async () => {
      await request(id, { [key]: "id/1" }, path, payload);
      await assertRejects(() => request(id, {}, ""), Error, `"${key}" is required`);
    });
  }

  it("pages past the latest ten refunds for a payment with or without a time range", async () => {
    await request(
      "list_payment_refunds",
      { paymentId: "pay/a", count: 5, skip: 10 },
      "payments/pay%2Fa/refunds?count=5&skip=10",
      collection,
    );
    await request(
      "list_payment_refunds",
      { paymentId: "pay/a", from: 1700000000, to: 1700001000, count: 5, skip: 10 },
      "payments/pay%2Fa/refunds?from=1700000000&to=1700001000&count=5&skip=10",
      collection,
    );
  });

  it("requires a year and month and supports a day and page offset", async () => {
    const id = "list_settlement_recon";
    await assertRejects(() => request(id, { month: "06" }, ""), Error, '"year" is required');
    await assertRejects(() => request(id, { year: 2026 }, ""), Error, '"month" is required');
    await request(
      id,
      { year: 2026, month: "06" },
      "settlements/recon/combined?year=2026&month=06&count=25&skip=0",
      collection,
    );
    await request(
      id,
      { year: 2026, month: "06", day: "03", count: 2, skip: 6 },
      "settlements/recon/combined?year=2026&month=06&day=03&count=2&skip=6",
      collection,
    );
  });
});

describe("Razorpay support and catalog reads", () => {
  for (
    const [resource, key] of [
      ["subscription", "subscriptionId"],
      ["plan", "planId"],
      ["item", "itemId"],
      ["invoice", "invoiceId"],
      ["payment_link", "paymentLinkId"],
      ["dispute", "disputeId"],
    ] as const
  ) {
    it(`requires and encodes the ${resource} ID`, async () => {
      const id = `get_${resource}`;
      await request(id, { [key]: "id/a" }, `${resource}s/id%2Fa`);
      await assertRejects(() => request(id, {}, ""), Error, `"${key}" is required`);
    });
  }

  for (const resource of ["subscriptions", "plans", "items", "disputes"]) {
    it(`preserves the ${resource} collection and pages within a time range`, async () => {
      const id = `list_${resource}`;
      await request(id, {}, `${resource}?count=25&skip=0`, collection);
      await request(
        id,
        { from: 1700000000, to: 1700001000, count: 1, skip: 2 },
        `${resource}?from=1700000000&to=1700001000&count=1&skip=2`,
        collection,
      );
    });
  }

  it("filters by plan and item activity", async () => {
    await request(
      "list_subscriptions",
      { plan_id: "plan_a" },
      "subscriptions?plan_id=plan_a&count=25&skip=0",
      collection,
    );
    await request("list_items", { active: 0 }, "items?active=0&count=25&skip=0", collection);
  });

  it("finds invoices by customer and subscription", async () => {
    await request(
      "list_invoices",
      { customer_id: "cust_a", subscription_id: "sub_a" },
      "invoices?customer_id=cust_a&subscription_id=sub_a",
      collection,
    );
  });

  it("pages invoices and payment links", async () => {
    await request(
      "list_invoices",
      { customer_id: "cust_a", count: 5, skip: 10 },
      "invoices?customer_id=cust_a&count=5&skip=10",
      collection,
    );
    await request(
      "list_payment_links",
      { reference_id: "ref+a", count: 5, skip: 10 },
      "payment_links?reference_id=ref%2Ba&count=5&skip=10",
      { payment_links: [record] },
    );
  });

  it("preserves the payment links envelope and encodes references", async () => {
    await request(
      "list_payment_links",
      { reference_id: "ref+a" },
      "payment_links?reference_id=ref%2Ba",
      { payment_links: [record] },
    );
  });
});
