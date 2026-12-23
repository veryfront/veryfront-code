import { tool } from "veryfront/tool";
import { defineSchema } from "veryfront/schemas";
import { notionContentRequest } from "../lib/notion-client.ts";
import { requireUserIdFromContext } from "../lib/user-id.ts";

export default tool({
  id: "notion-update-comment",
  description: "Edit a Notion comment created by this integration. Needs Insert comments.",
  mcp: { annotations: { readOnlyHint: false } },
  inputSchema: defineSchema((v) =>
    v.object({
      rich_text: v.array(v.record(v.string(), v.unknown())).describe("Notion rich text objects"),
      commentId: v.string().describe("Notion comment ID"),
    })
  )(),
  execute({ commentId, rich_text }, context) {
    const userId = requireUserIdFromContext(context);
    return notionContentRequest(userId, ["comments", commentId], "PATCH", { rich_text });
  },
});
