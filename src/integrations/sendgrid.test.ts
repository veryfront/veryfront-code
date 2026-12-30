import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

// Contract: https://github.com/twilio/sendgrid-oai/tree/main/spec/json
const cases = [
  [
    "get_contact",
    "GET",
    "/v3/marketing/contacts/contact_id",
    {
      "contactId": "contact_id",
    },
    {},
    null,
  ],
  [
    "search_contacts_by_emails",
    "POST",
    "/v3/marketing/contacts/search/emails",
    {
      "emails": [
        "fixture@example.com",
      ],
    },
    {},
    {
      "emails": [
        "fixture@example.com",
      ],
    },
  ],
  [
    "list_lists",
    "GET",
    "/v3/marketing/lists",
    {
      "page_size": 20,
      "page_token": "next & token",
    },
    {
      "page_size": "20",
      "page_token": "next & token",
    },
    null,
  ],
  [
    "get_list",
    "GET",
    "/v3/marketing/lists/list_id",
    {
      "listId": "list_id",
      "contact_sample": false,
    },
    {
      "contact_sample": "false",
    },
    null,
  ],
  [
    "create_list",
    "POST",
    "/v3/marketing/lists",
    {
      "name": "Fixture",
    },
    {},
    {
      "name": "Fixture",
    },
  ],
  [
    "update_list",
    "PATCH",
    "/v3/marketing/lists/list_id",
    {
      "listId": "list_id",
      "name": "Updated",
    },
    {},
    {
      "name": "Updated",
    },
  ],
  [
    "list_single_sends",
    "GET",
    "/v3/marketing/singlesends",
    {
      "page_size": 10,
      "page_token": "next",
    },
    {
      "page_size": "10",
      "page_token": "next",
    },
    null,
  ],
  [
    "get_single_send",
    "GET",
    "/v3/marketing/singlesends/send_id",
    {
      "singleSendId": "send_id",
    },
    {},
    null,
  ],
  [
    "create_single_send",
    "POST",
    "/v3/marketing/singlesends",
    {
      "name": "Draft",
      "categories": [
        "fixture",
      ],
      "send_to": {
        "list_ids": [
          "11111111-1111-4111-8111-111111111111",
        ],
        "all": false,
      },
      "email_config": {
        "subject": "Fixture",
        "html_content": "<p>Fixture</p>",
        "generate_plain_content": false,
        "sender_id": 1,
        "suppression_group_id": 2,
      },
    },
    {},
    {
      "name": "Draft",
      "categories": [
        "fixture",
      ],
      "send_to": {
        "list_ids": [
          "11111111-1111-4111-8111-111111111111",
        ],
        "all": false,
      },
      "email_config": {
        "subject": "Fixture",
        "html_content": "<p>Fixture</p>",
        "generate_plain_content": false,
        "sender_id": 1,
        "suppression_group_id": 2,
      },
    },
  ],
  [
    "update_single_send",
    "PATCH",
    "/v3/marketing/singlesends/send_id",
    {
      "singleSendId": "send_id",
      "name": "Draft",
      "categories": [
        "fixture",
      ],
      "send_to": {
        "list_ids": [
          "11111111-1111-4111-8111-111111111111",
        ],
        "all": false,
      },
      "email_config": {
        "subject": "Fixture",
        "html_content": "<p>Fixture</p>",
        "generate_plain_content": false,
        "sender_id": 1,
        "suppression_group_id": 2,
      },
    },
    {},
    {
      "name": "Draft",
      "categories": [
        "fixture",
      ],
      "send_to": {
        "list_ids": [
          "11111111-1111-4111-8111-111111111111",
        ],
        "all": false,
      },
      "email_config": {
        "subject": "Fixture",
        "html_content": "<p>Fixture</p>",
        "generate_plain_content": false,
        "sender_id": 1,
        "suppression_group_id": 2,
      },
    },
  ],
  [
    "list_single_send_stats",
    "GET",
    "/v3/marketing/stats/singlesends",
    {
      "singlesend_ids": "one,two",
      "page_size": 10,
      "page_token": "next",
    },
    {
      "singlesend_ids": "one,two",
      "page_size": "10",
      "page_token": "next",
    },
    null,
  ],
  [
    "get_single_send_stats",
    "GET",
    "/v3/marketing/stats/singlesends/send_id",
    {
      "singleSendId": "send_id",
      "start_date": "2026-12-01",
      "end_date": "2026-12-15",
      "aggregated_by": "day",
      "timezone": "Europe/Berlin",
      "group_by": "ab_variation,ab_phase",
      "page_size": 10,
      "page_token": "next",
    },
    {
      "start_date": "2026-12-01",
      "end_date": "2026-12-15",
      "aggregated_by": "day",
      "timezone": "Europe/Berlin",
      "group_by": "ab_variation,ab_phase",
      "page_size": "10",
      "page_token": "next",
    },
    null,
  ],
  [
    "list_email_activity",
    "GET",
    "/v3/messages",
    {
      "query": 'status="delivered" AND to_email="fixture@example.com"',
      "limit": 10,
    },
    {
      "query": 'status="delivered" AND to_email="fixture@example.com"',
      "limit": "10",
    },
    null,
  ],
  [
    "get_email_activity",
    "GET",
    "/v3/messages/message_id",
    {
      "messageId": "message_id",
    },
    {},
    null,
  ],
  [
    "list_bounces",
    "GET",
    "/v3/suppression/bounces",
    {
      "start_time": 0,
      "end_time": 123,
      "limit": 10,
      "offset": 0,
      "email": "fixture@example.com",
    },
    {
      "start_time": "0",
      "end_time": "123",
      "limit": "10",
      "offset": "0",
      "email": "fixture@example.com",
    },
    null,
  ],
  [
    "list_blocks",
    "GET",
    "/v3/suppression/blocks",
    {
      "start_time": 0,
      "end_time": 123,
      "limit": 10,
      "offset": 0,
      "email": "fixture@example.com",
    },
    {
      "start_time": "0",
      "end_time": "123",
      "limit": "10",
      "offset": "0",
      "email": "fixture@example.com",
    },
    null,
  ],
  [
    "list_spam_reports",
    "GET",
    "/v3/suppression/spam_reports",
    {
      "start_time": 0,
      "end_time": 123,
      "limit": 10,
      "offset": 0,
      "email": "fixture@example.com",
    },
    {
      "start_time": "0",
      "end_time": "123",
      "limit": "10",
      "offset": "0",
      "email": "fixture@example.com",
    },
    null,
  ],
  [
    "list_invalid_emails",
    "GET",
    "/v3/suppression/invalid_emails",
    {
      "start_time": 0,
      "end_time": 123,
      "limit": 10,
      "offset": 0,
      "email": "fixture@example.com",
    },
    {
      "start_time": "0",
      "end_time": "123",
      "limit": "10",
      "offset": "0",
      "email": "fixture@example.com",
    },
    null,
  ],
  [
    "list_unsubscribes",
    "GET",
    "/v3/suppression/unsubscribes",
    {
      "start_time": 0,
      "end_time": 123,
      "limit": 10,
      "offset": 0,
      "email": "fixture@example.com",
    },
    {
      "start_time": "0",
      "end_time": "123",
      "limit": "10",
      "offset": "0",
      "email": "fixture@example.com",
    },
    null,
  ],
] as const;

