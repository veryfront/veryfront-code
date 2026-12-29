import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

// Contract: https://raw.githubusercontent.com/resend/resend-openapi/main/resend.yaml
const cases = [
  ["list_sent_emails", "GET", "/emails", { after: "cursor_test", limit: 10 }, undefined],
  [
    "list_received_emails",
    "GET",
    "/emails/receiving",
    { after: "cursor_test", limit: 10 },
    undefined,
  ],
  ["get_received_email", "GET", "/emails/receiving/test_id", { emailId: "test_id" }, undefined],
  ["list_all_contacts", "GET", "/contacts", { after: "cursor_test", limit: 10 }, undefined],
  ["get_contact", "GET", "/contacts/test_id", { contactId: "test_id" }, undefined],
  ["update_contact", "PATCH", "/contacts/test_id", { contactId: "test_id", first_name: "Test" }, {
    first_name: "Test",
  }],
  ["delete_contact", "DELETE", "/contacts/test_id", { contactId: "test_id" }, undefined],
  ["list_broadcasts", "GET", "/broadcasts", { after: "cursor_test", limit: 10 }, undefined],
  ["get_broadcast", "GET", "/broadcasts/test_id", { broadcastId: "test_id" }, undefined],
  ["create_broadcast", "POST", "/broadcasts", {
    from: "test@example.com",
    subject: "Test",
    segment_id: "segment_test",
    html: "<p>Test</p>",
  }, {
    send: false,
    from: "test@example.com",
    subject: "Test",
    segment_id: "segment_test",
    html: "<p>Test</p>",
  }],
  ["update_broadcast", "PATCH", "/broadcasts/test_id", {
    broadcastId: "test_id",
    subject: "Updated",
  }, { subject: "Updated" }],
  ["list_templates", "GET", "/templates", { after: "cursor_test", limit: 10 }, undefined],
  ["create_template", "POST", "/templates", { name: "Test", html: "<p>Test</p>" }, {
    name: "Test",
    html: "<p>Test</p>",
  }],
  ["publish_template", "POST", "/templates/test_id/publish", { templateId: "test_id" }, undefined],
] as const;

describe("Resend high-priority operations", () => {
  const resend = connectors.find((c) => c.name === "resend")!;
  for (const [id, method, path, args, body] of cases) {
    it(`executes ${id} with the provider contract and preserves pagination`, async () => {
      const spec = resend.tools.find((t) => t.id === `resend__${id}`);
      assertExists(spec?.endpoint);
      const fixture = { data: [{ id: "fixture" }], has_more: true };
      const result = await executeLocalIntegrationEndpoint({
        connectorName: "resend",
        toolId: spec.id!,
        endpoint: spec.endpoint,
        args,
        authHeaders: {},
        allowedOrigin: "https://api.resend.com",
        transport: (request) => {
          const url = new URL(request.url);
          assertEquals(url.pathname, path);
          assertEquals(request.init.method, method);
          if ("after" in args) {
            assertEquals(url.searchParams.get("after"), "cursor_test");
            assertEquals(url.searchParams.get("limit"), "10");
          }
          assertEquals(
            request.init.body ? JSON.parse(request.init.body as string) : undefined,
            body,
          );
          return Promise.resolve(Response.json(fixture));
        },
      });
      assertEquals(result, fixture);
    });
  }
  it("gives every array an item schema, including existing email recipients", () => {
    const check = (schema: Record<string, unknown>) => {
      if (schema.type === "array") assertExists(schema.items);
      for (const value of Object.values(schema)) {
        if (value && typeof value === "object" && !Array.isArray(value)) {
          check(value as Record<string, unknown>);
        }
      }
    };
    for (const t of resend.tools) {
      check(
        toolDefinition({ ...t, id: t.id! }, t.endpoint!, []).parameters as Record<string, unknown>,
      );
    }
  });
  it("classifies all tools and retains audience contact inputs", () => {
    for (const t of resend.tools) {
      let expected = t.requiresWrite ? "write" : "read";
      if (t.id === "resend__send_email" || t.id === "resend__delete_contact") {
        expected = "destructive";
      }
      assertEquals(t.kind, expected);
    }
    for (const id of ["list_contacts", "create_contact"]) {
      assertEquals(
        resend.tools.find((t) => t.id === `resend__${id}`)?.endpoint?.params?.audienceId?.required,
        true,
      );
    }
  });
  it("pins draft creation and leaves scheduling, sending and consent out of ordinary writes", async () => {
    const spec = resend.tools.find((t) => t.id === "resend__create_broadcast")!;
    assertExists(spec?.endpoint);
    for (const id of ["create_broadcast", "update_broadcast", "update_contact"]) {
      const tool = resend.tools.find((t) => t.id === `resend__${id}`)!;
      const def = toolDefinition({ ...tool, id: tool.id! }, tool.endpoint!, []);
      const properties = (def.parameters as { properties: Record<string, unknown> }).properties;
      for (const key of ["send", "scheduled_at", "unsubscribed"]) {
        assertEquals(properties[key], undefined);
      }
    }
    for (
      const [id, args] of [
        ["create_broadcast", {
          from: "test@example.com",
          subject: "Test",
          segment_id: "segment_test",
          scheduled_at: "2099-01-01",
        }],
        ["update_broadcast", { broadcastId: "test_id", subject: "Test", send: true }],
        ["update_contact", { contactId: "test_id", unsubscribed: false }],
      ] as const
    ) {
      const tool = resend.tools.find((t) => t.id === `resend__${id}`)!;
      await assertRejects(
        () =>
          executeLocalIntegrationEndpoint({
            connectorName: "resend",
            toolId: tool.id!,
            endpoint: tool.endpoint!,
            args,
            authHeaders: {},
            allowedOrigin: "https://api.resend.com",
            transport: () => {
              throw new Error("An undeclared argument must not reach the provider");
            },
          }),
        Error,
        "not declared",
      );
    }
    await executeLocalIntegrationEndpoint({
      connectorName: "resend",
      toolId: spec.id!,
      endpoint: spec.endpoint,
      args: {
        from: "test@example.com",
        subject: "Test",
        segment_id: "segment_test",
        send: true,
      },
      authHeaders: {},
      allowedOrigin: "https://api.resend.com",
      transport: (request) => {
        const body = JSON.parse(request.init.body as string);
        assertEquals(body.send, false);
        assertEquals(body.scheduled_at, undefined);
        return Promise.resolve(Response.json({ id: "fixture" }));
      },
    });
  });
});
