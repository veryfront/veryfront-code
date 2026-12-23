import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";

function tool(connector: string, id: string) {
  const found = connectors.find((c) => c.name === connector)?.tools.find((t) =>
    t.id === `${connector}__${id}`
  );
  assertExists(found);
  assertEquals(found.requiresWrite, false);
  assertExists(found.endpoint);
  return found;
}

describe("cloud connector read requests", () => {
  const cases = [
    {
      connector: "azure",
      id: "get_resource_metrics",
      method: "GET",
      path:
        "/subscriptions/sub/resourceGroups/group/providers/Microsoft.Compute/virtualMachines/vm/providers/Microsoft.Insights/metrics",
      args: {
        subscriptionId: "sub",
        resourceGroupName: "group",
        resourceProvider: "Microsoft.Compute",
        resourceType: "virtualMachines",
        resourceName: "vm",
        metricnames: "Percentage CPU",
      },
      query: ["metricnames", "Percentage CPU"],
      body: undefined,
    },
    {
      connector: "azure",
      id: "list_activity_logs",
      method: "GET",
      path: "/subscriptions/sub/providers/Microsoft.Insights/eventtypes/management/values",
      args: { subscriptionId: "sub", "$filter": "eventTimestamp ge '2026-12-01T00:00:00Z'" },
      query: ["$filter", "eventTimestamp ge '2026-12-01T00:00:00Z'"],
      body: undefined,
    },
    {
      connector: "azure",
      id: "query_resources",
      method: "POST",
      path: "/providers/Microsoft.ResourceGraph/resources",
      args: {
        query: "Resources | project id",
        subscriptions: ["sub"],
        options: { "$skipToken": "next" },
      },
      query: ["api-version", "2024-04-01"],
      body: {
        query: "Resources | project id",
        subscriptions: ["sub"],
        options: { "$skipToken": "next" },
      },
    },
    {
      connector: "azure",
      id: "query_cost",
      method: "POST",
      path: "/subscriptions/sub/providers/Microsoft.CostManagement/query",
      args: {
        subscriptionId: "sub",
        type: "ActualCost",
        timeframe: "MonthToDate",
        dataset: { granularity: "Daily" },
      },
      query: ["api-version", "2025-03-01"],
      body: { type: "ActualCost", timeframe: "MonthToDate", dataset: { granularity: "Daily" } },
    },
    {
      connector: "google-chat",
      id: "search_messages",
      method: "POST",
      path: "/v1/spaces/-/messages:search",
      args: { filter: 'budget space.name = "spaces/AAA"', pageToken: "next", pageSize: 10 },
      query: undefined,
      body: { filter: 'budget space.name = "spaces/AAA"', pageToken: "next", pageSize: 10 },
    },
  ];
  for (const c of cases) {
    it(`executes ${c.connector} ${c.id} as a read and preserves continuation data`, async () => {
      const spec = tool(c.connector, c.id);
      const origin = c.connector === "azure"
        ? "https://management.azure.com"
        : "https://chat.googleapis.com";
      const fixture = {
        value: [],
        results: [],
        nextLink: "https://management.azure.com/next",
        nextPageToken: "next",
        properties: { columns: [], rows: [] },
        data: [],
        "$skipToken": "next",
      };
      const result = await executeLocalIntegrationEndpoint({
        connectorName: c.connector,
        toolId: spec.id!,
        endpoint: spec.endpoint!,
        args: c.args,
        authHeaders: {},
        allowedOrigin: origin,
        transport: (request) => {
          const url = new URL(request.url);
          assertEquals(url.pathname, c.path);
          assertEquals(request.init.method, c.method);
          if (c.query) assertEquals(url.searchParams.get(c.query[0]), c.query[1]);
          assertEquals(
            request.init.body ? JSON.parse(request.init.body as string) : undefined,
            c.body,
          );
          return Promise.resolve(Response.json(fixture));
        },
      });
      assertEquals(result, fixture);
    });
  }
});
