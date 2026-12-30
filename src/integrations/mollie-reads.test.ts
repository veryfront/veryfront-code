import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

// Synthetic fixtures following https://docs.mollie.com/reference.
const details = [
  ["get_customer", "customers/{customerId}", ["customerId"]],
  ["get_mandate", "customers/{customerId}/mandates/{mandateId}", ["customerId", "mandateId"]],
  [
    "get_subscription",
    "customers/{customerId}/subscriptions/{subscriptionId}",
    ["customerId", "subscriptionId"],
  ],
  ["get_payment_refund", "payments/{paymentId}/refunds/{refundId}", ["paymentId", "refundId"]],
] as const;
const lists = [
  ["list_mandates", "customers/{customerId}/mandates", "mandates", { customerId: "cst_synthetic" }],
  ["list_subscriptions", "subscriptions", "subscriptions", {}],
  [
    "list_customer_subscriptions",
    "customers/{customerId}/subscriptions",
    "subscriptions",
    { customerId: "cst_synthetic" },
  ],
  ["list_refunds", "refunds", "refunds", {}],
  ["list_chargebacks", "chargebacks", "chargebacks", {}],
] as const;

async function read(id: string, args: Record<string, unknown>, path: string, payload: unknown) {
  const connector = connectors.find((candidate) => candidate.name === "mollie");
  const tool = connector?.tools.find((candidate) => candidate.id === `mollie__${id}`);
  assert(tool?.endpoint, `Missing Mollie endpoint: ${id}`);
  assertEquals(tool.kind, "read");
  assertEquals(tool.requiresWrite, false);
  assertEquals(toolDefinition({ ...tool, id: `mollie__${id}` }, tool.endpoint, []).annotations, {
    readOnlyHint: true,
    destructiveHint: false,
  });
  // API-key credentials select test/live mode, so never expose testmode or profileId.
  assertEquals(tool.endpoint.params?.testmode, undefined);
  assertEquals(tool.endpoint.params?.profileId, undefined);
  const result = await executeLocalIntegrationEndpoint({
    connectorName: "mollie",
    toolId: `mollie__${id}`,
    endpoint: tool.endpoint,
    args,
    authHeaders: {},
    allowedOrigin: "https://api.mollie.com",
    transport: ({ url, init }) => {
      assertEquals(init.method, "GET");
      assertEquals(url.href, `https://api.mollie.com/v2/${path}`);
      assertEquals(init.body, undefined);
      return Promise.resolve(Response.json(payload));
    },
  });
  assertEquals(result, payload);
}

describe("Mollie safe read gaps", () => {
  for (const [id, path, parameters] of details) {
    it(`retrieves ${id} with encoded identifiers`, async () => {
      const args = Object.fromEntries(parameters.map((name) => [name, `${name}/synthetic`]));
      const encodedPath = path.replace(
        /\{(\w+)\}/g,
        (_, name: string) => encodeURIComponent(args[name]!),
      );
      await read(id, args, encodedPath, { id: "synthetic", resource: "synthetic" });
    });
    for (const parameter of parameters) {
      it(`requires ${parameter} for ${id}`, async () => {
        const args = Object.fromEntries(
          parameters.filter((name) => name !== parameter).map((name) => [name, "synthetic"]),
        );
        await assertRejects(() => read(id, args, "", {}), Error, `"${parameter}" is required`);
      });
    }
  }
  for (const [id, path, resource, args] of lists) {
    it(`preserves ${resource} HAL pagination for ${id}`, async () => {
      const base = path.replace("{customerId}", "cst_synthetic");
      const payload = {
        count: 1,
        _embedded: { [resource]: [{ id: "synthetic" }] },
        _links: { next: { href: `https://api.mollie.com/v2/${base}?from=next%2Bid&limit=1` } },
      };
      await read(id, { ...args, limit: 1 }, `${base}?limit=1`, payload);
      await read(id, { ...args, from: "next+id", limit: 1 }, `${base}?from=next%2Bid&limit=1`, {
        count: 0,
        _embedded: { [resource]: [] },
        _links: { next: null },
      });
      await read(id, args, `${base}?limit=50`, payload);
    });
  }
  for (const id of ["list_mandates", "list_customer_subscriptions"]) {
    it(`requires customerId for ${id}`, async () => {
      await assertRejects(() => read(id, {}, "", {}), Error, '"customerId" is required');
    });
  }
  it("preserves supported sort and embed filters", async () => {
    for (const resource of ["refunds", "chargebacks"]) {
      await read(
        `list_${resource}`,
        { limit: 1, sort: "asc", embed: "payment" },
        `${resource}?limit=1&sort=asc&embed=payment`,
        { _embedded: { [resource]: [] } },
      );
    }
    await read(
      "get_payment_refund",
      { paymentId: "tr_synthetic", refundId: "re_synthetic", embed: "payment" },
      "payments/tr_synthetic/refunds/re_synthetic?embed=payment",
      { id: "re_synthetic", _embedded: { payment: {} } },
    );
  });
});
