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

describe("Persona inquiry sessions", () => {
  // Trimmed list and detail examples from Persona's API reference.
  // https://docs.withpersona.com/api-reference/inquiry-sessions/list-all-inquiry-sessions
  // https://docs.withpersona.com/api-reference/inquiry-sessions/retrieve-an-inquiry-session
  const session = {
    type: "inquiry-session",
    id: "iqse_ABC123",
    attributes: {
      status: "expired",
      "device-type": "desktop",
      "device-name": null,
      "browser-name": "Chrome",
      "is-proxy": false,
    },
    relationships: {
      inquiry: { data: { type: "inquiry", id: "inq_ABC123" } },
      device: { data: { type: "device", id: "dev_ABC123" } },
    },
  };
  const list = "persona__list_inquiry_sessions";
  const get = "persona__get_inquiry_session";

  it("lists sessions with and without an inquiry filter", async () => {
    const payload = { data: [session], links: { prev: null, next: null } };
    await read(list, {}, "inquiry-sessions", payload);
    await read(
      list,
      { inquiryId: "inq_ABC123" },
      "inquiry-sessions?filter%5Binquiry-id%5D=inq_ABC123",
      payload,
    );
  });

  it("keeps the inquiry filter when paging through sessions in either direction", async () => {
    const filter = { inquiryId: "inq_ABC123", pageSize: 1 };
    const path = "inquiry-sessions?filter%5Binquiry-id%5D=inq_ABC123&page%5Bsize%5D=1";
    const next = `${path}&page%5Bafter%5D=iqse_ABC123`;
    const prev = `${path}&page%5Bbefore%5D=iqse_XYZ789`;
    const first = { data: [session], links: { prev: null, next: `/api/v1/${next}` } };
    await read(list, filter, path, first);
    await read(list, { ...filter, pageAfter: session.id }, next, {
      data: [{ ...session, id: "iqse_XYZ789" }],
      links: { prev: `/api/v1/${prev}`, next: null },
    });
    await read(list, { ...filter, pageBefore: "iqse_XYZ789" }, prev, first);
  });

  it("retrieves a session with device data and inquiry relationships", async () => {
    await read(get, { inquirySessionId: session.id }, "inquiry-sessions/iqse_ABC123", {
      data: session,
    });
  });

  it("requires a session ID and rejects swapped inquiry and session IDs", async () => {
    await assertRejects(() => read(get, {}, "", {}), Error, '"inquirySessionId" is required');
    await assertRejects(
      () => read(get, { inquirySessionId: "inq_ABC123" }, "", {}),
      Error,
      '"inquirySessionId" does not match',
    );
    await assertRejects(
      () => read(list, { inquiryId: session.id }, "", {}),
      Error,
      '"inquiryId" does not match',
    );
  });
});

