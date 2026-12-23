import { tool } from "veryfront/tool";
import { defineSchema } from "veryfront/schemas";
import { defaultOrganization, incidentRequest } from "../lib/sentry-client.ts";

export default tool({
  id: "sentry-list-events",
  description: "List Events in Sentry.",
  mcp: { annotations: { readOnlyHint: true, destructiveHint: false } },
  inputSchema: defineSchema((v) =>
    v.object({
      organizationSlug: v.string().optional().describe(
        "Sentry organization slug",
      ),
      issueId: v.string().describe("Sentry issue ID"),
      cursor: v.string().optional().describe("Pagination cursor"),
      limit: v.number().optional().describe("Maximum results per page (at most 100)"),
      query: v.string().optional().describe("Sentry search query"),
      environment: v.array(v.string()).optional().describe("Environment names"),
      statsPeriod: v.string().optional().describe(
        "Relative time range, for example 24h",
      ),
      start: v.string().optional().describe("Start timestamp (ISO 8601)"),
      end: v.string().optional().describe("End timestamp (ISO 8601)"),
      full: v.boolean().optional().describe("Include full event details"),
    })
  )(),
  execute(input) {
    return incidentRequest<unknown>([
      "organizations",
      input.organizationSlug ?? defaultOrganization(),
      "issues",
      input.issueId,
      "events",
    ], {
      cursor: input.cursor,
      per_page: input.limit,
      query: input.query,
      environment: input.environment,
      statsPeriod: input.statsPeriod,
      start: input.start,
      end: input.end,
      full: input.full,
    }, "GET");
  },
});
