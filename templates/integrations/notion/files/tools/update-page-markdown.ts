import { tool } from "veryfront/tool";
import { defineSchema } from "veryfront/schemas";
import { notionContentRequest } from "../lib/notion-client.ts";
import { requireUserIdFromContext } from "../lib/user-id.ts";

export default tool({
  id: "notion-update-page-markdown",
  description:
    "Edit a Notion page as markdown. Choose one operation and provide the matching object. Check warnings for unmatched edits.",
  mcp: { annotations: { readOnlyHint: false } },
  inputSchema: defineSchema((v) =>
    v.object({
      pageId: v.string().describe("Notion page ID"),
      type: v.enum(["update_content", "replace_content", "insert_content"]),
      update_content: v.object({
        content_updates: v.array(
          v.object({
            old_str: v.string(),
            new_str: v.string(),
            replace_all_matches: v.boolean().optional(),
          }),
        ).min(1).max(100),
      }).optional(),
      replace_content: v.object({ new_str: v.string() }).optional(),
      insert_content: v.object({
        content: v.string(),
        position: v.object({ type: v.enum(["start", "end"]) }).optional(),
      }).optional(),
    })
  )(),
  execute({ pageId, type, ...commands }, context) {
    const userId = requireUserIdFromContext(context);
    if (!commands[type] || Object.values(commands).filter(Boolean).length !== 1) {
      throw new Error("Provide only the specified markdown operation");
    }
    return notionContentRequest(userId, ["pages", pageId, "markdown"], "PATCH", {
      type,
      [type]: commands[type],
    });
  },
});
