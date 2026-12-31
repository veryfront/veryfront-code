import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

// Contract: https://developer.folk.app/schemas/2025-06-09.json
const COMPANY = "com_92346499-30bf-4278-ae8e-4aa3ae2ace2c";
const PERSON = "per_55175e81-9a52-4ac3-930e-82792c23499b";
const NOTE = "nte_14c18444-a0c7-459a-86b0-ccd70ebcd65c";
const TASK = "tsk_14c18444-a0c7-459a-86b0-ccd70ebcd65c";
const GROUP = "grp_5fa60242-0756-4e31-8cca-30c2c5ff1ac2";
const OBJECT = "obj_5fa60242-0756-4e31-8cca-30c2c5ff1ac2";

type Case = readonly [
  id: string,
  method: string,
  path: string,
  args: Record<string, unknown>,
  query: Record<string, string> | null,
  body: unknown,
];

const cases: readonly Case[] = [
  ["get_company", "GET", `/v1/companies/${COMPANY}`, { companyId: COMPANY }, null, null],
  [
    "update_company",
    "PATCH",
    `/v1/companies/${COMPANY}`,
    { companyId: COMPANY, name: "Acme", industry: null, urls: ["https://acme.com"] },
    null,
    { name: "Acme", industry: null, urls: ["https://acme.com"] },
  ],
  [
    "list_notes",
    "GET",
    "/v1/notes",
    { "entity.id": PERSON, query: "renewal", limit: 10, cursor: "c1" },
    { "entity.id": PERSON, query: "renewal", limit: "10", cursor: "c1" },
    null,
  ],
  ["get_note", "GET", `/v1/notes/${NOTE}`, { noteId: NOTE }, null, null],
  [
    "create_note",
    "POST",
    "/v1/notes",
    { entity: { id: PERSON }, visibility: "public", content: "Call notes" },
    null,
    { entity: { id: PERSON }, visibility: "public", content: "Call notes" },
  ],
  [
    "update_note",
    "PATCH",
    `/v1/notes/${NOTE}`,
    { noteId: NOTE, content: "Updated", visibility: "private" },
    null,
    { content: "Updated", visibility: "private" },
  ],
  [
    "list_tasks",
    "GET",
    "/v1/tasks",
    { onlyAssignedToMe: "true", limit: 5 },
    { onlyAssignedToMe: "true", limit: "5" },
    null,
  ],
  ["get_task", "GET", `/v1/tasks/${TASK}`, { taskId: TASK }, null, null],
  [
    "create_task",
    "POST",
    "/v1/tasks",
    {
      entity: { id: PERSON },
      title: "Follow up",
      dueAt: "2027-01-05",
      assignedUsers: [{ email: "owner@example.com" }],
    },
    null,
    {
      entity: { id: PERSON },
      title: "Follow up",
      dueAt: "2027-01-05",
      assignedUsers: [{ email: "owner@example.com" }],
    },
  ],
  [
    "update_task",
    "PATCH",
    `/v1/tasks/${TASK}`,
    { taskId: TASK, dueAt: "2027-01-06", dueTime: null, recurrenceFrequency: null },
    null,
    { dueAt: "2027-01-06", dueTime: null, recurrenceFrequency: null },
  ],
  [
    "mark_task_done",
    "POST",
    `/v1/tasks/${TASK}/mark-as-done`,
    { taskId: TASK, completedAt: "2027-01-05T09:00:00.000Z" },
    null,
    { completedAt: "2027-01-05T09:00:00.000Z" },
  ],
  [
    "list_objects",
    "GET",
    `/v1/groups/${GROUP}/Job%20Applications`,
    { groupId: GROUP, objectType: "Job Applications", limit: 20 },
    { limit: "20" },
    null,
  ],
  [
    "get_object",
    "GET",
    `/v1/groups/${GROUP}/Deals/${OBJECT}`,
    { groupId: GROUP, objectType: "Deals", objectId: OBJECT },
    null,
    null,
  ],
  [
    "create_object",
    "POST",
    `/v1/groups/${GROUP}/Deals`,
    {
      groupId: GROUP,
      objectType: "Deals",
      name: "Acme renewal",
      companies: [{ id: COMPANY }],
      customFieldValues: { Stage: "Won", Amount: 1200 },
    },
    null,
    {
      name: "Acme renewal",
      companies: [{ id: COMPANY }],
      customFieldValues: { Stage: "Won", Amount: 1200 },
    },
  ],
  [
    "update_object",
    "PATCH",
    `/v1/groups/${GROUP}/Deals/${OBJECT}`,
    { groupId: GROUP, objectType: "Deals", objectId: OBJECT, people: [{ id: PERSON }] },
    null,
    { people: [{ id: PERSON }] },
  ],
];

