import { tool } from "veryfront/tool";
import { defineSchema } from "veryfront/schemas";
import { defaultOrganization, incidentRequest } from "../lib/sentry-client.ts";

export default tool({
  id: "sentry-list-releases",
  description: "List Releases in Sentry.",
  mcp: { annotations: { readOnlyHint: true, destructiveHint: false } },
  inputSchema: defineSchema((v) =>
    v.object({
      organizationSlug: v.string().optional().describe(
        "Sentry organization slug",
      ),
      cursor: v.string().optional().describe("Pagination cursor"),
      limit: v.number().optional().describe("Maximum results per page (at most 100)"),
      query: v.string().optional().describe("Release search query"),
      project: v.array(v.string()).optional().describe("Numeric project IDs"),
      environment: v.array(v.string()).optional().describe("Environment names"),
    })
  )(),
  execute(input) {
    return incidentRequest<unknown>([
      "organizations",
      input.organizationSlug ?? defaultOrganization(),
      "releases",
    ], {
      cursor: input.cursor,
      per_page: input.limit,
      query: input.query,
      project: input.project,
      environment: input.environment,
    }, "GET");
  },
});
