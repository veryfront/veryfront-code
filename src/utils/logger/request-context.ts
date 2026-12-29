/**************************
 * Request Context Store
 *
 * Uses AsyncLocalStorage to propagate request-scoped logger context
 * throughout the call stack without explicit parameter passing.
 *
 * @module utils/logger/request-context
 **************************/

import { AsyncLocalStorage } from "node:async_hooks";
import { __registerRequestContextGetter, type Logger } from "./logger.ts";

/** Context for request. */
export interface RequestContext {
  logger: Logger;
  requestId: string;
  projectSlug?: string;
  projectId?: string;
  domain?: string;
  userId?: string;
  conversationId?: string;
}

export const requestContextStore = new AsyncLocalStorage<RequestContext>();

export function getRequestContext(): RequestContext | undefined {
  return requestContextStore.getStore();
}

export function getRequestLogger(): Logger | undefined {
  return getRequestContext()?.logger;
}

export function runWithRequestContext<T>(context: RequestContext, fn: () => T): T {
  return requestContextStore.run(context, fn);
}

/** Run with request context async. */
export function runWithRequestContextAsync<T>(
  context: RequestContext,
  fn: () => Promise<T>,
): Promise<T> {
  return requestContextStore.run(context, fn);
}

/** Run work of the whole server, whose log lines belong to no request. */
export function runOutsideRequests<T>(fn: () => T): T {
  return requestContextStore.exit(fn);
}

/** Runs work whose log lines belong to the request that is active now. */
export function captureRequestContext(): <T>(fn: () => T) => T {
  const context = getRequestContext();
  return (fn) => context ? runWithRequestContext(context, fn) : runOutsideRequests(fn);
}

// Register the context getter with the logger module.
// This allows context-aware loggers to access request context
// without creating a circular dependency.
__registerRequestContextGetter(getRequestContext);
