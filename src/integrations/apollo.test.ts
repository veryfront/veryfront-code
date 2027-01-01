import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { maskOldToolOutputs } from "#veryfront/chat/message-prep.ts";
import type { ProviderModelMessage } from "#veryfront/chat/types.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

// Contract: https://docs.apollo.io/reference (OpenAPI embedded in each endpoint page)
const ORIGIN = "https://api.apollo.io";
const ID = "66e09ea8e3cfcf01b2208ec7";
const connector = connectors.find((candidate) => candidate.name === "apollo")!;
const spec = (id: string) => connector.tools.find((tool) => tool.id === `apollo__${id}`)!;

type Case = readonly [
  id: string,
  method: string,
  path: string,
  args: Record<string, unknown>,
  query: [string, string][],
  body: unknown,
];

const cases: Case[] = [
  ["get_contact", "GET", `/api/v1/contacts/${ID}`, { contactId: ID }, [], null],
  [
    "search_accounts",
    "POST",
    "/api/v1/accounts/search",
    {
      q_organization_name: "acme",
      account_stage_ids: ["s1"],
      sort_by_field: "account_created_at",
      sort_ascending: true,
      page: 2,
      per_page: 50,
    },
    [],
    {
      q_organization_name: "acme",
      account_stage_ids: ["s1"],
      sort_by_field: "account_created_at",
      sort_ascending: true,
      page: 2,
      per_page: 50,
    },
  ],
  [
    "create_account",
    "POST",
    "/api/v1/accounts",
    { name: "Acme", domain: "acme.com", account_stage_id: "s1" },
    [],
    { name: "Acme", domain: "acme.com", account_stage_id: "s1" },
  ],
  [
    "create_account",
    "POST",
    "/api/v1/accounts",
    { domain: "acme.com" },
    [],
    { domain: "acme.com" },
  ],
  [
    "create_account",
    "POST",
    "/api/v1/accounts",
    { name: "Acme" },
    [],
    { name: "Acme" },
  ],
  [
    "update_account",
    "PATCH",
    `/api/v1/accounts/${ID}`,
    { accountId: ID, owner_id: "u1", typed_custom_fields: { f1: "x" } },
    [],
    { owner_id: "u1", typed_custom_fields: { f1: "x" } },
  ],
  ["list_account_stages", "GET", "/api/v1/account_stages", {}, [], null],
  [
    "list_deals",
    "GET",
    "/api/v1/opportunities/search",
    {
      q_opportunity_name: "renewal",
      account_ids: ["a1", "a2"],
      opportunity_stage_ids: ["s1"],
      opportunity_is_closed: false,
      sort_by_field: "amount",
      page: 1,
      per_page: 10,
    },
    [
      ["q_opportunity_name", "renewal"],
      ["account_ids[]", "a1"],
      ["account_ids[]", "a2"],
      ["opportunity_stage_ids[]", "s1"],
      ["opportunity_is_closed", "false"],
      ["sort_by_field", "amount"],
      ["page", "1"],
      ["per_page", "10"],
    ],
    null,
  ],
  ["get_deal", "GET", `/api/v1/opportunities/${ID}`, { opportunityId: ID }, [], null],
  [
    "create_deal",
    "POST",
    "/api/v1/opportunities",
    { name: "Q3", account_id: "a1", amount: "55000", closed_date: "2026-03-31" },
    [],
    { name: "Q3", account_id: "a1", amount: "55000", closed_date: "2026-03-31" },
  ],
  [
    "update_deal",
    "PATCH",
    `/api/v1/opportunities/${ID}`,
    { opportunityId: ID, opportunity_stage_id: "s2" },
    [],
    { opportunity_stage_id: "s2" },
  ],
  ["list_deal_stages", "GET", "/api/v1/opportunity_stages", {}, [], null],
  [
    "search_tasks",
    "POST",
    "/api/v1/tasks/search",
    { sort_by_field: "task_due_at", page: 3 },
    [["sort_by_field", "task_due_at"], ["page", "3"]],
    null,
  ],
  [
    "create_task",
    "POST",
    "/api/v1/tasks",
    {
      user_id: "u1",
      contact_id: "c1",
      type: "call",
      status: "scheduled",
      due_at: "2026-02-15T08:10:30Z",
      priority: "high",
      note: "Ask about renewal",
    },
    [],
    {
      user_id: "u1",
      contact_id: "c1",
      type: "call",
      status: "scheduled",
      due_at: "2026-02-15T08:10:30Z",
      priority: "high",
      note: "Ask about renewal",
    },
  ],
  [
    "search_sequences",
    "POST",
    "/api/v1/emailer_campaigns/search",
    { q_name: "Sales & Marketing", page: 2, per_page: 10 },
    [["q_name", "Sales & Marketing"], ["page", "2"], ["per_page", "10"]],
    null,
  ],
  ["list_users", "GET", "/api/v1/users/search", { per_page: 100 }, [["per_page", "100"]], null],
];

