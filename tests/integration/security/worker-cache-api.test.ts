import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import {
  CACHE_API_UNAVAILABLE_MESSAGE,
  refuseWorkerCacheApi,
} from "#veryfront/security/sandbox/worker-cache-api.ts";

describe("Cache API of a project worker", () => {
  it("rejects every call and keeps the objects", { ignore: !isDeno }, async () => {
    const prototypes = [CacheStorage.prototype, Cache.prototype];
    const originals = prototypes.map((prototype) => Object.getOwnPropertyDescriptors(prototype));
    const { open } = CacheStorage.prototype;
    const url = "https://example.com/";
    refuseWorkerCacheApi();
    try {
      assert("caches" in globalThis && caches instanceof CacheStorage);
      assertEquals(typeof caches.open, "function");
      assertEquals([caches.open.name, caches.open.length], [open.name, open.length]);
      const cache = Object.create(Cache.prototype) as Cache;
      const calls: Array<() => Promise<unknown>> = [
        () => caches.open("a"),
        () => caches.has("a"),
        () => caches.delete("a"),
        () => caches.match(url),
        () => (caches as unknown as { keys(): Promise<unknown> }).keys(),
        () => CacheStorage.prototype.open.call(caches, "a"),
        () => cache.match(url),
        () => cache.put(url, new Response("text")),
        () => cache.delete(url),
        () => (cache as unknown as { keys(): Promise<unknown> }).keys(),
      ];
      for (const call of calls) {
        const error = await assertRejects(call, DOMException, CACHE_API_UNAVAILABLE_MESSAGE);
        assertEquals((error as DOMException).name, "NotSupportedError");
      }
    } finally {
      prototypes.forEach((prototype, index) =>
        Object.defineProperties(prototype, originals[index]!)
      );
    }
  });
});
