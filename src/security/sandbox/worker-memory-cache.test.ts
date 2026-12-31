import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { installMemoryCacheStorage } from "./worker-memory-cache.ts";

function memoryCaches(): CacheStorage {
  const target = {} as typeof globalThis;
  installMemoryCacheStorage(target);
  return target.caches;
}

const URL_A = "https://project.example/a";

describe("installMemoryCacheStorage", () => {
  it("stores and returns a response by its request", async () => {
    const caches = memoryCaches();
    const cache = await caches.open("pages");
    await cache.put(URL_A, new Response("hello", { status: 201, headers: { "x-a": "1" } }));

    const hit = await cache.match(URL_A);
    assert(hit);
    assertEquals(hit.status, 201);
    assertEquals(hit.headers.get("x-a"), "1");
    assertEquals(await hit.text(), "hello");
    // Every match gets a body of its own.
    assertEquals(await (await cache.match(URL_A))!.text(), "hello");
    assertEquals(await caches.match(URL_A).then((r) => r?.status), 201);
  });

  it("returns the same cache for one name and lists, finds and deletes caches", async () => {
    const caches = memoryCaches();
    assert((await caches.open("a")) === (await caches.open("a")));
    await caches.open("b");
    assertEquals(await caches.keys(), ["a", "b"]);
    assertEquals(await caches.has("b"), true);
    assertEquals(await caches.delete("b"), true);
    assertEquals(await caches.has("b"), false);
    assertEquals(await caches.delete("b"), false);
  });

  it("matches without the fragment, and without the query only when asked", async () => {
    const cache = await memoryCaches().open("c");
    await cache.put(`${URL_A}?v=1`, new Response("one"));

    assertEquals(await (await cache.match(`${URL_A}?v=1#top`))?.text(), "one");
    assertEquals(await cache.match(URL_A), undefined);
    assertEquals(await (await cache.match(URL_A, { ignoreSearch: true }))?.text(), "one");
  });

  it("matches only GET requests unless the method is ignored", async () => {
    const cache = await memoryCaches().open("c");
    await cache.put(URL_A, new Response("x"));
    const post = new Request(URL_A, { method: "POST" });

    assertEquals(await cache.match(post), undefined);
    assert(await cache.match(post, { ignoreMethod: true }));
  });

  it("honours the response's Vary header", async () => {
    const cache = await memoryCaches().open("c");
    const request = new Request(URL_A, { headers: { "accept-language": "de" } });
    await cache.put(request, new Response("de", { headers: { vary: "Accept-Language" } }));

    const english = new Request(URL_A, { headers: { "accept-language": "en" } });
    assertEquals(await cache.match(english), undefined);
    assertEquals(await (await cache.match(request))?.text(), "de");
    assertEquals(await (await cache.match(english, { ignoreVary: true }))?.text(), "de");
  });

  it("replaces an entry for the same request and deletes it", async () => {
    const cache = await memoryCaches().open("c");
    await cache.put(URL_A, new Response("old"));
    await cache.put(URL_A, new Response("new"));

    assertEquals((await cache.keys()).map((request) => request.url), [URL_A]);
    assertEquals(await (await cache.match(URL_A))?.text(), "new");
    assertEquals(await cache.delete(URL_A), true);
    assertEquals(await cache.matchAll(), []);
  });

  it("stores nothing from a batch that has a response it cannot store", async () => {
    const cache = await memoryCaches().open("c");
    const realFetch = globalThis.fetch;
    globalThis.fetch = (input) =>
      Promise.resolve(
        new Response("x", {
          headers: String(input instanceof Request ? input.url : input).endsWith("/b")
            ? { vary: "*" }
            : {},
        }),
      );
    try {
      await assertRejects(() => cache.addAll([URL_A, "https://project.example/b"]), TypeError);
      assertEquals(await cache.keys(), []);
      await cache.add(URL_A);
      assertEquals((await cache.keys()).map((request) => request.url), [URL_A]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("fetches nothing for a batch with a request it cannot store or repeats", async () => {
    const cache = await memoryCaches().open("c");
    const realFetch = globalThis.fetch;
    let fetched = 0;
    globalThis.fetch = () => {
      fetched += 1;
      return Promise.resolve(new Response("x"));
    };
    try {
      await assertRejects(() => cache.add(new Request(URL_A, { method: "POST" })), TypeError);
      await assertRejects(() => cache.addAll([URL_A, `${URL_A}#again`]), DOMException);
      assertEquals(fetched, 0);
      assertEquals(await cache.keys(), []);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("rejects instead of throwing for a request it cannot read", async () => {
    const cache = await memoryCaches().open("c");
    const pending = [cache.match("not a url"), cache.delete("not a url"), cache.keys("not a url")];
    for (const promise of pending) await assertRejects(() => promise, TypeError);
  });

  it("refuses what the Cache API does not store", async () => {
    const cache = await memoryCaches().open("c");
    await assertRejects(
      () => cache.put(new Request(URL_A, { method: "POST" }), new Response("x")),
      TypeError,
    );
    await assertRejects(() => cache.put("file:///etc/hosts", new Response("x")), TypeError);
    await assertRejects(() => cache.put(URL_A, new Response("x", { status: 206 })), TypeError);
    await assertRejects(
      () => cache.put(URL_A, new Response("x", { headers: { vary: "*" } })),
      TypeError,
    );
    const used = new Response("x");
    await used.text();
    await assertRejects(() => cache.put(URL_A, used), TypeError);
  });
});
