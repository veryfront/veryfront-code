import { describe, it } from "#veryfront/testing/bdd.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import "#veryfront/schemas/_test-setup.ts";
import { getConnector } from "../../../src/integrations/index.ts";
import { executeLocalIntegrationEndpoint } from "../../../src/integrations/local-endpoint-executor.ts";

const UPDATE_TOOL_ID = "sheets__batch_update_values";
const CLEAR_TOOL_ID = "sheets__batch_clear_values";

function sheetsTool(toolId: string) {
  return getConnector("sheets")?.tools.find((tool) => tool.id === toolId);
}

describe("Sheets multi-range value writes (values:batchUpdate)", () => {
  it("is a write tool on the values:batchUpdate endpoint", () => {
    const tool = sheetsTool(UPDATE_TOOL_ID);
    assert(tool, `${UPDATE_TOOL_ID} is missing from the generated Sheets catalog`);
    assertEquals(tool.requiresWrite, true);
    assertEquals(tool.endpoint?.method, "POST");
    assertEquals(
      tool.endpoint?.url,
      "https://sheets.googleapis.com/v4/spreadsheets/{spreadsheetId}/values:batchUpdate",
    );
    assertEquals(tool.endpoint?.body?.data?.type, "array");
    assertEquals(tool.endpoint?.body?.data?.required, true);
    assertEquals(tool.endpoint?.body?.valueInputOption?.default, "USER_ENTERED");
  });

  it("sends every value range in one request body", async () => {
    const endpoint = sheetsTool(UPDATE_TOOL_ID)?.endpoint;
    assert(endpoint);
    const requests: Array<{ url: URL; body: string }> = [];
    const result = await executeLocalIntegrationEndpoint({
      connectorName: "sheets",
      toolId: UPDATE_TOOL_ID,
      endpoint,
      args: {
        spreadsheetId: "spreadsheet-example",
        data: [
          { range: "Sales!A1:B1", values: [["Region", "Total"]] },
          { range: "Costs!A1:A2", values: [["Rent"], ["Travel"]] },
        ],
      },
      authHeaders: {},
      allowedOrigin: "https://sheets.googleapis.com",
      transport: ({ url, init }) => {
        requests.push({ url, body: String(init.body) });
        return Promise.resolve(Response.json({
          spreadsheetId: "spreadsheet-example",
          totalUpdatedCells: 4,
          responses: [
            { updatedRange: "Sales!A1:B1", updatedCells: 2 },
            { updatedRange: "Costs!A1:A2", updatedCells: 2 },
          ],
        }));
      },
    });

    assertEquals(requests.length, 1);
    const sent = requests[0]!;
    assertEquals(
      sent.url.pathname,
      "/v4/spreadsheets/spreadsheet-example/values:batchUpdate",
    );
    const body = JSON.parse(sent.body) as {
      valueInputOption: string;
      data: Array<{ range: string; values: unknown[][] }>;
    };
    // Google rejects values:batchUpdate without valueInputOption, so the
    // catalog default has to reach the wire when the caller omits it.
    assertEquals(body.valueInputOption, "USER_ENTERED");
    assertEquals(body.data.map((range) => range.range), [
      "Sales!A1:B1",
      "Costs!A1:A2",
    ]);
    assertEquals(body.data[1]?.values, [["Rent"], ["Travel"]]);
    assert(JSON.stringify(result).includes("totalUpdatedCells"));
  });

  it("rejects a value range without a range or values", async () => {
    const endpoint = sheetsTool(UPDATE_TOOL_ID)?.endpoint;
    assert(endpoint);
    let reached = false;
    await executeLocalIntegrationEndpoint({
      connectorName: "sheets",
      toolId: UPDATE_TOOL_ID,
      endpoint,
      args: {
        spreadsheetId: "spreadsheet-example",
        data: [{ values: [["orphan"]] }],
      },
      authHeaders: {},
      allowedOrigin: "https://sheets.googleapis.com",
      transport: () => {
        reached = true;
        return Promise.resolve(Response.json({}));
      },
    }).then(
      () => assert(false, "a value range without a range should not be sent"),
      () => {},
    );
    assertEquals(reached, false);
  });
});

describe("Sheets multi-range clear (values:batchClear)", () => {
  it("is a write tool on the values:batchClear endpoint", () => {
    const tool = sheetsTool(CLEAR_TOOL_ID);
    assert(tool, `${CLEAR_TOOL_ID} is missing from the generated Sheets catalog`);
    assertEquals(tool.requiresWrite, true);
    assertEquals(tool.endpoint?.method, "POST");
    assertEquals(
      tool.endpoint?.url,
      "https://sheets.googleapis.com/v4/spreadsheets/{spreadsheetId}/values:batchClear",
    );
    assertEquals(tool.endpoint?.body?.ranges?.type, "array");
    assertEquals(tool.endpoint?.body?.ranges?.required, true);
  });

  it("sends every range to clear in one request body", async () => {
    const endpoint = sheetsTool(CLEAR_TOOL_ID)?.endpoint;
    assert(endpoint);
    const requests: Array<{ url: URL; body: string }> = [];
    const result = await executeLocalIntegrationEndpoint({
      connectorName: "sheets",
      toolId: CLEAR_TOOL_ID,
      endpoint,
      args: {
        spreadsheetId: "spreadsheet-example",
        ranges: ["Sales!A2:D100", "Costs!A2:B100"],
      },
      authHeaders: {},
      allowedOrigin: "https://sheets.googleapis.com",
      transport: ({ url, init }) => {
        requests.push({ url, body: String(init.body) });
        return Promise.resolve(Response.json({
          spreadsheetId: "spreadsheet-example",
          clearedRanges: ["Sales!A2:D100", "Costs!A2:B100"],
        }));
      },
    });

    assertEquals(requests.length, 1);
    const sent = requests[0]!;
    assertEquals(
      sent.url.pathname,
      "/v4/spreadsheets/spreadsheet-example/values:batchClear",
    );
    assertEquals(JSON.parse(sent.body), {
      ranges: ["Sales!A2:D100", "Costs!A2:B100"],
    });
    assert(JSON.stringify(result).includes("clearedRanges"));
  });

  it("rejects an empty ranges list instead of clearing nothing", async () => {
    const endpoint = sheetsTool(CLEAR_TOOL_ID)?.endpoint;
    assert(endpoint);
    let reached = false;
    await executeLocalIntegrationEndpoint({
      connectorName: "sheets",
      toolId: CLEAR_TOOL_ID,
      endpoint,
      args: { spreadsheetId: "spreadsheet-example", ranges: [] },
      authHeaders: {},
      allowedOrigin: "https://sheets.googleapis.com",
      transport: () => {
        reached = true;
        return Promise.resolve(Response.json({}));
      },
    }).then(
      () => assert(false, "an empty ranges list should not reach the provider"),
      () => {},
    );
    assertEquals(reached, false);
  });
});
