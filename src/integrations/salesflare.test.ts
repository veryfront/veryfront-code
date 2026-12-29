import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

// Contract: https://api.salesflare.com/openapi.json
const cases = [
  [
    "get_opportunity",
    "GET",
    "/opportunities/42",
    {
      "opportunityId": 42,
    },
    null,
  ],
  [
    "create_opportunity",
    "POST",
    "/opportunities",
    {
      "account": 42,
      "name": "Test",
      "stage": 7,
      "value": 50,
    },
    {
      "account": 42,
      "name": "Test",
      "stage": 7,
      "value": 50,
    },
  ],
  [
    "update_opportunity",
    "PUT",
    "/opportunities/42",
    {
      "opportunityId": 42,
      "stage": 8,
    },
    {
      "stage": 8,
    },
  ],
  [
    "get_account",
    "GET",
    "/accounts/42",
    {
      "accountId": 42,
    },
    null,
  ],
  [
    "update_account",
    "PUT",
    "/accounts/42",
    {
      "accountId": 42,
      "name": "Updated",
    },
    {
      "name": "Updated",
    },
  ],
  [
    "list_tasks",
    "GET",
    "/tasks",
    {
      "limit": 10,
      "offset": 20,
    },
    null,
  ],
  [
    "create_task",
    "POST",
    "/tasks",
    {
      "description": "Test task",
      "assignees": [
        7,
      ],
      "account": 42,
    },
    {
      "description": "Test task",
      "assignees": [
        7,
      ],
      "account": 42,
    },
  ],
  [
    "update_task",
    "PUT",
    "/tasks/42",
    {
      "taskId": 42,
      "completed": true,
    },
    {
      "completed": true,
    },
  ],
  [
    "create_note",
    "POST",
    "/messages",
    {
      "account": 42,
      "body": "Test note",
    },
    {
      "account": 42,
      "body": "Test note",
    },
  ],
  [
    "update_note",
    "PUT",
    "/messages/42",
    {
      "messageId": 42,
      "account": 43,
      "body": "Updated note",
    },
    {
      "account": 43,
      "body": "Updated note",
    },
  ],
  [
    "get_account_feed",
    "GET",
    "/accounts/42/feed",
    {
      "accountId": 42,
      "before": "2026-01-01",
      "limit": 10,
    },
    null,
  ],
  [
    "list_account_messages",
    "GET",
    "/accounts/42/messages",
    {
      "accountId": 42,
      "after": "2026-01-01",
      "limit": 10,
    },
    null,
  ],
  [
    "list_pipelines",
    "GET",
    "/pipelines",
    {
      "search": "Test",
    },
    null,
  ],
  [
    "list_stages",
    "GET",
    "/stages",
    {
      "pipeline.id": 42,
    },
    null,
  ],
] as const;

describe("Salesflare high-priority operations", () => {
  const connector = connectors.find((c) => c.name === "salesflare")!;
  for (const [id, method, path, args, body] of cases) {
    it(`executes ${id} with the provider request contract`, async () => {
      const spec = connector.tools.find((t) => t.id === `salesflare__${id}`);
      assertExists(spec?.endpoint);
      const fixture = [{ id: 42, description: "Test fixture" }];
      const result = await executeLocalIntegrationEndpoint({
        connectorName: "salesflare",
        toolId: spec.id!,
        endpoint: spec.endpoint,
        args,
        authHeaders: {},
        allowedOrigin: "https://api.salesflare.com",
        transport: (request) => {
          const url = new URL(request.url);
          assertEquals(url.pathname, path);
          assertEquals(request.init.method, method);
          if (method === "GET") {
            for (const [key, value] of Object.entries(args)) {
              if (key !== "accountId" && key !== "opportunityId") {
                assertEquals(url.searchParams.get(key), String(value));
              }
            }
          }
          assertEquals(request.init.body ? JSON.parse(request.init.body as string) : null, body);
          return Promise.resolve(Response.json(fixture));
        },
      });
      assertEquals(result, fixture);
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
  it("rejects undeclared notification inputs on internal notes", async () => {
    const tool = connector.tools.find((t) => t.id === "salesflare__create_note")!;
    assertExists(tool?.endpoint);
    await assertRejects(
      () =>
        executeLocalIntegrationEndpoint({
          connectorName: "salesflare",
          toolId: tool.id!,
          endpoint: tool.endpoint!,
          args: { account: 42, body: "Test note", mentions: [7] },
          authHeaders: {},
          allowedOrigin: "https://api.salesflare.com",
          transport: () => {
            throw new Error("Undeclared input must not reach Salesflare");
          },
        }),
      Error,
      "not declared",
    );
  });
});
