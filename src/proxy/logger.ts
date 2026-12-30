import { getEnv } from "./env.ts";
import { getTraceContext } from "./tracing.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { PROXY_RUNTIME_VERSION, PROXY_SERVICE_VERSION } from "./version.ts";
import {
  ANSI,
  colorize,
  formatContextText,
  formatTimestamp,
  isRecord,
  LEVEL_COLORS,
  LEVEL_GLYPHS,
  type LogLevelName,
  padTag,
  type SerializedError,
  serializeError,
} from "#veryfront/utils/logger/core.ts";

/**
 * Request context for proxy logging.
 * Stored in AsyncLocalStorage to propagate through the call stack.
 */
interface ProxyRequestContext {
  requestId: string;
  projectSlug?: string;
  projectId?: string;
  releaseId?: string;
  branchId?: string;
  branchName?: string;
  runId?: string;
  domain?: string;
  environment?: string;
}

const requestContextStore = new AsyncLocalStorage<ProxyRequestContext>();

/**
 * Run a function with proxy request context.
 * All logs within the function will include the request context fields.
 */
export function runWithProxyRequestContext<T>(
  context: ProxyRequestContext,
  fn: () => T,
): T {
  return requestContextStore.run(context, fn);
}

/**
 * Get the current proxy request context (if any).
 */
function getProxyRequestContext(): ProxyRequestContext | undefined {
  return requestContextStore.getStore();
}

/** The proxy's request ID for the request being handled, if any. */
export function getProxyRequestId(): string | undefined {
  return getProxyRequestContext()?.requestId;
}

export type LogLevel = LogLevelName;

const LOG_LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

/**
 * Resolve the minimum log level per call so that flags set after module
 * initialization (e.g. --debug parsed in the CLI router) take effect.
 * Reading eagerly at module load would freeze the level at import time,
 * which broke --debug when the proxy module was imported before flag parsing.
 */
function getMinLogLevel(): LogLevel {
  const level = getEnv("LOG_LEVEL")?.toLowerCase();
  if (level === "debug" || level === "info" || level === "warn" || level === "error") {
    return level;
  }
  const debugFlag = getEnv("VERYFRONT_DEBUG");
  if (debugFlag === "1" || debugFlag === "true") return "debug";
  return "info";
}

function isTty(): boolean {
  try {
    if (typeof Deno !== "undefined" && typeof Deno.stdout?.isTerminal === "function") {
      return Deno.stdout.isTerminal();
    }
  } catch (_) {
    // expected: TTY detection may be unavailable
  }

  const stdout = (globalThis as { process?: { stdout?: { isTTY?: boolean } } }).process?.stdout;
  return stdout?.isTTY ?? false;
}

function shouldUseColor(): boolean {
  const env = {
    noColor: getEnv("NO_COLOR"),
    forceColor: getEnv("FORCE_COLOR"),
    logColor: getEnv("LOG_COLOR"),
    ci: getEnv("CI"),
  };

  if (env.forceColor === "0" || env.logColor === "0") return false;
  if (env.noColor !== undefined || env.ci !== undefined) return false;
  if (env.forceColor) return true;
  if (env.logColor === "1" || env.logColor === "true") return true;
  return isTty();
}

interface LogEntry {
  timestamp: string;
  level: LogLevel;
  service: string;
  /** Deployed artifact tag (OTEL_SERVICE_VERSION), or the runtime version when unset. */
  service_version: string;
  /** @deprecated Use `service_version`. Framework version, kept for saved Loki queries. */
  veryfrontVersion: string;
  message: string;
  // camelCase aliases of the snake_case fields below. Remove each one once no
  // Grafana dashboard, alert rule or saved Loki query filters on it.
  /** @deprecated Use `trace_id`. */
  traceId?: string;
  /** @deprecated Use `span_id`. */
  spanId?: string;
  /** @deprecated Use `request_id`. */
  requestId?: string;
  /** @deprecated Use `project_slug`. */
  projectSlug?: string;
  /** @deprecated Use `project_id`. */
  projectId?: string;
  /** @deprecated Use `release_id`. */
  releaseId?: string;
  /** @deprecated Use `branch_id`. */
  branchId?: string;
  /** @deprecated Use `branch_name`. */
  branchName?: string;
  // Standard snake_case fields shared with the runtime logger and the API, so
  // one Loki filter scopes lines from every service to a project.
  trace_id?: string;
  span_id?: string;
  request_id?: string;
  project_slug?: string;
  project_id?: string;
  release_id?: string;
  branch_id?: string;
  branch_name?: string;
  run_id?: string;
  domain?: string;
  environment?: string;
  context?: Record<string, unknown>;
  error?: SerializedError;
}

function formatTextLine(
  level: LogLevel,
  message: string,
  context: Record<string, unknown> | undefined,
  error: SerializedError | undefined,
): string {
  const enableColor = shouldUseColor();
  const timestamp = colorize(formatTimestamp(), ANSI.dim, enableColor);
  const tag = colorize(padTag("PROXY"), ANSI.cyan, enableColor);
  const glyph = colorize(LEVEL_GLYPHS[level], LEVEL_COLORS[level], enableColor);
  const contextText = formatContextText(context ?? {}, error, enableColor);
  return `${timestamp}  ${tag} ${glyph} ${message}${contextText}`;
}

