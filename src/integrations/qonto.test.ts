import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import {
  createLocalCredentialAuthPlan,
  resolveLocalCredentialAuth,
} from "./local-credential-auth.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

const qonto = connectors.find((connector) => connector.name === "qonto");
const page = { page: 2, per_page: 20 };
const item = { id: "record" };
const meta = { next_page: 3 };
const cases: {
  name: string;
  path: string;
  id?: string;
  query?: Record<string, string | number | boolean | string[]>;
  result: Record<string, unknown>;
}[] = [
  {
    name: "list_clients",
    path: "clients",
    query: {
      ...page,
      "filter[name]": "Tea & Co",
      "filter[email]": "sales+tea@example.com",
      "filter[updated_at_from]": "2026-01-01T00:00:00Z",
      sort_by: "name:asc",
    },
    result: { clients: [item], meta },
  },
  { name: "get_client", path: "clients", id: "clientId", result: { client: item } },
  {
    name: "list_client_invoices",
    path: "client_invoices",
    query: {
      ...page,
      "filter[status]": "unpaid,paid",
      "filter[due_date_from]": "2026-01-01",
      exclude_imported: false,
    },
    result: { client_invoices: [item], meta },
  },
  {
    name: "get_client_invoice",
    path: "client_invoices",
    id: "clientInvoiceId",
    result: { client_invoice: item },
  },
  {
    name: "list_quotes",
    path: "quotes",
    query: {
      ...page,
      "filter[status]": "approved,canceled",
      "filter[created_at_to]": "2026-02-01T00:00:00Z",
      sort_by: "created_at:desc",
    },
    result: { quotes: [item], meta },
  },
  { name: "get_quote", path: "quotes", id: "quoteId", result: { quote: item } },
  { name: "list_labels", path: "labels", query: page, result: { labels: [item], meta } },
  { name: "get_label", path: "labels", id: "labelId", result: { label: item } },
  {
    name: "list_statements",
    path: "statements",
    query: {
      ...page,
      "bank_account_ids[]": ["A", "B"],
      period_from: "01-2026",
      period_to: "02-2026",
      sort_by: "period:asc",
    },
    result: { statements: [item], meta },
  },
  {
    name: "list_statements",
    path: "statements",
    query: { "ibans[]": ["iban1", "iban2"] },
    result: { statements: [item], meta },
  },
  { name: "get_statement", path: "statements", id: "statementId", result: { statement: item } },
  {
    name: "list_memberships",
    path: "memberships",
    query: page,
    result: { memberships: [item], meta },
  },
  { name: "get_supplier", path: "suppliers", id: "supplierId", result: item },
  {
    name: "get_supplier_invoice",
    path: "supplier_invoices",
    id: "supplierInvoiceId",
    result: { supplier_invoice: item },
  },
];

describe("Qonto tools", () => {
  it("marks only the attachment upload as a write", () => {
    assert(qonto);
    for (const tool of qonto.tools) {
      const upload = tool.id === "qonto__upload_transaction_attachment";
      assertEquals(tool.kind, upload ? "write" : "read", tool.id);
      assertEquals(tool.requiresWrite, upload, tool.id);
    }
  });

  for (const { name, path, id, query, result } of cases) {
    const suffix = query?.["ibans[]"] ? " by IBAN" : "";
    it(`executes ${name}${suffix} as a read`, async () => {
      const toolId = `qonto__${name}`;
      assert(qonto);
      const tool = qonto.tools.find((candidate) => candidate.id === toolId);
      assert(tool?.endpoint, `Missing ${toolId}`);
      const endpoint = tool.endpoint;
      assertEquals(toolDefinition({ ...tool, id: toolId }, endpoint, []).annotations, {
        readOnlyHint: true,
        destructiveHint: false,
      });
      const auth = await resolveLocalCredentialAuth(
        createLocalCredentialAuthPlan(qonto),
        (key) => key === "QONTO_API_KEY" ? "fixture:example" : undefined,
      );
      let calls = 0;
      const invoke = (args: Record<string, unknown>) =>
        executeLocalIntegrationEndpoint({
          connectorName: "qonto",
          toolId,
          endpoint,
          args,
          authHeaders: auth.headers,
          allowedOrigin: "https://thirdparty.qonto.com",
          transport: ({ url, init }) => {
            calls++;
            assertEquals(init.method, "GET");
            assertEquals(init.body, undefined);
            assertEquals(new Headers(init.headers).get("Authorization"), "fixture:example");
            assertEquals(url.pathname, `/v2/${path}${id ? "/record" : ""}`);
            const expected = Object.entries(query ?? {}).flatMap(([key, value]) =>
              (Array.isArray(value) ? value : [value]).map((v) => [key, String(v)])
            );
            assertEquals([...url.searchParams].sort(), expected.sort());
            return Promise.resolve(Response.json(result));
          },
        });
      assertEquals(await invoke(id ? { [id]: item.id } : query ?? {}), id ? item : result);
      if (id) {
        await assertRejects(() => invoke({}), Error, `"${id}" is required`);
        await assertRejects(() => invoke({ [id]: 1 }), Error, `"${id}" must have type "string"`);
      }
      assertEquals(calls, 1);
    });
  }
});