describe("SendGrid high-priority operations", () => {
  const connector = connectors.find((c) => c.name === "sendgrid")!;
  for (const [id, method, path, args, query, body] of cases) {
    it(`executes ${id} with the provider contract and preserves responses`, async () => {
      const spec = connector.tools.find((t) => t.id === `sendgrid__${id}`);
      assertExists(spec?.endpoint);
      const required: Record<string, string[]> = {
        get_contact: ["contactId"],
        search_contacts_by_emails: ["emails"],
        get_list: ["listId"],
        create_list: ["name"],
        update_list: ["listId", "name"],
        get_single_send: ["singleSendId"],
        create_single_send: ["name"],
        update_single_send: ["singleSendId", "name"],
        get_single_send_stats: ["singleSendId"],
        list_email_activity: ["query"],
        get_email_activity: ["messageId"],
      };
      const definition = toolDefinition({ ...spec, id: spec.id! }, spec.endpoint, []);
      assertEquals(definition.parameters.required ?? [], required[id] ?? []);
      assertEquals(
        spec.kind,
        method === "GET" || id === "search_contacts_by_emails" ? "read" : "write",
      );
      assertEquals(spec.requiresWrite, spec.kind !== "read");
      const fixture = {
        result: [{ id: "fixture" }],
        _metadata: { next: "next_token" },
        events: [{ event_name: "delivered" }],
      };
      const result = await executeLocalIntegrationEndpoint({
        connectorName: "sendgrid",
        toolId: spec.id!,
        endpoint: spec.endpoint,
        args,
        authHeaders: {},
        allowedOrigin: "https://api.sendgrid.com",
        transport: (request) => {
          const url = new URL(request.url);
          assertEquals(url.pathname, path);
          assertEquals(request.init.method, method);
          if (id === "list_bounces") {
            assertEquals(new Headers(request.init.headers).get("Accept"), "application/json");
          }
          assertEquals(Object.fromEntries(url.searchParams), query);
          assertEquals(request.init.body ? JSON.parse(request.init.body as string) : null, body);
          return Promise.resolve(Response.json(fixture));
        },
      });
      assertEquals(result, fixture);
    });
  }
  for (const id of ["create_single_send", "update_single_send"]) {
    it(`preserves explicit null settings and omits absent fields in ${id}`, async () => {
      const spec = connector.tools.find((t) => t.id === `sendgrid__${id}`)!;
      const email_config = {
        ip_pool: null,
        sender_id: null,
        suppression_group_id: null,
        custom_unsubscribe_url: "https://example.com/unsubscribe",
      };
      for (
        const settings of [email_config, { suppression_group_id: 2, custom_unsubscribe_url: null }]
      ) {
        const body = { name: "Draft", email_config: settings };
        const result = await executeLocalIntegrationEndpoint({
          connectorName: "sendgrid",
          toolId: spec.id!,
          endpoint: spec.endpoint!,
          args: id === "update_single_send" ? { singleSendId: "fixture", ...body } : body,
          authHeaders: {},
          allowedOrigin: "https://api.sendgrid.com",
          transport: (request) =>
            Promise.resolve(Response.json(JSON.parse(request.init.body as string))),
        });
        assertEquals(result, body);
      }
    });
  }

  it("advertises only supported A/B dimensions", () => {
    const spec = connector.tools.find((t) => t.id === "sendgrid__get_single_send_stats")!;
    const definition = toolDefinition({ ...spec, id: spec.id! }, spec.endpoint!, []);
    const grouping = definition.parameters.properties!.group_by!;
    assertExists(grouping.pattern);
    const pattern = new RegExp(grouping.pattern);
    for (const value of ["ab_variation", "ab_phase", "ab_phase,ab_variation"]) {
      assertEquals(pattern.test(value), true);
    }
    for (const value of ["ab_variation_id", "ab_phase_id"]) {
      assertEquals(pattern.test(value), false);
      assertEquals(grouping.description?.includes(value), false);
    }
  });

  for (
    const [id, invalid] of [
      ["get_single_send_stats", [{ group_by: "ab_phase_id" }, { group_by: "ab_variation_id" }]],
      ["create_list", [{ name: "" }, { name: "x".repeat(101) }]],
      ["update_list", [{ name: "" }, { name: "x".repeat(101) }]],
      ["search_contacts_by_emails", [{ emails: [] }, { emails: ["x".repeat(101)] }]],
      ["create_single_send", [{ email_config: { sender_id: 1.5 } }, {
        email_config: { ip_pool: 2 },
      }]],
      ["update_single_send", [{ email_config: { suppression_group_id: 1.5 } }, {
        email_config: { custom_unsubscribe_url: "invalid" },
      }]],
    ] as const
  ) {
    it(`rejects invalid ${id} values before transport`, async () => {
      const spec = connector.tools.find((t) => t.id === `sendgrid__${id}`)!;
      const args = cases.find(([tool]) => tool === id)![3];
      for (const fields of invalid) {
        let sent = false;
        await assertRejects(() =>
          executeLocalIntegrationEndpoint({
            connectorName: "sendgrid",
            toolId: spec.id!,
            endpoint: spec.endpoint!,
            args: { ...args, ...fields },
            authHeaders: {},
            allowedOrigin: "https://api.sendgrid.com",
            transport: () => {
              sent = true;
              return Promise.resolve(Response.json({}));
            },
          })
        );
        assertEquals(sent, false);
      }
    });
  }

  it("rejects missing required inputs before transport", async () => {
    for (const [id, , , args] of cases) {
      const spec = connector.tools.find((t) => t.id === `sendgrid__${id}`)!;
      assertExists(spec?.endpoint);
      const definition = toolDefinition({ ...spec, id: spec.id! }, spec.endpoint, []);
      for (const name of definition.parameters.required ?? []) {
        const incomplete: Record<string, unknown> = { ...args };
        delete incomplete[name];
        let sent = false;
        await assertRejects(() =>
          executeLocalIntegrationEndpoint({
            connectorName: "sendgrid",
            toolId: spec.id!,
            endpoint: spec.endpoint!,
            args: incomplete,
            authHeaders: {},
            allowedOrigin: "https://api.sendgrid.com",
            transport: () => {
              sent = true;
              return Promise.resolve(Response.json({}));
            },
          })
        );
        assertEquals(sent, false);
      }
    }
  });
  it("declares explicit kinds and typed arrays without campaign send controls", () => {
    assertEquals(connector.tools.length, 25);
    for (const spec of connector.tools) assertExists(spec.kind);
    for (const id of ["create_single_send", "update_single_send"]) {
      const spec = connector.tools.find((t) => t.id === `sendgrid__${id}`)!;
      const definition = toolDefinition({ ...spec, id: spec.id! }, spec.endpoint!, []);
      assertEquals(definition.parameters.properties!.send_at, undefined);
      assertEquals(definition.parameters.properties!.status, undefined);
      assertEquals(spec.endpoint!.url.includes("schedule"), false);
      const check = (schema: Record<string, unknown>) => {
        if (schema.type === "array") assertExists(schema.items);
        for (const value of Object.values(schema)) {
          if (value && typeof value === "object" && !Array.isArray(value)) {
            check(value as Record<string, unknown>);
          }
        }
      };
      check(definition.parameters);
    }
  });
  it("rejects campaign scheduling fields before transport", async () => {
    for (const id of ["create_single_send", "update_single_send"]) {
      const spec = connector.tools.find((t) => t.id === `sendgrid__${id}`)!;
      assertExists(spec?.endpoint);
      for (const extra of [{ send_at: "now" }, { status: "scheduled" }]) {
        let sent = false;
        await assertRejects(() =>
          executeLocalIntegrationEndpoint({
            connectorName: "sendgrid",
            toolId: spec.id!,
            endpoint: spec.endpoint!,
            args: {
              ...(id === "update_single_send" ? { singleSendId: "fixture" } : {}),
              name: "Draft",
              ...extra,
            },
            authHeaders: {},
            allowedOrigin: "https://api.sendgrid.com",
            transport: () => {
              sent = true;
              return Promise.resolve(Response.json({}));
            },
          })
        );
        assertEquals(sent, false);
      }
    }
  });
  it("rejects malformed recipient lists and unknown nested campaign fields", async () => {
    const spec = connector.tools.find((t) => t.id === "sendgrid__create_single_send")!;
    for (
      const fields of [{ send_to: { list_ids: ["not-a-uuid"] } }, {
        email_config: { send_at: "now" },
      }, { categories: [42] }]
    ) {
      let sent = false;
      await assertRejects(() =>
        executeLocalIntegrationEndpoint({
          connectorName: "sendgrid",
          toolId: spec.id!,
          endpoint: spec.endpoint!,
          args: { name: "Draft", ...fields },
          authHeaders: {},
          allowedOrigin: "https://api.sendgrid.com",
          transport: () => {
            sent = true;
            return Promise.resolve(Response.json({}));
          },
        })
      );
      assertEquals(sent, false);
    }
  });
});
