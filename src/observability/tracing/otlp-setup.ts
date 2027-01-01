/**************************
 * OpenTelemetry OTLP Setup
 *
 * Thin wrapper that delegates to the `ext-observability-opentelemetry` extension via the
 * `TracingExporter` contract.  When the extension is not installed, all span
 * operations silently no-op.
 *
 * Reads configuration from environment variables:
 * - OTEL_TRACES_ENABLED: "true" to enable tracing
 * - OTEL_SERVICE_NAME: Service name for traces
 * - OTEL_EXPORTER_OTLP_ENDPOINT: OTLP endpoint
 * - OTEL_EXPORTER_OTLP_HEADERS: Auth headers
 **************************/

import { isTruthyEnvValue } from "#veryfront/utils/constants/env.ts";
import { MAX_SPAN_NAME_LENGTH } from "#veryfront/utils/constants/index.ts";
import { __registerTraceContextGetter, serverLogger } from "#veryfront/utils/logger/logger.ts";
import { sanitizeUrlForSpan } from "#veryfront/utils/logger/redact.ts";
import {
  type AttributeValue,
  type Context,
  context as shimContext,
  createPublicContext,
  createPublicSpan,
  defaultTextMapGetter,
  defaultTextMapSetter,
  getTracer,
  getTracerProviderRevision,
  hasObservedSpanError,
  type Link,
  observeSpanError,
  propagation as shimPropagation,
  type Span,
  SpanKind,
  SpanStatusCode,
  trace as shimTrace,
  type Tracer,
  unwrapPublicContext,
  unwrapPublicSpan,
} from "./api-shim.ts";
import { nameServerSpanByStatus, serverSpanName, trackServerSpanName } from "./server-span-name.ts";
import { formatTraceparent, parseTraceparent } from "./traceparent.ts";
import { getHostTelemetryEnv } from "./telemetry-env.ts";
import {
  sanitizeErrorForTelemetry,
  sanitizeTelemetryAttributes,
  sanitizeTelemetryAttributeValue,
  sanitizeTelemetryText,
  telemetryErrorCauseType,
  type TelemetryErrorDetail,
  telemetryErrorType,
} from "../telemetry-error.ts";
import { runAsyncWithContextFallback, runSyncWithContextFallback } from "./context-callback.ts";

const logger = serverLogger.component("otel");

/** Configuration used by otlpconfig. */
export interface OTLPConfig {
  serviceName: string;
  endpoint: string;
  headers?: Record<string, string>;
  enabled: boolean;
}

function parseHeaders(headerString: string | undefined): Record<string, string> {
  if (!headerString) return {};

  if (headerString.startsWith("Basic ")) return { Authorization: headerString };

  if (headerString.startsWith("Authorization=")) {
    return { Authorization: headerString.substring("Authorization=".length) };
  }

  const headers: Record<string, string> = {};
  for (const part of headerString.split(",")) {
    const [key, ...valueParts] = part.split("=");
    if (!key || valueParts.length === 0) continue;
    headers[key.trim()] = valueParts.join("=").trim();
  }
  return headers;
}

function getConfig(): OTLPConfig {
  // Span helpers can run during module initialization and test setup, before
  // bootstrap has loaded .env files. Read tracing env directly here so no-op
  // spans do not force early EnvironmentConfig initialization.
  return {
    enabled: isTruthyEnvValue(getHostTelemetryEnv("VERYFRONT_OTEL")) ||
      isTruthyEnvValue(getHostTelemetryEnv("OTEL_TRACES_ENABLED")),
    serviceName: getHostTelemetryEnv("OTEL_SERVICE_NAME") || "veryfront",
    endpoint: getHostTelemetryEnv("OTEL_EXPORTER_OTLP_ENDPOINT") || "",
    headers: parseHeaders(getHostTelemetryEnv("OTEL_EXPORTER_OTLP_HEADERS")),
  };
}

let cachedTracingRuntime:
  | {
    providerRevision: number;
    config: OTLPConfig;
    tracer: Tracer;
  }
  | undefined;

