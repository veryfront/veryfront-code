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
  function attachNodeTracingAPI(): void {
    const nodeAPI = options.nodeTracingAPI;
    if (
      telemetryConfig.tracesEnabled && nodeAPI &&
      !api.isGlobalTracerProviderInstalled()
    ) {
      api.installGlobalTelemetryAPI({
        ...api.getGlobalTelemetryAPISnapshot(),
        tracerProvider: { getTracer: (name, version) => nodeAPI.trace.getTracer(name, version) },
        contextAccessor: nodeAPI.context,
        activeSpanAccessor: {
          getActiveSpan: () => nodeAPI.trace.getSpan(nodeAPI.context.active()),
          getSpan: (ctx) => nodeAPI.trace.getSpan(ctx),
          setSpan: (ctx, span) => nodeAPI.trace.setSpan(ctx, span),
        },
      });
    }
  }
  // Embedded hosts initialize their own Node SDK and never call our initializer.
  // When service tracing selects that fallback, framework spans must share it.
  // Read ownership on each use so a later host provider remains authoritative.
  const tracingAPI = () => {
    attachNodeTracingAPI();
    return api;
  };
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
    initializeOpenTelemetry: async () => {
      const initialized = await initializeNodeAgentServiceOpenTelemetry({
        ...telemetryConfig,
        logger: options.telemetryLogger,
        processTarget: options.processTarget,
        registerLogRecordEmitter: __registerLogRecordEmitter,
      });
      // Recheck ownership after SDK initialization so a concurrently installed
      // host provider remains authoritative.
      if (initialized) attachNodeTracingAPI();
      return initialized;
    },
  };
}

/** Create node hosted agent service runtime infrastructure. */
export const createNodeHostedAgentServiceRuntimeInfrastructure =
  createNodeAgentServiceRuntimeInfrastructure;
