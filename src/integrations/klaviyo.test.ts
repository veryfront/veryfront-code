import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import {
  executeLocalIntegrationEndpoint,
  type LocalIntegrationEndpointTransport,
} from "./local-endpoint-executor.ts";

const connector = connectors.find((candidate) => candidate.name === "klaviyo")!;
const origin = "https://a.klaviyo.com";

function execute(
  id: string,
  args: Record<string, unknown>,
  transport: LocalIntegrationEndpointTransport,
) {
  const tool = connector.tools.find((candidate) => candidate.id === "klaviyo__" + id);
  assertExists(tool?.endpoint, id);
  return executeLocalIntegrationEndpoint({
    connectorName: connector.name,
    toolId: tool.id!,
    endpoint: tool.endpoint,
    requiresWrite: tool.requiresWrite,
    args,
    authHeaders: {},
    allowedOrigin: origin,
    transport,
  });
}

const profile = { type: "profile", attributes: { email: "one@example.org" } };
const list = { type: "list", attributes: { name: "Newsletter" } };
const members = [{ type: "profile", id: "p1" }];

describe("Klaviyo JSON:API", () => {
  for (
    const [id, args, method, path, data] of [
      ["update_profile", { profileId: "p1" }, "PATCH", "profiles/p1", { ...profile, id: "p1" }],
      ["upsert_profile", {}, "POST", "profile-import", profile],
      ["create_list", {}, "POST", "lists", list],
      ["update_list", { listId: "l1" }, "PATCH", "lists/l1", { ...list, id: "l1" }],
      [
        "add_profiles_to_list",
        { listId: "l1" },
        "POST",
        "lists/l1/relationships/profiles",
        members,
      ],
      [
        "remove_profiles_from_list",
        { listId: "l1" },
        "DELETE",
        "lists/l1/relationships/profiles",
        members,
      ],
    ] as const
  ) {
    it("sends a JSON:API resource for " + id, async () => {
      const result = await execute(id, { ...args, data }, ({ url, init }) => {
        assertEquals(String(url), origin + "/api/" + path);
        assertEquals(init.method, method);
        const headers = new Headers(init.headers);
        assertEquals(headers.get("revision"), "2026-10-15");
        assertEquals(headers.get("content-type"), "application/vnd.api+json");
        assertEquals(JSON.parse(String(init.body)), { data });
        return Promise.resolve(
          data === members ? new Response(null, { status: 204 }) : Response.json({ data }),
        );
      });
      assertEquals(result, data === members ? null : data);
    });
  }

  for (
    const [id, args, path, data] of [
      ["update_profile", { profileId: "p1" }, "profiles/p1", {
        type: "profile",
        id: "p1",
        attributes: { first_name: null, location: null },
      }],
      ["upsert_profile", {}, "profile-import", {
        type: "profile",
        attributes: { email: "one@example.org", title: null, properties: null },
      }],
    ] as const
  ) {
    it("sends null to clear profile attributes with " + id, async () => {
      await execute(id, { ...args, data }, ({ url, init }) => {
        assertEquals(String(url), origin + "/api/" + path);
        assertEquals(JSON.parse(String(init.body)), { data });
        return Promise.resolve(Response.json({ data }));
      });
    });
  }

  it("rejects malformed or consent-changing requests before transport", async () => {
    const unexpected = () => {
      throw new Error("Unexpected request");
    };
    for (
      const [id, args] of [
        ["update_profile", { profileId: "p1", data: profile }],
        ["upsert_profile", { data: { type: "profile", attributes: { first_name: "Sam" } } }],
        ["upsert_profile", {
          data: { type: "profile", attributes: { email: null, external_id: null } },
        }],
        ["create_list", {
          data: { type: "list", attributes: { name: "News", opt_in_process: "single_opt_in" } },
        }],
        ["update_list", { listId: "l1", data: { ...list, id: "l1", attributes: {} } }],
        ["add_profiles_to_list", { listId: "l1", data: [] }],
        ["remove_profiles_from_list", { listId: "l1", data: [{ type: "list", id: "l1" }] }],
        ["remove_profiles_from_list", { listId: "l1", data: Array(1001).fill(members[0]) }],
      ] as const
    ) {
      await assertRejects(
        () => execute(id, args, unexpected),
        Error,
        "does not match its input schema",
      );
    }
  });
});

const page = { filter: 'equals(id,"abc")', page_cursor: "n+2", page_size: 5 };
const query = "?filter=equals%28id%2C%22abc%22%29&page%5Bsize%5D=5&page%5Bcursor%5D=n%2B2";

