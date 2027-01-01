import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { maskOldToolOutputs } from "#veryfront/chat/message-prep.ts";
import type { ProviderModelMessage } from "#veryfront/chat/types.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

// Contract: https://api.attio.com/openapi/api
const ORIGIN = "https://api.attio.com";
const RECORD = "891dcbfc-9141-415d-9b2a-2238a6cc012d";
const connector = connectors.find((candidate) => candidate.name === "attio")!;
const spec = (id: string) => connector.tools.find((tool) => tool.id === `attio__${id}`)!;

type Case = readonly [
  id: string,
  method: string,
  path: string,
  args: Record<string, unknown>,
  query: Record<string, string>,
  body: unknown,
];

const values = { email_addresses: [{ email_address: "ada@example.com" }] };

const cases: Case[] = [
  [
    "search_records",
    "POST",
    "/v2/objects/records/search",
    { query: "ada", objects: ["people", "companies"], limit: 10 },
    {},
    {
      query: "ada",
      objects: ["people", "companies"],
      limit: 10,
      request_as: { type: "workspace" },
    },
  ],
  [
    "assert_record",
    "PUT",
    "/v2/objects/people/records",
    {
      object: "people",
      matching_attribute: "email_addresses",
      multiselect_values: "add",
      data: { values },
    },
    { matching_attribute: "email_addresses", multiselect_values: "add" },
    { data: { values } },
  ],
  [
    "delete_record",
    "DELETE",
    `/v2/objects/people/records/${RECORD}`,
    {
      object: "people",
      recordId: RECORD,
    },
    {},
    null,
  ],
  ["get_object", "GET", "/v2/objects/deals", { object: "deals" }, {}, null],
  [
    "list_object_attributes",
    "GET",
    "/v2/objects/deals/attributes",
    { object: "deals", limit: 50, offset: 50, show_archived: true },
    { limit: "50", offset: "50", show_archived: "true" },
    null,
  ],
  [
    "list_record_attribute_values",
    "GET",
    `/v2/objects/deals/records/${RECORD}/attributes/stage/values`,
    { object: "deals", recordId: RECORD, attribute: "stage", show_historic: true },
    { show_historic: "true" },
    null,
  ],
  ["get_list", "GET", "/v2/lists/sales", { list: "sales" }, {}, null],
];

function execute(id: string, args: Record<string, unknown>) {
  const tool = spec(id);
  return executeLocalIntegrationEndpoint({
    connectorName: "attio",
    toolId: tool.id!,
    endpoint: tool.endpoint!,
    args,
    authHeaders: {},
    allowedOrigin: ORIGIN,
    transport: () => {
      throw new Error("An invalid request must not reach Attio");
    },
  });
}

const parameters = (id: string) =>
  toolDefinition({ ...spec(id), id: spec(id).id! }, spec(id).endpoint!, []).parameters as {
    properties: Record<string, Record<string, unknown>>;
    required?: string[];
  };

describe("attio record, object and list operations", () => {
  for (const [id, method, path, args, query, body] of cases) {
    it(`executes ${id} with the provider request contract`, async () => {
      const tool = spec(id);
      assertExists(tool?.endpoint);
      const fixture = { data: { id: "fixture" } };
      await executeLocalIntegrationEndpoint({
        connectorName: "attio",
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
          assertEquals(Object.fromEntries(url.searchParams), query);
          assertEquals(request.init.body ? JSON.parse(request.init.body as string) : null, body);
          return Promise.resolve(Response.json(fixture));
        },
      });
    });
  }

  it("declares explicit kinds, with only record deletion marked destructive", () => {
    for (const tool of connector.tools) {
      const plain = tool.requiresWrite ? "write" : "read";
      const expected = tool.id === "attio__delete_record" ? "destructive" : plain;
      assertEquals(tool.kind, expected, tool.id);
      const annotations = toolDefinition({ ...tool, id: tool.id! }, tool.endpoint!, []).annotations;
      assertEquals(annotations?.readOnlyHint, !tool.requiresWrite, tool.id);
    }
  });

  it("searches as the workspace without exposing request_as", () => {
    const schema = parameters("search_records");
    assertEquals(Object.keys(schema.properties).includes("request_as"), false);
    assertEquals([...schema.required ?? []].sort(), ["objects", "query"]);
  });

  it("keeps the connection's existing OAuth scopes", () => {
    assertEquals(connector.auth.type, "oauth2");
    assertEquals(connector.auth.type === "oauth2" ? connector.auth.scopes : [], [
      "object_configuration:read",
      "record_permission:read-write",
      "list_configuration:read",
    ]);
  });

  it("rejects a search without an object before transport", async () => {
    await assertRejects(
      () => execute("search_records", { query: "ada", objects: [] }),
      Error,
      '"objects" does not match its input schema',
    );
  });

  it("rejects an upsert without a matching attribute before transport", async () => {
    await assertRejects(
      () => execute("assert_record", { object: "people", data: { values } }),
      Error,
      "matching_attribute",
    );
  });

  it("warns that an upsert replaces multiselect values unless told to add", () => {
    const { properties } = parameters("assert_record");
    assertEquals(String(properties.data?.description).includes("multiselect_values is add"), true);
    assertEquals(properties.multiselect_values?.pattern, "^(replace|add)$");
  });

  it("rejects an unknown multiselect mode before transport", async () => {
    await assertRejects(
      () =>
        execute("assert_record", {
          object: "people",
          matching_attribute: "email_addresses",
          multiselect_values: "merge",
          data: { values },
        }),
      Error,
      '"multiselect_values" does not match its allowed pattern',
    );
  });

  it("retains record IDs and object slugs in a compacted search result", () => {
    const results = [{
      id: { workspace_id: "w", object_id: "o", record_id: RECORD },
      record_text: "Ada Lovelace",
      object_slug: "people",
    }];
    const messages: ProviderModelMessage[] = [
      { role: "user", content: "Find Ada" },
      {
        role: "assistant",
        content: [{
          type: "tool-call",
          toolCallId: "search",
          toolName: "attio__search_records",
          input: {},
        }],
      },
      {
        role: "tool",
        content: [{
          type: "tool-result",
          toolCallId: "search",
          toolName: "attio__search_records",
          output: { type: "json", value: { data: results, debug: "x ".repeat(2000) } },
        }],
      },
      { role: "user", content: "Continue" },
    ];
    const masked = maskOldToolOutputs(messages)[2];
    if (masked?.role !== "tool" || masked.content[0]?.output.type !== "text") {
      throw new Error("Expected a compact historical tool result");
    }
    const summary = JSON.parse(masked.content[0].output.value);
    assertEquals(summary.records, results);
    assertEquals(summary.debug, undefined);
  });
});
