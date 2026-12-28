/**
 * Timeout Manager
 *
 * Handles request timeout logic with Promise.race pattern for the runtime handler.
 *
 * @module server/runtime-handler/timeout-manager
 */

import { createPrivateAsyncLocalStorage } from "#veryfront/security/private-async-context.ts";
import { getBaseLogger } from "#veryfront/utils";
import { isHostedConfigRequestCancellation } from "#veryfront/config/request-cancellation.ts";
import {
  createProblemResponse,
  errorToResponse,
  isVeryfrontError,
  SOURCE_SNAPSHOT_FRESHNESS_UNAVAILABLE,
} from "#veryfront/errors";
import { isSourceSnapshotChangedError } from "#veryfront/errors/source-snapshot-change.ts";
import { getRequestTimeout, HTTP_GATEWAY_TIMEOUT, TIMEOUT_SENTINEL } from "./request-utils.ts";
import { ErrorPages } from "../utils/error-html.ts";
import { completeOnResponseBodyConsumption } from "#veryfront/platform/compat/http/response-lifecycle.ts";

import { ControlPlaneRequestError } from "#veryfront/internal-agents/control-plane-auth.ts";
import { InternalAgentRequestBodyTooLargeError } from "#veryfront/internal-agents/request-body.ts";

const baseLogger = getBaseLogger("SERVER");

const logger = baseLogger.component("runtime-handler");

// Leave time for the control plane to receive the failure before its 30s transport timeout.
export const DIRECT_TOOL_TIMEOUT_MS = 25_000;
export const DIRECT_TOOL_RUN_PATH = "/api/control-plane/tools/run";
const monotonicNow = performance.now.bind(performance);
// Request cloning replaces the signal, so carry the original deadline across
// setup and discovery independently of the handler's copy of the request.
const toolDeadline = createPrivateAsyncLocalStorage<() => boolean>();

export function isDirectToolDeadlineExpired(): boolean {
  return toolDeadline.getStore()?.() ?? false;
}

function isControlPlaneExecuteIngressError(
  error: unknown,
  pathname: string,
  method: string,
): error is ControlPlaneRequestError | InternalAgentRequestBodyTooLargeError {
  return method === "POST" && /^\/api\/control-plane\/runs\/[^/]+\/execute$/.test(pathname) &&
    (error instanceof ControlPlaneRequestError ||
      error instanceof InternalAgentRequestBodyTooLargeError);
}

interface RequestTimeoutOptions {
  /** Preserve cancellation from the inbound request while adding the timeout. */
  signal?: AbortSignal;
  /** Override the configured timeout. Intended for focused tests. */
  timeoutMs?: number;
  /** Monotonic time in milliseconds, injectable for delayed-timer tests. */
  now?: () => number;
  /** Keep the drain promise pending until the returned response body settles. */
  settleResponseBody?: boolean;
}

/**
 * Execute a handler with a timeout, returning a timeout response if exceeded.
 *
 * An AbortController is created per request; its signal is passed to the handler
 * so network calls and renders can observe cancellation. When the timeout fires
 * the controller is aborted before returning the 504 response.
 *
 * The returned `settled` promise resolves once the underlying handler finishes
 * (whether it completed normally, threw, or was aborted). Callers that track
 * in-flight work for graceful drain should wait on `settled` before decrementing
 * their counters. Otherwise a timed-out request may be counted as done while
 * work is still running.
 *
 * @param executeHandler - The async function to execute; receives an AbortSignal
 * @param pathname - The request pathname (for logging)
 * @param method - The HTTP method (for logging)
 * @returns The handler response or a timeout response, plus a drain sentinel
 */
