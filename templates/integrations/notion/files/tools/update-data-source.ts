import { tool } from "veryfront/tool";
import { defineSchema } from "veryfront/schemas";
import { notionContentRequest } from "../lib/notion-client.ts";
import { requireUserIdFromContext } from "../lib/user-id.ts";

export default tool({
  id: "notion-update-data-source",
  description: "Change a Notion data source schema, title or parent database.",
  mcp: { annotations: { readOnlyHint: false } },
  inputSchema: defineSchema((v) =>
    v.object({
      dataSourceId: v.string().describe("Notion data source ID from List Data Sources"),
      title: v.array(v.record(v.string(), v.unknown())).optional().describe("Rich text title"),
      parent: v.object({ database_id: v.string() }).optional().describe(
        "Set to move to a new database",
      ),
      properties: v.record(v.string(), v.unknown()).optional().describe(
        "Schema changes by name or ID. A null value removes the property.",
      ),
    })
  )(),
  execute({ dataSourceId, ...body }, context) {
    const userId = requireUserIdFromContext(context);
    return notionContentRequest(userId, ["data_sources", dataSourceId], "PATCH", body);
  },
});
