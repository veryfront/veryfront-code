import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "#veryfront/integrations/_data.ts";
import { executeLocalIntegrationEndpoint } from "#veryfront/integrations/local-endpoint-executor.ts";

import { getCatalogToolDefinition } from "#veryfront/integrations/catalog-tool-definition.ts";
import { toolMayBeDestructive } from "#veryfront/agent/tool-approval-rules.ts";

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
      assertEquals(
        getCatalogToolDefinition(`sentry__${id}`)?.annotations,
        tool.requiresWrite
          ? { readOnlyHint: false }
          : { readOnlyHint: true, destructiveHint: false },
      );
      // Writes stay under `destructive: true` approval rules.
      assertEquals(
        toolMayBeDestructive(getCatalogToolDefinition(`sentry__${id}`)?.annotations),
        tool.requiresWrite,
      );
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
        assertEquals(url.searchParams.get("dataset"), "errors");
        return Promise.resolve(Response.json({ data: [] }));
      },
    });
  });

  it("exposes Sentry's supported event datasets, defaulting to errors", () => {
    const definition = getCatalogToolDefinition("sentry__search_events");
    const dataset = (definition?.parameters as {
      properties?: Record<string, { default?: unknown; pattern?: string }>;
    })?.properties?.dataset;
    assertEquals(dataset?.default, "errors");
    const pattern = new RegExp(dataset?.pattern ?? "");
    for (const ok of ["errors", "logs", "spans", "uptime_results"]) assert(pattern.test(ok), ok);
    for (const bad of ["discover", "transactions", "errors&x=1"]) assert(!pattern.test(bad), bad);
  });

  it("pages issue events with per_page and returns Sentry's next cursor", async () => {
    const endpoint = connector.tools.find((t) => t.id === "sentry__list_events")?.endpoint;
    assert(endpoint, "Missing issue event list");
    const base = "https://sentry.io/api/0/organizations/example/issues/123/events/";
    const link = (results: boolean) =>
      `<${base}?&cursor=0:0:1>; rel="previous"; results="false"; cursor="0:0:1", ` +
      `<${base}?&cursor=0:2:0>; rel="next"; results="${results}"; cursor="0:2:0"`;
    const run = (results: boolean) =>
      executeLocalIntegrationEndpoint({
        endpoint,
        args: { organizationSlug: "example", issueId: "123", limit: 2 },
        authHeaders: {},
        allowedOrigin: "https://sentry.io",
        connectorName: "sentry",
        toolId: "sentry__list_events",
        transport: (request) => {
          const url = new URL(request.url);
          assertEquals(url.searchParams.get("per_page"), "2");
          assertEquals(url.searchParams.has("limit"), false);
          return Promise.resolve(
            Response.json([{ id: "a" }, { id: "b" }], { headers: { Link: link(results) } }),
          );
        },
      });
    assertEquals(await run(true), { data: [{ id: "a" }, { id: "b" }], cursor: "0:2:0" });
    assertEquals(await run(false), [{ id: "a" }, { id: "b" }]);
  });

  it("keeps the search metadata and adds Sentry's next cursor", async () => {
    const endpoint = connector.tools.find((t) => t.id === "sentry__search_events")?.endpoint;
    assert(endpoint, "Missing event search");
    const base = "https://sentry.io/api/0/organizations/example/events/";
    const result = await executeLocalIntegrationEndpoint({
      endpoint,
      args: { organizationSlug: "example", field: ["title"] },
      authHeaders: {},
      allowedOrigin: "https://sentry.io",
      connectorName: "sentry",
      toolId: "sentry__search_events",
      transport: () =>
        Promise.resolve(
          Response.json({ data: [{ title: "x" }], meta: { fields: { title: "string" } } }, {
            headers: {
              Link: `<${base}?&cursor=0:2:0>; rel="next"; results="true"; cursor="0:2:0"`,
            },
          }),
        ),
    });
    assertEquals(result, {
      data: [{ title: "x" }],
      meta: { fields: { title: "string" } },
      cursor: "0:2:0",
    });
  });

  it("offers no pagination on issue activity, which Sentry does not page", () => {
    const endpoint = connector.tools.find((t) => t.id === "sentry__list_activity")?.endpoint;
    assert(endpoint, "Missing issue activity");
    assertEquals(Object.keys(endpoint.params ?? {}).sort(), ["issueId", "organizationSlug"]);
    assertEquals(endpoint.response?.linkCursor, undefined);
  });

  it("declares per_page and Link cursors on every paginated read", () => {
    for (const tool of connector.tools) {
      const params = tool.endpoint?.params ?? {};
      if (
        !("cursor" in params) || !tool.id?.startsWith("sentry__") ||
        !additions.includes(tool.id.slice(8))
      ) continue;
      assertEquals(params.limit?.queryName, "per_page", tool.id);
      assertEquals(tool.endpoint?.response?.linkCursor, "cursor", tool.id);
    }
  });
});
