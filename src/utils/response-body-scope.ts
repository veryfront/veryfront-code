/**
 * Request scopes that outlive the call that returned a streamed response.
 *
 * A handler that returns a streaming `Response` returns before the body has
 * been produced. Anything the request holds while it runs (a lease, an
 * admission, a counter) is normally released when the handler returns, which
 * is too early when the body is still being produced by work that needs it.
 *
 * `withResponseBodyScope` runs a handler and releases afterwards as usual. If
 * code inside it called `holdResponseBodyScopes` with a promise that settles
 * when the body ends, the release waits for that promise instead.
 *
 * @module utils/response-body-scope
 */

import { AsyncLocalStorage } from "#veryfront/platform/compat/async-context.ts";

interface ResponseBodyScope {
  readonly parent: ResponseBodyScope | undefined;
  readonly bodies: Promise<unknown>[];
}

const scopes = new AsyncLocalStorage<ResponseBodyScope>();

/**
 * Keep every enclosing response body scope open until `bodyEnded` settles,
 * however it settles. Outside any scope this does nothing.
 */
export function holdResponseBodyScopes(bodyEnded: Promise<unknown>): void {
  for (let scope = scopes.getStore(); scope; scope = scope.parent) {
    scope.bodies.push(bodyEnded);
  }
}

/**
 * Run `fn` and then `release`. When `fn` held the scope for a response body,
 * the caller gets the result of `fn` at once and `release` runs after that
 * body has ended; otherwise `release` is awaited before the caller continues.
 */
export async function withResponseBodyScope<T>(
  fn: () => Promise<T> | T,
  release: () => Promise<void> | void,
): Promise<T> {
  const scope: ResponseBodyScope = { parent: scopes.getStore(), bodies: [] };
  try {
    return await scopes.run(scope, fn);
  } finally {
    if (scope.bodies.length === 0) {
      await release();
    } else {
      // The caller already has its response; a late release has no one to fail.
      void Promise.allSettled(scope.bodies).then(release).catch(() => {});
    }
  }
}
