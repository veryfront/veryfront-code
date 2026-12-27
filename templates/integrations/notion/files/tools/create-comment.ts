import { tool } from "veryfront/tool";
import { defineSchema } from "veryfront/schemas";
import { notionContentRequest } from "../lib/notion-client.ts";
import { requireUserIdFromContext } from "../lib/user-id.ts";

export default tool({
  id: "notion-create-comment",
  description:
    "Post a Notion page or block comment or reply to a discussion. Needs Insert comments.",
  mcp: { annotations: { readOnlyHint: false } },
  inputSchema: defineSchema((v) =>
    v.object({
      rich_text: v.array(v.record(v.string(), v.unknown())).describe("Notion rich text objects"),
      parent: v.object({ page_id: v.string().optional(), block_id: v.string().optional() })
        .optional().describe("For new comments only"),
      discussion_id: v.string().optional().describe("For replies only"),
      attachments: v.array(v.object({ file_upload_id: v.string() })).max(3).optional(),
    })
  )(),
  execute(body, context) {
    const userId = requireUserIdFromContext(context);
    if (
      body.parent
        ? body.discussion_id !== undefined ||
          Boolean(body.parent.page_id) === Boolean(body.parent.block_id)
        : !body.discussion_id
    ) {
      throw new Error("Provide exactly one page, block or discussion ID");
    }
    return notionContentRequest(userId, ["comments"], "POST", body);
  },
});
