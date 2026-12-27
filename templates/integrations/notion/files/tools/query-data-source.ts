import { tool } from "veryfront/tool";
import { defineSchema } from "veryfront/schemas";
import { notionContentRequest } from "../lib/notion-client.ts";
import { requireUserIdFromContext } from "../lib/user-id.ts";

export default tool({
  id: "notion-query-data-source",
  description: "Query Notion pages and return results, has_more and next_cursor.",
  mcp: { annotations: { readOnlyHint: true, destructiveHint: false } },
  inputSchema: defineSchema((v) =>
    v.object({
      dataSourceId: v.string().describe("Notion data source ID from List Data Sources"),
      start_cursor: v.string().optional().describe("next_cursor from the previous page"),
      page_size: v.number().min(1).max(100).optional(),
      filter_properties: v.array(v.string()).optional().describe("Property names or IDs to return"),
      filter: v.record(v.string(), v.unknown()).optional().describe(
        "Notion property or compound filter",
      ),
      sorts: v.array(v.record(v.string(), v.unknown())).optional().describe("Ordered Notion sorts"),
    })
  )(),
  execute({ dataSourceId, filter_properties, ...body }, context) {
    const userId = requireUserIdFromContext(context);
    return notionContentRequest(userId, ["data_sources", dataSourceId, "query"], "POST", body, {
      filter_properties,
    });
  },
});
