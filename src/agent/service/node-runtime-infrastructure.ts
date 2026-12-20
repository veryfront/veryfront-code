import * as api from "#veryfront/observability/tracing/api-shim.ts";
import {
  createOpenTelemetryServiceTracer,
  type ServiceTracerAttributes,
} from "../../observability/tracing/service-tracer.ts";
import { __registerLogRecordEmitter, agentLogger, type Logger } from "../../utils/logger/logger.ts";
import {
  type AgentServiceConfig,
  type AgentServiceConfigInput,
  parseAgentServiceConfig,
} from "./config.ts";
import {
  initializeNodeAgentServiceOpenTelemetry,
  type NodeAgentServiceTelemetryEnv,
  type NodeAgentServiceTelemetryLogger,
  type NodeAgentServiceTelemetryProcessTarget,
  resolveNodeAgentServiceTelemetryConfig,
} from "./node-telemetry.ts";
import {
  initializeNodeAgentServiceSentryApplicationErrors,
  type NodeAgentServiceApplicationErrorEnv,
  type NodeAgentServiceApplicationErrorLifecycle,
} from "./node-sentry.ts";

/** Options accepted by create node agent service runtime infrastructure. */
export type CreateNodeAgentServiceRuntimeInfrastructureOptions = {
  serviceName: string;
  env: AgentServiceConfigInput & NodeAgentServiceTelemetryEnv & NodeAgentServiceApplicationErrorEnv;
  telemetryLogger?: NodeAgentServiceTelemetryLogger;
  /** Standalone service fallback when the host has not installed a tracer. */
  nodeTracingAPI?: {
    context: api.ContextAccessor;
    trace: Pick<typeof api.trace, "getTracer" | "getSpan" | "setSpan">;
  };
  processTarget?: NodeAgentServiceTelemetryProcessTarget;
};

/** Options accepted by create node hosted agent service runtime infrastructure. */
export type CreateNodeHostedAgentServiceRuntimeInfrastructureOptions =
  CreateNodeAgentServiceRuntimeInfrastructureOptions;

/** Public API contract for node agent service runtime infrastructure. */
export type NodeAgentServiceRuntimeInfrastructure = {
  getConfig(): AgentServiceConfig;
  logger: Logger;
  tracer: ReturnType<typeof createOpenTelemetryServiceTracer>["tracer"];
  setActiveSpanAttributes(attributes: ServiceTracerAttributes): void;
  getTraceContext(): { traceId?: string; spanId?: string };
  initializeApplicationErrors(): Promise<NodeAgentServiceApplicationErrorLifecycle>;
  initializeOpenTelemetry(): Promise<boolean>;
};

/** Public API contract for node hosted agent service runtime infrastructure. */
export type NodeHostedAgentServiceRuntimeInfrastructure = NodeAgentServiceRuntimeInfrastructure;

/** Create node agent service runtime infrastructure. */
export function createNodeAgentServiceRuntimeInfrastructure(
  options: CreateNodeAgentServiceRuntimeInfrastructureOptions,
): NodeAgentServiceRuntimeInfrastructure {
  const telemetryConfig = resolveNodeAgentServiceTelemetryConfig({
    env: options.env,
    defaultServiceName: options.serviceName,
  });
  // A host can install its tracer after service construction. Read the same
  // API for span creation, attribute enrichment and log correlation.
  const tracingAPI = () =>
    telemetryConfig.tracesEnabled && options.nodeTracingAPI &&
      !api.isGlobalTracerProviderInstalled()
      ? options.nodeTracingAPI
      : api;
  const serviceTracer = createOpenTelemetryServiceTracer({
    serviceName: telemetryConfig.serviceName,
    get context() {
      return tracingAPI().context;
    },
    get trace() {
      return tracingAPI().trace;
    },
    errorStatusCode: api.SpanStatusCode.ERROR,
  });

  return {
    getConfig: () => parseAgentServiceConfig(options.env),
    logger: agentLogger.component(options.serviceName),
    tracer: serviceTracer.tracer,
    setActiveSpanAttributes: serviceTracer.setActiveSpanAttributes,
    getTraceContext: serviceTracer.getTraceContext,
    initializeApplicationErrors: () =>
      initializeNodeAgentServiceSentryApplicationErrors({
        env: options.env,
        defaultServiceName: telemetryConfig.serviceName,
      }).catch((error) => {
        agentLogger.error("Failed to initialize Sentry application error reporting:", { error });
        return {
          enabled: false,
          captureStartupError: () => {},
          flush: () => Promise.resolve(true),
          reset: () => {},
        };
      }),
    initializeOpenTelemetry: () =>
      initializeNodeAgentServiceOpenTelemetry({
        ...telemetryConfig,
        logger: options.telemetryLogger,
        processTarget: options.processTarget,
        registerLogRecordEmitter: __registerLogRecordEmitter,
      }),
  };
}

/** Create node hosted agent service runtime infrastructure. */
export const createNodeHostedAgentServiceRuntimeInfrastructure =
  createNodeAgentServiceRuntimeInfrastructure;
