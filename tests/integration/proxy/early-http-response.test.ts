import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { fetchWithPinnedAddresses } from "#veryfront/platform/compat/http/pinned-fetch.ts";
import { OtlpTracingExporter } from "../../../extensions/ext-observability-opentelemetry/src/index.ts";

// The response finishes while the upload still exceeds the TCP send buffer.
// Half-close first so the client sees the response before the broken write.
async function earlyResponse(send: (url: URL) => Promise<void>) {
  using server = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const result = send(new URL("http://127.0.0.1:" + server.addr.port + "/v1/traces"));
  using peer = await server.accept();
  await peer.read(new Uint8Array(1024));
  await peer.write(new TextEncoder().encode("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"));
  await peer.closeWrite();
  await result;
}

it("keeps a late pinned upload error on its socket", async () => {
  await earlyResponse(async (url) => {
    const response = await fetchWithPinnedAddresses(url, ["127.0.0.1"], {
      method: "POST",
      body: new Uint8Array(16 * 1024 * 1024),
    });
    assertEquals(await response.text(), "");
  });
});

it("keeps a late telemetry upload error on its socket", async () => {
  await earlyResponse(async (url) => {
    const config: Record<string, string> = {
      OTEL_TRACES_ENABLED: "true",
      OTEL_TRACES_EXPORTER: "otlp",
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: url.href,
      OTEL_EXPORTER_OTLP_HEADERS: "",
      OTEL_EXPORTER_OTLP_TRACES_HEADERS: "",
      OTEL_METRICS_EXPORTER: "none",
      OTEL_LOGS_EXPORTER: "none",
      OTEL_METRICS_ENABLED: "false",
      OTEL_LOGS_ENABLED: "false",
      DD_LLMOBS_ENABLED: "false",
      OTEL_LLMOBS_ENABLED: "false",
    };
    const previous = Object.keys(config).map((key) => [key, Deno.env.get(key)] as const);
    const exporter = new OtlpTracingExporter();
    try {
      for (const [key, value] of Object.entries(config)) Deno.env.set(key, value);
      await exporter.start({});
      const tracer = exporter.getProvider().getTracer(
        "test",
      ) as import("npm:@opentelemetry/api@1.9.1").Tracer;
      tracer.startSpan("upload", { attributes: { data: "a".repeat(16 * 1024 * 1024) } }).end();
      await exporter.shutdown();
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) Deno.env.delete(key);
        else Deno.env.set(key, value);
      }
    }
  });
});
