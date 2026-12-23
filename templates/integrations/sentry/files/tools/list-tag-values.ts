import { tool } from "veryfront/tool";
import { defineSchema } from "veryfront/schemas";
import { defaultOrganization, incidentRequest } from "../lib/sentry-client.ts";

export default tool({
  id: "sentry-list-tag-values",
  description: "List Tag Values in Sentry.",
  mcp: { annotations: { readOnlyHint: true, destructiveHint: false } },
  inputSchema: defineSchema((v) =>
    v.object({
      organizationSlug: v.string().optional().describe(
        "Sentry organization slug",
      ),
      issueId: v.string().describe("Sentry issue ID"),
      key: v.string().describe(
        "Tag key, for example browser, release, user or environment",
      ),
      cursor: v.string().optional().describe("Pagination cursor"),
      limit: v.number().optional().describe("Maximum results per page (at most 100)"),
    })
  )(),
  execute(input) {
    return incidentRequest<unknown>(
      [
        "organizations",
        input.organizationSlug ?? defaultOrganization(),
        "issues",
        input.issueId,
        "tags",
        input.key,
        "values",
      ],
      { cursor: input.cursor, per_page: input.limit },
      "GET",
    );
  },
});
