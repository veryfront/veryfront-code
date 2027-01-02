import "#veryfront/schemas/_test-setup.ts";
import fc from "npm:fast-check@4.11.1";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { dataLines, sseCases } from "#veryfront/testing/sse.test-helpers.ts";
import { formatSSEEvent, formatSSEPrimingEvent, formatSSERetry } from "#veryfront/mcp/sse.ts";
import { createRemoteMCPToolSource } from "#veryfront/tool/remote-mcp.ts";

describe("complete MCP SSE responses", () => {
  it("selects the matching formatted JSON-RPC result and normalizes tool schemas", async () => {
    await fc.assert(
      fc.asyncProperty(sseCases, async ({ values, multiline, terminated, eol }) => {
        const tools = values.map((description, i) => ({
          name: "tool_" + i,
          description,
          inputSchema: {},
        }));
        const reply = { jsonrpc: "2.0", id: "docs:tools:list", result: { tools } };
        const formatted = formatSSEEvent(reply, "2");
        assertEquals(formatted, `id: 2\ndata: ${JSON.stringify(reply)}\n\n`);
        const event = multiline ? dataLines(reply, true, "\n") + "\n\n" : formatted;
        const body = [
          ": ping\n\n",
          formatSSERetry(100),
          formatSSEPrimingEvent("1"),
          formatSSEEvent({ ...reply, id: "other", result: { tools: [] } }),
          "data: {\n\n",
          terminated ? event : event.slice(0, -2),
        ].join("").replaceAll("\n", eol === "\r" ? "\n" : eol);
        const source = createRemoteMCPToolSource({ id: "docs", endpoint: "https://93.184.216.34" });
        const actual = await withMockFetch(
          () =>
            Promise.resolve(
              new Response(body, { headers: { "Content-Type": "text/event-stream" } }),
            ),
          () => source.listTools(),
        );
        assertEquals(
          actual,
          tools.map(({ name, description }) => ({
            name,
            description,
            parameters: { type: "object", properties: {} },
          })),
        );
      }),
      { numRuns: 30 },
    );
  });
});
