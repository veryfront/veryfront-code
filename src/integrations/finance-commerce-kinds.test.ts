import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";

const tagged = [
  "adyen",
  "bigcommerce",
  "billbee",
  "chargebee",
  "datev",
  "finapi",
  "gocardless",
  "klarna",
  "lexoffice",
  "mollie",
  "moss",
  "paddle",
  "paypal",
  "qonto",
  "ramp",
  "razorpay",
  "sendcloud",
  "sevdesk",
  "shopware",
  "square",
  "stripe",
  "trusted-shops",
  "unzer",
  "wix",
  "woocommerce",
  "xentral",
];

// Product writes set a price, so they sit next to payments without moving money.
const paymentAdjacent = [
  "bigcommerce__create_product",
  "bigcommerce__update_product",
  "shopware__create_product",
  "shopware__update_product",
  "wix__create_product",
  "woocommerce__create_product",
  "woocommerce__update_product",
];

function findTool(id: string) {
  return connectors.flatMap((connector) => connector.tools).find((tool) => tool.id === id);
}

describe("finance and commerce tool kinds", () => {
  it("gives every tool a kind that matches its write flag", () => {
    for (const name of tagged) {
      const connector = connectors.find((candidate) => candidate.name === name);
      assert(connector, `Missing connector ${name}`);
      for (const tool of connector.tools) {
        assert(tool.kind, `${tool.id} has no kind`);
        assertEquals(tool.kind === "read", tool.requiresWrite !== true, `${tool.id}: ${tool.kind}`);
      }
    }
  });

  it("marks price writes as payment-adjacent", () => {
    for (const id of paymentAdjacent) assertEquals(findTool(id)?.kind, "payment_adjacent", id);
  });

  it("keeps invoice and payment records as ordinary writes", () => {
    for (const id of ["sevdesk__create_invoice", "sevdesk__book_invoice_amount"]) {
      assertEquals(findTool(id)?.kind, "write", id);
    }
  });

  it("marks buyer notifications and shipment cancellation as destructive", () => {
    assertEquals(findTool("wix__create_fulfillment")?.kind, "destructive");
    assertEquals(findTool("sendcloud__cancel_shipment")?.kind, "destructive");
  });

  it("keeps contact and sales order creation as ordinary writes", () => {
    assertEquals(findTool("wix__create_contact")?.kind, "write");
    assertEquals(findTool("xentral__create_sales_order")?.kind, "write");
  });

  it("marks review invites and public review replies as destructive", () => {
    for (const id of ["trusted-shops__create_review_invites", "trusted-shops__reply_to_review"]) {
      assertEquals(findTool(id)?.kind, "destructive", id);
    }
  });
});
