# Google Sheets Integration for Veryfront

A complete Google Sheets integration following the Notion integration pattern.
Provides AI tools for reading, writing, and managing Google Sheets spreadsheets.

## Features

- **OAuth 2.0 Authentication** - Secure Google OAuth flow with token refresh
- **Read Operations** - List spreadsheets, read metadata, and fetch cell data
- **Write Operations** - Create spreadsheets, write, append, clear, and update
  ranges
- **Sheet Management** - Add, delete, rename, copy sheets, batch update, charts,
  and validation
- **Type-Safe Client** - Fully typed TypeScript API client
- **AI Tools** - Nineteen AI tools for spreadsheet automation

## Directory Structure

```
sheets/
├── connector.json                           # Integration metadata and configuration
└── files/
    ├── _env.example                        # Environment variables template
    ├── lib/
    │   ├── token-store.ts                  # Shared refresh-capable OAuth storage
    │   ├── user-id.ts                      # Authenticated user resolution
    │   └── sheets-client.ts                # Google Sheets API client
    ├── app/api/auth/sheets/
    │   ├── route.ts                        # OAuth initiation endpoint
    │   └── callback/route.ts               # OAuth callback handler
    └── tools/
        ├── list-spreadsheets.ts            # List recent spreadsheets
        ├── get-spreadsheet.ts              # Get spreadsheet metadata
        ├── read-range.ts                   # Read cell data from range
        ├── batch-get-values.ts             # Read several ranges in one call
        ├── write-range.ts                  # Write data to range
        ├── batch-update-values.ts          # Write several ranges in one call
        ├── append-rows.ts                  # Append rows to a range
        ├── clear-range.ts                  # Clear values from a range
        ├── batch-clear-values.ts           # Clear several ranges in one call
        ├── batch-update.ts                 # Advanced Sheets batchUpdate
        ├── add-sheet.ts                    # Add a sheet/tab
        ├── delete-sheet.ts                 # Delete a sheet/tab
        ├── rename-sheet.ts                 # Rename a sheet/tab
        ├── delete-spreadsheet.ts           # Trash/delete a spreadsheet file
        ├── find-replace.ts                 # Find and replace text
        ├── copy-sheet.ts                   # Copy a sheet to another spreadsheet
        ├── create-chart.ts                 # Add an embedded chart
        ├── set-data-validation.ts          # Set data validation rules
        └── create-spreadsheet.ts           # Create new spreadsheet
```

## Setup Instructions

### 1. Create Google OAuth Credentials

