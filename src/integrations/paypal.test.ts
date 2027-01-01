import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";
import { maskOldToolOutputs } from "../chat/message-prep.ts";
import type { ProviderModelMessage } from "../chat/types.ts";

const paypal = connectors.find((connector) => connector.name === "paypal");
const item = { id: "record" };
const window = { start_time: "2026-12-01T00:00:00Z", end_time: "2026-12-31T00:00:00Z" };
const pages = { page: 2, page_size: 20, total_required: true };
const cases: {
  name: string;
  label?: string;
  headers?: Record<string, string>;
  path: string;
  id?: string;
  query?: Record<string, unknown>;
  result: Record<string, unknown>;
}[] = [
  {
    name: "list_disputes",
    label: "by update window",
    path: "v1/customer/disputes",
    query: {
      page_size: 50,
      next_page_token: "next+/=",
      dispute_state: "REQUIRED_ACTION,APPEALABLE",
      update_time_after: window.start_time,
      update_time_before: window.end_time,
    },
    result: { items: [{ dispute_id: "PP-D-1" }], links: [] },
  },
  {
    name: "list_disputes",
    label: "by transaction",
    path: "v1/customer/disputes",
    query: { disputed_transaction_id: "TX1" },
    result: { items: [{ dispute_id: "PP-D-1" }], links: [] },
  },
  {
    name: "list_disputes",
    label: "by creation time",
    path: "v1/customer/disputes",
    query: { start_time: window.start_time },
    result: { items: [{ dispute_id: "PP-D-1" }], links: [] },
  },
  { name: "get_dispute", path: "v1/customer/disputes", id: "disputeId", result: item },
  {
    name: "list_plans",
    path: "v1/billing/plans",
    query: { ...pages, product_id: "PROD-1" },
    headers: { prefer: "return=representation" },
    result: { plans: [item], total_items: 1, total_pages: 1 },
  },
  { name: "get_plan", path: "v1/billing/plans", id: "planId", result: item },
  {
    name: "get_subscription",
    path: "v1/billing/subscriptions",
    id: "subscriptionId",
    query: { fields: "last_failed_payment,plan" },
    result: item,
  },
  {
    name: "list_products",
    path: "v1/catalogs/products",
    query: pages,
    result: { products: [item], total_items: 1, total_pages: 1 },
  },
  { name: "get_product", path: "v1/catalogs/products", id: "productId", result: item },
  {
    name: "list_webhooks",
    path: "v1/notifications/webhooks",
    query: { anchor_type: "ACCOUNT" },
    result: { webhooks: [item] },
  },
  { name: "get_webhook", path: "v1/notifications/webhooks", id: "webhookId", result: item },
  {
    name: "list_webhook_events",
    path: "v1/notifications/webhooks-events",
    query: {
      ...window,
      page_size: 10,
      transaction_id: "TX1",
      event_type: "PAYMENT.CAPTURE.COMPLETED",
    },
    result: { events: [item], count: 1 },
  },
  {
    name: "get_webhook_event",
    path: "v1/notifications/webhooks-events",
    id: "eventId",
    result: item,
  },
  {
    name: "list_webhook_event_types",
    path: "v1/notifications/webhooks-event-types",
    result: { event_types: [{ name: "PAYMENT.CAPTURE.COMPLETED" }] },
  },
  {
    name: "list_invoice_templates",
    path: "v2/invoicing/templates",
    query: { fields: "none", page: 2, page_size: 50 },
    result: { templates: [item] },
  },
  {
    name: "get_invoice_template",
    path: "v2/invoicing/templates",
    id: "templateId",
    result: item,
  },
  { name: "get_capture", path: "v2/payments/captures", id: "captureId", result: item },
  { name: "get_refund", path: "v2/payments/refunds", id: "refundId", result: item },
  {
    name: "get_authorization",
    path: "v2/payments/authorizations",
    id: "authorizationId",
    result: item,
  },
];

