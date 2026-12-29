import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

// Contract: https://developers.gorgias.com/reference
const cases = [
  ["update_ticket", "PUT", "/api/tickets/42", {
    ticketId: 42,
    subject: "Updated",
    priority: "high",
    assignee_user: { id: 7 },
  }, { subject: "Updated", priority: "high", assignee_user: { id: 7 } }],
  ["list_ticket_tags", "GET", "/api/tickets/42/tags", { ticketId: 42 }, undefined],
  ["add_ticket_tags", "POST", "/api/tickets/42/tags", { ticketId: 42, ids: [7] }, { ids: [7] }],
  ["replace_ticket_tags", "PUT", "/api/tickets/42/tags", { ticketId: 42, names: ["triaged"] }, {
    names: ["triaged"],
  }],
  ["remove_ticket_tags", "DELETE", "/api/tickets/42/tags", { ticketId: 42, ids: [7] }, {
    ids: [7],
  }],
  ["get_customer", "GET", "/api/customers/42", { customerId: 42 }, undefined],
  ["create_customer", "POST", "/api/customers", {
    name: "Test",
    channels: [{ type: "email", address: "test@example.com", preferred: true }],
  }, { name: "Test", channels: [{ type: "email", address: "test@example.com", preferred: true }] }],
  ["update_customer", "PUT", "/api/customers/42", { customerId: 42, name: "Updated" }, {
    name: "Updated",
  }],
  ["list_macros", "GET", "/api/macros", { cursor: "cursor_test", limit: 10 }, undefined],
  ["get_macro", "GET", "/api/macros/42", { macroId: 42 }, undefined],
] as const;

describe("Gorgias high-priority operations", () => {
  const gorgias = connectors.find((c) => c.name === "gorgias")!;
  for (const [id, method, path, args, body] of cases) {
    it(`executes ${id} with the provider contract and preserves pagination`, async () => {
      const spec = gorgias.tools.find((t) => t.id === `gorgias__${id}`);
      assertExists(spec?.endpoint);
      assertEquals(spec.kind, method === "GET" ? "read" : "write");
      assertEquals(spec.requiresWrite, method !== "GET");
      const fixture = { data: [{ id: "fixture" }], meta: { next_cursor: "another-page" } };
      const result = await executeLocalIntegrationEndpoint({
        connectorName: "gorgias",
        toolId: spec.id!,
        endpoint: spec.endpoint,
        args: { accountDomain: "fixture", ...args },
        authHeaders: {},
        allowedOrigin: "https://fixture.gorgias.com",
        transport: (request) => {
          const url = new URL(request.url);
          assertEquals(url.pathname, path);
          assertEquals(request.init.method, method);
          if ("cursor" in args) {
            assertEquals(url.searchParams.get("cursor"), "cursor_test");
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
  it("rejects missing path identifiers and incomplete customer channels", async () => {
    for (const [id, , , input] of cases) {
      const spec = gorgias.tools.find((t) => t.id === `gorgias__${id}`)!;
      assertExists(spec?.endpoint);
      const schema = toolDefinition({ ...spec, id: spec.id! }, spec.endpoint, []).parameters;
      for (
        const key of [
          "accountDomain",
          ...Object.keys(input).filter((key) => key.endsWith("Id")),
        ]
      ) {
        assertEquals(schema.required?.includes(key), true);
        const args: Record<string, unknown> = { accountDomain: "fixture", ...input };
        delete args[key];
        let sent = false;
        await assertRejects(() =>
          executeLocalIntegrationEndpoint({
            connectorName: "gorgias",
            toolId: spec.id!,
            endpoint: spec.endpoint!,
            args,
            authHeaders: {},
            allowedOrigin: "https://fixture.gorgias.com",
            transport: () => {
              sent = true;
              return Promise.resolve(Response.json({}));
            },
          })
        );
        assertEquals(sent, false);
      }
    }
    const spec = gorgias.tools.find((t) => t.id === "gorgias__create_customer")!;
    for (
      const args of [{ accountDomain: "fixture", name: "Test" }, {
        accountDomain: "fixture",
        channels: [{ type: "email", address: "test@example.com" }],
      }]
    ) {
      let sent = false;
      await assertRejects(() =>
        executeLocalIntegrationEndpoint({
          connectorName: "gorgias",
          toolId: spec.id!,
          endpoint: spec.endpoint!,
          args,
          authHeaders: {},
          allowedOrigin: "https://fixture.gorgias.com",
          transport: () => {
            sent = true;
            return Promise.resolve(Response.json({}));
          },
        })
      );
      assertEquals(sent, false);
    }
  });
  it("accepts empty provider responses for tag mutations", async () => {
    for (
      const [id, status] of [["add_ticket_tags", 201], ["replace_ticket_tags", 202], [
        "remove_ticket_tags",
        204,
      ]] as const
    ) {
      const spec = gorgias.tools.find((t) => t.id === `gorgias__${id}`)!;
      assertExists(spec?.endpoint);
      const result = await executeLocalIntegrationEndpoint({
        connectorName: "gorgias",
        toolId: spec.id!,
        endpoint: spec.endpoint,
        args: { accountDomain: "fixture", ticketId: 42, ids: [7] },
        authHeaders: {},
        allowedOrigin: "https://fixture.gorgias.com",
        transport: () => Promise.resolve(new Response(null, { status })),
      });
      assertEquals(
        result,
        status === 201 ? { success: true, status: 201, response_omitted: "unreadable" } : null,
      );
    }
  });
  it("classifies all tools and preserves existing input contracts", () => {
    for (const spec of gorgias.tools) {
      let expected = spec.requiresWrite ? "write" : "read";
      if (["gorgias__create_ticket", "gorgias__create_ticket_message"].includes(spec.id!)) {
        expected = "destructive";
      }
      assertEquals(spec.kind, expected);
    }
    const spec = gorgias.tools.find((t) => t.id === "gorgias__replace_ticket_tags")!;
    assertEquals(spec.description.includes("Replace all"), true);
    const schema = toolDefinition({ ...spec, id: spec.id! }, spec.endpoint!, []).parameters;
    for (const key of ["ids", "names"]) {
      assertExists((schema.properties![key] as { items?: unknown }).items);
    }
  });
});
