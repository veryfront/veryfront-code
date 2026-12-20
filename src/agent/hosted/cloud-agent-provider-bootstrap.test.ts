import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { trace } from "npm:@opentelemetry/api@1.9.1";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "npm:@opentelemetry/sdk-trace-base@2.12.1";
import {
  getGlobalTracerProvider,
  installGlobalTelemetryAPI,
} from "#veryfront/observability/tracing/api-shim.ts";
import { createHostedServiceAuth } from "../service/auth.ts";
import { createNodeVeryfrontCloudAgentServiceRuntimeOptions } from "./cloud-agent-chat-execution.ts";
import { createNodeVeryfrontCloudAgentServiceContext } from "./cloud-agent-config.ts";
import {
  isMissingOpenTelemetryNodeTelemetryProviderError,
  resolveNodeVeryfrontCloudAgentServiceOptions,
} from "./cloud-agent-provider-bootstrap.ts";

Deno.test("OpenTelemetry bootstrap distinguishes an absent extension from transitive failures", () => {
  const expectedSource =
    "/app/node_modules/veryfront/esm/extensions/ext-observability-opentelemetry/src/index.ts";
  const missingExtension = Object.assign(
    new Error(
      `Unable to load ${expectedSource}\n  Caused by:\n    The system cannot find the path specified. (os error 3)`,
    ),
    { code: "ERR_MODULE_NOT_FOUND" },
  );
  const missingTransitiveFile = Object.assign(
    new Error(
      "Unable to load /app/node_modules/@veryfront/ext-observability-opentelemetry/esm/src/helper.ts\n" +
        "  Caused by:\n    No such file or directory (os error 2)",
    ),
    { code: "ERR_MODULE_NOT_FOUND" },
  );
  const missingPackage = Object.assign(
    new Error(
      "Cannot find package '@veryfront/ext-observability-opentelemetry' imported from " +
        "'file:///app/node_modules/veryfront/esm/src/agent/hosted/cloud-agent-provider-bootstrap.js'",
    ),
    { code: "ERR_MODULE_NOT_FOUND" },
  );

  assertEquals(isMissingOpenTelemetryNodeTelemetryProviderError(missingExtension), true);
  assertEquals(isMissingOpenTelemetryNodeTelemetryProviderError(missingPackage), true);
  assertEquals(isMissingOpenTelemetryNodeTelemetryProviderError(missingTransitiveFile), false);
});

async function hostedContext(enabled: boolean) {
  const options = await resolveNodeVeryfrontCloudAgentServiceOptions({
    serviceName: "agent",
    env: {
      VERYFRONT_API_URL: "https://api.example.test",
      OTEL_TRACES_ENABLED: String(enabled),
      OTEL_SERVICE_NAME: "agent-staging",
    },
    createBashTool: () => Promise.resolve({ tools: {} }),
  });
  return createNodeVeryfrontCloudAgentServiceContext(options);
}

Deno.test("hosted routes preserve an installed framework tracer", async () => {
  const installation = installGlobalTelemetryAPI({ tracerProvider: getGlobalTracerProvider() });
  try {
    const context = await hostedContext(true);
    assertEquals(createNodeVeryfrontCloudAgentServiceRuntimeOptions(context).trace, context.trace);
  } finally {
    installation.dispose();
  }
});

Deno.test("standalone hosted run denials use Node telemetry when the server shim is absent", async () => {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  assertEquals(trace.setGlobalTracerProvider(provider), true);
  try {
    for (const enabled of [true, false]) {
      const runtime = createNodeVeryfrontCloudAgentServiceRuntimeOptions(
        await hostedContext(enabled),
      );
      const auth = createHostedServiceAuth({
        getConfig: () => ({ VERYFRONT_API_URL: "https://api.example.test" }),
        trace: runtime.trace,
      });
      const input = { token: "invalid", runId: "run" };
      assertEquals(await auth.verifyRunCancellationToken(input), false);
      assertEquals(await auth.verifyRunResumeToken(input), false);
      await provider.forceFlush();
      assertEquals(
        exporter.getFinishedSpans().map((span) => span.instrumentationScope.name + "/" + span.name),
        enabled
          ? [
            "agent-staging/auth.verifyRunCancellationToken",
            "agent-staging/auth.verifyRunResumeToken",
          ]
          : [],
      );
      exporter.reset();
    }
  } finally {
    trace.disable();
    await provider.shutdown();
  }
});