1. Go to
   [Google Cloud Console](https://console.cloud.google.com/apis/credentials)
2. Create a new OAuth 2.0 Client ID (or use existing)
3. Add authorized redirect URI: `http://localhost:3000/api/auth/sheets/callback`
4. Copy Client ID and Client Secret

### 2. Enable Required APIs

Enable these APIs in your Google Cloud project:

- [Google Sheets API](https://console.cloud.google.com/apis/library/sheets.googleapis.com)
- [Google Drive API](https://console.cloud.google.com/apis/library/drive.googleapis.com)

### 3. Configure Environment Variables

```bash
GOOGLE_CLIENT_ID=your_client_id_here
GOOGLE_CLIENT_SECRET=your_client_secret_here
```

### 4. OAuth Scopes

The integration requests these scopes:

- `https://www.googleapis.com/auth/spreadsheets` - Full access to spreadsheets
- `https://www.googleapis.com/auth/drive.readonly` - Read-only access to Drive
  (for listing)
- `https://www.googleapis.com/auth/drive.file` - App-created/opened Drive file
  access for cleanup

## API Client Usage

### Create a client for a tool execution

```typescript
import type { ToolExecutionContext } from "veryfront/tool";
import { createSheetsClient } from "./lib/sheets-client.ts";
import { requireUserIdFromContext } from "./lib/user-id.ts";

function createClient(context: ToolExecutionContext) {
  return createSheetsClient(requireUserIdFromContext(context));
}
```

### List Spreadsheets

```typescript
const spreadsheets = await client.listSpreadsheets({
  maxResults: 20,
  orderBy: "modifiedTime",
});
```

### Get Spreadsheet Metadata

```typescript
const spreadsheet = await client.getSpreadsheet("spreadsheet-id");
console.log(spreadsheet.properties.title);
console.log(spreadsheet.sheets); // All sheet tabs
```

### Read Data

```typescript
// Read specific range
const data = await client.readRange("spreadsheet-id", "Sheet1!A1:D10");
console.log(data.values); // 2D array of cell values

// Read entire sheet
const allData = await client.readRange("spreadsheet-id", "Sheet1");
```

### Write Data

```typescript
await client.writeRange({
  spreadsheetId: "spreadsheet-id",
  range: "Sheet1!A1",
  values: [
    ["Name", "Age", "City"],
    ["John", 30, "New York"],
    ["Jane", 25, "Boston"],
  ],
  valueInputOption: "USER_ENTERED", // Parses formulas, numbers, dates
});
```

### Create Spreadsheet

```typescript
const newSpreadsheet = await client.createSpreadsheet({
  title: "My New Spreadsheet",
  sheets: [
    { title: "Data", rowCount: 1000, columnCount: 26 },
    { title: "Summary", rowCount: 100, columnCount: 10 },
  ],
});
```

## AI Tools

### 1. list-spreadsheets

List recent Google Sheets from Drive.

```typescript
{
  maxResults: 20,
  orderBy: "modifiedTime" // or "createdTime", "name"
}
```

### 2. get-spreadsheet

Get spreadsheet metadata including all sheets and properties.

```typescript
{
  spreadsheetId: "abc123...";
}
```

### 3. read-range

Read cell data from a range using A1 notation.

```typescript
{
  spreadsheetId: "abc123...",
  range: "Sheet1!A1:D10" // or "A1:B", or just "Sheet1"
}
```

### 4. batch-get-values

Read several ranges in one call, such as one range per tab. Values come back in
the order requested.

```typescript
{
  spreadsheetId: "abc123...",
  ranges: ["Sales!A1:D10", "Costs!A:B"]
}
```

### 5. write-range

Write data to a spreadsheet range.

```typescript
{
  spreadsheetId: "abc123...",
  range: "Sheet1!A1",
  values: [["Header1", "Header2"], ["Value1", "Value2"]],
  valueInputOption: "USER_ENTERED" // or "RAW"
}
```

### 6. batch-update-values

Write several ranges in one call, such as one range per tab. Each entry carries
its own range and values.

```typescript
{
  spreadsheetId: "abc123...",
  data: [
    { range: "Sales!A1:B1", values: [["Region", "Total"]] },
    { range: "Costs!A1:A2", values: [["Rent"], ["Travel"]] }
  ],
  valueInputOption: "USER_ENTERED" // or "RAW"
}
```

### 7. create-spreadsheet

Create a new spreadsheet with optional initial data.

```typescript
{
  title: "My Spreadsheet",
  sheets: [{ title: "Sheet1", rowCount: 1000, columnCount: 26 }],
  initialData: {
    sheetTitle: "Sheet1",
    range: "A1",
    values: [["Name", "Value"], ["Item1", 100]]
  }
}
```

### 8. append-rows

Append rows to an existing table/range.

```typescript
{
  spreadsheetId: "abc123...",
  range: "Sheet1!A:C",
  values: [["new", "row", 1]],
  valueInputOption: "USER_ENTERED",
  insertDataOption: "INSERT_ROWS"
}
```

### 9. clear-range

Clear values while preserving formatting.

```typescript
{ spreadsheetId: "abc123...", range: "Sheet1!A2:D100" }
```

### 10. batch-clear-values

Clear several ranges in one call. Clears cell values only and preserves
formatting.

```typescript
{
  spreadsheetId: "abc123...",
  ranges: ["Sales!A2:D100", "Costs!A2:B100"]
}
```

### 11. batch-update

Run raw Google Sheets `batchUpdate` requests for formatting and structural
changes.

```typescript
{
  spreadsheetId: "abc123...",
  requests: [{ updateSheetProperties: { properties: { sheetId: 0, title: "Data" }, fields: "title" } }]
}
```

### 12-19. Standard spreadsheet management

Additional tools cover common spreadsheet automation:

- `add-sheet` / `delete-sheet` / `rename-sheet`
- `delete-spreadsheet`
- `find-replace`
- `copy-sheet`
- `create-chart`
- `set-data-validation`

## Suggested Prompts

The integration includes three AI prompts:

1. **Analyze spreadsheet data** - Read and analyze data with insights and
   statistics
2. **Create a report spreadsheet** - Generate formatted spreadsheets with
   calculations
3. **Update a tracker** - Update tracking spreadsheets with new data

## Integration with Other Services

This integration works well with:

- **Gmail** - Export email data to sheets
- **Calendar** - Create event trackers
- **Notion** - Sync data between Notion and Sheets

## Advanced Features

### Token Management

The integration includes automatic token refresh:

- Tokens expire after 1 hour
- Refresh tokens are used automatically
- Failed refreshes trigger re-authentication

### Batch Operations

```typescript
// Read multiple ranges at once
const ranges = await client.readRanges("spreadsheet-id", [
  "Sheet1!A1:B10",
  "Sheet2!C1:D10",
]);

// Append data to a sheet
await client.appendRange("spreadsheet-id", "Sheet1!A1", [
  ["New Row 1", "Value 1"],
  ["New Row 2", "Value 2"],
]);

// Clear a range
await client.clearRange("spreadsheet-id", "Sheet1!A1:Z100");

// Write multiple ranges at once
await client.writeRanges({
  spreadsheetId: "spreadsheet-id",
  data: [
    { range: "Sheet1!A1:B1", values: [["Region", "Total"]] },
    { range: "Sheet2!A1:A2", values: [["Rent"], ["Travel"]] },
  ],
});

// Clear multiple ranges at once
await client.clearRanges("spreadsheet-id", [
  "Sheet1!A2:D100",
  "Sheet2!A2:B100",
]);
```

### Sheet Management

```typescript
// Add a new sheet
await client.addSheet("spreadsheet-id", "New Sheet", {
  rowCount: 500,
  columnCount: 20,
});

// Delete a sheet
await client.deleteSheet("spreadsheet-id", sheetId);
```

## Production Considerations

### Configure token storage

The generated token-store proxy uses in-memory storage only in an explicit
development or test environment. Configure an extension-owned
`RefreshCapableTokenStore` before the first OAuth request in production:

```typescript
// lib/configure-oauth-storage.ts (import once during application startup)
import type { RefreshCapableTokenStore } from "veryfront/oauth";
import { configureTokenStore } from "./token-store.ts";
import { createApplicationOAuthTokenStore } from "./storage/oauth.ts";

const oauthStore: RefreshCapableTokenStore = createApplicationOAuthTokenStore();
configureTokenStore(oauthStore);
```

The storage extension must persist state and tokens across workers, implement
atomic compare-and-set, and provide a bounded, crash-recoverable distributed
lease for token refresh locking. It must also consume OAuth state atomically
with a short expiration time.

### Pass authenticated tool context

Generated Sheets tools resolve the token owner from `context.userId`. Pass the
authenticated user through the `ToolExecutionContext` when invoking a tool:

```typescript
import { tool } from "veryfront/tool";
import { requireUserIdFromContext } from "./lib/user-id.ts";

export default tool({
  id: "example-sheets-tool",
  execute: async (_input, context) => {
    const userId = requireUserIdFromContext(context);
    const client = createSheetsClient(userId);
    return await client.listSpreadsheets();
  },
});
```

Execution fails closed when the context has no authenticated user id. Pass a
real user id through `ToolExecutionContext` in development too. No environment
variable supplies an ambient identity.

### Error Handling

The client throws descriptive errors:

- `"Google Sheets not connected"` - User needs to authenticate
- `"Sheets API error: 404"` - Spreadsheet not found
- `"Token refresh failed"` - Re-authentication required

## Type Definitions

### Spreadsheet

```typescript
interface Spreadsheet {
  spreadsheetId: string;
  properties: {
    title: string;
    locale: string;
    timeZone: string;
  };
  sheets: Sheet[];
  spreadsheetUrl: string;
}
```

### Sheet

```typescript
interface Sheet {
  properties: {
    sheetId: number;
    title: string;
    index: number;
    sheetType: "GRID" | "OBJECT";
    gridProperties?: {
      rowCount: number;
      columnCount: number;
    };
  };
}
```

### CellData

```typescript
interface CellData {
  values: unknown[][];
  range: string;
}
```

## API Documentation

- [Google Sheets API v4](https://developers.google.com/sheets/api/reference/rest)
- [Google OAuth 2.0](https://developers.google.com/identity/protocols/oauth2)
- [A1 Notation](https://developers.google.com/sheets/api/guides/concepts#cell)

## License

Part of the Veryfront framework.
