import { tool } from "veryfront/tool";
import { defineSchema } from "veryfront/schemas";
import { defaultOrganization, incidentRequest } from "../lib/sentry-client.ts";

export default tool({
  id: "sentry-add-comment",
  description: "Add Comment in Sentry.",
  mcp: { annotations: { readOnlyHint: false, destructiveHint: false } },
  inputSchema: defineSchema((v) =>
    v.object({
      organizationSlug: v.string().optional().describe(
        "Sentry organization slug",
      ),
      issueId: v.string().describe("Sentry issue ID"),
      text: v.string().describe("Comment text in Markdown"),
      mentions: v.array(v.string()).optional().describe(
        "Users or teams to mention, as user:<id> or team:<id>",
      ),
    })
  )(),
  execute(input) {
    return incidentRequest<unknown>(
      [
        "organizations",
        input.organizationSlug ?? defaultOrganization(),
        "issues",
        input.issueId,
        "notes",
      ],
      {},
      "POST",
      { text: input.text, mentions: input.mentions },
    );
  },
});
