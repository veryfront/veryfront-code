import { metrics as otelMetrics } from "npm:@opentelemetry/api@1.9.1";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { bootstrapProd } from "#veryfront/server/bootstrap.ts";
import { runtime } from "#veryfront/platform/adapters/registry.ts";
import {
  isMetricsEnabled,
  recordReleaseAssetBuild,
} from "#veryfront/observability/metrics/index.ts";
import { withEnvOverrides, withTempProjectDir } from "../core/bootstrap.test-helpers.ts";
import { resolveOtlpExtensionConfig } from "../../../extensions/ext-observability-opentelemetry/src/index.ts";

type Aggregation = { aggregationTemporality: number };
type Payload = {
  resourceMetrics: {
    resource: { attributes: { key: string; value: { stringValue?: string } }[] };
    scopeMetrics: { metrics: { name: string; sum?: Aggregation; histogram?: Aggregation }[] }[];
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
      // Use the hosted gateway's temporality while delivering only to the local collector.
      const hosted = resolveOtlpExtensionConfig((name) =>
        name === "OTEL_EXPORTER_OTLP_ENDPOINT"
          ? "https://otlp-gateway-prod-eu-west-2.grafana.net/otlp"
          : undefined
      );
      const restore = withEnvOverrides({
        OTEL_TRACES_ENABLED: "false",
        OTEL_LLMOBS_ENABLED: "false",
        DD_LLMOBS_ENABLED: "false",
        OTEL_LOGS_ENABLED: "false",
        OTEL_METRICS_ENABLED: String(enabled),
        OTEL_METRICS_EXPORTER: "otlp",
        OTEL_METRIC_EXPORT_INTERVAL: "60000",
        OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: hosted.metricsTemporalityPreference,
        OTEL_SERVICE_NAME: "veryfront-server-build",
        OTEL_RESOURCE_ATTRIBUTES: undefined,
        OTEL_EXPORTER_OTLP_HEADERS: undefined,
        OTEL_EXPORTER_OTLP_METRICS_HEADERS: undefined,
        OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: `http://127.0.0.1:${collector.addr.port}/v1/metrics`,
      });
      try {
        const instanceIds: (string | undefined)[] = [];
        const configuredIds = enabled ? [undefined, undefined, "explicit-replica"] : [undefined];
        for (const configuredId of configuredIds) {
          const restoreIdentity = withEnvOverrides({
            OTEL_RESOURCE_ATTRIBUTES: configuredId && `service.instance.id=${configuredId}`,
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
                // Model independent processes instead of reusing the SDK global.
                otelMetrics.disable();
              }
            });
          } finally {
            restoreIdentity();
          }
          assertEquals(isMetricsEnabled(), false);
        }
        const resources = deliveries.flatMap((payload) =>
          payload.resourceMetrics.filter((resource) =>
            resource.scopeMetrics.some((scope) =>
              scope.metrics.some((metric) => metric.name === "veryfront.release_asset.builds")
            )
          )
        );
        for (const resource of resources) {
          assertEquals(
            resource.resource.attributes.find((entry) => entry.key === "service.name")?.value
              .stringValue,
            "veryfront-server-build",
          );
          instanceIds.push(
            resource.resource.attributes.find((entry) => entry.key === "service.instance.id")
              ?.value.stringValue,
          );
        }
        assertEquals(resources.length, enabled ? 3 : 0);
        if (enabled) {
          assertEquals(instanceIds.every((id) => typeof id === "string" && id.length > 0), true);
          assertEquals(new Set(instanceIds).size, 3);
          assertEquals(instanceIds[2], "explicit-replica");
        }
        const metrics = deliveries.flatMap((payload) =>
          payload.resourceMetrics.flatMap((resource) =>
            resource.scopeMetrics.flatMap((scope) => scope.metrics)
          )
        );
        // OTLP encodes AGGREGATION_TEMPORALITY_CUMULATIVE as 2.
        if (enabled) {
          for (const suffix of ["builds", "build.duration", "build.dependencies"]) {
            const metric = metrics.find((m) => m.name === `veryfront.release_asset.${suffix}`);
            assertEquals((metric?.sum ?? metric?.histogram)?.aggregationTemporality, 2, suffix);
          }
        }
        if (!enabled) assertEquals(deliveries, []);
      } finally {
        restore();
        await collector.shutdown();
      }
    });
  }
});
