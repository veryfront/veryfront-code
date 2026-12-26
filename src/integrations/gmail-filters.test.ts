import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { getConnector } from "./index.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";

const filtersUrl = "https://gmail.googleapis.com/gmail/v1/users/me/settings/filters";
const rule = {
  criteria: { from: "news@example.com", hasAttachment: true },
  action: { addLabelIds: ["Label_1"], removeLabelIds: ["INBOX"] },
};
const filter = { id: "filter_1", ...rule };

async function callFilter(
  operation: string,
  args: Record<string, unknown>,
  method: string,
  url: string,
  result: unknown,
) {
  const toolId = "gmail__" + operation;
  const tool = getConnector("gmail")?.tools.find((item) => item.id === toolId);
  assertExists(tool?.endpoint, toolId);
  assertEquals(tool.kind, method === "GET" ? "read" : "write");
  assertEquals(tool.requiresWrite, method !== "GET");
  const requests: unknown[] = [];
  const response = await executeLocalIntegrationEndpoint({
    connectorName: "gmail",
    toolId,
    endpoint: tool.endpoint,
    args,
    authHeaders: {},
    allowedOrigin: "https://gmail.googleapis.com",
    transport: ({ url, init }) => {
      requests.push([init.method, url.href, init.body ? JSON.parse(String(init.body)) : undefined]);
      return Promise.resolve(
        result === null ? new Response(null, { status: 204 }) : Response.json(result),
      );
    },
  });
  assertEquals(requests, [[method, url, method === "POST" ? rule : undefined]]);
  assertEquals(response, result);
}

describe("Gmail filters", () => {
  it("lists filters for the connected mailbox", async () => {
    await callFilter("list_filters", {}, "GET", filtersUrl, { filter: [filter] });
  });

  it("gets one filter by ID", async () => {
    await callFilter(
      "get_filter",
      { filterId: filter.id },
      "GET",
      filtersUrl + "/filter_1",
      filter,
    );
  });

  it("creates a filter with nested criteria and label actions", async () => {
    await callFilter("create_filter", rule, "POST", filtersUrl, filter);
  });

  it("accepts an empty response when deleting a filter", async () => {
    await callFilter(
      "delete_filter",
      { filterId: filter.id },
      "DELETE",
      filtersUrl + "/filter_1",
      null,
    );
  });

  it("declares settings access separately from the default Gmail grant", () => {
    assertEquals(getConnector("gmail")?.auth?.optionalScopes, [
      "https://www.googleapis.com/auth/gmail.settings.basic",
    ]);
  });

  it("rejects empty criteria, empty actions and external forwarding before sending", async () => {
    const endpoint = getConnector("gmail")?.tools.find((t) => t.id === "gmail__create_filter")
      ?.endpoint;
    assertExists(endpoint);
    let calls = 0;
    for (
      const args of [
        { ...rule, criteria: {} },
        { ...rule, action: {} },
        { ...rule, action: { ...rule.action, forward: "test@example.com" } },
      ]
    ) {
      await assertRejects(() =>
        executeLocalIntegrationEndpoint({
          connectorName: "gmail",
          toolId: "gmail__create_filter",
          endpoint,
          args,
          authHeaders: {},
          allowedOrigin: "https://gmail.googleapis.com",
          transport: () => {
            calls++;
            return Promise.resolve(Response.json({}));
          },
        })
      );
    }
    assertEquals(calls, 0);
  });
});
