import { sanitizeBoundedDiagnosticText } from "#veryfront/errors/diagnostic-policy.ts";
import {
  beginRequestAttempt,
  startRequestTiming,
} from "#veryfront/platform/compat/http/request-timing.ts";
import { retryWithBackoff } from "#veryfront/errors/error-handlers.ts";
import { API_CLIENT_ERROR } from "#veryfront/errors/error-registry.ts";
import { VeryfrontError } from "#veryfront/errors/types.ts";
import { injectContext, withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import { SpanNames } from "#veryfront/observability/tracing/span-names.ts";
import {
  recordApiRequest,
  recordApiRetry,
} from "#veryfront/observability/simple-metrics/metrics-recorder.ts";
import {
  type BoundedRetryConfig,
  requireVeryfrontApiRetryConfig,
} from "#veryfront/utils/config-resource-limits.ts";
import { serverLogger } from "#veryfront/utils/logger/logger.ts";
import { sanitizeUrlCredentials, sanitizeUrlForSpan } from "#veryfront/utils/logger/redact.ts";
import {
  createVeryfrontApiOriginBoundOutboundFetch,
  trustedHostFetch,
} from "#veryfront/security/http/outbound-fetch.ts";
import {
  assertNativeRequestProcessing,
  createNativeRequestInit,
  nativeFetchArguments,
} from "#veryfront/platform/compat/http/native-request-init.ts";
import {
  InvalidResponseBodyUtf8Error,
  JsonStringValueTooLargeError,
  maximumJsonStringDocumentBytes,
  readResponseJsonStringBytesWithinLimit,
  readResponseTextPrefix,
} from "#veryfront/utils/response-body.ts";
import {
  createVeryfrontApiRequestUrlResolver,
  type VeryfrontApiRequestUrlResolver,
} from "./veryfront-api-url.ts";

import { getCapturedDenoRuntime, isDeno } from "#veryfront/platform/compat/runtime.ts";

// Capture connection lifecycle methods before project modules can replace them.
const denoRuntime = isDeno ? getCapturedDenoRuntime() : undefined;
const createHttpClient = denoRuntime?.createHttpClient;
const IntrinsicObjectCreate = Object.create;
const closeHttpClient = denoRuntime?.HttpClient.prototype.close;

const log = serverLogger.component("veryfront-api-transport");
const apiClientLog = serverLogger.component("veryfront-api-client");
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_VERYFRONT_API_ERROR_BODY_BYTES = 8 * 1024;
export const DEFAULT_VERYFRONT_API_SUCCESS_BODY_BYTES = 64 * 1024 * 1024;
export const MAX_VERYFRONT_API_SUCCESS_BODY_BYTES = 128 * 1024 * 1024;
const NON_RETRYABLE_RESPONSE_PROTOCOL_ERRORS = new WeakSet<object>();
// Requests may originate after project modules have run in the host process.
// Keep credential-bearing header construction on intrinsics captured at module
// initialization so replacing `Headers` or its accessors cannot observe a
// host-private token.
const NativeHeaders = Headers;
const NativeURL = URL;
const startsWith = String.prototype.startsWith;
const slice = String.prototype.slice;
const exec = RegExp.prototype.exec;
const IntrinsicReflectApply = Reflect.apply;
const HeadersPrototypeHas = NativeHeaders.prototype.has;
const HeadersPrototypeGet = NativeHeaders.prototype.get;
const HeadersPrototypeSet = NativeHeaders.prototype.set;
const HeadersPrototypeDelete = NativeHeaders.prototype.delete;

function hasHeader(headers: Headers, name: string): boolean {
  return IntrinsicReflectApply(HeadersPrototypeHas, headers, [name]) as boolean;
}

function getHeader(headers: Headers, name: string): string | null {
  return IntrinsicReflectApply(HeadersPrototypeGet, headers, [name]) as string | null;
}

function setHeader(headers: Headers, name: string, value: string): void {
  IntrinsicReflectApply(HeadersPrototypeSet, headers, [name, value]);
}

function deleteHeader(headers: Headers, name: string): void {
  IntrinsicReflectApply(HeadersPrototypeDelete, headers, [name]);
}

/** Retries after a failed attempt, with exponential backoff between `initialDelay` and `maxDelay` ms. */
export type TransportRetryConfig = BoundedRetryConfig;

/** Options for one transport request. */
export interface TransportRequestInit {
  /** Decode a response within the transport attempt, including its deadline and tracing. */
  onResponse?: VeryfrontApiTransportConfig<unknown>["onResponse"];
  method?: string;
  headers?: HeadersInit;
  body?: BodyInit | null;
  returnText?: boolean;
  /** Maximum decoded success-body bytes accepted before JSON/text parsing. */
  maxResponseBytes?: number;
  /** Stream one top-level JSON string without materializing the response envelope. */
  jsonStringFieldWithinLimit?: {
    fieldName: string;
    maximumBytes: number;
  };
  expected404?: boolean;
  timeoutMs?: number;
  /** Caller-owned cancellation signal, composed with the per-attempt timeout. */
  signal?: AbortSignal;
  /** Redirect policy for requests carrying platform credentials. Defaults to `"error"`. */
  redirect?: RequestRedirect;
  /** Allow bounded upstream error bodies in logs/error context. Defaults to true. */
  includeErrorBodyInDiagnostics?: boolean;
  /**
   * The operation is safe to send again by design (content-addressed, fenced by
   * an attempt, or setting an absolute value), so the default retry policy treats
   * it like an idempotent method. Set it only when the API dedupes the replay.
   */
  replaySafe?: boolean;
  /**
   * In problem mode the caller handles response failures. Suppress the response
   * log and preserve the API problem on the thrown error, even after retries.
   * The default keeps the transport's logging and final error wrapper.
   */
  errorResponseMode?: "default" | "problem";
}

const headerObserver = Symbol("headerObserver");
interface InternalRequestInit extends TransportRequestInit {
  [headerObserver]?: (headers: Headers) => void;
}

/** Observe a decoded reply without changing the public request options or retry policy. */
export function withResponseHeaderObserver(
  init: TransportRequestInit,
  observe: (headers: Headers) => void,
): TransportRequestInit {
  const request: InternalRequestInit = { ...init, [headerObserver]: observe };
  return request;
}

export interface VeryfrontApiTransportConfig<T> {
  baseUrl: string;
  getToken: () => string;
  /** Host credential mode. getToken supplies the bearer token or API key; none never reads it. */
  authMode?: "bearer" | "api-key" | "none";
  retry: TransportRetryConfig;
  timeoutMs?: number;
  defaultHeaders?: Record<string, string>;
  onResponse?: (
    response: Response,
    init: TransportRequestInit,
    url: string,
    signal?: AbortSignal,
  ) => Promise<T>;
  afterFetch?: (status: number, durationMs: number) => void;
  /**
   * Host retry decision. It replaces the default policy outright, including its
   * method check: the host then owns whether a mutation may be sent again.
   *
   * The default retries an idempotent request (GET, HEAD, OPTIONS, PUT, DELETE)
   * or one that carries an `Idempotency-Key` or sets `replaySafe`, on network failures, timeouts, 5xx
   * and 429. Any other request (POST, PATCH without a key) is retried only on
   * 429, because a 5xx or a lost connection may come after the server applied it.
   */
  shouldRetry?: (error: unknown, attempt: number) => boolean;
  onRetry?: (info: {
    error: Error;
    attempt: number;
    delay: number;
    isTimeout: boolean;
    url: string;
    timeoutMs: number;
  }) => void;
  wrapFinalError?: (lastError: Error, lastAttempt: number) => Error;
  wrapFetch?: (fn: () => Promise<T>, url: string, method: string, attempt: number) => Promise<T>;
  /** Optional host egress policy applied to every redirect hop. */
  outboundPolicy?: {
    authorizeUrl?: (url: URL) => void | Promise<void>;
  };
}

/** Sends requests to the Veryfront API with the transport's origin, credentials and retries. */
export interface VeryfrontApiTransport<T> {
  request(pathOrUrl: string, init?: TransportRequestInit): Promise<T>;
}

export function createVeryfrontApiTransport<T>(
  config: VeryfrontApiTransportConfig<T>,
): VeryfrontApiTransport<T> {
  const retry = requireVeryfrontApiRetryConfig(config.retry);
  return createValidatedVeryfrontApiTransport(
    config,
    retry,
    createVeryfrontApiRequestUrlResolver(config.baseUrl),
  );
}

function createValidatedVeryfrontApiTransport<T>(
  config: VeryfrontApiTransportConfig<T>,
  retry: TransportRetryConfig,
  resolveRequestUrl: VeryfrontApiRequestUrlResolver,
): VeryfrontApiTransport<T> {
  const {
    getToken,
    timeoutMs: cfgTimeout = DEFAULT_TIMEOUT_MS,
    defaultHeaders = {},
    afterFetch,
    wrapFetch,
    authMode = "bearer",
  } = config;
  if (authMode !== "bearer" && authMode !== "api-key" && authMode !== "none") {
    throw new TypeError("Veryfront API authMode must be bearer, api-key or none");
  }
  const projectsPrefix = resolveRequestUrl("/projects/");
  const defaultHeaderSnapshot = new NativeHeaders(defaultHeaders);
  const onRetry = config.onRetry;
  const { maxRetries, initialDelay, maxDelay } = retry;
  const onResponse = config.onResponse ??
    (readVeryfrontApiResponse as (r: Response, i: TransportRequestInit, u: string) => Promise<T>);
  const hostShouldRetry = config.shouldRetry ?? undefined;
  const shouldRetry = hostShouldRetry ?? defaultShouldRetry;
  const customWrapFinalError = config.wrapFinalError;
  const wrapFinalError = customWrapFinalError ??
    ((err: Error, lastAttempt: number) =>
      API_CLIENT_ERROR.create({
        detail: `API request failed after ${lastAttempt} retries: ${err.message}`,
        cause: err,
        context: { details: { originalError: err } },
      }));
  return {
    async request(
      pathOrUrl: string,
      init: InternalRequestInit = {},
    ): Promise<T> {
      // Snapshot every caller-owned option before credentials are read or I/O
      // begins. Retries and response parsing must not observe later mutation
      // of the request object, its headers, or its nested byte-limit options.
      const callerSignal = init.signal;
      const onResponseHeaders = init[headerObserver];
      callerSignal?.throwIfAborted();
      const maxResponseBytes = requireSuccessResponseByteLimit(init.maxResponseBytes);
      const jsonStringFieldWithinLimit = snapshotBoundedJsonFieldOptions(
        init.jsonStringFieldWithinLimit,
        maxResponseBytes,
      );
      const url = resolveRequestUrl(pathOrUrl);
      const method = init.method ?? "GET";
      const operation = method === "GET" ? projectReadOperation(url, projectsPrefix) : undefined;
      const timeoutMs = init.timeoutMs ?? cfgTimeout;
      const requestHeaders = new NativeHeaders(init.headers);
      const body = init.body;
      const redirect = requireRedirectPolicy(init.redirect);
      // A host predicate decides alone. Otherwise a mutation without an
      // idempotency guarantee is sent again only when the server refused it.
      const replaySafe = hostShouldRetry !== undefined ||
        init.replaySafe === true ||
        IDEMPOTENT_METHODS.has(method.toUpperCase()) ||
        hasIdempotencyKey(requestHeaders, defaultHeaderSnapshot);
      const responseInit: TransportRequestInit = Object.freeze({
        onResponse: init.onResponse,
        method,
        headers: new NativeHeaders(requestHeaders),
        body,
        returnText: init.returnText === true,
        maxResponseBytes,
        jsonStringFieldWithinLimit,
        expected404: init.expected404 === true,
        timeoutMs,
        signal: callerSignal,
        redirect,
        includeErrorBodyInDiagnostics: init.includeErrorBodyInDiagnostics !== false,
        errorResponseMode: init.errorResponseMode ?? "default",
      });
      // Capture the token once per request: retries of this request must not
      // pick up mid-flight token mutations (setRequestToken/clearRequestToken),
      // matching the pre-transport requestWithRetry semantics.
      const token = authMode === "none" ? "" : getToken();
      let responseError: unknown;
      // The status of this attempt's response, kept even when decoding its body fails.
      let attemptStatus: number | undefined;
      // A stream reset does not retire Deno's pooled HTTP2 session. After a
      // header deadline, standard project reads must leave that session behind.
      let freshProjectConnection = false;
      let responseHeaders: Headers | undefined;
      const decoded = await retryWithBackoff(
        async (signal, attempt) => {
          responseError = undefined;
          attemptStatus = undefined;
          const timing = operation && signal ? startRequestTiming(signal, timeoutMs) : undefined;
          let privateClient: Deno.HttpClient | undefined;
          let awaitingHeaders = false;
          const doFetch = async (): Promise<T> => {
            const headers = new NativeHeaders(requestHeaders);
            for (const [k, v] of defaultHeaderSnapshot) {
              if (!hasHeader(headers, k)) setHeader(headers, k, v);
            }
            injectContext(headers);
            // Attach the credential last: tracing may use the public Headers
            // prototype, and a replaced method must never receive a container
            // that already holds the host-private token. From here to the send
            // nothing yields, and the native header handling is checked first.
            assertNativeRequestProcessing();
            if (authMode === "bearer") {
              deleteHeader(headers, "X-API-Key");
              setHeader(headers, "Authorization", `Bearer ${token}`);
            } else {
              deleteHeader(headers, "Authorization");
              if (authMode === "api-key") setHeader(headers, "X-API-Key", token);
              else deleteHeader(headers, "X-API-Key");
            }
            const start = performance.now();
            // A null-prototype init and header record, sent through the host
            // transport captured at load rather than a global `fetch` project
            // code may have replaced.
            const requestInit = createNativeRequestInit(undefined, {
              method,
              headers,
              body,
              signal,
              redirect,
            });
            let res: Response;
            if (config.outboundPolicy) {
              await config.outboundPolicy.authorizeUrl?.(new NativeURL(url));
              res = await createVeryfrontApiOriginBoundOutboundFetch(config.baseUrl)(
                url,
                createNativeRequestInit(requestInit, { redirect: "error" }),
              );
            } else {
              // Indexed, not destructured: destructuring runs Array.prototype's
              // iterator over a tuple that holds the credential-bearing init.
              if (freshProjectConnection && createHttpClient) {
                privateClient = IntrinsicReflectApply(createHttpClient, denoRuntime, [
                  IntrinsicObjectCreate(null),
                ]) as Deno.HttpClient;
              }
              const fetchArguments = nativeFetchArguments(
                url,
                privateClient
                  ? createNativeRequestInit(requestInit, { client: privateClient })
                  : requestInit,
              );
              const direct = timing && beginRequestAttempt(signal);
              direct?.dispatched();
              awaitingHeaders = true;
              res = await trustedHostFetch(fetchArguments[0], fetchArguments[1]);
              awaitingHeaders = false;
              direct?.headers();
            }
            // A redirected 429 answers a later hop: the original request may have run.
            attemptStatus = res.redirected ? undefined : res.status;
            afterFetch?.(res.status, performance.now() - start);
            try {
              const result = await (responseInit.onResponse ?? onResponse)(
                res,
                responseInit,
                url,
                signal,
              ) as T;
              if (onResponseHeaders && !signal?.aborted) responseHeaders = res.headers;
              return result;
            } catch (error) {
              // The retry wrapper otherwise replaces a 429 or 5xx with a generic
              // failure, even when the SDK makes only one attempt.
              if (
                responseInit.onResponse ||
                (responseInit.errorResponseMode === "problem" && readVeryfrontApiProblem(error))
              ) {
                responseError = error;
              }
              throw error;
            }
          };
          try {
            return await (wrapFetch ? wrapFetch(doFetch, url, method, attempt) : doFetch());
          } catch (error) {
            callerSignal?.throwIfAborted();
            // The retry timer owns this signal after caller cancellation is excluded.
            // Fetch can also reject with AbortError before that timer fires.
            if (signal?.aborted) {
              if (
                awaitingHeaders && operation !== undefined &&
                !config.onResponse && !responseInit.onResponse
              ) freshProjectConnection = true;
              log.warn(
                "Request timed out",
                timing
                  ? { operation, ...timing.snapshot(), attempt: attempt + 1 }
                  : { url: sanitizeUrlCredentials(url), timeoutMs, attempt: attempt + 1 },
              );
            } else if (timing && attempt === maxRetries) {
              const { phase, elapsedMs, dispatchMs } = timing.snapshot();
              if (phase !== "body" && phase !== "pre_dispatch") {
                log.warn("Project API fetch failed", {
                  operation,
                  phase,
                  elapsedMs,
                  dispatchMs,
                  attempt: attempt + 1,
                });
              }
            }
            throw error;
          } finally {
            // Standard project reads decode the body within this attempt.
            // Streaming decoders are excluded above and keep their ownership.
            if (privateClient && closeHttpClient) {
              IntrinsicReflectApply(closeHttpClient, privateClient, []);
            }
          }
        },
        {
          abortSignal: callerSignal,
          maxAttempts: maxRetries + 1,
          initialDelay,
          maxDelay,
          timeoutMs,
          shouldRetry(error, attempt) {
            return callerSignal?.aborted !== true && shouldRetry(error, attempt);
          },
          mayResend() {
            // A 429 is sent before the server does the work.
            return replaySafe || attemptStatus === 429;
          },
          onRetry: onRetry
            ? ({ error, attempt, delay, isTimeout }) =>
              onRetry({ error, attempt, delay, isTimeout, url, timeoutMs })
            : ({ error, attempt, delay, isTimeout }) => {
              log.warn("Request failed, retrying...", {
                attempt: attempt + 1,
                maxRetries,
                delay,
                error: error.message,
                timeout: isTimeout,
              });
            },
          wrapFinalError(lastError, lastAttempt) {
            if (!customWrapFinalError && responseError instanceof VeryfrontError) {
              return responseError;
            }
            return wrapFinalError(lastError, lastAttempt);
          },
        },
      );
      // Header observers run once, outside the retry boundary.
      if (responseHeaders) onResponseHeaders?.(responseHeaders);
      return decoded;
    },
  };
}

/** Canonical transport: span tracing, request metrics, API_CLIENT_ERROR mapping. */
export function createCanonicalVeryfrontApiTransport(
  baseUrl: string,
  getToken: () => string,
  retry: TransportRetryConfig,
  outboundPolicy?: VeryfrontApiTransportConfig<unknown>["outboundPolicy"],
  authMode?: VeryfrontApiTransportConfig<unknown>["authMode"],
): VeryfrontApiTransport<unknown> {
  const normalizedRetry = requireVeryfrontApiRetryConfig(retry);
  return createValidatedVeryfrontApiTransport(
    {
      baseUrl,
      getToken,
      authMode,
      retry: normalizedRetry,
      outboundPolicy,
      defaultHeaders: { "Content-Type": "application/json" },
      afterFetch(status) {
        recordApiRequest(status);
      },
      onRetry({ error, attempt, delay, isTimeout }) {
        recordApiRetry();
        apiClientLog.warn("Request failed, retrying...", {
          attempt: attempt + 1,
          maxRetries: normalizedRetry.maxRetries,
          delay,
          error: error.message,
          timeout: isTimeout,
        });
      },
      wrapFetch(fn, url, method, attempt) {
        const { pathname, host, protocol } = new URL(url);
        return withSpan(SpanNames.HTTP_CLIENT_FETCH, fn, {
          "http.method": method,
          "http.url": sanitizeUrlForSpan(url),
          "http.target": pathname,
          "http.host": host,
          "http.scheme": protocol.replace(":", ""),
          "http.retry_attempt": attempt,
        });
      },
    },
    normalizedRetry,
    createVeryfrontApiRequestUrlResolver(baseUrl),
  );
}

/** The problem details the API returned with an error response (RFC 9457). */
export interface VeryfrontApiProblem {
  /** The server's own error slug, for example `resource-not-found`. */
  readonly slug: string;
  /** Short, human-readable summary of the problem, for example `Resource Not Found`. */
  readonly title?: string;
  /** HTTP status the server reported with the problem. */
  readonly status: number;
  /** What went wrong on this request, for example `Integration x not found`. */
  readonly detail?: string;
  /** Request path the problem refers to. */
  readonly instance?: string;
  /** The server's suggested next step. */
  readonly suggestion?: string;
}

const PROBLEM_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,127}$/;
// Keep the validated snapshot independent of mutable, caller-owned error context.
const responseProblems = new WeakMap<object, VeryfrontApiProblem>();

