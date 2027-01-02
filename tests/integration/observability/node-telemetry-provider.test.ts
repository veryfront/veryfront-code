import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { OpenTelemetryNodeTelemetryProvider } from "../../../extensions/ext-observability-opentelemetry/src/index.ts";
import { loadOpenTelemetryRuntime } from "../../../extensions/ext-observability-opentelemetry/src/tracing-exporter.ts";
import type { NodeTelemetryLogRecordEmitter } from "#veryfront/extensions/observability/index.ts";

it("exports traces, model traces, metrics and logs through the Node SDK", async () => {
  const received = new Map<string, string>();
  const collector = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen: () => {} },
    async (request) => {
      const path = new URL(request.url).pathname;
      received.set(path, (received.get(path) ?? "") + await request.text());
      return Response.json({});
    },
  );
  const origin = `http://127.0.0.1:${collector.addr.port}`;
  const provider = new OpenTelemetryNodeTelemetryProvider();
  const { trace } = await provider.loadTracingAPI();
  let emitLog: NodeTelemetryLogRecordEmitter | undefined;

  try {
    assertEquals(
      await provider.initialize({
        serviceName: "node-telemetry-test",
        serviceVersion: "1.0.0",
        deploymentEnvironment: "test",
        samplingRatio: 1,
        tracesEndpoint: `${origin}/v1/traces`,
        llmObservabilityEnabled: true,
        llmObservabilityEndpoint: `${origin}/v1/model-traces`,
        metricsEnabled: true,
        metricsEndpoint: `${origin}/v1/metrics`,
        logsEnabled: true,
        logsEndpoint: `${origin}/v1/logs`,
        instrumentation: { fs: false, http: false, express: false },
        registerLogRecordEmitter: (emitter) => emitLog = emitter,
      }),
      true,
    );

    const tracer = trace.getTracer("node-telemetry-test");
    tracer.startSpan("ordinary-span").end();
    tracer.startSpan("model-span", { attributes: { "gen_ai.operation.name": "chat" } }).end();
    emitLog?.({ level: "warn", message: "log-from-service" });
  } finally {
    await provider.shutdown();
    await collector.shutdown();
    await resetOpenTelemetryGlobals();
  }

  assertStringIncludes(received.get("/v1/traces") ?? "", "ordinary-span");
  const modelTraces = received.get("/v1/model-traces") ?? "";
  assertStringIncludes(modelTraces, "model-span");
  assertEquals(modelTraces.includes("ordinary-span"), false);
  assertStringIncludes(received.get("/v1/metrics") ?? "", "veryfront.agent.telemetry.startups");
  assertStringIncludes(received.get("/v1/logs") ?? "", "log-from-service");
});

async function resetOpenTelemetryGlobals(): Promise<void> {
  const { api, apiLogs } = await loadOpenTelemetryRuntime();
  for (const global of [api.context, api.metrics, api.propagation, api.trace, apiLogs.logs]) {
    global.disable();
  }
}
