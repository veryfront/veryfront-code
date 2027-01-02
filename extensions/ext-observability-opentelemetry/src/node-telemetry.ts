/**
 * Node SDK telemetry with auto-instrumentation for Node agent services.
 *
 * @module extensions/ext-observability-opentelemetry/node-telemetry
 */

import type {
  NodeTelemetryInitializeOptions,
  NodeTelemetryProvider,
} from "veryfront/extensions/observability";
import {
  collectorAgent,
  FilteringSpanExporter,
  headersOrDefault,
  isGenAiSpan,
  loadOpenTelemetryRuntime,
  logAttributes,
  logSeverityNumber,
  metricTemporalityPreference,
  missingOpenTelemetryPackagesError,
  type SpanExporterLike,
  unifiedServiceResourceAttributes,
} from "./tracing-exporter.ts";

async function loadNodeSdk() {
  try {
    const [autoInstrumentations, sdkNode] = await Promise.all([
      import("@opentelemetry/auto-instrumentations-node"),
      import("@opentelemetry/sdk-node"),
    ]);
    return { autoInstrumentations, sdkNode };
  } catch (error) {
    throw missingOpenTelemetryPackagesError(error);
  }
}

export class OpenTelemetryNodeTelemetryProvider implements NodeTelemetryProvider {
  private sdk: { shutdown(): Promise<void> } | null = null;

  /** Use the same API as NodeSDK without importing the SDK in core. */
  async loadTracingAPI() {
    const { trace, context } = await import("@opentelemetry/api");
    return { trace, context };
  }

  async initialize(options: NodeTelemetryInitializeOptions): Promise<boolean> {
    const tracesEnabled = options.tracesEnabled ?? true;
    const llmObservabilityEnabled = options.llmObservabilityEnabled ?? false;
    const metricsEnabled = options.metricsEnabled ?? false;
    const logsEnabled = options.logsEnabled ?? false;

    if (!tracesEnabled && !llmObservabilityEnabled && !metricsEnabled && !logsEnabled) return false;

    const [otel, { autoInstrumentations, sdkNode }] = await Promise.all([
      loadOpenTelemetryRuntime(),
      loadNodeSdk(),
    ]);
    const resource = otel.resources.resourceFromAttributes(unifiedServiceResourceAttributes({
      serviceName: options.serviceName,
      serviceVersion: options.serviceVersion,
      deploymentEnvironment: options.deploymentEnvironment,
    }));

    const spanProcessors = [];

    if (tracesEnabled) {
      spanProcessors.push(
        new otel.sdkTraceBase.BatchSpanProcessor(
          new otel.traceExporter.OTLPTraceExporter({
            httpAgentOptions: collectorAgent("TRACES"),
            url: options.tracesEndpoint,
            headers: headersOrDefault(options.tracesHeaders, options.exporterHeaders),
          }),
          {
            maxExportBatchSize: 100,
            scheduledDelayMillis: 500,
          },
        ),
      );
    }

    if (llmObservabilityEnabled) {
      spanProcessors.push(
        new otel.sdkTraceBase.BatchSpanProcessor(
          new FilteringSpanExporter(
            new otel.traceExporter.OTLPTraceExporter({
              httpAgentOptions: collectorAgent("TRACES"),
              url: options.llmObservabilityEndpoint ?? options.tracesEndpoint,
              headers: headersOrDefault(options.llmObservabilityHeaders, options.tracesHeaders),
            }) as SpanExporterLike,
            isGenAiSpan,
            otel.core.ExportResultCode.SUCCESS,
          ) as never,
          {
            maxExportBatchSize: 100,
            scheduledDelayMillis: 500,
          },
        ),
      );
    }

    const metricReaders = metricsEnabled
      ? [
        new otel.sdkMetrics.PeriodicExportingMetricReader({
          exporter: new otel.metricsExporter.OTLPMetricExporter({
            httpAgentOptions: collectorAgent("METRICS"),
            url: options.metricsEndpoint,
            headers: headersOrDefault(options.metricsHeaders, options.exporterHeaders),
            temporalityPreference: metricTemporalityPreference(
              otel,
              options.metricsTemporalityPreference,
            ),
          }),
          exportIntervalMillis: options.metricsExportIntervalMillis ?? 60_000,
        }),
      ]
      : [];

    const logRecordProcessors = logsEnabled
      ? [
        new otel.sdkLogs.BatchLogRecordProcessor({
          exporter: new otel.logsExporter.OTLPLogExporter({
            httpAgentOptions: collectorAgent("LOGS"),
            url: options.logsEndpoint,
            headers: headersOrDefault(options.logsHeaders, options.exporterHeaders),
          }),
        }),
      ]
      : [];

    const sdk = new sdkNode.NodeSDK({
      resource,
      sampler: new otel.sdkTraceBase.ParentBasedSampler({
        root: new otel.sdkTraceBase.TraceIdRatioBasedSampler(options.samplingRatio),
      }),
      spanProcessors,
      metricReaders,
      logRecordProcessors,
      instrumentations: [
        autoInstrumentations.getNodeAutoInstrumentations({
          "@opentelemetry/instrumentation-fs": { enabled: options.instrumentation.fs },
          "@opentelemetry/instrumentation-http": { enabled: options.instrumentation.http },
          "@opentelemetry/instrumentation-express": { enabled: options.instrumentation.express },
        }),
      ],
    });

    sdk.start();
    this.sdk = sdk;

    if (metricsEnabled) {
      otel.api.metrics
        .getMeter(options.serviceName, options.serviceVersion)
        .createCounter("veryfront.agent.telemetry.startups")
        .add(1, {
          "deployment.environment": options.deploymentEnvironment,
          "service.name": options.serviceName,
        });
    }

    if (logsEnabled) {
      const otelLogger = otel.apiLogs.logs.getLogger(options.serviceName, options.serviceVersion);
      options.registerLogRecordEmitter?.((record) => {
        otelLogger.emit({
          timestamp: record.timestamp ? new Date(record.timestamp) : new Date(),
          severityNumber: logSeverityNumber(otel, record.level),
          severityText: record.level?.toUpperCase() ?? "INFO",
          body: record.message,
          attributes: logAttributes(record),
        });
      });
      otelLogger.emit({
        severityNumber: otel.apiLogs.SeverityNumber.INFO,
        severityText: "INFO",
        body: "OpenTelemetry log export initialized",
        attributes: {
          "deployment.environment": options.deploymentEnvironment,
          "service.name": options.serviceName,
        },
      });
    }

    options.logger?.info("OpenTelemetry initialized", {
      serviceName: options.serviceName,
      samplingRatio: options.samplingRatio,
      tracesEnabled,
      metricsEnabled,
      logsEnabled,
      llmObservabilityEnabled,
    });

    options.processTarget?.on("SIGTERM", async () => {
      await this.shutdown();
      options.logger?.info("OpenTelemetry shutdown complete");
    });

    return true;
  }

  async shutdown(): Promise<void> {
    if (!this.sdk) return;
    try {
      await this.sdk.shutdown();
    } finally {
      this.sdk = null;
    }
  }
}