function getTracingRuntime(): { config: OTLPConfig; tracer: Tracer } {
  const providerRevision = getTracerProviderRevision();
  if (!cachedTracingRuntime || cachedTracingRuntime.providerRevision !== providerRevision) {
    const config = getConfig();
    cachedTracingRuntime = {
      providerRevision,
      config,
      tracer: getTracer(config.serviceName),
    };
  }

  return cachedTracingRuntime;
}

// ---------------------------------------------------------------------------
// Legacy initialise / shutdown (now delegated to bootstrap.ts + ext)
// ---------------------------------------------------------------------------

let initialized = false;

/** Initialize OTLP tracing export. */
export async function initializeOTLP(): Promise<void> {
  if (initialized) {
    logger.debug("Already initialized");
    return;
  }
  // Actual provider setup is handled by ext-observability-opentelemetry via bootstrap.
  // This is kept for backward compatibility.
  initialized = true;
  logger.debug("OTLP setup delegated to ext-observability-opentelemetry extension");
}

/** Shut down OTLP tracing export. */
export async function shutdownOTLP(): Promise<void> {
  const { shutdownProjectHttpTracing } = await import("./project-http-tracing.ts");
  await shutdownProjectHttpTracing();
  // Actual shutdown is handled by the extension loader teardown.
  logger.debug("OTLP shutdown delegated to ext-observability-opentelemetry extension");
}

/** Check whether OTLP export is enabled. */
export function isOTLPEnabled(): boolean {
  return initialized;
}

/** Initialize OTLP tracing with explicit API adapters. */
export async function initializeOTLPWithApis(): Promise<void> {
  await initializeOTLP();
}

// ---------------------------------------------------------------------------
// Span helpers — delegate to shim (which delegates to SDK if wired)
// ---------------------------------------------------------------------------

function reportTelemetryFailure(failureMessage: string, error: unknown): void {
  try {
    logger.debug(failureMessage, error);
  } catch (_) {
    /* expected: telemetry and logging failures must not affect application work */
  }
}

function runTelemetryOperation(operation: () => void, failureMessage: string): void {
  try {
    operation();
  } catch (error) {
    reportTelemetryFailure(failureMessage, error);
  }
}

function createInertContext(
  entries: ReadonlyMap<symbol, unknown> = new Map(),
): Context {
  const values = new Map(entries);
  return Object.freeze({
    getValue: (key: symbol) => values.get(key),
    setValue(key: symbol, value: unknown) {
      const next = new Map(values);
      next.set(key, value);
      return createInertContext(next);
    },
    deleteValue(key: symbol) {
      const next = new Map(values);
      next.delete(key);
      return createInertContext(next);
    },
  });
}

function createInertSpan(): Span {
  const spanContext = Object.freeze({
    traceId: "00000000000000000000000000000000",
    spanId: "0000000000000000",
    traceFlags: 0,
  });
  const span: Span = Object.freeze({
    setAttribute: () => span,
    setAttributes: () => span,
    setStatus: () => span,
    recordException: () => {},
    addEvent: () => span,
    end: () => {},
    spanContext: () => spanContext,
    updateName: () => {},
  });
  return span;
}

const INVALID_TRACE_ID = "00000000000000000000000000000000";
const INVALID_SPAN_ID = "0000000000000000";

function hasInvalidSpanContext(span: Span): boolean {
  try {
    const context = span.spanContext();
    return context.traceId === INVALID_TRACE_ID && context.spanId === INVALID_SPAN_ID;
  } catch {
    return false;
  }
}

function isUsableSpan(value: unknown): value is Span {
  if ((typeof value !== "object" && typeof value !== "function") || value === null) return false;
  try {
    const candidate = value as Span;
    return typeof candidate.setAttribute === "function" &&
      typeof candidate.setAttributes === "function" &&
      typeof candidate.setStatus === "function" &&
      typeof candidate.recordException === "function" &&
      typeof candidate.addEvent === "function" &&
      typeof candidate.end === "function" &&
      typeof candidate.spanContext === "function" &&
      typeof candidate.updateName === "function";
  } catch (_) {
    return false;
  }
}

