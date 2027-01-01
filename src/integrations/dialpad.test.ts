import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { maskOldToolOutputs } from "#veryfront/chat/message-prep.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

describe("Dialpad contact search", () => {
  const dialpad = connectors.find((connector) => connector.name === "dialpad")!;
  const search = dialpad.tools.find((tool) => tool.id === "dialpad__search_contacts");

  it("exposes optional filters as a read without requesting additional scopes", () => {
    assertExists(search?.endpoint);
    assertEquals(dialpad.auth.scopes, ["offline_access"]);
    const definition = toolDefinition({ ...search, id: search.id! }, search.endpoint, []);
    assertEquals(definition.annotations, { readOnlyHint: true, destructiveHint: false });
    assertEquals(definition.parameters.required ?? [], []);
    const fields = definition.parameters.properties as Record<string, { type: string }>;
    assertEquals(Object.keys(fields).sort(), [
      "cursor",
      "email",
      "external_id",
      "external_scope",
      "external_service",
      "group_key",
      "limit",
      "name",
      "phone",
    ]);
    for (const [key, field] of Object.entries(fields)) {
      assertEquals(field.type, key === "limit" ? "number" : "string", key);
    }
  });

  it("keeps all matches and follows the cursor even when the next page omits items", async () => {
    assertExists(search?.endpoint);
    const filters = {
      phone: "+14155550123",
      email: "pat+sales@example.org",
      name: "Pat L",
      group_key: "Office:123",
      external_id: "A&B",
      external_service: "salesforce",
      external_scope: "org/8",
    };
    const cursor = "a+/=b";
    const first = {
      items: [{ id: "1", phones: [filters.phone] }, { id: "2", phones: [filters.phone] }],
      cursor,
    };
    for (const [paging, response] of [[{}, first], [{ cursor }, { cursor: "more" }]] as const) {
      const result = await executeLocalIntegrationEndpoint({
        connectorName: "dialpad",
        toolId: search.id!,
        endpoint: search.endpoint,
        args: { ...filters, limit: 2, ...paging },
        authHeaders: {},
        allowedOrigin: "https://dialpad.com",
        transport: (request) => {
          const url = new URL(request.url);
          assertEquals(url.origin + url.pathname, "https://dialpad.com/api/v2/contacts/search");
          assertEquals(request.init.method, "GET");
          assertEquals(request.init.body, undefined);
          assertEquals(Object.fromEntries(url.searchParams), { ...filters, limit: "2", ...paging });
          return Promise.resolve(Response.json(response));
        },
      });
      assertEquals(result, response);
    }
  });

  it("classifies lookups, contact writes and outbound SMS separately", () => {
    const kinds = Object.fromEntries(
      dialpad.tools.map((tool) => [tool.id, [tool.kind, tool.requiresWrite]]),
    );
    assertEquals(kinds, {
      dialpad__list_contacts: ["read", false],
      dialpad__search_contacts: ["read", false],
      dialpad__get_contact: ["read", false],
      dialpad__create_contact: ["write", true],
      dialpad__update_contact: ["write", true],
      dialpad__list_users: ["read", false],
      dialpad__send_sms: ["destructive", true],
    });
  });

  it("retains contact IDs and the continuation token in compacted history", () => {
    const toolName = "dialpad__search_contacts";
    const contact = {
      id: "c1",
      display_name: "Pat Lee",
      emails: ["pat@example.org"],
      phones: ["+14155550123"],
    };
    const cursor = "a+/=b";
    const masked = maskOldToolOutputs([
      { role: "user", content: "Find Pat" },
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "search", toolName, input: { name: "Pat" } }],
      },
      {
        role: "tool",
        content: [{
          type: "tool-result",
          toolCallId: "search",
          toolName,
          output: {
            type: "json",
            value: { items: [{ ...contact, job_title: "Manager ".repeat(100) }], cursor },
          },
        }],
      },
      { role: "user", content: "Continue the search" },
    ])[2];
    if (masked?.role !== "tool" || masked.content[0]?.output.type !== "text") {
      throw new Error("Expected compacted search results");
    }
    const summary = JSON.parse(masked.content[0].output.value);
    assertEquals(summary.contacts, [contact]);
    assertEquals(summary.cursor, cursor);
  });
});