const record = { id: "fixture" };
const fixture = {
  contact: record,
  account: record,
  account_stages: [record],
  opportunity: record,
  opportunity_stages: [record],
  task: record,
};

function execute(id: string, args: Record<string, unknown>) {
  const tool = spec(id);
  return executeLocalIntegrationEndpoint({
    connectorName: "apollo",
    toolId: tool.id!,
    endpoint: tool.endpoint!,
    args,
    authHeaders: {},
    allowedOrigin: ORIGIN,
    transport: () => {
      throw new Error("An invalid request must not reach Apollo");
    },
  });
}

describe("apollo contact, account, deal, task, sequence and user operations", () => {
  for (const [id, method, path, args, query, body] of cases) {
    it(`executes ${id} with inputs ${Object.keys(args).join(", ")} using the provider request contract`, async () => {
      const tool = spec(id);
      assertExists(tool?.endpoint);
      await executeLocalIntegrationEndpoint({
        connectorName: "apollo",
        toolId: tool.id!,
        endpoint: tool.endpoint,
        args,
        authHeaders: {},
        allowedOrigin: ORIGIN,
        transport: (request) => {
          const url = new URL(request.url);
          assertEquals(url.origin, ORIGIN);
          assertEquals(url.pathname, path);
          assertEquals(request.init.method, method);
          assertEquals([...url.searchParams], query);
          assertEquals(request.init.body ? JSON.parse(request.init.body as string) : null, body);
          return Promise.resolve(Response.json(fixture));
        },
      });
    });
  }

  it("declares an explicit kind on every tool that matches its write flag", () => {
    for (const tool of connector.tools) {
      assertEquals(tool.kind, tool.requiresWrite ? "write" : "read", tool.id);
      const annotations = toolDefinition({ ...tool, id: tool.id! }, tool.endpoint!, []).annotations;
      assertEquals(annotations?.readOnlyHint, !tool.requiresWrite, tool.id);
    }
  });

  it("rejects a task type Apollo does not define before transport", async () => {
    await assertRejects(
      () =>
        execute("create_task", {
          user_id: "u1",
          contact_id: "c1",
          type: "sms",
          status: "scheduled",
          due_at: "2026-02-15T08:10:30Z",
        }),
      Error,
      '"type"',
    );
  });

  it("rejects an unknown deal sort field before transport", async () => {
    await assertRejects(
      () => execute("list_deals", { sort_by_field: "owner" }),
      Error,
      '"sort_by_field" does not match its allowed pattern',
    );
  });

  it("rejects a deal ID that would change the request path before transport", async () => {
    await assertRejects(
      () => execute("get_deal", { opportunityId: "../accounts" }),
      Error,
      '"opportunityId" does not match its allowed pattern',
    );
  });

  it("searches sequences read-only and retains their state and pagination in history", () => {
    const tool = spec("search_sequences");
    assertEquals(tool.kind, "read");
    assertEquals(tool.requiresWrite, false);
    const sequences = [{ id: ID, name: "Sales", active: true, archived: false }];
    const pagination = { page: 2, per_page: 1, total_entries: 3, total_pages: 3 };
    const summary = compactedResult("apollo__search_sequences", {
      emailer_campaigns: sequences,
      pagination,
    });
    assertEquals(summary.sequences, sequences);
    assertEquals(summary.pagination, pagination);
  });

  it("retains deal IDs, stages and pagination in a compacted list result", () => {
    const deals = [{
      id: ID,
      name: "Q3",
      amount: 55000,
      account_id: "a1",
      opportunity_stage_id: "s1",
      closed_date: "2026-03-31",
      is_closed: false,
      is_won: false,
      owner_id: "u1",
    }];
    const pagination = { page: 1, per_page: 25, total_entries: 1, total_pages: 1 };
    const summary = compactedResult("apollo__list_deals", { opportunities: deals, pagination });
    assertEquals(summary.deals, deals);
    assertEquals(summary.pagination, pagination);
    assertEquals(summary.breadcrumbs, undefined);
  });
});

function compactedResult(toolName: string, result: Record<string, unknown>) {
  const messages: ProviderModelMessage[] = [
    { role: "user", content: toolName },
    {
      role: "assistant",
      content: [{
        type: "tool-call",
        toolCallId: "call",
        toolName,
        input: {},
      }],
    },
    {
      role: "tool",
      content: [{
        type: "tool-result",
        toolCallId: "call",
        toolName,
        output: {
          type: "json",
          value: { ...result, breadcrumbs: "x ".repeat(2000) },
        },
      }],
    },
    { role: "user", content: "Continue" },
  ];
  const masked = maskOldToolOutputs(messages)[2];
  if (masked?.role !== "tool" || masked.content[0]?.output.type !== "text") {
    throw new Error("Expected a compact historical tool result");
  }
  return JSON.parse(masked.content[0].output.value);
}
