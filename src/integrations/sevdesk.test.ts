import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

const sevdesk = connectors.find((connector) => connector.name === "sevdesk");
const origin = "https://my.sevdesk.de";
const api = "/api/v1";
const page: [string, string][] = [["limit", "100"]];

type ReadCase = {
  name: string;
  args: Record<string, unknown>;
  path: string;
  query?: [key: string, value: string][];
  required?: string;
};

const lookup = (name: string, param: string, path: string): ReadCase => ({
  name,
  args: { [param]: 42 },
  path: `${api}${path.replace("{id}", "42")}`,
  required: param,
});

const reads: ReadCase[] = [
  lookup("get_contact", "contactId", "/Contact/{id}"),
  lookup("get_order", "orderId", "/Order/{id}"),
  lookup("get_invoice_partial_payment", "invoiceId", "/Invoice/{id}/getIsPartiallyPaid"),
  lookup("get_credit_note", "creditNoteId", "/CreditNote/{id}"),
  lookup("get_voucher", "voucherId", "/Voucher/{id}"),
  lookup("get_part", "partId", "/Part/{id}"),
  lookup("get_part_stock", "partId", "/Part/{id}/getStock"),
  lookup("get_check_account", "checkAccountId", "/CheckAccount/{id}"),
  lookup(
    "get_check_account_transaction",
    "checkAccountTransactionId",
    "/CheckAccountTransaction/{id}",
  ),
  {
    name: "list_orders",
    args: {
      status: 200,
      startDate: 1767225600,
      "contact[id]": 7,
      "contact[objectName]": "Contact",
    },
    path: `${api}/Order`,
    query: [
      ["status", "200"],
      ["startDate", "1767225600"],
      ["contact[id]", "7"],
      ["contact[objectName]", "Contact"],
      ...page,
    ],
  },
  {
    name: "list_order_positions",
    args: { orderId: 42, offset: 100 },
    path: `${api}/Order/42/getPositions`,
    query: [["offset", "100"], ...page],
    required: "orderId",
  },
  {
    name: "list_invoice_positions",
    args: { invoiceId: 42 },
    path: `${api}/Invoice/42/getPositions`,
    query: page,
    required: "invoiceId",
  },
  {
    name: "list_credit_notes",
    args: { status: "1000", creditNoteNumber: "GU-1001" },
    path: `${api}/CreditNote`,
    query: [["status", "1000"], ["creditNoteNumber", "GU-1001"], ...page],
  },
  {
    name: "list_voucher_positions",
    args: { voucherId: 42 },
    path: `${api}/VoucherPos`,
    query: [["voucher[id]", "42"], ["voucher[objectName]", "Voucher"], ...page],
    required: "voucherId",
  },
  {
    name: "list_parts",
    args: { partNumber: "P-1" },
    path: `${api}/Part`,
    query: [["partNumber", "P-1"], ...page],
  },
  { name: "list_check_accounts", args: {}, path: `${api}/CheckAccount`, query: page },
  {
    name: "get_check_account_balance",
    args: { checkAccountId: 42, date: "2026-12-31" },
    path: `${api}/CheckAccount/42/getBalanceAtDate`,
    query: [["date", "2026-12-31"]],
    required: "date",
  },
  {
    name: "list_check_account_transactions",
    args: {
      "checkAccount[id]": 3,
      "checkAccount[objectName]": "CheckAccount",
      isBooked: false,
      onlyCredit: true,
    },
    path: `${api}/CheckAccountTransaction`,
    query: [
      ["checkAccount[id]", "3"],
      ["checkAccount[objectName]", "CheckAccount"],
      ["isBooked", "false"],
      ["onlyCredit", "true"],
      ...page,
    ],
  },
];

function readTool(name: string) {
  const toolId = `sevdesk__${name}`;
  const tool = sevdesk?.tools.find((candidate) => candidate.id === toolId);
  assert(tool?.endpoint, `Missing ${toolId}`);
  assertEquals(tool.kind, "read", toolId);
  assertEquals(tool.requiresWrite, false, toolId);
  assertEquals(tool.endpoint.method, "GET", toolId);
  assertEquals(toolDefinition({ ...tool, id: toolId }, tool.endpoint, []).annotations, {
    readOnlyHint: true,
    destructiveHint: false,
  });
  return { toolId, endpoint: tool.endpoint };
}

describe("sevdesk reads", () => {
  for (const { name, args, path, query = [], required } of reads) {
    it(`reads ${name} from ${path}`, async () => {
      const { toolId, endpoint } = readTool(name);
      let calls = 0;
      const invoke = (input: Record<string, unknown>) =>
        executeLocalIntegrationEndpoint({
          connectorName: "sevdesk",
          toolId,
          endpoint,
          args: input,
          requiresWrite: false,
          authHeaders: { Authorization: "sevdesk-token" },
          allowedOrigin: origin,
          transport: ({ url, init }) => {
            calls++;
            assertEquals(init.method, "GET");
            assertEquals(init.body, undefined);
            assertEquals(url.origin, origin);
            assertEquals(url.pathname, path);
            assertEquals([...url.searchParams].sort(), [...query].sort());
            assertEquals(new Headers(init.headers).get("Authorization"), "sevdesk-token");
            return Promise.resolve(Response.json({ objects: [{ id: "1" }] }));
          },
        });
      assertEquals(await invoke(args), [{ id: "1" }]);
      assertEquals(calls, 1);
      if (required) {
        const { [required]: _omitted, ...rest } = args;
        await assertRejects(() => invoke(rest), Error, `"${required}" is required`);
        assertEquals(calls, 1);
      }
    });
  }
});
