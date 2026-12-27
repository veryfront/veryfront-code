import { tool } from "veryfront/tool";
import { defineSchema } from "veryfront/schemas";
import { defaultOrganization, incidentRequest } from "../lib/sentry-client.ts";

export default tool({
  id: "sentry-list-suspect-commits",
  description: "List Suspect Commits in Sentry.",
  mcp: { annotations: { readOnlyHint: true, destructiveHint: false } },
  inputSchema: defineSchema((v) =>
    v.object({
      organizationSlug: v.string().optional().describe(
        "Sentry organization slug",
      ),
      projectSlug: v.string().describe("Sentry project slug"),
      eventId: v.string().describe("Sentry event ID"),
    })
  )(),
  execute(input) {
    return incidentRequest<unknown>(
      [
        "projects",
        input.organizationSlug ?? defaultOrganization(),
        input.projectSlug,
        "events",
        input.eventId,
        "committers",
      ],
      {},
      "GET",
    );
  },
});
