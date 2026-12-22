import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "#veryfront/integrations/_data.ts";
import { executeLocalIntegrationEndpoint } from "#veryfront/integrations/local-endpoint-executor.ts";

import { getCatalogToolDefinition } from "#veryfront/integrations/catalog-tool-definition.ts";

const additions = [
  "update_issue",
  "add_comment",
  "list_comments",
  "list_activity",
  "list_events",
  "get_event",
  "list_suspect_commits",
  "list_tag_values",
  "list_releases",
  "get_release",
  "search_events",
];
const connector = connectors.find((c) => c.name === "sentry")!;

describe("Sentry incident response coverage", () => {
  for (const id of additions) {
    it(`exposes ${id} with an executable endpoint`, () => {
      const tool = connector.tools.find((t) => t.id === `sentry__${id}`);
      assert(tool?.endpoint, `Missing sentry__${id}`);
      assertEquals(tool.requiresWrite, ["update_issue", "add_comment"].includes(id));
      assertEquals(tool.kind, tool.requiresWrite ? "write" : "read");
      assertEquals(getCatalogToolDefinition(`sentry__${id}`)?.annotations, {
        readOnlyHint: !tool.requiresWrite,
        destructiveHint: false,
      });
    });
  }

  it("routes issue updates without destructive or sharing fields", async () => {
    const endpoint = connector.tools.find((t) => t.id === "sentry__update_issue")?.endpoint;
    assert(endpoint, "Missing issue update");
    for (const field of ["merge", "discard", "isPublic"]) assert(!(field in (endpoint.body ?? {})));
    const args = {
      organizationSlug: "example",
      issueId: "123",
      assignedTo: "team:42",
      priority: "high",
      hasSeen: false,
      isBookmarked: false,
      isSubscribed: false,
      status: "unresolved",
    };
    let calls = 0;
    await executeLocalIntegrationEndpoint({
      endpoint,
      args,
      authHeaders: {},
      allowedOrigin: "https://sentry.io",
      connectorName: "sentry",
      toolId: "sentry__update_issue",
      transport: (request) => {
        calls++;
        assertEquals(request.url.href, "https://sentry.io/api/0/organizations/example/issues/123/");
        assertEquals(request.init.method, "PUT");
        const { organizationSlug: _org, issueId: _issue, ...body } = args;
        assertEquals(JSON.parse(request.init.body as string), body);
        return Promise.resolve(Response.json({ id: "123" }));
      },
    });
    assertEquals(calls, 1);
  });

  it("keeps repeated Discover fields and environment filters", async () => {
    const endpoint = connector.tools.find((t) => t.id === "sentry__search_events")?.endpoint;
    assert(endpoint, "Missing organization event search");
    await executeLocalIntegrationEndpoint({
      endpoint,
      args: {
        organizationSlug: "example",
        field: ["count()", "project"],
        environment: ["staging", "test"],
        query: "level:error",
        statsPeriod: "24h",
      },
      authHeaders: {},
      allowedOrigin: "https://sentry.io",
      connectorName: "sentry",
      toolId: "sentry__search_events",
      transport: (request) => {
        const url = new URL(request.url);
        assertEquals(url.searchParams.getAll("field"), ["count()", "project"]);
        assertEquals(url.searchParams.getAll("environment"), ["staging", "test"]);
        return Promise.resolve(Response.json({ data: [] }));
      },
    });
  });
});
