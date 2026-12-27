import { tool } from "veryfront/tool";
import { defineSchema } from "veryfront/schemas";
import { notionContentRequest } from "../lib/notion-client.ts";
import { requireUserIdFromContext } from "../lib/user-id.ts";

export default tool({
  id: "notion-list-data-source-templates",
  description: "List page templates in a Notion data source.",
  mcp: { annotations: { readOnlyHint: true, destructiveHint: false } },
  inputSchema: defineSchema((v) =>
    v.object({
      dataSourceId: v.string().describe("Notion data source ID from List Data Sources"),
      start_cursor: v.string().optional().describe("next_cursor from the previous page"),
      page_size: v.number().min(1).max(100).optional(),
      name: v.string().optional().describe("Filter by part of the template name"),
    })
  )(),
  execute({ dataSourceId, ...query }, context) {
    const userId = requireUserIdFromContext(context);
    return notionContentRequest(
      userId,
      ["data_sources", dataSourceId, "templates"],
      "GET",
      undefined,
      query,
    );
  },
});
