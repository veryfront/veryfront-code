import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import {
  executeLocalIntegrationEndpoint,
  type LocalIntegrationEndpointTransport,
} from "./local-endpoint-executor.ts";

const zoho = connectors.find((connector) => connector.name === "zoho-crm")!;
const origin = "https://www.zohoapis.com";

function execute(
  id: string,
  args: Record<string, unknown>,
  transport: LocalIntegrationEndpointTransport,
) {
  const tool = zoho.tools.find((candidate) => candidate.id === "zoho-crm__" + id);
  assertExists(tool?.endpoint, id);
  return executeLocalIntegrationEndpoint({
    connectorName: zoho.name,
    toolId: tool.id!,
    endpoint: {
      ...tool.endpoint,
      url: tool.endpoint.url.replace("{{oauth.raw.api_domain}}", origin),
    },
    requiresWrite: tool.requiresWrite,
    args,
    authHeaders: {},
    allowedOrigin: origin,
    transport,
  });
}

const note = {
  Parent_Id: { module: { api_name: "Leads" }, id: "42" },
  Note_Title: "Call",
  Note_Content: "Follow up next week",
};

describe("Zoho CRM records and notes", () => {
  it("keeps the existing grants and classifies every tool", () => {
    assertEquals(zoho.auth.scopes, [
      "ZohoCRM.modules.READ",
      "ZohoSearch.securesearch.READ",
      "ZohoCRM.settings.fields.READ",
      "ZohoCRM.coql.READ",
    ]);
    assertEquals(zoho.auth.optionalScopes, ["ZohoCRM.modules.CREATE", "ZohoCRM.modules.UPDATE"]);
    assertEquals(
      Object.fromEntries(zoho.tools.map((tool) => [tool.id, [tool.kind, tool.requiresWrite]])),
      {
        "zoho-crm__list_records": ["read", false],
        "zoho-crm__get_record": ["read", false],
        "zoho-crm__search_records": ["read", false],
        "zoho-crm__get_fields": ["read", false],
        "zoho-crm__coql_query": ["read", false],
        "zoho-crm__create_records": ["write", true],
        "zoho-crm__upsert_records": ["write", true],
        "zoho-crm__update_record": ["write", true],
        "zoho-crm__list_related_records": ["read", false],
        "zoho-crm__list_record_notes": ["read", false],
        "zoho-crm__create_notes": ["write", true],
      },
    );
  });

  for (
    const [id, args, path] of [
      [
        "list_related_records",
        {
          module: "Accounts",
          recordId: "42",
          relatedList: "Contacts",
          fields: "Email",
          page_token: "t1",
        },
        "Accounts/42/Contacts?fields=Email&per_page=50&page_token=t1",
      ],
      [
        "list_record_notes",
        { module: "Leads", recordId: "42", page: 2 },
        "Leads/42/Notes?fields=Note_Title%2CNote_Content%2CCreated_Time%2COwner&page=2&per_page=50",
      ],
    ] as const
  ) {
    it("reads " + id + " with its next page token", async () => {
      const page = { data: [{ id: "7" }], info: { more_records: true, next_page_token: "t2" } };
      const result = await execute(id, args, ({ url, init }) => {
        assertEquals(String(url), origin + "/crm/v8/" + path);
        assertEquals(init.method, "GET");
        return Promise.resolve(Response.json(page));
      });
      assertEquals(result, page);
    });

    it("reads " + id + " for a record without entries", async () => {
      const result = await execute(
        id,
        args,
        () => Promise.resolve(new Response(null, { status: 204 })),
      );
      assertEquals(result, null);
    });
  }

  it("creates notes with their parent record", async () => {
    const created = [{ code: "SUCCESS", details: { id: "9" } }];
    const result = await execute("create_notes", { data: [note] }, ({ url, init }) => {
      assertEquals(String(url), origin + "/crm/v8/Notes");
      assertEquals(init.method, "POST");
      assertEquals(JSON.parse(String(init.body)), { data: [note] });
      return Promise.resolve(Response.json({ data: created }));
    });
    assertEquals(result, created);
  });

  it("rejects notes without a parent, with content missing or shared to portals", async () => {
    const { Parent_Id: _parent, ...orphan } = note;
    for (
      const data of [
        [],
        [orphan],
        [{ ...note, Note_Content: "" }],
        [{ ...note, $is_shared_to_client: true }],
        Array(101).fill(note),
      ]
    ) {
      await assertRejects(
        () =>
          execute("create_notes", { data }, () => {
            throw new Error("Unexpected request");
          }),
        Error,
        "does not match its input schema",
      );
    }
  });
});

describe("Zoho CRM record upsert", () => {
  const record = { Last_Name: "Smith", Email: "ada@example.com" };
  const data = [record];

  it("uses the regional upsert path and returns each record outcome", async () => {
    const outcomes = [
      { code: "SUCCESS", action: "update", details: { id: "42" } },
      { code: "MANDATORY_NOT_FOUND", status: "error" },
    ];
    const body = {
      data: [record, { Email: "lee@example.com" }],
      duplicate_check_fields: ["Email", "External_ID"],
    };
    const result = await execute(
      "upsert_records",
      { module: "Leads", ...body },
      ({ url, init }) => {
        assertEquals(String(url), origin + "/crm/v8/Leads/upsert");
        assertEquals(init.method, "POST");
        assertEquals(JSON.parse(String(init.body)), body);
        return Promise.resolve(Response.json({ data: outcomes }, { status: 207 }));
      },
    );
    assertEquals(result, outcomes);
  });

  it("leaves duplicate matching to Zoho when fields are omitted", async () => {
    await execute("upsert_records", { module: "Contacts", data }, ({ init }) => {
      assertEquals(JSON.parse(String(init.body)), { data });
      return Promise.resolve(Response.json({ data: [{ action: "insert" }] }));
    });
  });

  it("rejects malformed batches and matching fields before transport", async () => {
    for (
      const args of [
        { data: [] },
        { data: [{}] },
        { data: ["Smith"] },
        { data: Array(101).fill(record) },
        { data, duplicate_check_fields: [42] },
        { data, duplicate_check_fields: [""] },
      ]
    ) {
      await assertRejects(
        () =>
          execute("upsert_records", { module: "Accounts", ...args }, () => {
            throw new Error("Unexpected request");
          }),
        Error,
        "does not match its input schema",
      );
    }
  });

  it("keeps billing and arbitrary module paths out of upsert", async () => {
    for (const module of ["Invoices", "Sales_Orders", "Payments", "Deals/../Invoices"]) {
      await assertRejects(
        () =>
          execute("upsert_records", { module, data }, () => {
            throw new Error("Unexpected request");
          }),
        Error,
        "does not match its allowed pattern",
      );
    }
  });
});
