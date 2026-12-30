import { createError, toError } from "#veryfront/errors";
import type { Context, MiddlewareHandler, Next } from "../types.ts";

// Project modules can load their own copy of the pipeline implementation.
const RUN_PIPELINE = Symbol.for("veryfront.middleware.runPipeline");
type RunPipeline = (
  context: Context,
  finalNext: Next,
  onMatch?: () => void,
) => Promise<Response | undefined>;

export function composeMiddleware(
  globalMiddlewares: MiddlewareHandler[],
  registry: Array<{ pattern: RegExp; use: MiddlewareHandler[] }>,
): MiddlewareHandler {
  const run = createPipeline(globalMiddlewares, registry);
  const composed: MiddlewareHandler = (context, next) => run(context, next);
  Object.defineProperty(composed, RUN_PIPELINE, { value: run });
  return composed;
}

/** Report whether any project handler ran before dispatch reached the server. */
export function runProjectMiddleware(
  handlers: readonly MiddlewareHandler[],
  context: Context,
  next: (matched: boolean) => Promise<Response | undefined>,
): Promise<Response | undefined> {
  let matched = false;
  return createPipeline(handlers, [])(context, () => next(matched), () => {
    matched = true;
  });
}

function createPipeline(
  globalMiddlewares: readonly MiddlewareHandler[],
  registry: Array<{ pattern: RegExp; use: MiddlewareHandler[] }>,
): RunPipeline {
  return (context, finalNext, onMatch) => {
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
      if (i === chain.length) return Promise.resolve(finalNext());

      const middleware = chain[i];
      if (!middleware) return Promise.resolve(undefined);
      const next = () => dispatch(i + 1);
      if (onMatch) {
        // Only a handler inside a scoped pipeline counts, not its wrapper.
        const nested = (middleware as { [RUN_PIPELINE]?: RunPipeline })[RUN_PIPELINE];
        if (nested) return nested(context, next, onMatch);
        onMatch();
      }
      return Promise.resolve(middleware(context, next));
    }

    return dispatch(0);
  };
}