function getActiveContextSafely(): Context {
  try {
    const activeContext = shimContext.active();
    if (activeContext) return activeContext;
  } catch (error) {
    reportTelemetryFailure("Failed to read active tracing context", error);
  }
  return createInertContext();
}

function startSpanWithFallback(
  name: string,
  attributes: Record<string, AttributeValue> | undefined,
  options: WithSpanOptions | undefined,
): { span: Span; context: Context } {
  const parentContext = getActiveContextSafely();
  let span = createInertSpan();

  try {
    const candidate = getTracingRuntime().tracer.startSpan(
      sanitizeTelemetryText(name, MAX_SPAN_NAME_LENGTH),
      {
        kind: options?.kind ?? SpanKind.INTERNAL,
        attributes: sanitizeTelemetryAttributes(attributes),
        ...(options?.links?.length ? { links: options.links } : {}),
        ...(options?.root ? { root: true } : {}),
      },
      parentContext,
    );
    if (!isUsableSpan(candidate)) {
      throw new TypeError("Tracer returned an invalid span");
    }
    span = candidate;
  } catch (error) {
    reportTelemetryFailure("Failed to start span; using inert span", error);
  }

  let spanContext = parentContext;
  try {
    spanContext = shimTrace.setSpan(parentContext, span);
  } catch (error) {
    reportTelemetryFailure("Failed to associate span with context", error);
  }
  return { span, context: spanContext };
}

function setSpanErrorStatus(span: Span, error: unknown, detail: TelemetryErrorDetail): void {
  // Sanitization runs on caller-supplied values on every error path, so it is guarded
  // like the span calls are: a throw here would turn a handled failure into a thrown one,
  // and telemetry must never change the outcome it reports on. Defence in depth -- probing
  // throwing proxy traps, accessors and toString found no input that actually throws.
  let telemetryError: Error | undefined;
  runTelemetryOperation(
    () => {
      observeSpanError(span);
      telemetryError = sanitizeErrorForTelemetry(error, detail);
    },
    "Failed to sanitize error for telemetry",
  );
  if (!telemetryError) return;
  const sanitized = telemetryError;
  runTelemetryOperation(
    () =>
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: sanitized.message,
      }),
    "Failed to set span error status",
  );
  runTelemetryOperation(
    () => span.recordException(sanitized),
    "Failed to record span exception",
  );
}

export type WithSpanOptions = {
  kind?: SpanKind;
  /**
   * Maps a thrown error to what the span should report. Supply this to say
   * something more useful than the default classification, for example naming
   * the node that failed. Return the error itself to opt a span back into the
   * raw message text and the stack trace that goes with it; anything else you
   * return is reported without a stack, since its frames would describe your
   * mapper rather than the failure.
   */
  errorStatus?: (error: unknown) => unknown;
  /**
   * Causal relationships to spans that are not this span's parent. Use for work
   * whose cause is real but whose lifetime is independent of it.
   */
  links?: Link[];
  /**
   * Start a new trace instead of continuing the caller's. Durable work wants
   * this: a child inherits the caller's sampling decision, so a sampled-out
   * caller would otherwise drop the whole thing, and work that outlives the
   * caller leaves an open span inside a finished trace. Pair it with a link
   * back to the caller so the causal edge survives.
   */
  root?: boolean;
};

/**
 * Resolve what a failed span reports.
 *
 * Fails closed: with no `errorStatus` mapper the span carries a bounded
 * classification, never the thrown error's own message. Telemetry leaves the
 * process to a vendor, and a message (plus the stack trace recorded alongside
 * it) carries whatever the thrower interpolated in. Callers that want detail on
 * the span say so explicitly; everyone else gets the safe default, including
 * call sites that do not exist yet.
 */
function spanErrorStatus(error: unknown, options: WithSpanOptions | undefined): unknown {
  const bounded = boundedSpanError(error);
  if (!options?.errorStatus) return bounded;
  let statusError: unknown = bounded;
  runTelemetryOperation(
    () => {
      // A mapper that throws, or returns nothing, has not opted this span into
      // anything, so it falls back to the bounded classification rather than to
      // the raw error.
      statusError = options.errorStatus?.(error) ?? bounded;
    },
    "Failed to derive span error status",
  );
  return statusError;
}