export async function withRequestTimeout(
  executeHandler: (signal: AbortSignal) => Promise<Response>,
  pathname: string,
  method: string,
  options: RequestTimeoutOptions = {},
): Promise<{ response: Response; error?: Error; settled: Promise<void> }> {
  const controller = new AbortController();
  const abortFromParent = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) {
    abortFromParent();
  } else {
    options.signal?.addEventListener("abort", abortFromParent, { once: true });
  }

  const directTool = method === "POST" && pathname === DIRECT_TOOL_RUN_PATH;
  const configured = options.timeoutMs ?? getRequestTimeout();
  const timeoutMs = directTool ? Math.min(configured, DIRECT_TOOL_TIMEOUT_MS) : configured;
  const now = options.now ?? monotonicNow;
  const deadline = directTool ? now() + timeoutMs : undefined;
  const expired = () => deadline !== undefined && now() >= deadline;
  const handlerPromise = Promise.resolve().then(() =>
    directTool
      ? toolDeadline.run(expired, executeHandler, controller.signal)
      : executeHandler(controller.signal)
  );

  // settled resolves when the handler finishes regardless of outcome, giving
  // callers a hook to defer in-flight decrements until work truly completes.
  const settlement = Promise.withResolvers<void>();
  const settled = settlement.promise;
  const settledHandler = handlerPromise.then(
    (response) => {
      if (options.settleResponseBody && response.body) {
        return completeOnResponseBodyConsumption(
          response,
          () => settlement.resolve(),
          controller.signal,
          undefined,
          { errorOnAbort: true },
        );
      }
      settlement.resolve();
      return response;
    },
    (error) => {
      settlement.resolve();
      throw error;
    },
  );
  void settled.then(() => options.signal?.removeEventListener("abort", abortFromParent));

  let timeoutId: ReturnType<typeof setTimeout> | undefined;

  try {
    const response = await Promise.race([
      settledHandler,
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => reject(TIMEOUT_SENTINEL), timeoutMs);
      }),
    ]);

    // Synchronous work can delay the timer until after the handler has resolved.
    // Abort the wrapped body through the same path as an ordinary timer expiry.
    if (expired()) throw TIMEOUT_SENTINEL;
    return { response, settled };
  } catch (e) {
    if (e === TIMEOUT_SENTINEL || expired()) {
      controller.abort();
      logger.warn("Request timed out", {
        path: pathname,
        method,
        timeoutMs,
      });

      const response = new Response(
        JSON.stringify({
          error: "Request timeout",
          timeoutMs,
          path: pathname,
        }),
        {
          status: HTTP_GATEWAY_TIMEOUT,
          headers: { "Content-Type": "application/json" },
        },
      );

      return { response, settled };
    }

    if (options.signal?.aborted && isHostedConfigRequestCancellation(e)) {
      // This waiter belongs to the disconnected caller. Independent worker failures
      // and the timeout response above retain their existing reporting semantics.
      return { response: new Response(null, { status: 499 }), settled };
    }

    if (isControlPlaneExecuteIngressError(e, pathname, method)) {
      logger.warn("Project run execute refused", {
        reasonCode: e instanceof InternalAgentRequestBodyTooLargeError
          ? "body_too_large"
          : "control_plane_rejected",
        phase: "ingress",
        status: e.status,
      });
      return {
        response: Response.json({ error: e.message }, { status: e.status }),
        settled,
      };
    }

    const error = e instanceof Error ? e : new Error(String(e));
    if (isSourceSnapshotChangedError(error)) {
      // A consistency refusal is expected during real source edits. Preserve
      // the slug for callers and the original error for renderer diagnostics,
      // but give the client recovery advice specific to this failure.
      const response = createProblemResponse({
        slug: SOURCE_SNAPSHOT_FRESHNESS_UNAVAILABLE.slug,
        category: SOURCE_SNAPSHOT_FRESHNESS_UNAVAILABLE.category,
        status: SOURCE_SNAPSHOT_FRESHNESS_UNAVAILABLE.status,
        title: "Source changed during request",
        suggestion: "Wait for source updates to finish, then retry if safe.",
        instance: pathname,
      });
      if (method === "GET" || method === "HEAD") response.headers.set("Retry-After", "1");
      return { response, error, settled };
    }

    logger.error("Unhandled error in request handler", {
      path: pathname,
      method,
      error: error.message,
      stack: error.stack,
    });
    return {
      // Errors raised while resolving the hosted project context happen
      // outside the route registry's error boundary. Preserve registered HTTP
      // semantics here (for example env authorization 403 and upstream 502)
      // while retaining the legacy opaque 500 page for unknown exceptions.
      response: isVeryfrontError(e)
        ? errorToResponse(e, pathname)
        : new Response(ErrorPages.serverError(), {
          status: 500,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        }),
      error,
      settled,
    };
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}
