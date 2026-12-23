import { tool } from "veryfront/tool";
import { defineSchema } from "veryfront/schemas";
import { defaultOrganization, incidentRequest } from "../lib/sentry-client.ts";

export default tool({
  id: "sentry-update-issue",
  description: "Update Issue in Sentry.",
  mcp: { annotations: { readOnlyHint: false, destructiveHint: false } },
  inputSchema: defineSchema((v) =>
    v.object({
      organizationSlug: v.string().optional().describe(
        "Sentry organization slug",
      ),
      issueId: v.string().describe("Sentry issue ID"),
      assignedTo: v.string().optional().describe(
        "Assignee as user:<id>, team:<id> or email",
      ),
      priority: v.enum(["low", "medium", "high"]).optional().describe(
        "Issue priority",
      ),
      status: v.enum([
        "resolved",
        "unresolved",
        "ignored",
        "resolvedInNextRelease",
        "muted",
      ]).optional().describe("Issue status"),
      substatus: v.enum([
        "archived_until_escalating",
        "archived_until_condition_met",
        "archived_forever",
        "escalating",
        "ongoing",
        "regressed",
        "new",
      ]).optional().describe("Archive or escalation substatus"),
      statusDetails: v.record(v.string(), v.unknown()).optional().describe(
        "Resolution or ignore conditions, such as ignoreDuration in minutes",
      ),
      snoozeDuration: v.number().optional().describe(
        "Snooze duration in minutes",
      ),
      hasSeen: v.boolean().optional().describe("Mark as seen or unseen"),
      isBookmarked: v.boolean().optional().describe(
        "Bookmark or remove bookmark",
      ),
      isSubscribed: v.boolean().optional().describe("Subscribe or unsubscribe"),
    })
  )(),
  execute(input) {
    return incidentRequest<unknown>(
      [
        "organizations",
        input.organizationSlug ?? defaultOrganization(),
        "issues",
        input.issueId,
      ],
      {},
      "PUT",
      {
        assignedTo: input.assignedTo,
        priority: input.priority,
        status: input.status,
        substatus: input.substatus,
        statusDetails: input.statusDetails,
        snoozeDuration: input.snoozeDuration,
        hasSeen: input.hasSeen,
        isBookmarked: input.isBookmarked,
        isSubscribed: input.isSubscribed,
      },
    );
  },
});