// Trimmed Persona examples with synthetic IDs and additional pagination links.
// https://docs.withpersona.com/api-reference/workflows/list-all-workflow-runs
// https://docs.withpersona.com/api-reference/workflows/retrieve-a-workflow-run
// https://docs.withpersona.com/api-reference/workflows/list-all-workflow-versions
describe("Persona workflows", () => {
  const workflow = { data: { type: "workflow", id: "wfl_ABC123" } };
  const run = {
    type: "workflow-run",
    id: "wfr_XYZ789",
    attributes: {
      "completed-at": null,
      "created-at": "2022-08-08T18:55:44.910Z",
      status: "in_progress",
    },
    relationships: {
      creator: { data: null },
      workflow,
      "workflow-version": { data: { type: "workflow-version", id: "wfv_ABC123" } },
    },
  };

  it("lists runs without a filter and preserves the next page link", async () => {
    await read("persona__list_workflow_runs", {}, "workflow-runs", {
      data: [run],
      links: { prev: null, next: "/api/v1/workflow-runs?page%5Bafter%5D=wfr_XYZ789" },
    });
  });

  it("passes the run status and cursor as Persona query parameters", async () => {
    await read(
      "persona__list_workflow_runs",
      { status: "in_progress", pageSize: 1, pageAfter: run.id },
      "workflow-runs?filter%5Bstatus%5D=in_progress&page%5Bsize%5D=1&page%5Bafter%5D=wfr_XYZ789",
      { data: [], links: { prev: null, next: null } },
    );
  });

  it("retrieves a run with its status and workflow relationships", async () => {
    await read("persona__get_workflow_run", { workflowRunId: run.id }, "workflow-runs/wfr_XYZ789", {
      data: run,
    });
  });

  it("keeps the required workflow filter when paging through versions", async () => {
    const id = "persona__list_workflow_versions";
    const filter = { workflowId: workflow.data.id };
    const path = "workflow-versions?filter%5Bworkflow-id%5D=wfl_ABC123";
    const version = {
      type: "workflow-version",
      id: "wfv_DRAFT123",
      attributes: {
        "workflow-name": "KYC Review Workflow",
        status: "draft",
        live: false,
        "published-at": null,
        outputs: [{ name: "risk_score" }],
      },
      relationships: { workflow },
    };
    await read(id, filter, path, {
      data: [version],
      links: { prev: `/api/v1/${path}&page%5Bbefore%5D=wfv_DRAFT123`, next: null },
    });
    await read(id, { ...filter, pageBefore: version.id }, `${path}&page%5Bbefore%5D=wfv_DRAFT123`, {
      data: [],
      links: { prev: null, next: null },
    });
  });

  it("rejects missing IDs and distinguishes run IDs from workflow IDs", async () => {
    for (
      const [id, param, invalid] of [
        ["persona__get_workflow_run", "workflowRunId", workflow.data.id],
        ["persona__list_workflow_versions", "workflowId", run.id],
      ] as const
    ) {
      await assertRejects(() => read(id, {}, "", {}), Error, `"${param}" is required`);
      await assertRejects(
        () => read(id, { [param]: invalid }, "", {}),
        Error,
        `"${param}" does not match`,
      );
    }
  });
});

describe("Persona lists", () => {
  // Persona's response examples with synthetic IDs and names.
  // https://docs.withpersona.com/api-reference/lists/list-all-lists
  // https://docs.withpersona.com/api-reference/lists/retrieve-a-list
  const list = {
    type: "list/phone-number",
    id: "lst_ABC123",
    attributes: {
      name: "Blocked numbers",
      status: "active",
      "archived-at": null,
      "created-at": "2023-08-30T21:31:06.000Z",
      "updated-at": "2023-08-30T21:31:06.000Z",
    },
    relationships: { "list-items": { data: [] } },
  };

  it("lists without filters and preserves the links for paging", async () => {
    const next = "/api/v1/lists?page%5Bafter%5D=lst_XYZ789";
    await read("persona__list_lists", {}, "lists", {
      data: [list],
      links: { prev: null, next },
    });
    await read(
      "persona__list_lists",
      { pageSize: 1, pageAfter: "lst_XYZ789" },
      "lists?page%5Bsize%5D=1&page%5Bafter%5D=lst_XYZ789",
      { data: [], links: { prev: "/api/v1/lists?page%5Bbefore%5D=lst_XYZ789", next: null } },
    );
  });

  it("filters by status when paging backwards", async () => {
    await read(
      "persona__list_lists",
      { status: "active", pageBefore: "lst_XYZ789" },
      "lists?filter%5Bstatus%5D=active&page%5Bbefore%5D=lst_XYZ789",
      { data: [list], links: { prev: null, next: null } },
    );
  });

  it("finds archived lists and retrieves their details by ID", async () => {
    const archived = {
      ...list,
      attributes: {
        ...list.attributes,
        status: "archived",
        "archived-at": "2023-09-01T00:00:00.000Z",
        "updated-at": "2023-09-01T00:00:00.000Z",
      },
    };
    await read(
      "persona__list_lists",
      { status: "archived" },
      "lists?filter%5Bstatus%5D=archived",
      { data: [archived], links: { prev: null, next: null } },
    );
    await read("persona__get_list", { listId: archived.id }, "lists/lst_ABC123", {
      data: archived,
    });
  });

  it("rejects missing or malformed list IDs and unknown statuses before sending a request", async () => {
    await assertRejects(() => read("persona__get_list", {}, "", {}), Error, '"listId" is required');
    for (const listId of ["inq_ABC123", "lst_ABC123/items", "lst_ABC123?include=list-items"]) {
      await assertRejects(
        () => read("persona__get_list", { listId }, "", {}),
        Error,
        '"listId" does not match',
      );
    }
    await assertRejects(
      () => read("persona__list_lists", { status: "deleted" }, "", {}),
      Error,
      '"status" does not match',
    );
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
