import { tool } from "veryfront/tool";
import { defineSchema } from "veryfront/schemas";
import { notionContentRequest } from "../lib/notion-client.ts";
import { requireUserIdFromContext } from "../lib/user-id.ts";

export default tool({
  id: "notion-create-data-source",
  description: "Create a Notion data source in a database.",
  mcp: { annotations: { readOnlyHint: false } },
  inputSchema: defineSchema((v) =>
    v.object({
      title: v.array(v.record(v.string(), v.unknown())).optional().describe("Rich text title"),
      parent: v.object({ database_id: v.string() }),
      properties: v.record(v.string(), v.unknown()).describe(
        "Property schemas including one title property",
      ),
    })
  )(),
  execute(body, context) {
    const userId = requireUserIdFromContext(context);
    return notionContentRequest(userId, ["data_sources"], "POST", body);
  },
});