/** A detached error carrying only the classification, so nothing user-supplied escapes. */
function boundedSpanError(error: unknown): unknown {
  let bounded: unknown = sanitizeErrorForTelemetry("Error", "withoutStack", "Error");
  runTelemetryOperation(
    () => {
      const classification = telemetryErrorType(error);
      bounded = sanitizeErrorForTelemetry(classification, "withoutStack", classification);
    },
    "Failed to classify span error status",
  );
  return bounded;
}

/**
 * Report a failed span.
 *
 * A span exports a stack trace only for the error that actually unwound through
 * it, and only when the caller's `errorStatus` mapper handed that same error
 * back. Everything else on this path is a classification built here or in the
 * mapper: `recordException` derives `exception.stacktrace` from whatever it is
 * given, so those frames, and the absolute path of every file in them, would go
 * on the wire with every failed span.
 */
function reportSpanFailure(span: Span, error: unknown, options: WithSpanOptions | undefined): void {
  // A span whose context is the all-zero (invalid) one is what a disabled
  // tracer hands out: it discards status and exceptions and can never be
  // exported, so classifying and sanitizing the error would be pure overhead.
  // The caller's mapper still runs so its behaviour does not depend on tracing.
  if (hasInvalidSpanContext(span)) {
    if (options?.errorStatus) {
      runTelemetryOperation(
        () => void options.errorStatus?.(error),
        "Failed to derive span error status",
      );
    }
    return;
  }
  const statusError = spanErrorStatus(error, options);
  runTelemetryOperation(
    () => {
      const causeType = telemetryErrorCauseType(error);
      if (causeType !== undefined) span.setAttribute("error.cause.type", causeType);
    },
    "Failed to classify span error cause",
  );
  setSpanErrorStatus(span, statusError, statusError === error ? "withStack" : "withoutStack");
}

/** Applies span. */
export async function withSpan<T>(
  name: string,
  fn: (span: Span) => Promise<T>,
  attributes?: Record<string, AttributeValue>,
  options?: WithSpanOptions,
): Promise<T> {
  const { span, context: spanContext } = startSpanWithFallback(name, attributes, options);

  try {
    const result = await runAsyncWithContextFallback(
      (callback) => shimContext.with(spanContext, callback),
      () => fn(createPublicSpan(span)),
      (error) => reportTelemetryFailure("Failed to activate span context", error),
    );
    return result;
  } catch (error) {
    reportSpanFailure(span, error, options);
    throw error;
  } finally {
    runTelemetryOperation(() => span.end(), "Failed to end span");
  }
}

/** Applies span sync. */
export function withSpanSync<T>(
  name: string,
  fn: () => T,
  attributes?: Record<string, AttributeValue>,
  options?: WithSpanOptions,
): T {
  const { span, context: spanContext } = startSpanWithFallback(name, attributes, options);

  try {
    const result = runSyncWithContextFallback(
      (callback) => shimContext.with(spanContext, callback),
      fn,
      (error) => reportTelemetryFailure("Failed to activate span context", error),
    );
    runTelemetryOperation(
      () => span.setStatus({ code: SpanStatusCode.OK }),
      "Failed to set span success status",
    );
    return result;
  } catch (error) {
    reportSpanFailure(span, error, options);
    throw error;
  } finally {
    runTelemetryOperation(() => span.end(), "Failed to end span");
  }
}

/** Context for extract. */
export function extractContext(headers: Headers): Context | undefined {
  try {
    const carrier: Record<string, string> = {};
    for (const [k, v] of headers) carrier[k.toLowerCase()] = v;
    return createPublicContext(
      shimPropagation.extract(getActiveContextSafely(), carrier, defaultTextMapGetter),
    );
  } catch (error) {
    reportTelemetryFailure("Failed to extract tracing context", error);
    return undefined;
  }
}

