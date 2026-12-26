import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

// Trimmed Persona list, detail and version responses. The extra pages exercise cursor reuse.
// https://docs.withpersona.com/api-reference/inquiry-templates/list-all-inquiry-templates
// https://docs.withpersona.com/api-reference/inquiry-templates/retrieve-an-inquiry-template
// https://docs.withpersona.com/api-reference/inquiry-templates/list-all-inquiry-template-versions
const template = {
  type: "inquiry-template",
  id: "itmpl_ABC123",
  attributes: { name: "Basic KYC verification flow", status: "active" },
  relationships: {
    "latest-published-version": { data: { type: "inquiry-template-version", id: "itmplv_XYZ789" } },
  },
};

async function read(
  id: string,
  args: Record<string, unknown>,
  expectedPath: string,
  payload: unknown,
) {
  const persona = connectors.find((connector) => connector.name === "persona");
  const tool = persona?.tools.find((candidate) => candidate.id === id);
  assert(tool?.endpoint, `Missing Persona endpoint for ${id}`);
  assertEquals(tool.kind, "read");
  assertEquals(tool.requiresWrite, false);
  assertEquals(toolDefinition({ ...tool, id }, tool.endpoint, []).annotations, {
    readOnlyHint: true,
    destructiveHint: false,
  });
  const result = await executeLocalIntegrationEndpoint({
    connectorName: "persona",
    toolId: id,
    endpoint: tool.endpoint,
    args,
    authHeaders: {},
    allowedOrigin: "https://api.withpersona.com",
    transport: ({ url, init }) => {
      assertEquals(init.method, "GET");
      assertEquals(url.href, `https://api.withpersona.com/api/v1/${expectedPath}`);
      return Promise.resolve(Response.json(payload));
    },
  });
  assertEquals(result, payload);
}

describe("Persona inquiry templates", () => {
  it("lists templates and accepts the cursor from links.next", async () => {
    const next = "/api/v1/inquiry-templates?page%5Bafter%5D=itmpl_ABC123";
    await read("persona__list_inquiry_templates", {}, "inquiry-templates", {
      data: [template],
      links: { prev: null, next },
    });
    await read(
      "persona__list_inquiry_templates",
      {
        pageAfter: "itmpl_ABC123",
        pageSize: 1,
      },
      "inquiry-templates?page%5Bsize%5D=1&page%5Bafter%5D=itmpl_ABC123",
      {
        data: [],
        links: { prev: null, next: null },
      },
    );
  });

  it("requests the preceding page using the template cursor", async () => {
    await read(
      "persona__list_inquiry_templates",
      { pageBefore: "itmpl_ABC123" },
      "inquiry-templates?page%5Bbefore%5D=itmpl_ABC123",
      { data: [], links: { prev: null, next: null } },
    );
  });

  it("retrieves a template with its fields and latest published version", async () => {
    await read(
      "persona__get_inquiry_template",
      { inquiryTemplateId: "itmpl_ABC123" },
      "inquiry-templates/itmpl_ABC123",
      {
        data: {
          ...template,
          attributes: {
            ...template.attributes,
            "field-schemas": [{ type: "string", key: "name_first", label: "First Name" }],
          },
        },
      },
    );
  });

  it("keeps the template filter on subsequent version pages", async () => {
    const id = "persona__list_inquiry_template_versions";
    const filter = { inquiryTemplateId: "itmpl_ABC123" };
    const path = "inquiry-template-versions?filter%5Binquiry-template-id%5D=itmpl_ABC123";
    const version = {
      type: "inquiry-template-version",
      id: "itmplv_DRAFT123",
      attributes: { status: "draft", live: false, "published-at": null },
      relationships: {
        "inquiry-template": { data: { type: "inquiry-template", id: "itmpl_ABC123" } },
      },
    };
    await read(id, filter, path, {
      data: [version],
      included: [template],
      links: { prev: null, next: `/api/v1/${path}&page%5Bafter%5D=itmplv_DRAFT123` },
    });
    await read(
      id,
      { ...filter, pageAfter: "itmplv_DRAFT123" },
      `${path}&page%5Bafter%5D=itmplv_DRAFT123`,
      {
        data: [],
        links: { prev: null, next: null },
      },
    );
  });

  it("requires a template ID for the detail and version requests", async () => {
    for (const id of ["persona__get_inquiry_template", "persona__list_inquiry_template_versions"]) {
      await assertRejects(() => read(id, {}, "", {}), Error, '"inquiryTemplateId" is required');
      await assertRejects(
        () => read(id, { inquiryTemplateId: "itmplv_DRAFT123" }, "", {}),
        Error,
        '"inquiryTemplateId" does not match',
      );
    }
  });
});

