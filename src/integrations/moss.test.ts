import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

const moss = connectors.find((connector) => connector.name === "moss");
const page = { page: 2, page_size: 10, sort: "-name" };
const ids = ["first", "second"];
const cases: {
  name: string;
  path: string;
  pathParams?: string[];
  query?: Record<string, unknown>;
}[] = [
  {
    name: "list_users",
    path: "users",
    query: { ...page, id: ids, status: ["ACTIVE", "INVITED"], role: ["ADMIN", "EMPLOYEE"] },
  },
  { name: "get_user", path: "users", pathParams: ["userId"] },
  {
    name: "list_teams",
    path: "teams",
    query: { ...page, id: ids, department_id: ids, status: "ACTIVE" },
  },
  { name: "get_team", path: "teams", pathParams: ["teamId"] },
  { name: "list_departments", path: "departments", query: { ...page, id: ids } },
  { name: "get_department", path: "departments", pathParams: ["departmentId"] },
  { name: "list_dimensions", path: "dimensions" },
  { name: "get_dimension", path: "dimensions", pathParams: ["dimensionId"] },
  {
    name: "list_dimension_items",
    path: "dimensions/{dimensionId}/items",
    pathParams: ["dimensionId"],
    query: {
      ...page,
      sort: "-update_time",
      id: "first,second",
      status: "ACTIVE",
      create_date__gte: "2026-01-01",
      create_date__lte: "2026-01-31",
      update_date__gte: "2026-02-01",
      update_date__lte: "2026-02-28",
    },
  },
  {
    name: "get_dimension_item",
    path: "dimensions/{dimensionId}/items",
    pathParams: ["dimensionId", "dimensionItemId"],
  },
  {
    name: "list_payment_terms",
    path: "payment-terms",
    query: { ...page, sort: "-number", id: ids, status: ["ACTIVE", "ARCHIVED"] },
  },
  { name: "get_payment_term", path: "payment-terms", pathParams: ["paymentTermId"] },
  { name: "get_supplier", path: "suppliers", pathParams: ["supplierId"] },
  { name: "get_tax_rate", path: "tax-rates", pathParams: ["taxRateId"] },
];

describe("Moss reads", () => {
  it("keeps the existing read scope and declares read-only tools", () => {
    assert(moss);
    assertEquals(moss.auth.scopes, ["read"]);
    assertEquals(moss.auth.grantType, "client_credentials");
    assertEquals(moss.auth.tokenUrl, "https://public-api.getmoss.com/oauth2/token");
    for (const tool of moss.tools) {
      assertEquals(tool.kind, "read", tool.id);
      assertEquals(tool.requiresWrite, false, tool.id);
    }
  });

  for (const { name, path, pathParams = [], query = {} } of cases) {
    it(`executes ${name} with Moss paths, filters and response envelopes`, async () => {
      const toolId = `moss__${name}`;
      const tool = moss?.tools.find((candidate) => candidate.id === toolId);
      assert(tool?.endpoint, `Missing ${toolId}`);
      const endpoint = tool.endpoint;
      assertEquals(toolDefinition({ ...tool, id: toolId }, endpoint, []).annotations, {
        readOnlyHint: true,
        destructiveHint: false,
      });
      const args: Record<string, unknown> = { ...query };
      let expectedPath = `/v1/${path}`;
      for (const key of pathParams) {
        args[key] = "record /+?";
        const encoded = encodeURIComponent(String(args[key]));
        expectedPath = expectedPath.includes(`{${key}}`)
          ? expectedPath.replace(`{${key}}`, encoded)
          : `${expectedPath}/${encoded}`;
      }
      const result = {
        data: name.startsWith("list_") ? [{ id: "record" }] : { id: "record" },
        meta: { pagination: { page: 2, pageSize: 10, total: 25 } },
      };
      let calls = 0;
      const invoke = (input: Record<string, unknown>, expectedQuery = query) =>
        executeLocalIntegrationEndpoint({
          connectorName: "moss",
          toolId,
          endpoint,
          args: input,
          authHeaders: { Authorization: "Bearer fixture-token" },
          allowedOrigin: "https://public-api.getmoss.com",
          transport: ({ url, init }) => {
            calls++;
            assertEquals(init.method, "GET");
            assertEquals(init.body, undefined);
            assertEquals(new Headers(init.headers).get("Authorization"), "Bearer fixture-token");
            assertEquals(url.pathname, expectedPath);
            assertEquals(
              [...url.searchParams].sort(),
              Object.entries(expectedQuery).flatMap(([key, value]) =>
                (Array.isArray(value) ? value : [value]).map((item) => [key, String(item)])
              ).sort(),
            );
            return Promise.resolve(Response.json(result));
          },
        });
      assertEquals(await invoke(args), result);
      assertEquals(calls, 1);
      for (const key of pathParams) {
        const missing = { ...args };
        delete missing[key];
        await assertRejects(() => invoke(missing), Error, `"${key}" is required`);
        await assertRejects(
          () => invoke({ ...args, [key]: 1 }),
          Error,
          `"${key}" must have type "string"`,
        );
      }
      assertEquals(calls, 1);
      if (Object.keys(query).length) {
        assertEquals(
          await invoke(Object.fromEntries(pathParams.map((key) => [key, args[key]])), {}),
          result,
        );
      }
      if (name === "list_dimensions") assertEquals(endpoint.params ?? {}, {});
    });
  }
});