function problemText(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0
    ? sanitizeBoundedDiagnosticText(value)
    : undefined;
}

function problemSlug(fields: Record<string, unknown>): string | undefined {
  if (typeof fields.slug === "string") return fields.slug;
  if (typeof fields.type === "string") return fields.type.split(/[#/]/).pop();
  return undefined;
}

/**
 * Read an RFC 9457 problem document out of a bounded error body.
 *
 * The API sends the slug both as its own field and as the last segment of the
 * `type` URL; either spelling identifies the problem. Anything that does not
 * name a problem is left out rather than guessed at.
 */
function parseVeryfrontApiProblem(
  text: string,
  status: number,
): VeryfrontApiProblem | undefined {
  if (text.length === 0) return undefined;
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof document !== "object" || document === null || Array.isArray(document)) {
    return undefined;
  }
  const fields = document as Record<string, unknown>;
  const named = problemSlug(fields);
  if (!named || !PROBLEM_SLUG_PATTERN.test(named)) return undefined;
  const reported = fields.status;
  return Object.freeze({
    slug: named,
    title: problemText(fields.title),
    status: typeof reported === "number" && Number.isSafeInteger(reported) &&
        reported >= 100 && reported <= 599
      ? reported
      : status,
    detail: problemText(fields.detail),
    instance: problemText(fields.instance),
    suggestion: problemText(fields.suggestion),
  });
}

/**
 * Read the server's problem details off an error this transport threw.
 *
 * Every error response is reported as `api-client-error`, because the failing
 * request is the client's. The problem the server named travels in the error
 * context; this reads it back without the caller parsing the body again.
 *
 * @example
 * ```ts
 * try {
 *   await agents.getAgentSource({ path: { project_reference: ref, agent_id: id } });
 * } catch (error) {
 *   if (readVeryfrontApiProblem(error)?.slug !== "resource-not-found") throw error;
 *   return undefined;
 * }
 * ```
 */
export function readVeryfrontApiProblem(error: unknown): VeryfrontApiProblem | undefined {
  return typeof error === "object" && error !== null ? responseProblems.get(error) : undefined;
}

// Use fixed labels for renderer initialization. A URL may contain a project,
// release identifier or pagination cursor, even after credential redaction.
function projectReadOperation(url: string, prefix: string) {
  if (!IntrinsicReflectApply(startsWith, url, [prefix])) return undefined;
  const path = IntrinsicReflectApply(slice, url, [prefix.length]);
  if (IntrinsicReflectApply(exec, /^[^/?#]+(?:[?#]|$)/, [path])) return "getProject";
  if (IntrinsicReflectApply(exec, /^[^/?#]+\/releases\/[^/?#]+\/files(?:[?#]|$)/, [path])) {
    return "listReleaseFiles";
  }
  return undefined;
}

/** Decode a canonical API response with bounded UTF-8 JSON/text and error bodies. */
export async function readVeryfrontApiResponse(
  response: Response,
  init: TransportRequestInit,
  url: string,
  signal?: AbortSignal,
): Promise<unknown> {
  if (!response.ok) {
    const { text, truncated } = await readResponseTextPrefix(
      response,
      MAX_VERYFRONT_API_ERROR_BODY_BYTES,
      signal,
    );
    const redactedUrl = sanitizeUrlCredentials(url);
    const includeErrorBody = init.includeErrorBodyInDiagnostics !== false;
    // The problem is read out of the upstream body, so a caller that keeps that
    // body out of diagnostics keeps the problem out of them too.
    const problemMode = init.errorResponseMode === "problem";
    const problem = problemMode && includeErrorBody
      ? parseVeryfrontApiProblem(text, response.status)
      : undefined;
    if (!problemMode) {
      const isExpected404 = init.expected404 === true && response.status === 404;
      const failureLevel = response.status >= 500 ? "error" : "warn";
      const level = isExpected404 ? "debug" : failureLevel;
      apiClientLog[level]("Request failed", {
        url: redactedUrl,
        status: response.status,
        statusText: response.statusText,
        responseText: includeErrorBody ? text.slice(0, 500) : undefined,
        responseTruncated: truncated,
      });
    }
    const details: Record<string, unknown> = {
      url: redactedUrl,
      responseTruncated: truncated,
    };
    if (includeErrorBody) details.responseText = text;
    // The server names the failure; without this the caller sees only the
    // status line and has to re-parse the body to learn which problem it was.
    if (problem) details.problem = problem;
    const error = API_CLIENT_ERROR.create({
      detail: `API request failed: ${response.status} ${response.statusText}` +
        (problem?.detail === undefined ? "" : `: ${problem.detail}`),
      status: response.status,
      // Redacted so error telemetry cannot leak token query params.
      context: {
        details,
      },
    });
    if (problem) responseProblems.set(error, problem);
    throw error;
  }

  if (response.status === 204) return undefined;

  const maxResponseBytes = requireSuccessResponseByteLimit(init.maxResponseBytes);
  if (init.jsonStringFieldWithinLimit !== undefined) {
    try {
      // `maxResponseBytes` budgets only the bytes outside the selected string,
      // so the hard document ceiling has to reserve the worst-case escape
      // expansion of a value that is itself within its logical UTF-8 limit.
      const maximumDocumentBytes = maximumJsonStringDocumentBytes(
        init.jsonStringFieldWithinLimit.maximumBytes,
        maxResponseBytes,
      );
      return await readResponseJsonStringBytesWithinLimit(
        response,
        init.jsonStringFieldWithinLimit.fieldName,
        init.jsonStringFieldWithinLimit.maximumBytes,
        maximumDocumentBytes,
        signal,
        maxResponseBytes,
      );
    } catch (cause) {
      if (cause instanceof JsonStringValueTooLargeError) {
        const overflow = new RangeError(cause.message, { cause });
        NON_RETRYABLE_RESPONSE_PROTOCOL_ERRORS.add(overflow);
        throw overflow;
      }
      signal?.throwIfAborted();
      throw successfulResponseProtocolError(
        "Veryfront API returned invalid bounded JSON content",
        url,
        cause,
      );
    }
  }
  const text = await readSuccessfulResponseText(
    response,
    maxResponseBytes,
    url,
    signal,
  );
  if (init.returnText) return text;
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw successfulResponseProtocolError(
      "Veryfront API successful response body is not valid JSON",
      url,
      cause,
    );
  }
}

/**
 * Resolve a success-body byte limit, defaulting when absent and throwing a `RangeError` for
 * anything other than a positive safe integer within the transport ceiling.
 */
export function requireSuccessResponseByteLimit(value: number | undefined): number {
  const limit = value ?? DEFAULT_VERYFRONT_API_SUCCESS_BODY_BYTES;
  if (
    !Number.isSafeInteger(limit) ||
    limit <= 0 ||
    limit > MAX_VERYFRONT_API_SUCCESS_BODY_BYTES
  ) {
    throw new RangeError(
      `maxResponseBytes must be a positive safe integer no greater than ${MAX_VERYFRONT_API_SUCCESS_BODY_BYTES}`,
    );
  }
  return limit;
}

function requireRedirectPolicy(value: RequestRedirect | undefined): RequestRedirect {
  const redirect = value ?? "error";
  if (redirect !== "error" && redirect !== "follow" && redirect !== "manual") {
    throw new TypeError("redirect must be 'error', 'follow', or 'manual'");
  }
  return redirect;
}

/**
 * Validate bounded JSON-field options before a request performs any I/O, so a
 * malformed selector can never reach the network or be retried.
 */
function snapshotBoundedJsonFieldOptions(
  field: TransportRequestInit["jsonStringFieldWithinLimit"],
  maxResponseBytes: number,
): TransportRequestInit["jsonStringFieldWithinLimit"] {
  if (field === undefined) return undefined;
  if (typeof field !== "object" || field === null || Array.isArray(field)) {
    throw new TypeError("Veryfront API bounded JSON field options must be an object");
  }
  const { fieldName, maximumBytes } = field;
  if (typeof fieldName !== "string" || fieldName.length === 0) {
    throw new TypeError("Veryfront API bounded JSON field name must be a non-empty string");
  }
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 0) {
    throw new RangeError(
      "Veryfront API bounded JSON field maximumBytes must be a non-negative safe integer",
    );
  }
  maximumJsonStringDocumentBytes(maximumBytes, maxResponseBytes);
  return Object.freeze({ fieldName, maximumBytes });
}

/**
 * A 502 error for a successful response whose body breaks the protocol (for example over
 * its byte limit). The transport never retries it: a retry would download the same body.
 */
export function successfulResponseProtocolError(
  detail: string,
  url: string,
  cause?: unknown,
): VeryfrontError {
  const error = API_CLIENT_ERROR.create({
    detail,
    status: 502,
    cause,
    context: { details: { url: sanitizeUrlCredentials(url) } },
  });
  NON_RETRYABLE_RESPONSE_PROTOCOL_ERRORS.add(error);
  return error;
}

function cancelResponseReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  reason?: unknown,
): void {
  try {
    void reader.cancel(reason).catch(() => {});
  } catch {
    // Cancellation is best-effort; the body limit has already failed closed.
  }
}

async function readSuccessfulResponseText(
  response: Response,
  maxResponseBytes: number,
  url: string,
  signal?: AbortSignal,
): Promise<string> {
  const rawContentLength = response.headers.get("content-length");
  if (rawContentLength !== null) {
    if (!/^\d+$/.test(rawContentLength)) {
      cancelResponseReaderIfPresent(response, "invalid content-length");
      throw successfulResponseProtocolError(
        "Veryfront API returned an invalid successful response Content-Length",
        url,
      );
    }
    const contentLength = Number(rawContentLength);
    if (!Number.isSafeInteger(contentLength)) {
      cancelResponseReaderIfPresent(response, "invalid content-length");
      throw successfulResponseProtocolError(
        "Veryfront API returned an invalid successful response Content-Length",
        url,
      );
    }
    if (contentLength > maxResponseBytes) {
      cancelResponseReaderIfPresent(response, "response body exceeds limit");
      throw successfulResponseProtocolError(
        `Veryfront API successful response exceeded ${maxResponseBytes} bytes`,
        url,
      );
    }
  }

  try {
    // One lookahead byte distinguishes an exact-limit body from overflow. The
    // shared reader captures byte-view and decoder intrinsics before project
    // modules can replace them, and cancels without awaiting untrusted cleanup.
    const { text, truncated } = await readResponseTextPrefix(
      response,
      maxResponseBytes + 1,
      signal,
      { fatalUtf8: true },
    );
    if (truncated) {
      throw successfulResponseProtocolError(
        `Veryfront API successful response exceeded ${maxResponseBytes} bytes`,
        url,
      );
    }
    return text;
  } catch (cause) {
    if (!(cause instanceof InvalidResponseBodyUtf8Error)) throw cause;
    throw successfulResponseProtocolError(
      "Veryfront API successful response body is not valid UTF-8",
      url,
    );
  }
}

function cancelResponseReaderIfPresent(response: Response, reason: unknown): void {
  const body = response.body;
  if (!body) return;
  try {
    const reader = body.getReader();
    cancelResponseReader(reader, reason);
    reader.releaseLock();
  } catch {
    // Cancellation is best-effort; the Content-Length limit has already failed closed.
  }
}

// RFC 9110 section 9.2.2: sending these again has the same effect as sending once.
const IDEMPOTENT_METHODS: ReadonlySet<string> = new Set([
  "GET",
  "HEAD",
  "OPTIONS",
  "PUT",
  "DELETE",
]);

/** The header the request sends, request over default, must carry a nonblank key. */
function hasIdempotencyKey(requestHeaders: Headers, defaultHeaders: Headers): boolean {
  const source = hasHeader(requestHeaders, "Idempotency-Key") ? requestHeaders : defaultHeaders;
  return (getHeader(source, "Idempotency-Key") ?? "").trim() !== "";
}

function defaultShouldRetry(error: unknown): boolean {
  if (
    typeof error === "object" &&
    error !== null &&
    NON_RETRYABLE_RESPONSE_PROTOCOL_ERRORS.has(error)
  ) {
    return false;
  }
  if (!(error instanceof VeryfrontError) || error.slug !== "api-client-error") return true;
  const { status } = error as VeryfrontError;
  return !status || status < 400 || status >= 500 || status === 429;
}