/** Context for inject. */
export function injectContext(headers: Headers): void {
  try {
    const carrier: Record<string, string> = {};
    shimPropagation.inject(getActiveContextSafely(), carrier, defaultTextMapSetter);
    for (const [k, v] of Object.entries(carrier)) headers.set(k, v);
  } catch (error) {
    reportTelemetryFailure("Failed to inject tracing context", error);
  }
}

/** Starts server span. */
export function startServerSpan(
  method: string,
  path: string,
  parentContext?: unknown,
): { span: Span; context: Context } | null {
  let ctx: Context;
  let spanPath: string;
  let span: Span;
  try {
    ctx = unwrapPublicContext((parentContext ?? getActiveContextSafely()) as Context);
    spanPath = sanitizeUrlForSpan(path);
    // The name stays bounded, because it becomes a metric label. The resolved
    // path stays on `http.target` below, where it costs no cardinality.
    const candidate = getTracingRuntime().tracer.startSpan(
      sanitizeTelemetryText(
        serverSpanName(method, spanPath),
        MAX_SPAN_NAME_LENGTH,
      ),
      { kind: SpanKind.SERVER },
      ctx,
    );
    if (!isUsableSpan(candidate)) throw new TypeError("Tracer returned an invalid server span");
    span = candidate;
    trackServerSpanName(span, method, spanPath);
  } catch (error) {
    reportTelemetryFailure("Failed to start server span", error);
    return null;
  }

  runTelemetryOperation(
    () => span.setAttribute("http.method", sanitizeTelemetryAttributeValue("http.method", method)),
    "Failed to set server span method",
  );
  runTelemetryOperation(
    () =>
      span.setAttribute(
        "http.target",
        sanitizeTelemetryAttributeValue("http.target", spanPath),
      ),
    "Failed to set server span target",
  );

  let spanContext = ctx;
  try {
    spanContext = shimTrace.setSpan(ctx, span);
  } catch (error) {
    reportTelemetryFailure("Failed to associate server span with context", error);
  }
  return {
    span: createPublicSpan(span),
    context: createPublicContext(spanContext),
  };
}

/** End an active server tracing span. */
export function endServerSpan(span: unknown, statusCode: number, error?: Error): void {
  if (!span) return;

  const otelSpan = unwrapPublicSpan(span as Span);
  runTelemetryOperation(
    () => otelSpan.setAttribute("http.status_code", statusCode),
    "Failed to set server span status code",
  );
  runTelemetryOperation(
    () => nameServerSpanByStatus(otelSpan, statusCode),
    "Failed to name server span",
  );

  if (error) {
    // The handler hands over the error it caught, so these frames describe the
    // request that failed rather than this file.
    setSpanErrorStatus(otelSpan, error, "withStack");
    runTelemetryOperation(() => otelSpan.end(), "Failed to end server span");
    return;
  }

  if (statusCode >= 400) {
    runTelemetryOperation(
      () => otelSpan.setStatus({ code: SpanStatusCode.ERROR }),
      "Failed to set server span error status",
    );
    runTelemetryOperation(() => otelSpan.end(), "Failed to end server span");
    return;
  }

  runTelemetryOperation(
    () => otelSpan.setStatus({ code: SpanStatusCode.OK }),
    "Failed to set server span success status",
  );
  runTelemetryOperation(() => otelSpan.end(), "Failed to end server span");
}

/** Sets span attributes. */
export function setSpanAttributes(
  span: unknown,
  attributes: Record<string, AttributeValue>,
): void {
  if (!span) return;

  const otelSpan = unwrapPublicSpan(span as Span);
  for (const [key, value] of Object.entries(sanitizeTelemetryAttributes(attributes))) {
    runTelemetryOperation(
      () => otelSpan.setAttribute(key, value),
      "Failed to set span attribute",
    );
  }
}

/** Adds an event to a span. */
export function addSpanEvent(
  span: unknown,
  name: string,
  attributes?: Record<string, AttributeValue>,
): void {
  if (!span) return;

  const otelSpan = unwrapPublicSpan(span as Span);
  runTelemetryOperation(
    () =>
      otelSpan.addEvent(
        sanitizeTelemetryText(name, MAX_SPAN_NAME_LENGTH),
        sanitizeTelemetryAttributes(attributes),
      ),
    "Failed to add span event",
  );
}

