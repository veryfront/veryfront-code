import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

// Contract: https://developer.close.com/openapi.json
const cases = [
  ["list_lead_statuses", "GET", "/status/lead/", {}, undefined],
  ["list_opportunity_statuses", "GET", "/status/opportunity/", {}, undefined],
  ["list_pipelines", "GET", "/pipeline/", {}, undefined],
  ["get_contact", "GET", "/contact/contact_test/", { contactId: "contact_test" }, undefined],
  ["create_contact", "POST", "/contact/", {
    lead_id: "lead_test",
    name: "Test Contact",
    emails: [{ email: "test@example.com" }],
  }, { lead_id: "lead_test", name: "Test Contact", emails: [{ email: "test@example.com" }] }],
  ["update_contact", "PUT", "/contact/contact_test/", {
    contactId: "contact_test",
    title: "Engineer",
  }, { title: "Engineer" }],
  ["get_opportunity", "GET", "/opportunity/oppo_test/", { opportunityId: "oppo_test" }, undefined],
  ["update_opportunity", "PUT", "/opportunity/oppo_test/", {
    opportunityId: "oppo_test",
    status_id: "stat_test",
    value: 100,
  }, { status_id: "stat_test", value: 100 }],
  ["list_tasks", "GET", "/task/", { _skip: 25 }, undefined],
  ["get_task", "GET", "/task/task_test/", { taskId: "task_test" }, undefined],
  ["create_task", "POST", "/task/", { lead_id: "lead_test", text: "Follow up" }, {
    _type: "lead",
    disable_notification: true,
    lead_id: "lead_test",
    text: "Follow up",
  }],
  ["update_task", "PUT", "/task/task_test/", { taskId: "task_test", is_complete: true }, {
    is_complete: true,
  }],
  ["list_activities", "GET", "/activity/", { _skip: 25 }, undefined],
  ["list_notes", "GET", "/activity/note/", { _skip: 25 }, undefined],
  ["create_note", "POST", "/activity/note/", { lead_id: "lead_test", note: "Test note" }, {
    lead_id: "lead_test",
    note: "Test note",
  }],
  ["list_calls", "GET", "/activity/call/", { _skip: 25 }, undefined],
  ["log_call", "POST", "/activity/call/", { lead_id: "lead_test", note: "Test call" }, {
    source: "External",
    lead_id: "lead_test",
    note: "Test call",
  }],
  ["search", "POST", "/data/search/", {
    query: { type: "object_type", object_type: "lead" },
    cursor: "page-2",
  }, { query: { type: "object_type", object_type: "lead" }, cursor: "page-2", _limit: 25 }],
  ["list_lead_custom_fields", "GET", "/custom_field/lead/", { _skip: 25 }, undefined],
  ["list_contact_custom_fields", "GET", "/custom_field/contact/", { _skip: 25 }, undefined],
  ["list_opportunity_custom_fields", "GET", "/custom_field/opportunity/", { _skip: 25 }, undefined],
] as const;

describe("Close high-priority operations", () => {
  const close = connectors.find((c) => c.name === "close")!;
  it("gives every array an item schema, including nested lead contacts", () => {
    const check = (schema: Record<string, unknown>) => {
      if (schema.type === "array") assertExists(schema.items);
      for (const value of Object.values(schema)) {
        if (value && typeof value === "object" && !Array.isArray(value)) {
          check(value as Record<string, unknown>);
        }
      }
    };
    for (const spec of close.tools) {
      check(
        toolDefinition({ ...spec, id: spec.id! }, spec.endpoint!, []).parameters as Record<
          string,
          unknown
        >,
      );
    }
  });
  it("exposes contact list replacement instructions to the model", () => {
    const spec = close.tools.find((t) => t.id === "close__update_contact")!;
    const schema = toolDefinition({ ...spec, id: spec.id! }, spec.endpoint!, []).parameters as {
      properties: Record<string, { description: string }>;
    };
    for (const key of ["emails", "phones", "urls"]) {
      const description = schema.properties[key]!.description;
      assertEquals(description.includes("replaces"), true);
      assertEquals(description.includes("Get Contact"), true);
      assertEquals(description.includes("full list"), true);
    }
  });
  for (const [id, method, path, args, body] of cases) {
    it(`executes ${id} with the provider contract`, async () => {
      const spec = close.tools.find((t) => t.id === `close__${id}`);
      assertExists(spec);
      assertExists(spec.endpoint);
      assertEquals(spec.kind, method === "GET" || id === "search" ? "read" : "write");
      assertEquals(spec.requiresWrite, spec.kind !== "read");
      const definition = toolDefinition({ ...spec, id: spec.id! }, spec.endpoint, []);
      assertEquals(definition.annotations?.readOnlyHint, spec.kind === "read");
      const fixture = { data: [{ id: "test" }], has_more: true, cursor: "page-3" };
      const result = await executeLocalIntegrationEndpoint({
        connectorName: "close",
        toolId: spec.id!,
        endpoint: spec.endpoint,
        args,
        authHeaders: {},
        allowedOrigin: "https://api.close.com",
        transport: (request) => {
          const url = new URL(request.url);
          assertEquals(url.pathname, `/api/v1${path}`);
          assertEquals(request.init.method, method);
          if ("_skip" in args) assertEquals(url.searchParams.get("_skip"), "25");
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
  for (
    const [id, overrides, pinned] of [
      ["log_call", { source: "Close.io" }, { source: "External" }],
      ["create_task", { _type: "outgoing_call", disable_notification: false }, {
        _type: "lead",
        disable_notification: true,
      }],
    ] as const
  ) {
    it(`pins safety fields for ${id} even with caller overrides`, async () => {
      const spec = close.tools.find((t) => t.id === `close__${id}`)!;
      const definition = toolDefinition({ ...spec, id: spec.id! }, spec.endpoint!, []);
      const properties =
        (definition.parameters as { properties: Record<string, unknown> }).properties;
      for (const key of Object.keys(pinned)) assertEquals(properties[key], undefined);
      await executeLocalIntegrationEndpoint({
        connectorName: "close",
        toolId: spec.id!,
        endpoint: spec.endpoint!,
        args: {
          lead_id: "lead_test",
          ...(id === "create_task" ? { text: "Follow up" } : {}),
          ...overrides,
        },
        authHeaders: {},
        allowedOrigin: "https://api.close.com",
        transport: (request) => {
          const body = JSON.parse(request.init.body as string);
          for (const [key, value] of Object.entries(pinned)) assertEquals(body[key], value);
          return Promise.resolve(Response.json({ id: "test" }));
        },
      });
    });
  }
  it("classifies existing tools too and fixes logging to external calls and silent tasks", () => {
    for (const t of close.tools) assertEquals(t.kind, t.requiresWrite ? "write" : "read");
    const call = close.tools.find((t) => t.id === "close__log_call")!;
    assertEquals(call.endpoint?.body?.source?.fixed, true);
    const task = close.tools.find((t) => t.id === "close__create_task")!;
    assertEquals(task.endpoint?.body?._type?.fixed, true);
    assertEquals(task.endpoint?.body?.disable_notification?.fixed, true);
  });
});
