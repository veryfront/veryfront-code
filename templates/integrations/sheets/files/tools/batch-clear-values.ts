import { tool } from "veryfront/tool";
import { defineSchema } from "veryfront/schemas";
import { createSheetsClient } from "../lib/sheets-client.ts";
import { requireUserIdFromContext } from "../lib/user-id.ts";

export default tool({
  id: "sheets-batch-clear-values",
  description:
    "Clear several Google Sheets ranges in one call, for example one range per tab. Clears cell values only and preserves formatting.",
  inputSchema: defineSchema((v) =>
    v.object({
      spreadsheetId: v.string().describe("The ID of the spreadsheet"),
      ranges: v
        .array(v.string())
        .describe(
          "Ranges in A1 notation to clear (e.g., ['Sales!A2:D100', 'Costs!A2:B100'])",
        ),
    })
  )(),
  execute({ spreadsheetId, ranges }, context) {
    const userId = requireUserIdFromContext(context);
    return createSheetsClient(userId).clearRanges(spreadsheetId, ranges);
  },
});
