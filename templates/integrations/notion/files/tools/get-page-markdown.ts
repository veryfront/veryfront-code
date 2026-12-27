import { tool } from "veryfront/tool";
import { defineSchema } from "veryfront/schemas";
import { getPageMarkdown } from "../lib/notion-client.ts";
import { requireUserIdFromContext } from "../lib/user-id.ts";

export default tool({
  id: "notion-get-page-markdown",
  description:
    "Read a whole Notion page as markdown in one call. Cheaper than walking blocks; very large pages are truncated.",
  mcp: { annotations: { readOnlyHint: true, destructiveHint: false } },
  inputSchema: defineSchema((v) => v.object({
    pageId: v.string().describe("The ID of the Notion page to read"),
  }))(),
  async execute({ pageId }, context) {
    const userId = requireUserIdFromContext(context);
    const result = await getPageMarkdown(userId, pageId);

    return {
      markdown: result.markdown,
      truncated: result.truncated ?? false,
      unsupportedBlockIds: result.unknown_block_ids ?? [],
    };
  },
});
