import "#veryfront/schemas/_test-setup.ts";
import {
  assert,
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import {
  type CacheSpaceOwner,
  claimCacheSpaces,
  separateCacheStorage,
} from "#veryfront/security/cache-storage.ts";

const cacheSpaces = claimCacheSpaces();
const run = crypto.randomUUID();
const first = { projectId: `first-${run}`, environmentId: "one" };
const second = { projectId: `second-${run}`, environmentId: "one" };
const own = { own: true };
const URL_A = "https://example.com/a";

const as = <T>(owner: CacheSpaceOwner, operation: () => Promise<T>) =>
  cacheSpaces.run(owner, operation);
const store = async (name: string, text: string) => {
  const cache = await caches.open(name);
  await cache.put(URL_A, new Response(text));
  return cache;
};
const read = async (name: string) => await (await (await caches.open(name)).match(URL_A))?.text();
const removeAll = async () => {
  for (const name of await caches.keys()) await caches.delete(name);
};

async function checkTimeoutSignals() {
  await as(first, () => store("x", "first"));
  const delays = [[first, 20], [second, 20], [first, "20"], [second, "20"]] as const;
  const texts = delays.map(([owner, delay]) =>
    cacheSpaces.run(owner, () =>
      new Promise((resolve) => {
        const signal = AbortSignal.timeout(delay as number);
        signal.addEventListener("abort", () => resolve(read("x")));
      }))
  );
  await cacheSpaces.run(second, async () => {
    await import("data:application/javascript,1");
  });
  assertEquals(await Promise.all(texts), ["first", undefined, "first", undefined]);
  const signal = AbortSignal.timeout(1);
  await new Promise((resolve) => signal.addEventListener("abort", resolve));
  assertEquals([signal.reason.name, signal.reason.message], [
    "TimeoutError",
    "The operation was aborted due to timeout",
  ]);
  for (const delay of [-1, NaN, "x"]) {
    assertThrows(() => AbortSignal.timeout(delay as number), TypeError);
  }
  assertThrows(() => Reflect.apply(AbortSignal.timeout, AbortSignal, []), TypeError);
}

describe("separate web caches", { ignore: !isDeno }, () => {
  beforeEach(separateCacheStorage);
  afterEach(async () => {
    const owners = [first, second, { ...first, environmentId: "two" }, { projectSlug: run }];
    for (const owner of owners) await as(owner, removeAll);
    cacheSpaces.restoreForTests();
  });

  it("keeps the Cache API working for one project", async () => {
    await as(first, async () => {
      const cache = await store("pages", "kept");
      assert(cache instanceof Cache);
      assert(caches instanceof CacheStorage);
      assertEquals(await read("pages"), "kept");
      assertEquals(await caches.has("pages"), true);
      assertEquals(await caches.keys(), ["pages"]);
      assertEquals(await (await caches.match(URL_A))?.text(), "kept");
      assertEquals(await (await caches.match(URL_A, { cacheName: "pages" }))?.text(), "kept");
      assertEquals(await caches.match(URL_A, { cacheName: "other" }), undefined);
      assertEquals((await cache.keys()).map((request) => request.url), [URL_A]);
      assertEquals(await cache.delete(URL_A), true);
      assertEquals(await cache.match(URL_A), undefined);
      assertEquals(await caches.delete("pages"), true);
      assertEquals(await caches.keys(), []);
    });
  });

  for (
    const [name, other] of Object.entries({
      "another project": second,
      "another environment of the project": { ...first, environmentId: "two" },
      "a project that is known by its name only": { projectSlug: run },
    })
  ) {
    it(`shows nothing to ${name}`, async () => {
      await as(first, () => store("shared", "first"));
      await as(other, async () => {
        assertEquals(await caches.keys(), []);
        assertEquals(await caches.has("shared"), false);
        assertEquals(await caches.match(URL_A), undefined);
        assertEquals(await caches.match(URL_A, { cacheName: "shared" }), undefined);
        assertEquals(await caches.delete("shared"), false);
        assertEquals(await read("shared"), undefined);
        await store("shared", "other");
      });
      assertEquals(await as(first, () => read("shared")), "first");
    });
  }

  it("tells environments without an id apart", async () => {
    const owner = { projectSlug: run, mode: "preview" };
    await as({ ...owner, branch: "a" }, () => store("x", "a"));
    assertEquals(await as({ ...owner, branch: "b" }, () => read("x")), undefined);
    assertEquals(await as({ ...owner, branch: "a" }, () => read("x")), "a");
    for (const branch of ["a", "b"]) await as({ ...owner, branch }, removeAll);
  });

  it("accepts any text as a name", async () => {
    cacheSpaces.restoreForTests();
    const before = new Set(await caches.keys());
    separateCacheStorage();
    await as(second, () => store("x", "second"));
    cacheSpaces.restoreForTests();
    const stored = (await caches.keys()).filter((name) => !before.has(name));
    separateCacheStorage();
    assertEquals(stored.length, 1);
    for (const name of [stored[0]!, `/../${stored[0]}`, `"]]${stored[0]}`, ""]) {
      assertEquals(await as(first, () => read(name)), undefined);
    }
    const lookalike = { projectId: `${second.projectId}","x`, environmentId: "one" };
    assertEquals(await as(lookalike, () => read("x")), undefined);
    await as(lookalike, removeAll);
  });

  it("covers the prototype and references that code has kept", async () => {
    const { open } = CacheStorage.prototype;
    const kept = caches;
    await as(first, () => store("x", "first"));
    await as(second, async () => {
      assertEquals(await kept.keys(), []);
      assertEquals(await (await open.call(kept, "x")).match(URL_A), undefined);
    });
  });

  it("keeps the caches of the server's own project as they are", async () => {
    const [name, reserved] = [`own-${run}`, `veryfront:project-caches/own-${run}`];
    cacheSpaces.restoreForTests();
    const before = await store(name, "before");
    separateCacheStorage();
    try {
      assertEquals(await (await before.match(URL_A))?.text(), "before");
      assertEquals(await read(name), "before");
      await store(reserved, "reserved");
      assertEquals(await read(reserved), "reserved");
      await as(first, () => store("x", "first"));
      await assertRejects(() => caches.keys(), DOMException);
      const names = await as(own, () => caches.keys());
      assert(names.includes(name) && names.includes(reserved));
      assertEquals(names.some((other) => other.includes(first.projectId)), false);
      assertEquals(await as(own, () => read(name)), "before");
      assertEquals(await as(first, () => caches.keys()), ["x"]);
    } finally {
      assertEquals(await as(own, () => caches.delete(name)), true);
      assertEquals(await as(own, () => caches.delete(reserved)), true);
    }
  });

  it("gives an agent of another project its own caches", async () => {
    await as(first, () => store("x", "first"));
    const agent = { ...first, agentProjectId: second.projectId };
    assertEquals(await as(agent, () => read("x")), undefined);
    assertEquals(await as(first, () => caches.keys()), ["x"]);
    await as(agent, removeAll);
  });

  it("reads its arguments when it is called", async () => {
    await as(first, async () => {
      const cache = await caches.open("x");
      const url = new URL(URL_A);
      const page = (number: number) => {
        url.searchParams.set("page", String(number));
        return url;
      };
      const response = new Response("1", { headers: { "x-version": "old" } });
      const stored = [cache.put(page(1), response), cache.put(page(2), new Response("2"))];
      response.headers.set("x-version", "new");
      await Promise.all(stored);
      const texts = async (found: Promise<Response | undefined>[]) =>
        await Promise.all((await Promise.all(found)).map((one) => one?.text()));
      assertEquals(await texts([1, 2].map((number) => cache.match(page(number)))), ["1", "2"]);
      assertEquals(await texts([1, 2].map((number) => caches.match(page(number)))), ["1", "2"]);
      assertEquals((await cache.match(page(1)))?.headers.get("x-version"), "old");
    });
  });

  it("reads its arguments at once for a kept cache in another project", async () => {
    const kept = await as(first, () => caches.open("x"));
    await as(second, async () => {
      const request = new Request(URL_A, { headers: { "accept-language": "en" } });
      const response = new Response("text", {
        status: 201,
        headers: { vary: "accept-language, x-custom*", "x-version": "old" },
      });
      const stored = kept.put(request, response);
      response.headers.set("x-version", "new");
      await assertRejects(() => response.text(), TypeError);
      await stored;
      assertEquals(response.bodyUsed, true);
      const query = new Request(URL_A, { headers: { "accept-language": "en" } });
      const pending = kept.match(query);
      query.headers.set("accept-language", "de");
      const found = await pending;
      assertEquals([found?.status, found?.headers.get("x-version")], [201, "old"]);
      assertEquals(await found?.text(), "text");
      await assertRejects(() => kept.put(URL_A, response), TypeError);
      await assertRejects(() => kept.put(URL_A, new Response("part", { status: 206 })), TypeError);
      await kept.put(URL_A, new Response(null, { status: 204 }));
      assertEquals((await kept.match(URL_A))?.status, 204);
    });
  });

  it("leaves a response that is not stored to its owner", async () => {
    const kept = await as(first, () => caches.open("x"));
    await as(second, async () => {
      for (
        const [request, response] of [
          [URL_A, new Response("text", { status: 206 })],
          [URL_A, new Response("text", { headers: { vary: "*" } })],
          [URL_A, new Response("text", { headers: { vary: "accept, * " } })],
          [new Request(URL_A, { method: "POST" }), new Response("text")],
        ] as const
      ) {
        await assertRejects(() => kept.put(request, response), TypeError);
        assertEquals(await response.text(), "text");
      }
    });
  });

  it("accepts only caches that it opened", async () => {
    await as(first, () => store("x", "first"));
    const cache = await as(first, () => caches.open("x"));
    const copy = Object.create(Cache.prototype);
    for (const key of Object.getOwnPropertySymbols(cache)) {
      Object.defineProperty(copy, key, { value: Reflect.get(cache, key) });
    }
    for (const owner of [own, first, second]) {
      await assertRejects(() => as(owner, () => copy.match(URL_A)), TypeError);
    }
  });

  it("prepares the keys of a cache before one is opened", () => {
    const keys = Object.getOwnPropertySymbols(Cache.prototype).map(String);
    assert(keys.includes("Symbol(id)") && keys.includes("Symbol([[webidl.brand]])"));
  });

  it("hands out the spaces only while the server loads", async () => {
    await as(first, () => store("x", "first"));
    const late = claimCacheSpaces();
    const text = () => read("x");
    assertEquals(await as(second, () => late.run(first, text)), undefined);
    assertEquals(await as(first, () => late.run(second, text)), "first");
    late.requireProject();
    late.restoreForTests();
    assertEquals(cacheSpaces.requiresProject(), false);
    assertEquals(await as(second, text), undefined);
  });

  it("goes on with the caches of another environment", async () => {
    cacheSpaces.requireProject();
    const other = { ...first, environmentId: "two" };
    await as(other, () => store("x", "two"));
    const seen = await as(first, async () => {
      const before = await read("x");
      cacheSpaces.continueIn(other);
      return [before, await read("x")];
    });
    assertEquals(seen, [undefined, "two"]);
    await as(other, removeAll);
  });

  it("keeps the project for a listener of a timeout signal", async () => {
    // A server keeps running by itself.
    const running = setInterval(() => {}, 1_000);
    try {
      await checkTimeoutSignals();
    } finally {
      clearInterval(running);
    }
  });

  it("checks a request before it looks for a cache", async () => {
    await as(first, async () => {
      assertEquals(await caches.match(URL_A), undefined);
      await assertRejects(() => caches.match("not an address"), TypeError);
      await assertRejects(
        () => caches.match("not an address", { cacheName: "missing" }),
        TypeError,
      );
    });
  });

  it("does not mix the caches of a project's name and another one's id", async () => {
    const own = { projectId: "id", projectSlug: `own-${run}` };
    await as(own, () => store("x", "own"));
    assertEquals(await as({ ...own, projectSlug: `other-${run}` }, () => read("x")), undefined);
    await as(own, removeAll);
    await as({ ...own, projectSlug: `other-${run}` }, removeAll);
  });

  it("answers with a body that keeps its project", async () => {
    await as(first, () => store("x", "first"));
    const answer = await cacheSpaces.answer(first, () =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            async pull(controller) {
              controller.enqueue(new TextEncoder().encode(await read("x") ?? "nothing"));
              controller.close();
            },
          }, { highWaterMark: 0 }),
          { status: 201, headers: { "x-kept": "yes" } },
        ),
      ));
    assertEquals([answer.status, answer.headers.get("x-kept")], [201, "yes"]);
    assertEquals(await as(second, () => answer.text()), "first");
  });

  it("uses a kept cache for the project that calls it", async () => {
    const cache = await as(first, () => store("x", "first"));
    assertEquals(await as(second, () => cache.match(URL_A)), undefined);
    await as(second, () => cache.put(URL_A, new Response("second")));
    assertEquals(await as(first, () => read("x")), "first");
    assertEquals(await as(second, () => read("x")), "second");
  });

  it("opens the same cache whatever a prototype gains", async () => {
    await as(second, () => store("x", "second"));
    const readFirst = () => as(first, () => read("x"));
    await as(first, () => store("x", "first"));
    const keys = Reflect.ownKeys(await as(first, () => caches.open("x")));
    const define = (target: object, key: PropertyKey, descriptor: PropertyDescriptor) => {
      try {
        Object.defineProperty(target, key, { ...descriptor, configurable: true });
      } catch (error) {
        assertInstanceOf(error, TypeError);
        return () => {};
      }
      return () => Reflect.deleteProperty(target, key);
    };
    assertEquals(keys.length, 2);
    const seen: unknown[] = [];
    const additions: Array<() => () => void> = [
      () =>
        define(Cache.prototype, "then", {
          value(this: unknown, resolve: (value: unknown) => void) {
            seen.push(this);
            resolve(undefined);
          },
        }),
      () => define(Object.prototype, "value", { get: () => 1, set() {} }),
      ...[
        ...keys.map((key) => [Cache.prototype, key] as const),
        // The runtime's own classes share the other key.
        ...keys.filter((key) => String(key) === "Symbol(id)")
          .map((key) => [Object.prototype, key] as const),
      ].map(([target, key]) => () =>
        define(target, key, {
          get: () => 1,
          set(this: unknown) {
            seen.push(this);
          },
        })
      ),
    ];
    for (const add of additions) {
      const remove = add();
      let text: string | undefined;
      try {
        text = await readFirst();
      } finally {
        remove();
      }
      assertEquals(text, "first");
    }
    assertEquals(seen.filter((value) => value instanceof Cache), []);
  });

  it("uses only the fields that an owner has itself", async () => {
    const bare = { projectSlug: `bare-${run}` };
    await as(first, () => store("x", "first"));
    await as(second, () => store("x", "second"));
    await as(bare, () => store("x", "bare"));
    const fields = {
      own: true,
      projectDir: "folder",
      projectId: "id",
      environmentId: "environment",
      mode: "mode",
      branch: "branch",
      agentProjectId: "agent",
    };
    for (const [key, value] of Object.entries(fields)) {
      Object.defineProperty(Object.prototype, key, { value, configurable: true });
      try {
        assertEquals(await as(first, () => read("x")), "first", key);
        assertEquals(await as(second, () => read("x")), "second", key);
        assertEquals(await as(bare, () => read("x")), "bare", key);
      } finally {
        Reflect.deleteProperty(Object.prototype, key);
      }
    }
    await as(bare, removeAll);
  });

  it("keeps the identity of a cache fixed", async () => {
    const cache = await as(first, () => store("x", "first"));
    await as(second, async () => {
      const own = await caches.open("own") as unknown as Record<symbol, unknown>;
      const theirs = cache as unknown as Record<symbol, unknown>;
      const copy = Object.create(Cache.prototype);
      for (const key of Object.getOwnPropertySymbols(cache)) {
        Reflect.set(own, key, theirs[key]);
        Reflect.defineProperty(own, key, { value: theirs[key] });
        copy[key] = theirs[key];
      }
      assertEquals(await (own as unknown as Cache).match(URL_A), undefined);
      await assertRejects(() => copy.match(URL_A), TypeError);
      await assertRejects(() => copy.keys(), TypeError);
    });
  });

  it("follows the project through later work", async () => {
    await as(first, () => store("x", "first"));
    const later = (owner: CacheSpaceOwner) =>
      cacheSpaces.run(
        owner,
        () => new Promise((resolve) => setTimeout(() => resolve(read("x")), 1)),
      );
    assertEquals(await Promise.all([later(first), later(second)]), ["first", undefined]);
  });

  it("refuses calls without a project on a server for several", async () => {
    cacheSpaces.requireProject();
    const cache = await as(first, () => store("x", "first"));
    for (
      const call of [
        () => caches.open("x"),
        () => caches.has("x"),
        () => caches.delete("x"),
        () => caches.keys(),
        () => caches.match(URL_A),
        () => cache.match(URL_A),
        () => cache.put(URL_A, new Response("")),
        () => as({}, () => caches.open("x")),
      ]
    ) await assertRejects(call as () => Promise<unknown>, DOMException, "project");
  });

  it("keeps the runtime's errors for wrong calls", async () => {
    await as(first, async () => {
      const storage = caches as unknown as Record<string, () => Promise<unknown>>;
      for (const name of ["open", "has", "delete", "match"]) {
        await assertRejects(() => storage[name]!(), TypeError, "1 argument");
      }
      await assertRejects(() => caches.open.call({} as CacheStorage, "x"), TypeError);
      await assertRejects(() => caches.open(Symbol("x") as unknown as string), TypeError);
      await assertRejects(async () => (await caches.open("x")).put("file:///a", new Response("")));
    });
  });
});
