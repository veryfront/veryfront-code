import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { maskOldToolOutputs } from "#veryfront/chat/message-prep.ts";
import type { ProviderModelMessage } from "#veryfront/chat/types.ts";
import { connectors } from "./_data.ts";
import {
  executeLocalIntegrationEndpoint,
  type LocalIntegrationEndpointTransport,
} from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

const gong = connectors.find((connector) => connector.name === "gong")!;
const origin = "https://api.gong.io";
const dates = { fromDate: "2026-03-01", toDate: "2026-04-01", userIds: ["6843152929075440037"] };
const stats = [
  ["list_aggregate_activity", "activity/aggregate", "usersAggregateActivityStats", dates],
  ["list_daily_activity", "activity/day-by-day", "usersDetailedActivities", dates],
  ["list_interaction_stats", "interaction", "peopleInteractionStats", dates],
  ["list_answered_scorecards", "activity/scorecards", "answeredScorecards", {
    reviewMethod: "BOTH",
    callFromDate: dates.fromDate,
    callToDate: dates.toDate,
    reviewFromDate: dates.fromDate,
    reviewToDate: dates.toDate,
    reviewedUserIds: dates.userIds,
    scorecardIds: ["553"],
  }],
] as const;

function run(
  id: string,
  args: Record<string, unknown>,
  transport: LocalIntegrationEndpointTransport,
) {
  const tool = gong.tools.find((candidate) => candidate.id === `gong__${id}`);
  assertExists(tool?.endpoint, id);
  return executeLocalIntegrationEndpoint({
    connectorName: "gong",
    toolId: tool.id!,
    endpoint: tool.endpoint,
    args,
    authHeaders: {},
    allowedOrigin: origin,
    transport,
  });
}

describe("Gong reporting", () => {
  it("publishes explicit read kinds and read-only annotations", () => {
    for (const tool of gong.tools) {
      assertEquals(tool.kind, "read", tool.id);
      assertEquals(tool.requiresWrite, false, tool.id);
      const definition = toolDefinition({ ...tool, id: tool.id! }, tool.endpoint!, []);
      assertEquals(definition.annotations, { readOnlyHint: true, destructiveHint: false });
      if (stats.some(([id]) => tool.id === `gong__${id}`)) {
        assertEquals(definition.parameters.required, ["filter"]);
      }
    }
  });

  for (const [id, path, key, filter] of stats) {
    it(`posts ${id} filters and cursor and retains the response envelope`, async () => {
      const body = { filter, cursor: "pt+/=" };
      const response = { [key]: [], records: { cursor: "next" } };
      const result = await run(id, body, (request) => {
        assertEquals(request.url.toString(), origin + "/v2/stats/" + path);
        assertEquals(request.init.method, "POST");
        assertEquals(JSON.parse(String(request.init.body)), body);
        return Promise.resolve(Response.json(response));
      });
      assertEquals(result, response);
    });

    it(`keeps ${id} IDs and pagination in history`, () => {
      const item: Record<string, string> = key === "answeredScorecards"
        ? { answeredScorecardId: "42", callId: "123" }
        : { userId: "42" };
      const records = { cursor: "next" };
      const messages: ProviderModelMessage[] = [
        { role: "user", content: "Show team performance" },
        {
          role: "assistant",
          content: [{
            type: "tool-call",
            toolCallId: "report",
            toolName: `gong__${id}`,
            input: { filter },
          }],
        },
        {
          role: "tool",
          content: [{
            type: "tool-result",
            toolCallId: "report",
            toolName: `gong__${id}`,
            output: { type: "json", value: { [key]: [item], records, extra: "data ".repeat(600) } },
          }],
        },
        { role: "user", content: "Next page" },
      ];
      const masked = maskOldToolOutputs(messages)[2];
      if (masked?.role !== "tool" || masked.content[0]?.output.type !== "text") {
        throw new Error("Missing historical result");
      }
      const summary = JSON.parse(masked.content[0].output.value);
      assertEquals(summary.records, records);
      assertEquals(summary[key], [item]);
      assertEquals(summary.extra, undefined);
    });
  }

  it("accepts an empty scorecard filter and keeps 64-bit call IDs exact", async () => {
    const result = await run("list_answered_scorecards", { filter: {} }, (request) => {
      assertEquals(JSON.parse(String(request.init.body)), { filter: {} });
      return Promise.resolve(
        new Response(
          '{"answeredScorecards":[{"callId":7782342274025937895,"scorecardId":4,"answers":[{"score":5}]}]}',
        ),
      );
    });
    assertEquals(result, {
      answeredScorecards: [{
        callId: "7782342274025937895",
        scorecardId: 4,
        answers: [{ score: 5 }],
      }],
    });
  });

  for (
    const [id, filter] of [
      ["list_aggregate_activity", { fromDate: dates.fromDate }],
      ["list_interaction_stats", { ...dates, toDate: "April" }],
      ["list_daily_activity", { ...dates, userIds: [] }],
      ["list_answered_scorecards", { reviewMethod: "ALL" }],
      ["list_answered_scorecards", { userIds: ["22"] }],
      ["list_answered_scorecards", { reviewedUserIds: [42] }],
    ] as const
  ) {
    it(`rejects invalid ${id} filter ${JSON.stringify(filter)}`, async () => {
      await assertRejects(
        () =>
          run(id, { filter }, () => {
            throw new Error("Unexpected request");
          }),
        Error,
        '"filter" does not match its input schema',
      );
    });
  }

  for (const workspaceId of [undefined, "123"]) {
    it(`lists brief types for ${workspaceId ?? "all workspaces"}`, async () => {
      const response = { briefs: [{ briefId: "14", briefName: "Handoff", workspaceId: "123" }] };
      const result = await run(
        "list_brief_types",
        workspaceId ? { workspaceId } : {},
        (request) => {
          assertEquals(request.init.method, "GET");
          assertEquals(
            request.url.toString(),
            origin + "/v2/settings/briefs" + (workspaceId ? "?workspaceId=123" : ""),
          );
          assertEquals(request.init.body, undefined);
          return Promise.resolve(Response.json(response));
        },
      );
      assertEquals(result, response);
    });
  }
});
