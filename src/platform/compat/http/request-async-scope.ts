import { AsyncLocalStorage, AsyncResource } from "node:async_hooks";
import { getNativeResponse } from "./native-response.ts";

// Captured at module evaluation so project code cannot replace them later.
const requestDispatchStorage = new AsyncLocalStorage<true>();
const requestHostContext = new AsyncResource("VeryfrontHttpRequest");
const AsyncResourceRunInAsyncScope = AsyncResource.prototype.runInAsyncScope;
const AsyncLocalStorageRun = AsyncLocalStorage.prototype.run;
const IntrinsicReflectApply = Reflect.apply;
const contextBoundBodies = new WeakSet<ReadableStream<Uint8Array>>();

/** Runs a callback in an async context captured earlier. */
export type AsyncContextRunner = <T>(callback: () => T) => T;

function runnerFor(resource: AsyncResource): AsyncContextRunner {
  return <T>(callback: () => T): T =>
    IntrinsicReflectApply(AsyncResourceRunInAsyncScope, resource, [callback, null]) as T;
}

/**
 * Capture the current async context so later callbacks can run in it.
 *
 * Use this where a response body is wrapped: stream callbacks and completion
 * work run when the transport reads the body, outside the context of the
 * request that produced it.
 */
export function captureAsyncContext(): AsyncContextRunner {
  return runnerFor(new AsyncResource("VeryfrontResponseBody"));
}

/** Record that a body stream already runs its callbacks in a captured context. */
export function markResponseBodyContextBound(body: ReadableStream<Uint8Array>): void {
  contextBoundBodies.add(body);
}

type StreamedResponse = Response & { body: ReadableStream<Uint8Array> };

function hasStreamedBody(value: unknown): value is StreamedResponse {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as { body?: unknown; headers?: unknown; status?: unknown };
  if (typeof candidate.status !== "number" || typeof candidate.headers !== "object") return false;
  const body = candidate.body as { getReader?: unknown } | null | undefined;
  return typeof body === "object" && body !== null && typeof body.getReader === "function";
}

/**
 * Return `response` with a body whose `pull` and `cancel` run in `runInContext`.
 * Bodyless responses, values that are not responses, and bodies already bound
 * to a context are returned unchanged.
 */
function bindResponseBody<R>(value: R, runInContext: AsyncContextRunner): R {
  if (!hasStreamedBody(value)) return value;
  const source = value.body;
  if (contextBoundBodies.has(source) || source.locked) return value;

  const reader = source.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const result = await runInContext(() => reader.read());
        if (result.done) controller.close();
        else controller.enqueue(result.value);
      } catch (error) {
        controller.error(error);
      }
    },
    cancel(reason) {
      return runInContext(() => reader.cancel(reason));
    },
  }, { highWaterMark: 0 });
  contextBoundBodies.add(body);

  // The value may be a polyfilled or response-like object; every transport
  // behind this scope accepts the native class.
  const NativeResponse = getNativeResponse();
  return new NativeResponse(body, {
    status: value.status,
    statusText: value.statusText,
    headers: value.headers,
  }) as R;
}

// Native await accepts any thenable without dispatching a mutable `then` on a
// same-realm promise.
async function bindSettledResponseBody(
  result: PromiseLike<unknown>,
  runInContext: AsyncContextRunner,
): Promise<unknown> {
  return bindResponseBody(await result, runInContext);
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof value === "object" && value !== null &&
    typeof (value as { then?: unknown }).then === "function";
}

/**
 * Dispatch each request in its own async-context scope.
 *
 * Deno 2.9 runs `Deno.serve()` callbacks in the server loop's own async
 * context, so a store set with `enterWith()` while one request runs persists
 * into every later request. A new request can then inherit another request's
 * logger, trace and run-event stores, including a mandatory run-event sink
 * whose writer capability was already revoked.
 *
 * A dynamic import can also leave Deno's server loop with the importing task's
 * context. Restore the trusted module-initialization context before entering a
 * request so inherited stores cannot cross that boundary. Stores installed by
 * the handler itself remain available for its complete asynchronous lifetime.
 *
 * The server reads a response body after the handler has returned, again in
 * the server loop's context. A body that is not already bound to a request
 * context is therefore bound to the scope this request was dispatched in, so
 * its callbacks never observe stores left behind by another request.
 */
export function scopeRequestAsyncContext<Info, R>(
  handler: (request: Request, info?: Info) => R,
): (request: Request, info?: Info) => R {
  // Keep both parameters declared: Deno.serve() passes no request to a
  // handler whose declared arity is zero.
  return (request: Request, info?: Info) =>
    IntrinsicReflectApply(AsyncResourceRunInAsyncScope, requestHostContext, [
      () =>
        IntrinsicReflectApply(AsyncLocalStorageRun, requestDispatchStorage, [
          true,
          () => {
            const result = handler(request, info);
            // Captured after the handler's synchronous part, so stores it
            // entered for the whole request are included.
            const runInRequestScope = captureAsyncContext();
            if (!isPromiseLike(result)) return bindResponseBody(result, runInRequestScope);
            return bindSettledResponseBody(result, runInRequestScope);
          },
        ]),
      null,
    ]) as R;
}

/**
 * Run a transport listener in the trusted host context instead of the context
 * the server loop happens to hold when it dispatches the listener.
 */
export function scopeTransportListener<Args extends unknown[], R>(
  listener: (...args: Args) => R,
): (...args: Args) => R {
  return (...args: Args) =>
    IntrinsicReflectApply(AsyncResourceRunInAsyncScope, requestHostContext, [
      () => listener(...args),
      null,
    ]) as R;
}
