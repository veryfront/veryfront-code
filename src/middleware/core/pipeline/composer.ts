import { createError, toError } from "#veryfront/errors";
import type { Context, MiddlewareHandler, Next } from "../types.ts";
import { revalidateMiddlewareResponse } from "./response-cache.ts";

const projectContexts = new WeakMap<Context, { active: number }>();
const composedHandlers = new WeakSet<MiddlewareHandler>();

/** Enable project response defaults without changing standalone route pipelines. */
export function composeProjectMiddleware(
  handler: MiddlewareHandler,
  onMatch?: () => void,
): MiddlewareHandler {
  return (context, next) => {
    const state = { active: 0 };
    projectContexts.set(context, state);
    return handler(context, async () => {
      const matched = state.active > 0;
      if (matched) onMatch?.();
      const response = await next();
      return matched ? revalidateMiddlewareResponse(response) : response;
    });
  };
}

export function composeMiddleware(
  globalMiddlewares: MiddlewareHandler[],
  registry: Array<{ pattern: RegExp; use: MiddlewareHandler[] }>,
): MiddlewareHandler {
  const composed = (context: Context, finalNext: Next): Promise<Response | undefined> => {
    let index = -1;
    const pathname = new URL(context.request.url).pathname;

    const chain: MiddlewareHandler[] = [...globalMiddlewares];
    for (const { pattern, use } of registry) {
      if (pattern.test(pathname)) chain.push(...use);
    }

    function dispatch(i: number): Promise<Response | undefined> {
      if (i <= index) {
        throw toError(createError({ type: "api", message: "next() called multiple times" }));
      }

      index = i;

      if (i === chain.length) {
        return Promise.resolve(finalNext());
      }

      const middleware = chain[i];
      if (!middleware) return Promise.resolve(undefined);

      const next = () => dispatch(i + 1);
      // A composed handler owns matching inside its own chain. An empty scoped
      // chain must leave the response untouched.
      const state = projectContexts.get(context);
      if (!state || composedHandlers.has(middleware)) {
        return Promise.resolve(middleware(context, next));
      }
      state.active++;
      return (async () => {
        try {
          return await middleware(context, next);
        } finally {
          state.active--;
        }
      })();
    }

    return dispatch(0);
  };
  composedHandlers.add(composed);
  return composed;
}
