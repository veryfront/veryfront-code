import { tool } from "veryfront/tool";
import { defineSchema } from "veryfront/schemas";
import { defaultOrganization, incidentRequest } from "../lib/sentry-client.ts";

export default tool({
  id: "sentry-get-event",
  description: "Get Event in Sentry.",
  mcp: { annotations: { readOnlyHint: true, destructiveHint: false } },
  inputSchema: defineSchema((v) =>
    v.object({
      organizationSlug: v.string().optional().describe(
        "Sentry organization slug",
      ),
      issueId: v.string().describe("Sentry issue ID"),
      eventId: v.string().describe("Event ID, latest, oldest or recommended"),
      environment: v.array(v.string()).optional().describe("Environment names"),
      statsPeriod: v.string().optional().describe(
        "Relative time range, for example 24h",
      ),
      start: v.string().optional().describe("Start timestamp (ISO 8601)"),
      end: v.string().optional().describe("End timestamp (ISO 8601)"),
    })
  )(),
  execute(input) {
    return incidentRequest<unknown>([
      "organizations",
      input.organizationSlug ?? defaultOrganization(),
      "issues",
      input.issueId,
      "events",
      input.eventId,
    ], {
      environment: input.environment,
      statsPeriod: input.statsPeriod,
      start: input.start,
      end: input.end,
    }, "GET");
  },
});
