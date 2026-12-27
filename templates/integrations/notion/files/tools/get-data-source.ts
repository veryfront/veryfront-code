import { tool } from "veryfront/tool";
import { defineSchema } from "veryfront/schemas";
import { notionContentRequest } from "../lib/notion-client.ts";
import { requireUserIdFromContext } from "../lib/user-id.ts";

export default tool({
  id: "notion-get-data-source",
  description: "Read a Notion data source schema.",
  mcp: { annotations: { readOnlyHint: true, destructiveHint: false } },
  inputSchema: defineSchema((v) =>
    v.object({
      dataSourceId: v.string().describe("Notion data source ID from List Data Sources"),
    })
  )(),
  execute({ dataSourceId }, context) {
    const userId = requireUserIdFromContext(context);
    return notionContentRequest(userId, ["data_sources", dataSourceId]);
  },
});
