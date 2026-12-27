import { describe, it } from "#veryfront/testing/bdd.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import "#veryfront/schemas/_test-setup.ts";
import { getConnector } from "../../../src/integrations/index.ts";
import { executeLocalIntegrationEndpoint } from "../../../src/integrations/local-endpoint-executor.ts";

const TOOL_ID = "sheets__batch_get_values";

function batchGetTool() {
  return getConnector("sheets")?.tools.find((tool) => tool.id === TOOL_ID);
}

describe("Sheets multi-range read (values:batchGet)", () => {
  it("is a read tool on the values:batchGet endpoint", () => {
    const tool = batchGetTool();
    assert(tool, `${TOOL_ID} is missing from the generated Sheets catalog`);
    assertEquals(tool.requiresWrite, false);
    assertEquals(tool.endpoint?.method, "GET");
    assertEquals(
      tool.endpoint?.url,
      "https://sheets.googleapis.com/v4/spreadsheets/{spreadsheetId}/values:batchGet",
    );
    assertEquals(tool.endpoint?.params?.ranges?.type, "string[]");
    assertEquals(tool.endpoint?.params?.ranges?.in, "query");
    assertEquals(tool.endpoint?.params?.ranges?.required, true);
  });

  it("sends every range as a repeated ranges query parameter in one request", async () => {
    const endpoint = batchGetTool()?.endpoint;
    assert(endpoint);
    const urls: URL[] = [];
    const result = await executeLocalIntegrationEndpoint({
      connectorName: "sheets",
      toolId: TOOL_ID,
      endpoint,
      args: {
        spreadsheetId: "spreadsheet-example",
        ranges: ["Sales!A1:C10", "Costs!A:B"],
        valueRenderOption: "UNFORMATTED_VALUE",
      },
      authHeaders: {},
      allowedOrigin: "https://sheets.googleapis.com",
      transport: ({ url }) => {
        urls.push(url);
        return Promise.resolve(Response.json({
          spreadsheetId: "spreadsheet-example",
          valueRanges: [
            { range: "Sales!A1:C10", values: [["a"]] },
            { range: "Costs!A1:B1000", values: [["b"]] },
          ],
        }));
      },
    });

    assertEquals(urls.length, 1);
    const url = urls[0]!;
    assertEquals(
      url.pathname,
      "/v4/spreadsheets/spreadsheet-example/values:batchGet",
    );
    assertEquals(url.searchParams.getAll("ranges"), ["Sales!A1:C10", "Costs!A:B"]);
    assertEquals(url.searchParams.get("valueRenderOption"), "UNFORMATTED_VALUE");
    assert(JSON.stringify(result).includes("Costs!A1:B1000"));
  });
});
