/**
 * Client disconnects.
 *
 * When the HTTP client goes away mid-request, the transport aborts the
 * request with an error from `createClientDisconnectedError`. Handlers that
 * catch it should answer 499 (client closed request) and log below error
 * level: the server did nothing wrong, and counting these as 500s inflates
 * the error rate.
 *
 * Recognition is by identity, not by name or message, so an error a project
 * throws can never pass for a disconnect, and the check reads no property of
 * the value it is given.
 *
 * @module platform/compat/http/client-disconnect
 */

const apply = Reflect.apply;
const NativeDOMException = DOMException;
const NativeResponse = Response;
const NativeWeakSet = WeakSet;
const weakSetAdd = NativeWeakSet.prototype.add;
const weakSetHas = NativeWeakSet.prototype.has;

const disconnects = new NativeWeakSet<object>();

/** Nonstandard status that proxies use for a request the client closed. */
export const HTTP_CLIENT_CLOSED_REQUEST = 499;

/** The abort reason the transport uses when the HTTP client disconnects. */
export function createClientDisconnectedError(): DOMException {
  const error = new NativeDOMException("HTTP client disconnected", "AbortError");
  apply(weakSetAdd, disconnects, [error]);
  return error;
}

/** Whether `error` is the transport's client-disconnect abort reason. */
export function isClientDisconnectedError(error: unknown): boolean {
  if ((typeof error !== "object" && typeof error !== "function") || error === null) return false;
  return apply(weakSetHas, disconnects, [error]) as boolean;
}

/** The response for a request whose client has already gone away. */
export function clientClosedRequestResponse(): Response {
  return new NativeResponse(null, { status: HTTP_CLIENT_CLOSED_REQUEST });
}