function isProduction(): boolean {
  return getEnv("NODE_ENV") === "production";
}

function getLogFormat(): "json" | "text" {
  const format = getEnv("LOG_FORMAT");
  if (format === "json" || format === "text") return format;
  return isProduction() ? "json" : "text";
}

/** Serialize one proxy log line in the JSON shape Loki ingests. */
export function formatProxyJsonLine(
  level: LogLevel,
  message: string,
  context?: Record<string, unknown>,
  error?: unknown,
): string {
  const traceCtx = getTraceContext();
  const reqCtx = getProxyRequestContext();

  const entry: LogEntry = {
    timestamp: new Date().toISOString(),
    level,
    service: "proxy",
    service_version: PROXY_SERVICE_VERSION,
    veryfrontVersion: PROXY_RUNTIME_VERSION,
    message,
    ...(traceCtx.traceId && {
      traceId: traceCtx.traceId,
      spanId: traceCtx.spanId,
      trace_id: traceCtx.traceId,
      span_id: traceCtx.spanId,
    }),
    // Include request context fields at top level (like renderer logs)
    ...(reqCtx?.requestId && { requestId: reqCtx.requestId, request_id: reqCtx.requestId }),
    ...(reqCtx?.projectSlug &&
      { projectSlug: reqCtx.projectSlug, project_slug: reqCtx.projectSlug }),
    ...(reqCtx?.projectId && { projectId: reqCtx.projectId, project_id: reqCtx.projectId }),
    ...(reqCtx?.releaseId && { releaseId: reqCtx.releaseId, release_id: reqCtx.releaseId }),
    ...(reqCtx?.branchId && { branchId: reqCtx.branchId, branch_id: reqCtx.branchId }),
    ...(reqCtx?.branchName && { branchName: reqCtx.branchName, branch_name: reqCtx.branchName }),
    ...(reqCtx?.runId && { run_id: reqCtx.runId }),
    ...(reqCtx?.domain && { domain: reqCtx.domain }),
    ...(reqCtx?.environment && { environment: reqCtx.environment }),
  };

  if (context && Object.keys(context).length > 0) entry.context = context;

  const serializedError = serializeError(error);
  if (serializedError) entry.error = serializedError;

  return JSON.stringify(entry);
}

class ProxyLogger {
  private log(
    level: LogLevel,
    message: string,
    context?: Record<string, unknown>,
    error?: unknown,
  ): void {
    // Resolve level and format per call so --debug flags set after module init take effect.
    if (LOG_LEVEL_ORDER[level] < LOG_LEVEL_ORDER[getMinLogLevel()]) return;
    const format = getLogFormat();

    if (format !== "json") {
      console.log(formatTextLine(level, message, context, serializeError(error)));
      return;
    }

    console.log(formatProxyJsonLine(level, message, context, error));
  }

  debug(message: string, context?: Record<string, unknown>): void {
    this.log("debug", message, context);
  }

  info(message: string, context?: Record<string, unknown>): void {
    this.log("info", message, context);
  }

  warn(message: string, context?: Record<string, unknown>): void {
    this.log("warn", message, context);
  }

  error(message: string, error?: unknown): void;
  error(message: string, context: Record<string, unknown>, error?: unknown): void;
  error(
    message: string,
    contextOrError?: Record<string, unknown> | unknown,
    error?: unknown,
  ): void {
    if (error !== undefined) {
      this.log("error", message, contextOrError as Record<string, unknown>, error);
      return;
    }

    if (contextOrError instanceof Error) {
      this.log("error", message, undefined, contextOrError);
      return;
    }

    this.log("error", message, contextOrError as Record<string, unknown>);
  }

  /**
   * Create a child logger with bound context.
   */
  child(context: Record<string, unknown>): ChildProxyLogger {
    return new ChildProxyLogger(this, context);
  }
}

class ChildProxyLogger {
  constructor(
    private parent: ProxyLogger,
    private boundContext: Record<string, unknown>,
  ) {}

  private merge(ctx?: Record<string, unknown>): Record<string, unknown> {
    return { ...this.boundContext, ...ctx };
  }

  debug(message: string, context?: Record<string, unknown>): void {
    this.parent.debug(message, this.merge(context));
  }

  info(message: string, context?: Record<string, unknown>): void {
    this.parent.info(message, this.merge(context));
  }

  warn(message: string, context?: Record<string, unknown>): void {
    this.parent.warn(message, this.merge(context));
  }

  error(message: string, error?: unknown): void;
  error(message: string, context: Record<string, unknown>, error?: unknown): void;
  error(
    message: string,
    contextOrError?: Record<string, unknown> | unknown,
    error?: unknown,
  ): void {
    if (error !== undefined) {
      this.parent.error(message, this.merge(contextOrError as Record<string, unknown>), error);
      return;
    }

    if (contextOrError instanceof Error) {
      this.parent.error(message, this.boundContext, contextOrError);
      return;
    }

    if (isRecord(contextOrError)) {
      this.parent.error(message, this.merge(contextOrError));
      return;
    }

    this.parent.error(message, this.merge(contextOrError as Record<string, unknown>));
  }

  child(context: Record<string, unknown>): ChildProxyLogger {
    return new ChildProxyLogger(this.parent, this.merge(context));
  }
}

export const proxyLogger = new ProxyLogger();
