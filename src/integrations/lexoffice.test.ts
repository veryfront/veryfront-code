import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

const lexoffice = connectors.find((connector) => connector.name === "lexoffice");
const record = { id: "record", version: 3 };
const page = { content: [record], number: 0, totalPages: 2, last: false };

async function request(
  name: string,
  args: Record<string, unknown>,
  path: string,
  response: unknown = record,
  write?: { method: "POST" | "PUT"; body: Record<string, unknown> },
) {
  const toolId = `lexoffice__${name}`;
  const tool = lexoffice?.tools.find((candidate) => candidate.id === toolId);
  assert(tool?.endpoint, `Missing ${toolId}`);
  const writeKind = name === "create_article" || name === "update_article"
    ? "payment_adjacent"
    : "write";
  assertEquals(tool.kind, write ? writeKind : "read");
  assertEquals(tool.requiresWrite, Boolean(write));
  assertEquals(
    toolDefinition({ ...tool, id: toolId }, tool.endpoint, []).annotations,
    write ? { readOnlyHint: false } : { readOnlyHint: true, destructiveHint: false },
  );
  const result = await executeLocalIntegrationEndpoint({
    connectorName: "lexoffice",
    toolId,
    endpoint: tool.endpoint,
    args,
    allowedOrigin: "https://api.lexware.io",
    authHeaders: { Authorization: "Bearer fixture" },
    transport: ({ url, init }) => {
      assertEquals(init.method, write?.method ?? "GET");
      assertEquals(url.href, `https://api.lexware.io/v1/${path}`);
      assertEquals(new Headers(init.headers).get("authorization"), "Bearer fixture");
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

describe("Lexware Office reads", () => {
  for (
    const [resource, key, path] of [
      ["contact", "contactId", "contacts"],
      ["article", "articleId", "articles"],
      ["quotation", "quotationId", "quotations"],
      ["voucher", "voucherId", "vouchers"],
      ["delivery_note", "deliveryNoteId", "delivery-notes"],
      ["order_confirmation", "orderConfirmationId", "order-confirmations"],
      ["credit_note", "creditNoteId", "credit-notes"],
      ["down_payment_invoice", "downPaymentInvoiceId", "down-payment-invoices"],
      ["dunning", "dunningId", "dunnings"],
      ["recurring_template", "recurringTemplateId", "recurring-templates"],
    ] as const
  ) {
    it(`requires and encodes the ${resource} ID`, async () => {
      const name = `get_${resource}`;
      await request(name, { [key]: "id/1" }, `${path}/id%2F1`);
      await assertRejects(() => request(name, {}, ""), Error, `"${key}" is required`);
      await assertRejects(
        () => request(name, { [key]: 1 }, ""),
        Error,
        `"${key}" must have type "string"`,
      );
    });
  }

  for (
    const [name, path] of [
      ["list_countries", "countries"],
      ["list_payment_conditions", "payment-conditions"],
      ["list_posting_categories", "posting-categories"],
      ["list_print_layouts", "print-layouts"],
      ["get_profile", "profile"],
    ] as const
  ) {
    it(`returns the full ${path} response`, async () => {
      await request(name, {}, path, name === "get_profile" ? record : [record]);
    });
  }

  it("filters articles and preserves paging metadata", async () => {
    await request("list_articles", {}, "articles", page);
    await request(
      "list_articles",
      {
        articleNumber: "A&B",
        gtin: "01234565",
        type: "PRODUCT",
        page: 0,
        size: 10,
      },
      "articles?articleNumber=A%26B&gtin=01234565&type=PRODUCT&page=0&size=10",
      page,
    );
  });

  it("sorts recurring templates by next execution", async () => {
    await request("list_recurring_templates", {}, "recurring-templates", page);
    await request(
      "list_recurring_templates",
      { page: 0, size: 1, sort: "nextExecutionDate,ASC" },
      "recurring-templates?page=0&size=1&sort=nextExecutionDate%2CASC",
      page,
    );
  });
});

const article = {
  title: "Desk",
  type: "PRODUCT",
  unitName: "piece",
  articleNumber: "A1",
  price: { leadingPrice: "NET", netPrice: 10, taxRate: 19 },
};
const sales = {
  voucherDate: "2026-06-01T00:00:00.000+02:00",
  address: { contactId: "customer" },
  lineItems: [{
    type: "custom",
    name: "Desk",
    quantity: 1,
    unitName: "piece",
    unitPrice: { currency: "EUR", netAmount: 10, taxRatePercentage: 19 },
  }],
  taxConditions: { taxType: "net" },
};
const totalPrice = { currency: "EUR" };
const shippingConditions = { shippingType: "none" };

describe("Lexware Office writes", () => {
  it("only exposes versioned updates for contacts and articles", () => {
    assert(lexoffice);
    // A voucher PUT permanently deletes attachments omitted from the file list.
    assertEquals(
      lexoffice.tools.filter((tool) => tool.endpoint?.method === "PUT").map((tool) => tool.id)
        .sort(),
      ["lexoffice__update_article", "lexoffice__update_contact"],
    );
    for (const tool of lexoffice.tools) {
      assert(tool.kind, tool.id);
      assertEquals(tool.requiresWrite, tool.kind !== "read", tool.id);
    }
  });

  for (
    const [resource, key, fields] of [
      ["article", "articleId", article],
      ["contact", "contactId", {
        roles: { customer: {} },
        company: { name: "Example" },
        xRechnung: { buyerReference: "buyer", vendorNumberAtCustomer: "vendor" },
        note: "Client",
      }],
    ] as const
  ) {
    it(`requires the current version and keeps the ${resource} ID out of the PUT body`, async () => {
      const name = `update_${resource}`;
      const body = { ...fields, version: 2 };
      const write = { method: "PUT" as const, body };
      await request(name, { [key]: "id/1", ...body }, `${resource}s/id%2F1`, record, write);
      await assertRejects(
        () => request(name, body, "", record, write),
        Error,
        `"${key}" is required`,
      );
      await assertRejects(
        () => request(name, { [key]: "id", ...fields }, "", record, write),
        Error,
        '"version" is required',
      );
    });
  }

  for (
    const [resource, path, body, required] of [
      ["article", "articles", article, "price"],
      ["quotation", "quotations", {
        ...sales,
        totalPrice,
        expirationDate: "2026-06-30T00:00:00.000+02:00",
      }, "expirationDate"],
      [
        "order_confirmation",
        "order-confirmations",
        { ...sales, totalPrice, shippingConditions },
        "shippingConditions",
      ],
      ["delivery_note", "delivery-notes", { ...sales, shippingConditions }, "shippingConditions"],
    ] as const
  ) {
    it(`creates ${resource} and requires ${required}`, async () => {
      const name = `create_${resource}`;
      const write = { method: "POST" as const, body };
      await request(name, body, path, record, write);
      const missing: Record<string, unknown> = { ...body };
      delete missing[required];
      await assertRejects(
        () => request(name, missing, "", record, write),
        Error,
        `"${required}" is required`,
      );
      if (resource !== "article") {
        await assertRejects(
          () => request(name, { ...body, finalize: true }, "", record, write),
          Error,
          '"finalize" is not declared',
        );
      }
    });
  }
});