describe("Klaviyo resource discovery", () => {
  for (
    const [id, args, path] of [
      ["get_list", { listId: "l1" }, "lists/l1"],
      ["get_segment", { segmentId: "s1" }, "segments/s1"],
      ["get_event", { eventId: "e1" }, "events/e1"],
      ["get_campaign", { campaignId: "c1" }, "campaigns/c1"],
      ["get_flow", { flowId: "f1" }, "flows/f1"],
    ] as const
  ) {
    it("returns the resource for " + id, async () => {
      const result = await execute(id, args, ({ url, init }) => {
        assertEquals(String(url), origin + "/api/" + path);
        assertEquals(init.method, "GET");
        assertEquals(new Headers(init.headers).get("revision"), "2026-10-15");
        return Promise.resolve(Response.json({ data: { id: "abc" } }));
      });
      assertEquals(result, { id: "abc" });
    });
  }

  for (
    const [id, args, path] of [
      ["list_segment_profiles", { segmentId: "s1", ...page }, "segments/s1/profiles"],
      ["list_events", page, "events"],
      ["list_campaigns", page, "campaigns"],
      ["list_campaign_messages", page, "campaign-messages"],
      ["list_flows", page, "flows"],
    ] as const
  ) {
    it("preserves pagination and filters for " + id, async () => {
      const response = { data: [{ id: "abc" }], links: { next: "next-page" } };
      const result = await execute(id, args, ({ url, init }) => {
        assertEquals(String(url), origin + "/api/" + path + query);
        assertEquals(init.method, "GET");
        assertEquals(new Headers(init.headers).get("revision"), "2026-10-15");
        return Promise.resolve(Response.json(response));
      });
      assertEquals(result, response);
    });
  }
});

const report = {
  statistics: ["opens"],
  timeframe: { key: "last_7_days" },
  conversion_metric_id: "m1",
};
const metric = {
  metric_id: "m1",
  measurements: ["count"],
  page_cursor: "p+2",
  filter: [
    "greater-or-equal(datetime,2026-03-01T00:00:00)",
    "less-than(datetime,2026-04-01T00:00:00)",
  ],
};

describe("Klaviyo analytics", () => {
  for (
    const [id, type, attributes] of [
      ["query_metric_aggregates", "metric-aggregate", metric],
      ["query_campaign_values", "campaign-values-report", report],
      ["query_flow_values", "flow-values-report", report],
      ["query_flow_series", "flow-series-report", { ...report, interval: "daily" }],
    ] as const
  ) {
    it("keeps the query and cursor for " + id, async () => {
      const data = { type, attributes };
      const response = { data: { attributes: { results: [] } }, links: { next: "next-page" } };
      const isMetric = type === "metric-aggregate";
      const result = await execute(
        id,
        isMetric ? { data } : { data, page_cursor: "p+2" },
        ({ url, init }) => {
          assertEquals(
            String(url),
            origin + "/api/" + type + "s" + (isMetric ? "" : "?page_cursor=p%2B2"),
          );
          assertEquals(init.method, "POST");
          assertEquals(new Headers(init.headers).get("revision"), "2026-10-15");
          assertEquals(new Headers(init.headers).get("content-type"), "application/vnd.api+json");
          assertEquals(JSON.parse(String(init.body)), { data });
          return Promise.resolve(Response.json(response));
        },
      );
      assertEquals(result, response);
    });
  }

  it("requires a flow series interval", async () => {
    await assertRejects(
      () =>
        execute(
          "query_flow_series",
          { data: { type: "flow-series-report", attributes: report } },
          () => {
            throw new Error("Unexpected request");
          },
        ),
      Error,
      "does not match its input schema",
    );
  });

  it("keeps reporting read-only and flags membership removal", () => {
    assertEquals(connector.auth.type, "api-key");
    assertEquals(connector.tools.length, 27);
    const writes = [
      "create_profile",
      "create_event",
      "update_profile",
      "upsert_profile",
      "create_list",
      "update_list",
      "add_profiles_to_list",
    ];
    for (const tool of connector.tools) {
      const id = tool.id!.replace("klaviyo__", "");
      const ordinary = writes.includes(id) ? "write" : "read";
      const kind = id === "remove_profiles_from_list" ? "destructive" : ordinary;
      assertEquals(tool.kind, kind, id);
      assertEquals(tool.requiresWrite, kind !== "read", id);
    }
  });
});
