import { tool } from "veryfront/tool";
import { defineSchema } from "veryfront/schemas";
import { notionContentRequest } from "../lib/notion-client.ts";
import { requireUserIdFromContext } from "../lib/user-id.ts";

export default tool({
  id: "notion-list-data-sources",
  description: "Get a database and its data_sources array of IDs and names.",
  mcp: { annotations: { readOnlyHint: true, destructiveHint: false } },
  inputSchema: defineSchema((v) =>
    v.object({
      databaseId: v.string().describe("Notion database ID"),
    })
  )(),
  execute({ databaseId }, context) {
    const userId = requireUserIdFromContext(context);
    return notionContentRequest(userId, ["databases", databaseId]);
  },
});
