import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";

const connector = connectors.find((candidate) => candidate.name === "fireflies")!;

const queries = [
  {
    id: "list_askfred_threads",
    field: "askfred_threads",
    selection: "id title transcript_id user_id created_at",
    variable: "transcriptId",
    signature: "query($transcriptId: String)",
    argument: "(transcript_id: $transcriptId)",
    required: false,
  },
  {
    id: "get_askfred_thread",
    field: "askfred_thread",
    selection:
      "messages { id thread_id query answer suggested_queries status created_at updated_at }",
    variable: "threadId",
    signature: "query($threadId: String!)",
    argument: "(id: $threadId)",
    required: true,
  },
  {
    id: "list_contacts",
    field: "contacts",
    selection: "email name picture last_meeting_date",
  },
  {
    id: "list_channels",
    field: "channels",
    selection: "members { user_id email name }",
  },
  {
    id: "list_active_meetings",
    field: "active_meetings",
    selection: "id title organizer_email meeting_link start_time end_time privacy state",
  },
];

describe("Fireflies GraphQL catalog", () => {
  for (const spec of queries) {
    it("declares the provider read contract for " + spec.id, () => {
      const tool = connector.tools.find((candidate) => candidate.id === "fireflies__" + spec.id);
      assertExists(tool);
      const endpoint = tool.endpoint;
      assertExists(endpoint);
      assertEquals(endpoint.type, "graphql");
      assertEquals(endpoint.method, "POST");
      assertEquals(endpoint.url, "https://api.fireflies.ai/graphql");
      assertEquals(endpoint.response?.transform, spec.field);
      assertStringIncludes(endpoint.query ?? "", spec.signature ?? "query {");
      assertStringIncludes(endpoint.query ?? "", spec.field + (spec.argument ?? "") + " {");
      assertStringIncludes(endpoint.query ?? "", spec.selection);
      assertEquals(Object.keys(endpoint.params ?? {}), spec.variable ? [spec.variable] : []);
      if (spec.variable) {
        const param = endpoint.params?.[spec.variable];
        assertEquals(param?.in, "body");
        assertEquals(param?.type, "string");
        assertEquals(param?.required ?? false, spec.required);
      }
    });
  }

  it("classifies all ten operations as read-only queries", () => {
    assertEquals(connector.tools.length, 10);
    for (const tool of connector.tools) {
      assertEquals(tool.kind, "read", tool.id);
      assertEquals(tool.requiresWrite, false, tool.id);
      assertEquals(tool.endpoint?.query?.startsWith("query"), true, tool.id);
    }
  });
});
