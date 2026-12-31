import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

// Contract: https://developers.brevo.com/openapi.json (email-api, contact-management,
// marketing-campaigns and accounts-and-settings specs)
const SENDER = { email: "news@example.com", name: "News" };
const UUID = "4b5f0a6e-1c1e-4f43-a0d5-3d1b0c2f7a11";

type Case = readonly [
  id: string,
  method: string,
  path: string,
  args: Record<string, unknown>,
  query: Record<string, string> | null,
  body: unknown,
];

const cases: readonly Case[] = [
  [
    "update_contact",
    "PUT",
    "/v3/contacts/ada%40example.com",
    {
      identifier: "ada@example.com",
      identifierType: "email_id",
      attributes: { FIRSTNAME: "Ada" },
      ext_id: "crm-7",
      listIds: [2],
      unlinkListIds: [3],
    },
    { identifierType: "email_id" },
    { attributes: { FIRSTNAME: "Ada" }, ext_id: "crm-7", listIds: [2], unlinkListIds: [3] },
  ],
  [
    "add_contacts_to_list",
    "POST",
    "/v3/contacts/lists/7/contacts/add",
    { listId: 7, emails: ["ada@example.com"] },
    null,
    { emails: ["ada@example.com"] },
  ],
  [
    "remove_contacts_from_list",
    "POST",
    "/v3/contacts/lists/7/contacts/remove",
    { listId: 7, ids: [41, 42] },
    null,
    { ids: [41, 42] },
  ],
  ["list_contact_attributes", "GET", "/v3/contacts/attributes", {}, null, null],
  [
    "get_email_campaign",
    "GET",
    "/v3/emailCampaigns/12",
    { campaignId: 12, statistics: "globalStats", excludeHtmlContent: true },
    { statistics: "globalStats", excludeHtmlContent: "true" },
    null,
  ],
  [
    "create_email_campaign",
    "POST",
    "/v3/emailCampaigns",
    {
      name: "January",
      sender: SENDER,
      subject: "News",
      htmlContent: "<p>Hello there</p>",
      recipients: { listIds: [2], exclusionListIds: [3] },
      params: { FNAME: "Joe" },
    },
    null,
    {
      name: "January",
      sender: SENDER,
      subject: "News",
      htmlContent: "<p>Hello there</p>",
      recipients: { listIds: [2], exclusionListIds: [3] },
      params: { FNAME: "Joe" },
    },
  ],
  [
    "update_email_campaign",
    "PUT",
    "/v3/emailCampaigns/12",
    { campaignId: 12, subject: "Updated", recipients: { segmentIds: [5] } },
    null,
    { subject: "Updated", recipients: { segmentIds: [5] } },
  ],
  [
    "list_transactional_emails",
    "GET",
    "/v3/smtp/emails",
    { email: "ada@example.com", startDate: "2026-12-01", endDate: "2026-12-20" },
    {
      email: "ada@example.com",
      startDate: "2026-12-01",
      endDate: "2026-12-20",
      limit: "50",
      offset: "0",
    },
    null,
  ],
  ["get_transactional_email", "GET", `/v3/smtp/emails/${UUID}`, { uuid: UUID }, null, null],
  [
    "get_email_statistics",
    "GET",
    "/v3/smtp/statistics/aggregatedReport",
    { days: 7, tag: "welcome" },
    { days: "7", tag: "welcome" },
    null,
  ],
  [
    "list_email_events",
    "GET",
    "/v3/smtp/statistics/events",
    { event: "hardBounces", templateId: 4, tags: '["welcome"]', limit: 20 },
    { event: "hardBounces", templateId: "4", tags: '["welcome"]', limit: "20", offset: "0" },
    null,
  ],
  [
    "list_email_templates",
    "GET",
    "/v3/smtp/templates",
    { templateStatus: true },
    { templateStatus: "true", limit: "50", offset: "0" },
    null,
  ],
  ["get_email_template", "GET", "/v3/smtp/templates/4", { templateId: "4" }, null, null],
  [
    "create_email_template",
    "POST",
    "/v3/smtp/templates",
    {
      templateName: "Welcome",
      subject: "Welcome",
      sender: { id: 1 },
      htmlContent: "<p>Welcome aboard</p>",
    },
    null,
    {
      templateName: "Welcome",
      subject: "Welcome",
      sender: { id: 1 },
      htmlContent: "<p>Welcome aboard</p>",
      isActive: false,
    },
  ],
  [
    "list_senders",
    "GET",
    "/v3/senders",
    { domain: "example.com" },
    { domain: "example.com" },
    null,
  ],
];

