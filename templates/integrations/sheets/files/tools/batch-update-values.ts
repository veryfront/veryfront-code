import { tool } from "veryfront/tool";
import { defineSchema } from "veryfront/schemas";
import { createSheetsClient } from "../lib/sheets-client.ts";
import { requireUserIdFromContext } from "../lib/user-id.ts";

export default tool({
  id: "sheets-batch-update-values",
  description:
    "Write several Google Sheets ranges in one call, for example one range per tab. Each entry carries its own A1 notation range and 2D values.",
  inputSchema: defineSchema((v) =>
    v.object({
      spreadsheetId: v.string().describe("The ID of the spreadsheet"),
      data: v
        .array(
          v.object({
            range: v.string().describe(
              "A1 notation range to write (e.g., 'Sales!A1:D10')",
            ),
            values: v.array(v.array(v.unknown())).describe(
              "2D array of row values for this range",
            ),
            majorDimension: v.enum(["ROWS", "COLUMNS"] as const).optional(),
          }),
        )
        .describe("One value range per target, written in a single request"),
      valueInputOption: v.enum(["RAW", "USER_ENTERED"] as const).default(
        "USER_ENTERED",
      ),
    })
  )(),
  execute({ spreadsheetId, data, valueInputOption }, context) {
    const userId = requireUserIdFromContext(context);
    return createSheetsClient(userId).writeRanges({
      spreadsheetId,
      data,
      valueInputOption,
    });
  },
});
