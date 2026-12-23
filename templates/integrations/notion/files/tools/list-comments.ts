import { tool } from "veryfront/tool";
import { defineSchema } from "veryfront/schemas";
import { listComments } from "../lib/notion-client.ts";
import { requireUserIdFromContext } from "../lib/user-id.ts";

export default tool({
  id: "notion-list-comments",
  description:
    "List the open comments on a Notion page or block, with the discussion each belongs to. Needs the Read comments capability.",
  mcp: { annotations: { readOnlyHint: true, destructiveHint: false } },
  inputSchema: defineSchema((v) => v.object({
    blockId: v.string().describe("The ID of the page or block to read comments from"),
  }))(),
  async execute({ blockId }, context) {
    const userId = requireUserIdFromContext(context);
    const comments = await listComments(userId, blockId);

    return comments.map((comment) => ({
      id: comment.id,
      discussionId: comment.discussion_id,
      authorId: comment.created_by?.id,
      text: comment.rich_text.map((t) => t.plain_text).join(""),
      createdAt: comment.created_time,
    }));
  },
});