const connector = connectors.find((c) => c.name === "brevo")!;
const spec = (id: string) => connector.tools.find((t) => t.id === `brevo__${id}`)!;
const parameters = (id: string) =>
  toolDefinition({ ...spec(id), id: spec(id).id! }, spec(id).endpoint!, []).parameters as {
    properties: Record<string, Record<string, unknown>>;
  };

describe("brevo high-priority operations", () => {
  for (const [id, method, path, args, query, body] of cases) {
    it(`executes ${id} with the provider request contract`, async () => {
      const tool = spec(id);
      assertExists(tool?.endpoint);
      const fixture = { id: "fixture" };
      const result = await executeLocalIntegrationEndpoint({
        connectorName: "brevo",
        toolId: tool.id!,
        endpoint: tool.endpoint,
        args,
        authHeaders: {},
        allowedOrigin: "https://api.brevo.com",
        transport: (request) => {
          const url = new URL(request.url);
          assertEquals(url.pathname, path);
          assertEquals(request.init.method, method);
          assertEquals(Object.fromEntries(url.searchParams), query ?? {});
          assertEquals(request.init.body ? JSON.parse(request.init.body as string) : null, body);
          return Promise.resolve(Response.json(fixture));
        },
      });
      assertEquals(result, fixture);
    });
  }

  it("declares explicit kinds and item schemas for every tool", () => {
    const check = (schema: Record<string, unknown>) => {
      if (schema.type === "array") assertExists(schema.items);
      for (const value of Object.values(schema)) {
        if (value && typeof value === "object" && !Array.isArray(value)) {
          check(value as Record<string, unknown>);
        }
      }
    };
    for (const tool of connector.tools) {
      const plain = tool.requiresWrite ? "write" : "read";
      assertEquals(tool.kind, tool.id === "brevo__send_email" ? "destructive" : plain, tool.id);
      check(
        toolDefinition({ ...tool, id: tool.id! }, tool.endpoint!, []).parameters as Record<
          string,
          unknown
        >,
      );
    }
  });

  it("keeps scheduling, sending, consent and merge controls out of the new tools", () => {
    for (const id of ["create_email_campaign", "update_email_campaign"]) {
      const names = Object.keys(parameters(id).properties);
      for (const banned of ["scheduledAt", "sendAtBestTime", "abTesting", "ipWarmupEnable"]) {
        assertEquals(names.includes(banned), false, `${id} exposes ${banned}`);
      }
    }
    const contact = Object.keys(parameters("update_contact").properties);
    for (
      const banned of ["emailBlacklisted", "smsBlacklisted", "smtpBlacklistSender", "forceMerge"]
    ) {
      assertEquals(contact.includes(banned), false, `update_contact exposes ${banned}`);
    }
    const remove = Object.keys(parameters("remove_contacts_from_list").properties);
    assertEquals(remove.includes("all"), false);
  });

  it("requires email recipients and a campaign subject", () => {
    const required = (id: string) =>
      (toolDefinition({ ...spec(id), id: spec(id).id! }, spec(id).endpoint!, []).parameters as {
        required?: string[];
      }).required ?? [];
    assertEquals(required("send_email").includes("to"), true);
    assertEquals(required("create_email_campaign").includes("subject"), true);
  });

  it("rejects list members of the wrong type or above the provider batch size", async () => {
    const run = (args: Record<string, unknown>) =>
      executeLocalIntegrationEndpoint({
        connectorName: "brevo",
        toolId: "brevo__add_contacts_to_list",
        endpoint: spec("add_contacts_to_list").endpoint!,
        args,
        authHeaders: {},
        allowedOrigin: "https://api.brevo.com",
        transport: () => {
          throw new Error("An invalid request must not reach Brevo");
        },
      });
    await assertRejects(
      () => run({ listId: 7, ids: ["41"] }),
      Error,
      '"ids" does not match its input schema',
    );
    await assertRejects(
      () => run({ listId: 7, emails: Array.from({ length: 151 }, (_, i) => `u${i}@example.com`) }),
      Error,
      '"emails" does not match its input schema',
    );
  });
});
