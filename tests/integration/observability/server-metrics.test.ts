import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { bootstrapProd } from "#veryfront/server/bootstrap.ts";
import { runtime } from "#veryfront/platform/adapters/registry.ts";
import {
  isMetricsEnabled,
  recordReleaseAssetBuild,
} from "#veryfront/observability/metrics/index.ts";
import { withEnvOverrides, withTempProjectDir } from "../core/bootstrap.test-helpers.ts";

type Payload = {
  resourceMetrics: {
    resource: { attributes: { key: string; value: { stringValue?: string } }[] };
    scopeMetrics: { metrics: { name: string }[] }[];
  }[];
};

describe("server OpenTelemetry metrics", () => {
  for (const enabled of [false, true]) {
    it(`honors OTEL_METRICS_ENABLED=${enabled} with a metrics-only exporter`, async () => {
      const deliveries: Payload[] = [];
      const collector = Deno.serve(
        { hostname: "127.0.0.1", port: 0, onListen() {} },
        async (req) => {
          deliveries.push(await req.json());
          return Response.json({});
        },
      );
      const restore = withEnvOverrides({
        OTEL_TRACES_ENABLED: "false",
        OTEL_LLMOBS_ENABLED: "false",
        DD_LLMOBS_ENABLED: "false",
        OTEL_LOGS_ENABLED: "false",
        OTEL_METRICS_ENABLED: String(enabled),
        OTEL_METRICS_EXPORTER: "otlp",
        OTEL_METRIC_EXPORT_INTERVAL: "60000",
        OTEL_SERVICE_NAME: "veryfront-server-build",
        OTEL_EXPORTER_OTLP_HEADERS: undefined,
        OTEL_EXPORTER_OTLP_METRICS_HEADERS: undefined,
        OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: `http://127.0.0.1:${collector.addr.port}/v1/metrics`,
      });
      try {
        await withTempProjectDir("metrics", async (dir) => {
          const server = await bootstrapProd(dir, await runtime.get());
          try {
            recordReleaseAssetBuild({
              dependencyMode: "source",
              outcome: "success",
              durationMs: 42,
              dependencyCount: 2,
            });
          } finally {
            // Shutdown flushes the real periodic exporter.
            await server.dispose?.();
          }
        });
        assertEquals(isMetricsEnabled(), false);
        const services = deliveries.flatMap((payload) =>
          payload.resourceMetrics.filter((resource) =>
            resource.scopeMetrics.some((scope) =>
              scope.metrics.some((metric) => metric.name === "veryfront.release_asset.builds")
            )
          ).map((resource) =>
            resource.resource.attributes.find((entry) => entry.key === "service.name")?.value
              .stringValue
          )
        );
        assertEquals(services, enabled ? ["veryfront-server-build"] : []);
        if (!enabled) assertEquals(deliveries, []);
      } finally {
        restore();
        await collector.shutdown();
      }
    });
  }
});
