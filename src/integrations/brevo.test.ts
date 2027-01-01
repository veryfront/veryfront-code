import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

// Contract: https://developers.brevo.com/openapi.json (email-api, contact-management,
// marketing-campaigns, sales-crm and accounts-and-settings specs)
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

const company = { name: "Acme", linkedContactsIds: [9], linkedDealsIds: ["d1"] };
const deal = {
  name: "Renewal",
  attributes: { pipeline: "p1", deal_stage: "s1" },
  linkedCompaniesIds: ["c1"],
  linkedContactsIds: [9],
};
const task = {
  name: "Follow up",
  date: "2027-03-08T10:00:00Z",
  taskTypeId: "t1",
  companiesIds: ["c1"],
  contactsIds: [9],
  dealsIds: ["d1"],
};
const note = { text: "Interested", companyIds: ["c1"], contactIds: [9], dealIds: ["d1"] };

const cases: readonly Case[] = [
  [
    "list_companies",
    "GET",
    "/v3/companies",
    { page: 2, limit: 10 },
    { page: "2", limit: "10" },
    null,
  ],
  ["create_company", "POST", "/v3/companies", company, null, company],
  ["list_pipelines", "GET", "/v3/crm/pipeline/details/all", {}, null, null],
  [
    "list_deals",
    "GET",
    "/v3/crm/deals",
    { offset: 20, limit: 10 },
    { offset: "20", limit: "10" },
    null,
  ],
  ["create_deal", "POST", "/v3/crm/deals", deal, null, deal],
  ["list_task_types", "GET", "/v3/crm/tasktypes", {}, null, null],
  [
    "list_tasks",
    "GET",
    "/v3/crm/tasks",
    { offset: 30, limit: 10 },
    { offset: "30", limit: "10" },
    null,
  ],
  ["create_task", "POST", "/v3/crm/tasks", task, null, task],
  [
    "list_notes",
    "GET",
    "/v3/crm/notes",
    { entity: "companies", entityIds: "c1", offset: 0, limit: 5 },
    { entity: "companies", entityIds: "c1", offset: "0", limit: "5" },
    null,
  ],
  ["create_note", "POST", "/v3/crm/notes", note, null, note],
  [
    "create_contact",
    "POST",
    "/v3/contacts",
    { email: "ada@example.com", attributes: { EMAIL_PREFERENCE: "weekly" }, updateEnabled: true },
    null,
    { email: "ada@example.com", attributes: { EMAIL_PREFERENCE: "weekly" }, updateEnabled: true },
  ],
  [
    "send_email",
    "POST",
    "/v3/smtp/email",
    { sender: SENDER, to: [SENDER], subject: "News", textContent: "Hello", replyTo: SENDER },
    null,
    { sender: SENDER, to: [SENDER], subject: "News", textContent: "Hello", replyTo: SENDER },
  ],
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
    { listId: 7, contacts: { emails: ["ada@example.com"] } },
    null,
    { emails: ["ada@example.com"] },
  ],
  [
    "remove_contacts_from_list",
    "POST",
    "/v3/contacts/lists/7/contacts/remove",
    { listId: 7, contacts: { ids: [41, 42] } },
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

function assertInvalidField(
  id: string,
  args: Record<string, unknown>,
  field: string,
  reason = "does not match its input schema",
) {
  const tool = spec(id);
  return assertRejects(
    () =>
      executeLocalIntegrationEndpoint({
        connectorName: "brevo",
        toolId: tool.id!,
        endpoint: tool.endpoint!,
        args,
        authHeaders: {},
        allowedOrigin: "https://api.brevo.com",
        transport: () => {
          throw new Error("An invalid request must not reach Brevo");
        },
      }),
    Error,
    `"${field}" ${reason}`,
  );
}

describe("brevo high-priority operations", () => {
  for (const [id, method, path, args, query, body] of cases) {
    it(`executes ${id} with the provider request contract`, async () => {
      const tool = spec(id);
      assertExists(tool?.endpoint);
      assertEquals(tool.requiresWrite, method !== "GET");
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

  it("requires task details and validates CRM links before sending", async () => {
    await assertInvalidField(
      "create_task",
      { name: task.name, date: task.date },
      "taskTypeId",
      "is required",
    );
    await assertInvalidField("create_task", { ...task, contactsIds: ["9"] }, "contactsIds");
    await assertInvalidField("create_note", { ...note, dealIds: [9] }, "dealIds");
    await assertInvalidField(
      "create_company",
      { ...company, linkedContactsIds: ["9"] },
      "linkedContactsIds",
    );
    await assertInvalidField(
      "create_deal",
      { ...deal, linkedCompaniesIds: [9] },
      "linkedCompaniesIds",
    );
  });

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

  it("rejects email changes through contact attributes before transport", async () => {
    for (const id of ["update_contact", "create_contact"]) {
      const contact = id === "update_contact"
        ? { identifier: "ada@example.com" }
        : { email: "ada@example.com", updateEnabled: true };
      for (const key of ["EMAIL", "email", " Email "]) {
        await assertInvalidField(id, {
          ...contact,
          attributes: { FIRSTNAME: "Ada", [key]: "new@example.com" },
        }, "attributes");
      }
    }
  });

  it("requires a single selector for list changes", async () => {
    for (const id of ["add_contacts_to_list", "remove_contacts_from_list"]) {
      await assertInvalidField(id, { listId: 7 }, "contacts", "is required");
      for (const contacts of [{}, { emails: ["ada@example.com"], ids: [41] }, { all: true }]) {
        await assertInvalidField(id, { listId: 7, contacts }, "contacts");
      }
    }
  });

  it("requires an email filter on transactional history", async () => {
    await assertInvalidField("list_transactional_emails", {}, "email", "is required");
    await assertInvalidField(
      "list_transactional_emails",
      { email: " " },
      "email",
      "does not match its allowed pattern",
    );
  });

  it("requires HTML content for new campaigns and validates the minimum length", async () => {
    const draft = { name: "January", subject: "News", sender: SENDER };
    await assertInvalidField("create_email_campaign", draft, "htmlContent", "is required");
    for (const id of ["create_email_campaign", "create_email_template", "update_email_campaign"]) {
      const args = cases.find(([name]) => name === id)![3];
      await assertInvalidField(id, { ...args, htmlContent: "0123456789" }, "htmlContent");
    }
  });

  it("requires nonempty recipient lists, a sender identity and a reply-to address", async () => {
    const mail = { sender: SENDER, to: [SENDER], subject: "News", textContent: "Hello" };
    await assertInvalidField("send_email", { ...mail, to: [] }, "to");
    await assertInvalidField("send_email", { ...mail, replyTo: {} }, "replyTo");
    for (
      const id of [
        "send_email",
        "create_email_campaign",
        "update_email_campaign",
        "create_email_template",
      ]
    ) {
      const args = cases.find(([name]) => name === id)![3];
      await assertInvalidField(id, { ...args, sender: {} }, "sender");
      await assertInvalidField(id, { ...args, sender: { ...SENDER, id: 1 } }, "sender");
    }
    for (const id of ["add_contacts_to_list", "remove_contacts_from_list"]) {
      for (const field of ["emails", "ids", "extIds"]) {
        await assertInvalidField(id, { listId: 7, contacts: { [field]: [] } }, "contacts");
      }
    }
  });

  it("requires email recipients and a campaign subject", () => {
    const required = (id: string) =>
      (toolDefinition({ ...spec(id), id: spec(id).id! }, spec(id).endpoint!, []).parameters as {
        required?: string[];
      }).required ?? [];
    assertEquals(required("send_email").includes("to"), true);
    assertEquals(required("create_email_campaign").includes("subject"), true);
    assertEquals(required("create_email_campaign").includes("htmlContent"), true);
    assertEquals(required("list_transactional_emails").includes("email"), true);
    for (const id of ["add_contacts_to_list", "remove_contacts_from_list"]) {
      assertEquals(required(id).includes("contacts"), true);
      assertEquals(parameters(id).properties.contacts?.additionalProperties, false);
    }
  });

  it("rejects list members of the wrong type or above the provider batch size", async () => {
    await assertInvalidField(
      "add_contacts_to_list",
      { listId: 7, contacts: { ids: ["41"] } },
      "contacts",
    );
    await assertInvalidField("add_contacts_to_list", {
      listId: 7,
      contacts: { emails: Array.from({ length: 151 }, (_, i) => `u${i}@example.com`) },
    }, "contacts");
  });
});
