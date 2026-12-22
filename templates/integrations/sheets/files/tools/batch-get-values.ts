import { tool } from "veryfront/tool";
import { defineSchema } from "veryfront/schemas";
import { createSheetsClient } from "../lib/sheets-client.ts";
import { requireUserIdFromContext } from "../lib/user-id.ts";

export default tool({
  id: "sheets-batch-get-values",
  description:
    "Read several Google Sheets ranges in one call, for example one range per tab. Returns one 2D array of values per range, in the order requested.",
  inputSchema: defineSchema((v) =>
    v.object({
      spreadsheetId: v.string().describe("The ID of the spreadsheet"),
      ranges: v
        .array(v.string())
        .describe(
          "Ranges in A1 notation (e.g., ['Sales!A1:D10', 'Costs!A:B'])",
        ),
    })
  )(),
  async execute({ spreadsheetId, ranges }, context) {
    const userId = requireUserIdFromContext(context);
    const client = createSheetsClient(userId);
    const valueRanges = await client.readRanges(spreadsheetId, ranges);

    return {
      valueRanges: valueRanges.map(({ range, values }) => ({
        range,
        values,
        rowCount: values.length,
        columnCount: values[0]?.length ?? 0,
      })),
    };
  },
});