// Trimmed Persona examples. Use the same transaction type ID throughout the review.
// https://docs.withpersona.com/api-reference/transactions/list-all-transactions
// https://docs.withpersona.com/api-reference/transactions/retrieve-a-transaction
// https://docs.withpersona.com/api-reference/transaction-types/retrieve-a-transaction-type
const transactionType = { type: "transaction-type", id: "txntp_ABC123" };
const transaction = {
  type: "transaction",
  id: "txn_ABC123",
  attributes: {
    status: "declined",
    "reference-id": null,
    fields: { country: { type: "string", value: "US" } },
  },
  relationships: {
    "transaction-label": { data: null },
    "transaction-type": { data: transactionType },
    "related-objects": { data: [{ type: "account", id: "act_ABC123" }] },
  },
};

describe("Persona transactions", () => {
  it("lists transactions and accepts the cursor from links.next", async () => {
    const next = "/api/v1/transactions?page%5Bafter%5D=txn_ABC123";
    await read("persona__list_transactions", {}, "transactions", {
      data: [transaction],
      links: { prev: null, next },
    });
    await read(
      "persona__list_transactions",
      {
        pageSize: 1,
        pageAfter: new URL(next, "https://api.withpersona.com").searchParams.get("page[after]"),
      },
      "transactions?page%5Bsize%5D=1&page%5Bafter%5D=txn_ABC123",
      { data: [], links: { prev: null, next: null } },
    );
  });

  it("filters by reference and transaction type on a previous page", async () => {
    await read(
      "persona__list_transactions",
      { referenceId: "order+1", transactionTypeId: transactionType.id, pageBefore: transaction.id },
      "transactions?filter%5Breference-id%5D=order%2B1&filter%5Btransaction-type-id%5D=txntp_ABC123&page%5Bbefore%5D=txn_ABC123",
      { data: [], links: { prev: null, next: null } },
    );
  });

  it("retrieves a transaction with its risk status and related objects", async () => {
    await read(
      "persona__get_transaction",
      { transactionId: transaction.id },
      "transactions/txn_ABC123",
      {
        data: transaction,
        included: [{ type: "account", id: "act_ABC123" }],
      },
    );
  });

  it("retrieves the field schemas for the linked transaction type", async () => {
    await read(
      "persona__get_transaction_type",
      { transactionTypeId: transaction.relationships["transaction-type"].data.id },
      "transaction-types/txntp_ABC123",
      {
        data: {
          ...transactionType,
          attributes: {
            name: "Transaction Type A",
            "field-schemas": [{ type: "string", key: "name_first", label: "Name First" }],
          },
        },
      },
    );
  });

  it("requires the correct resource ID for each lookup", async () => {
    for (
      const [id, key, wrongId] of [
        ["persona__get_transaction", "transactionId", transactionType.id],
        ["persona__get_transaction_type", "transactionTypeId", transaction.id],
      ] as const
    ) {
      await assertRejects(() => read(id, {}, "", {}), Error, `"${key}" is required`);
      await assertRejects(
        () => read(id, { [key]: wrongId }, "", {}),
        Error,
        `"${key}" does not match`,
      );
    }
  });
});
