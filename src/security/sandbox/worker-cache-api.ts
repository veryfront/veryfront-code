/**
 * Answers for the Cache API in a project worker.
 *
 * The worker has no storage for it. Every method rejects with an error that
 * says what to use instead. The objects stay in place, so code that only checks
 * whether `caches` exists still works.
 *
 * @module security/sandbox/worker-cache-api
 */

const apply = Reflect.apply;
const ownKeys = Reflect.ownKeys;
const defineProperty = Object.defineProperty;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const NativeDOMException = DOMException;
const NativePromise = Promise;
const promiseReject = Promise.reject;

export const CACHE_API_UNAVAILABLE_MESSAGE =
  "The Cache API is not available here. Keep data that a later request needs in a store of your project.";

function refuseMethods(prototype: CacheStorage | Cache): void {
  for (const key of ownKeys(prototype)) {
    const descriptor = getOwnPropertyDescriptor(prototype, key)!;
    if (key === "constructor" || typeof descriptor.value !== "function") continue;
    // Only describes the object in a log.
    if (typeof key === "symbol" && key.description === "Deno.privateCustomInspect") continue;
    const { name, length } = descriptor.value;
    const value = () =>
      apply(promiseReject, NativePromise, [
        new NativeDOMException(CACHE_API_UNAVAILABLE_MESSAGE, "NotSupportedError"),
      ]);
    defineProperty(value, "name", { value: name, configurable: true });
    defineProperty(value, "length", { value: length, configurable: true });
    defineProperty(prototype, key, { ...descriptor, value });
  }
}

/** Call it before the worker runs project code. */
export function refuseWorkerCacheApi(): void {
  if (typeof CacheStorage === "function") refuseMethods(CacheStorage.prototype);
  if (typeof Cache === "function") refuseMethods(Cache.prototype);
}
