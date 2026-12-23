import { tool } from "veryfront/tool";
import { defineSchema } from "veryfront/schemas";
import { defaultOrganization, incidentRequest } from "../lib/sentry-client.ts";

export default tool({
  id: "sentry-list-activity",
  description: "List Activity in Sentry.",
  mcp: { annotations: { readOnlyHint: true, destructiveHint: false } },
  inputSchema: defineSchema((v) =>
    v.object({
      organizationSlug: v.string().optional().describe(
        "Sentry organization slug",
      ),
      issueId: v.string().describe("Sentry issue ID"),
    })
  )(),
  execute(input) {
    return incidentRequest<unknown>(
      [
        "organizations",
        input.organizationSlug ?? defaultOrganization(),
        "issues",
        input.issueId,
        "activities",
      ],
      {},
      "GET",
    );
  },
});