/** Sets active span attributes. */
export function setActiveSpanAttributes(
  attributes: Record<string, AttributeValue>,
): void {
  const span = shimTrace.getActiveSpan?.();
  if (!span) return;

  for (const [key, value] of Object.entries(sanitizeTelemetryAttributes(attributes))) {
    runTelemetryOperation(
      () => span.setAttribute(key, value),
      "Failed to set active span attribute",
    );
  }
}

/** Records an event on the currently active span, if there is one. */
export function addActiveSpanEvent(
  name: string,
  attributes?: Record<string, AttributeValue>,
): void {
  addSpanEvent(shimTrace.getActiveSpan?.(), name, attributes);
}

/**
 * Marks the active span as failed.
 *
 * The error names the failure, it does not carry it: this is called from the
 * code that noticed the problem, so a stack captured here describes the
 * reporting site. It is reported without one.
 */
export function setActiveSpanErrorStatus(error: unknown): void {
  const span = shimTrace.getActiveSpan?.();
  if (!span) return;

  setSpanErrorStatus(span, error, "withoutStack");
}

/** Marks verified domain completion without replacing an observed execution failure. */
export function markSpanCompleted(span: Span): void {
  const raw = unwrapPublicSpan(span);
  if (hasObservedSpanError(raw)) return;
  runTelemetryOperation(
    () => raw.setStatus({ code: SpanStatusCode.OK }),
    "Failed to set completed span status",
  );
}

/**
 * Marks a span as failed with a stable error code.
 *
 * For work that settles its failure itself instead of throwing through the span,
 * so `withSpan` never sees it. The code becomes the status message, so it must be
 * a bounded classification rather than free text.
 */
export function markSpanFailed(span: unknown, errorCode: string): void {
  if (!span) return;

  setSpanErrorStatus(unwrapPublicSpan(span as Span), new Error(errorCode), "withoutStack");
}

/** Context for with. */
export async function withContext<T>(spanContext: unknown, fn: () => Promise<T>): Promise<T> {
  return await runAsyncWithContextFallback(
    (callback) => shimContext.with(unwrapPublicContext(spanContext as Context), callback),
    fn,
    (error) => logger.debug("Failed to activate explicit span context", error),
  );
}

/** Context for get trace. */
/**
 * The active span's identity as a `traceparent`, for storing somewhere durable.
 *
 * Undefined when nothing is tracing, so a caller persists a linkable identity
 * or none at all -- never a placeholder that resolves to no span.
 */
export function getActiveTraceparent(): string | undefined {
  try {
    const span = shimTrace.getActiveSpan?.();
    if (!span) return undefined;
    return formatTraceparent(span.spanContext());
  } catch (error) {
    reportTelemetryFailure("Failed to read active traceparent", error);
    return undefined;
  }
}

/**
 * Build a span link from a `traceparent` read back out of durable storage.
 *
 * Returns undefined for anything unparseable, so a corrupted or absent record
 * costs the link and nothing else.
 */
export function traceparentLink(
  traceparent: string | undefined,
  attributes?: Record<string, AttributeValue>,
): Link | undefined {
  const spanContext = parseTraceparent(traceparent);
  if (!spanContext) return undefined;
  return attributes
    ? { context: spanContext, attributes: sanitizeTelemetryAttributes(attributes) }
    : { context: spanContext };
}

/** A link to the span that is active right now, for a span about to be rooted away from it. */
export function activeSpanLink(
  attributes?: Record<string, AttributeValue>,
): Link | undefined {
  return traceparentLink(getActiveTraceparent(), attributes);
}

export function getTraceContext(): { traceId?: string; spanId?: string } {
  const span = shimTrace.getActiveSpan?.();
  if (!span) return {};

  try {
    const ctx = span.spanContext();
    return { traceId: ctx.traceId, spanId: ctx.spanId };
  } catch (_) {
    return {};
  }
}

// The higher observability layer owns this adapter registration. Keeping the
// dependency direction here prevents generic logging utilities from importing
// OpenTelemetry implementation code.
__registerTraceContextGetter(getTraceContext);
