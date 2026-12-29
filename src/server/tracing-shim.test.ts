import { assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { register, reset } from "#veryfront/extensions/contracts.ts";
import type { TracingExporter } from "#veryfront/extensions/observability/tracing-exporter.ts";
import {
  isMetricsEnabled,
  recordHttpRequest,
  recordReleaseAssetBuild,
} from "#veryfront/observability/metrics/index.ts";
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from "npm:@opentelemetry/sdk-metrics@2.12.1";
import { wireTracingShim } from "./tracing-shim.ts";

describe("server metrics bootstrap", () => {
  for (const enabled of [true, false]) {
    it(`exports only bounded release metrics with metrics enabled=${enabled}`, async () => {
      const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
      const provider = new MeterProvider({
        readers: [new PeriodicExportingMetricReader({ exporter })],
      });
      // The extension only supplies a metrics API when its signal gate is open.
      register<TracingExporter>("TracingExporter", {
        start: () => Promise.resolve(),
        export: () => Promise.resolve(),
        shutdown: () => provider.shutdown(),
        getProvider: () => ({ getTracer: () => ({}) }),
        getMetricsAPI: () => enabled ? provider : null,
      });
      const dispose = wireTracingShim();
      try {
        recordHttpRequest({ project_id: "project", url: "/dynamic", run_id: "run" });
        recordReleaseAssetBuild({
          dependencyMode: "immutable",
          outcome: "success",
          durationMs: 42,
          dependencyCount: 3,
        });
        recordReleaseAssetBuild({
          dependencyMode: "source",
          outcome: "failure",
          durationMs: 12,
          failureCode: "unexpected-dynamic-code",
        });
        await provider.forceFlush();
        const metrics = exporter.getMetrics().flatMap((resource) =>
          resource.scopeMetrics.flatMap((scope) => scope.metrics)
        );
        assertEquals(
          metrics.map((metric) => metric.descriptor.name).sort(),
          enabled
            ? [
              "veryfront.release_asset.build.dependencies",
              "veryfront.release_asset.build.duration",
              "veryfront.release_asset.builds",
            ]
            : [],
        );
        assertEquals(isMetricsEnabled(), enabled);
        if (enabled) {
          const builds = metrics.find((metric) => metric.descriptor.name.endsWith(".builds"));
          assertExists(builds);
          assertEquals(builds.dataPoints.map(({ attributes, value }) => ({ attributes, value })), [
            { attributes: { dependency_mode: "immutable", outcome: "success" }, value: 1 },
            {
              attributes: {
                dependency_mode: "source",
                outcome: "failure",
                failure_code: "release-asset-build-error",
              },
              value: 1,
            },
          ]);
        }
      } finally {
        dispose();
        reset();
        await provider.shutdown();
      }
      assertEquals(isMetricsEnabled(), false);
    });
  }
});