describe("PayPal reads", () => {
  it("declares every tool as a read without new auth", () => {
    assert(paypal);
    assertEquals(paypal.auth.type, "oauth2");
    assertEquals(paypal.auth.grantType, "client_credentials");
    assertEquals(paypal.auth.scopes, undefined);
    assertEquals(paypal.tools.length, 23);
    for (const tool of paypal.tools) {
      assertEquals(tool.kind, "read", tool.id);
      assertEquals(tool.requiresWrite, false, tool.id);
      assertEquals(tool.endpoint?.method, "GET", tool.id);
      assert(tool.endpoint?.url.startsWith("https://api-m.paypal.com/"), tool.id);
    }
  });

  it("lists a subscription's transactions within a required window", async () => {
    const toolId = "paypal__list_subscription_transactions";
    const tool = paypal?.tools.find((candidate) => candidate.id === toolId);
    assert(tool?.endpoint, `Missing ${toolId}`);
    const endpoint = tool.endpoint;
    const invoke = (args: Record<string, unknown>) =>
      executeLocalIntegrationEndpoint({
        connectorName: "paypal",
        toolId,
        endpoint,
        args,
        authHeaders: {},
        allowedOrigin: "https://api-m.paypal.com",
        transport: ({ url, init }) => {
          assertEquals(init.method, "GET");
          assertEquals(url.pathname, "/v1/billing/subscriptions/I-1/transactions");
          assertEquals(Object.fromEntries(url.searchParams), window);
          return Promise.resolve(Response.json({ transactions: [item] }));
        },
      });
    assertEquals(await invoke({ subscriptionId: "I-1", ...window }), {
      transactions: [item],
    });
    await assertRejects(
      () => invoke({ subscriptionId: "I-1", start_time: window.start_time }),
      Error,
      `"end_time" is required`,
    );
  });

  for (const { name, label, path, id, query, headers, result } of cases) {
    it(`executes ${[name, label].filter(Boolean).join(" ")} with PayPal's path and filters`, async () => {
      const toolId = `paypal__${name}`;
      const tool = paypal?.tools.find((candidate) => candidate.id === toolId);
      assert(tool?.endpoint, `Missing ${toolId}`);
      const endpoint = tool.endpoint;
      assertEquals(toolDefinition({ ...tool, id: toolId }, endpoint, []).annotations, {
        readOnlyHint: true,
        destructiveHint: false,
      });
      let calls = 0;
      const invoke = (args: Record<string, unknown>) =>
        executeLocalIntegrationEndpoint({
          connectorName: "paypal",
          toolId,
          endpoint,
          args,
          authHeaders: {},
          allowedOrigin: "https://api-m.paypal.com",
          transport: ({ url, init }) => {
            calls++;
            assertEquals(init.method, "GET");
            assertEquals(init.body, undefined);
            assertEquals(url.pathname, `/${path}${id ? "/record" : ""}`);
            for (const [header, value] of Object.entries(headers ?? {})) {
              assertEquals(new Headers(init.headers).get(header), value);
            }
            assertEquals(
              [...url.searchParams].sort(),
              Object.entries(query ?? {}).map(([key, value]) => [key, String(value)]).sort(),
            );
            return Promise.resolve(Response.json(result));
          },
        });
      assertEquals(await invoke(id ? { ...query, [id]: item.id } : query ?? {}), result);
      if (id) {
        await assertRejects(() => invoke({}), Error, `"${id}" is required`);
        await assertRejects(() => invoke({ [id]: 1 }), Error, `"${id}" must have type "string"`);
      }
      assertEquals(calls, 1);
    });
  }

  it("keeps amounts and webhook event names when older results are compacted", () => {
    const money = (value: string) => ({ currency_code: "USD", value });
    const compacted = (toolName: string, value: Record<string, unknown>) => {
      const messages = [
        { role: "user", content: "check paypal" },
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: toolName, toolName, input: {} }],
        },
        {
          role: "tool",
          content: [{
            type: "tool-result",
            toolCallId: toolName,
            toolName,
            output: { type: "json", value: { ...value, debug: "detail ".repeat(400) } },
          }],
        },
        { role: "user", content: "summarize" },
      ] satisfies ProviderModelMessage[];
      const output = maskOldToolOutputs(messages)[2];
      assert(output?.role === "tool");
      const part = output.content[0]?.output;
      assert(part?.type === "text", "expected compacted text output");
      return JSON.parse(part.value);
    };

    const transactions = compacted("paypal__list_subscription_transactions", {
      transactions: [{
        id: "TX1",
        status: "COMPLETED",
        amount_with_breakdown: {
          gross_amount: money("10.00"),
          fee_amount: money("0.59"),
          net_amount: money("9.41"),
        },
        payer_email: "payer@example.com",
        time: "2026-12-01T00:00:00Z",
      }],
      total_items: 1,
      total_pages: 1,
    });
    assertEquals(transactions.transactions, [{
      id: "TX1",
      status: "COMPLETED",
      gross_amount: money("10.00"),
      fee_amount: money("0.59"),
      net_amount: money("9.41"),
      time: "2026-12-01T00:00:00Z",
    }]);
    assertEquals(transactions.total_items, 1);

    const webhooks = compacted("paypal__list_webhooks", {
      webhooks: [{
        id: "WH1",
        url: "https://example.com/hook",
        event_types: [{ name: "PAYMENT.CAPTURE.COMPLETED", description: "Captured" }],
        links: [{ href: "https://api-m.paypal.com/v1/notifications/webhooks/WH1", rel: "self" }],
      }],
    });
    assertEquals(webhooks.webhooks, [{
      id: "WH1",
      url: "https://example.com/hook",
      event_types: ["PAYMENT.CAPTURE.COMPLETED"],
    }]);

    const next = {
      href: "https://api-m.paypal.com/v1/customer/disputes?next_page_token=abc",
      rel: "next",
      method: "GET",
    };
    const disputes = compacted("paypal__list_disputes", {
      items: [{
        dispute_id: "PP-D-1",
        reason: "MERCHANDISE_OR_SERVICE_NOT_RECEIVED",
        status: "OPEN",
        dispute_amount: money("10.00"),
        disputed_transactions: [{ seller_transaction_id: "TX1" }],
      }],
      links: [next],
    });
    assertEquals(disputes.disputes, [{
      dispute_id: "PP-D-1",
      reason: "MERCHANDISE_OR_SERVICE_NOT_RECEIVED",
      status: "OPEN",
      dispute_amount: money("10.00"),
    }]);
    assertEquals(disputes.links, [next]);

    const events = compacted("paypal__list_webhook_events", {
      events: [{
        id: "WH-1",
        event_type: "PAYMENT.CAPTURE.COMPLETED",
        resource: { id: "CAP1", amount: money("10.00") },
      }],
      count: 1,
      links: [{
        ...next,
        href: "https://api-m.paypal.com/v1/notifications/webhooks-events?page=2",
      }],
    });
    assertEquals(events.events, [{ id: "WH-1", event_type: "PAYMENT.CAPTURE.COMPLETED" }]);
    assertEquals(events.count, 1);
    assertEquals(events.links[0].rel, "next");

    for (
      const [toolName, key] of [
        ["paypal__list_plans", "plans"],
        ["paypal__list_products", "products"],
        ["paypal__list_invoice_templates", "templates"],
      ] as const
    ) {
      const page = compacted(toolName, { [key]: [{ id: "ID1", name: "One" }], links: [next] });
      assertEquals(page[key][0].id, "ID1", toolName);
      assertEquals(page.links, [next], toolName);
    }
  });
});