describe("folk high-priority operations", () => {
  const connector = connectors.find((c) => c.name === "folk")!;
  for (const [id, method, path, args, query, body] of cases) {
    it(`executes ${id} with the provider request contract`, async () => {
      const spec = connector.tools.find((t) => t.id === `folk__${id}`);
      assertExists(spec?.endpoint);
      const fixture = { data: { id: "fixture" } };
      const result = await executeLocalIntegrationEndpoint({
        connectorName: "folk",
        toolId: spec.id!,
        endpoint: spec.endpoint,
        args,
        authHeaders: {},
        allowedOrigin: "https://api.folk.app",
        transport: (request) => {
          const url = new URL(request.url);
          assertEquals(url.pathname, path);
          assertEquals(request.init.method, method);
          assertEquals(Object.fromEntries(url.searchParams), query ?? {});
          assertEquals(request.init.body ? JSON.parse(request.init.body as string) : null, body);
          return Promise.resolve(Response.json(fixture));
        },
      });
      assertEquals(result, fixture.data);
    });
  }

  it("declares kinds and item schemas for all operations", () => {
    const check = (schema: Record<string, unknown>) => {
      if (schema.type === "array") assertExists(schema.items);
      for (const value of Object.values(schema)) {
        if (value && typeof value === "object" && !Array.isArray(value)) {
          check(value as Record<string, unknown>);
        }
      }
    };
    for (const tool of connector.tools) {
      assertEquals(tool.kind, tool.requiresWrite ? "write" : "read");
      check(
        toolDefinition({ ...tool, id: tool.id! }, tool.endpoint!, []).parameters as Record<
          string,
          unknown
        >,
      );
    }
  });

  it("sends null only for fields that declare it clearable", async () => {
    const run = (id: string, args: Record<string, unknown>) => {
      const spec = connector.tools.find((t) => t.id === `folk__${id}`)!;
      return executeLocalIntegrationEndpoint({
        connectorName: "folk",
        toolId: spec.id!,
        endpoint: spec.endpoint!,
        args,
        authHeaders: {},
        allowedOrigin: "https://api.folk.app",
        transport: () => {
          throw new Error("An invalid null must not reach folk");
        },
      });
    };
    await assertRejects(
      () => run("update_task", { taskId: TASK, title: null }),
      Error,
      'must have type "string"',
    );
    await assertRejects(
      () => run("update_note", { noteId: NOTE, content: null }),
      Error,
      'must have type "string"',
    );
    const spec = connector.tools.find((t) => t.id === "folk__update_task")!;
    const parameters = toolDefinition({ ...spec, id: spec.id! }, spec.endpoint!, []).parameters as {
      properties: Record<string, { type: unknown }>;
    };
    assertEquals(parameters.properties.dueTime!.type, ["string", "null"]);
    assertEquals(parameters.properties.title!.type, "string");
    const bare = toolDefinition(
      { ...spec, id: spec.id! },
      {
        method: "PATCH",
        url: "https://api.folk.app/v1/tasks",
        body: { title: { type: "string", description: "Title", nullable: true } },
      },
      [],
    ).parameters as { properties: Record<string, { type: unknown }> };
    assertEquals(bare.properties.title!.type, ["string", "null"]);
  });
});
