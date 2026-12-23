import { tool } from "veryfront/tool";
import { defineSchema } from "veryfront/schemas";
import { defaultOrganization, incidentRequest } from "../lib/sentry-client.ts";

export default tool({
  id: "sentry-search-events",
  description: "Search Events in Sentry.",
  mcp: { annotations: { readOnlyHint: true, destructiveHint: false } },
  inputSchema: defineSchema((v) =>
    v.object({
      organizationSlug: v.string().optional().describe(
        "Sentry organization slug",
      ),
      dataset: v.enum([
        "errors",
        "logs",
        "profile_functions",
        "spans",
        "tracemetrics",
        "uptime_results",
      ]).optional().describe("Sentry dataset to query (default errors)"),
      cursor: v.string().optional().describe("Pagination cursor"),
      limit: v.number().optional().describe("Maximum results per page (at most 100)"),
      query: v.string().optional().describe("Sentry search query"),
      environment: v.array(v.string()).optional().describe("Environment names"),
      statsPeriod: v.string().optional().describe(
        "Relative time range, for example 24h",
      ),
      start: v.string().optional().describe("Start timestamp (ISO 8601)"),
      end: v.string().optional().describe("End timestamp (ISO 8601)"),
      field: v.array(v.string()).describe(
        "Columns or aggregates, for example title and count()",
      ),
      project: v.array(v.string()).optional().describe("Numeric project IDs"),
      sort: v.array(v.string()).optional().describe("Columns to sort by"),
    })
  )(),
  execute(input) {
    return incidentRequest<unknown>([
      "organizations",
      input.organizationSlug ?? defaultOrganization(),
      "events",
    ], {
      dataset: input.dataset ?? "errors",
      cursor: input.cursor,
      per_page: input.limit,
      query: input.query,
      environment: input.environment,
      statsPeriod: input.statsPeriod,
      start: input.start,
      end: input.end,
      field: input.field,
      project: input.project,
      sort: input.sort,
    }, "GET");
  },
});
