import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { observeFetchRequestInit, withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "npm:@opentelemetry/sdk-trace-base@2.12.1";
import {
  _resetShimForTests,
  setGlobalTracerProvider,
} from "#veryfront/observability/tracing/api-shim.ts";
import { createRemoteMCPToolSource } from "#veryfront/tool/remote-mcp.ts";

it("traces catalog body, parsing, validation and collection without payload attributes", async () => {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  setGlobalTracerProvider(provider as never);
  try {
    await withMockFetch((_url, init) => {
      const body = JSON.parse(String(observeFetchRequestInit(init).body));
      return Promise.resolve(Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          tools: [{
            name: "read_file",
            description: "Read a file",
            inputSchema: { type: "object" },
          }],
        },
      }));
    }, async () => {
      const source = createRemoteMCPToolSource({ endpoint: "https://93.184.216.34/mcp" });
      assertEquals((await source.listTools()).map(({ name }) => name), ["read_file"]);
    });
    await provider.forceFlush();
    const spans = exporter.getFinishedSpans().filter(({ name }) => name.startsWith("mcp."));
    assertEquals(spans.map(({ name }) => name), [
      "mcp.readResponseBody",
      "mcp.parseResponse",
      "mcp.normalizeToolList",
      "mcp.collectToolList",
    ]);
    assertEquals(spans.map(({ attributes }) => attributes), [{}, {}, {}, {}]);
  } finally {
    _resetShimForTests();
    await provider.shutdown();
  }
});
