import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { deleteEnv, getEnv, setEnv } from "#veryfront/platform/compat/process.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { FakeTime } from "#std/testing/time";
import { withTimeoutThrow } from "../../utils/stream-utils.ts";
import { APICacheStore } from "./api-store.ts";
import type { CachePayload } from "../types.ts";
import { buildQueryAwareCacheKey } from "#veryfront/cache/keys.ts";
import { runWithRequestContext } from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";

// IANA's documentation address is public, so the egress guard can validate it
// before the deterministic test transport handles the request.
const TEST_PUBLIC_API_ORIGIN = "https://93.184.216.34";

function runWithApiStoreRequestContext<T>(
  projectSlug: string,
  fn: () => Promise<T>,
): Promise<T> {
  return runWithRequestContext(
    { projectSlug, token: "request-token", productionMode: true },
    fn,
  );
}

async function withStoreTtlEnabled(fn: () => Promise<void>): Promise<void> {
  const previousGlobal = (globalThis as Record<string, unknown>).__vfDisableLruInterval;
  const previousEnv = getEnv("VF_DISABLE_LRU_INTERVAL");

  (globalThis as Record<string, unknown>).__vfDisableLruInterval = false;
  deleteEnv("VF_DISABLE_LRU_INTERVAL");

  try {
    await fn();
  } finally {
    if (previousGlobal === undefined) {
      delete (globalThis as Record<string, unknown>).__vfDisableLruInterval;
    } else {
      (globalThis as Record<string, unknown>).__vfDisableLruInterval = previousGlobal;
    }

    if (previousEnv === undefined) {
      deleteEnv("VF_DISABLE_LRU_INTERVAL");
    } else {
      setEnv("VF_DISABLE_LRU_INTERVAL", previousEnv);
    }
  }
}

/** The cache key a cache entry route names, decoded from its path. */
function cacheEntryKey(url: URL): string {
  return decodeURIComponent(url.pathname.split("/cache/entries/")[1] ?? "");
}

/** A get_cache_entry response: a hit, or a miss with found=false. */
function cacheEntryResponse(key: string, value: string | undefined) {
  return value === undefined
    ? { project_id: "project-id", key, found: false, value: null, expires_at: null }
    : { project_id: "project-id", key, found: true, value, expires_at: null };
}

describe("rendering/cache/stores/api-store", () => {
  describe("APICacheStore constructor", () => {
    it("should create with default options", () => {
      const store = new APICacheStore();
      assertEquals(store instanceof APICacheStore, true);
    });

    it("should create with custom ttlSeconds", () => {
      const store = new APICacheStore({ ttlSeconds: 7200 });
      assertEquals(store instanceof APICacheStore, true);
    });

    it("should create with local cache disabled", () => {
      const store = new APICacheStore({ enableLocalCache: false });
      assertEquals(store instanceof APICacheStore, true);
    });

    it("should bound the local cache with custom localMaxEntries", async () => {
      const store = new APICacheStore({ enableLocalCache: true, localMaxEntries: 1 });
      const payload = {
        result: { html: "<p>x</p>", frontmatter: {}, headings: [], stream: null },
        storedAt: Date.now(),
      } as any;

      try {
        await store.set("k1", payload);
        await store.set("k2", payload);

        assertEquals(await store.get("k1"), undefined, "localMaxEntries bounds the local LRU");
        assertEquals(
          (await store.get("k2"))?.result.html,
          "<p>x</p>",
          "the newest entry survives eviction",
        );
      } finally {
        await store.destroy();
      }
    });
  });

  describe("operations (without distributed backend)", () => {
    it("should return undefined for missing key", async () => {
      const store = new APICacheStore();
      const result = await store.get("missing-key");
      assertEquals(result, undefined);
    });

    it("should clear without error", async () => {
      const store = new APICacheStore();
      await store.clear();
    });

    it("should destroy without error", async () => {
      const store = new APICacheStore();
      await store.destroy();
    });

    it("should delete without error", async () => {
      const store = new APICacheStore();
      await store.delete("some-key");
    });
  });

  describe("local cache operations", () => {
    it("set then get returns value from local cache", async () => {
      const store = new APICacheStore({ enableLocalCache: true });
      const payload = {
        result: {
          html: "<p>cached</p>",
          frontmatter: {},
          headings: [],
          stream: null,
        },
        storedAt: Date.now(),
      } as any;

      await store.set("local-key", payload);
      const result = await store.get("local-key");
      assertEquals(result?.result.html, "<p>cached</p>");
    });

    it("skips caching when result has a stream", async () => {
      const store = new APICacheStore({ enableLocalCache: true });
      const payload = {
        result: {
          html: "<p>stream</p>",
          frontmatter: {},
          headings: [],
          stream: {} as ReadableStream,
        },
        storedAt: Date.now(),
      } as any;

      await store.set("stream-key", payload);
      const result = await store.get("stream-key");
      assertEquals(result, undefined);
    });

    it("delete removes from local cache", async () => {
      const store = new APICacheStore({ enableLocalCache: true });
      const payload = {
        result: { html: "<p>x</p>", frontmatter: {}, headings: [], stream: null },
        storedAt: Date.now(),
      } as any;

      await store.set("del-key", payload);
      await store.delete("del-key");
      const result = await store.get("del-key");
      assertEquals(result, undefined);
    });

    it("deleteByPrefix removes matching keys from local cache", async () => {
      const store = new APICacheStore({ enableLocalCache: true });
      const payload = {
        result: { html: "<p>x</p>", frontmatter: {}, headings: [], stream: null },
        storedAt: Date.now(),
      } as any;

      await store.set("proj:page:a", payload);
      await store.set("proj:page:b", payload);
      await store.set("other:page:c", payload);

      const deleted = await store.deleteByPrefix("proj:");
      assertEquals(deleted >= 2, true);

      const a = await store.get("proj:page:a");
      assertEquals(a, undefined);
      const c = await store.get("other:page:c");
      assertEquals(c?.result.html, "<p>x</p>");
    });

    it("clear empties local cache", async () => {
      const store = new APICacheStore({ enableLocalCache: true });
      const payload = {
        result: { html: "<p>x</p>", frontmatter: {}, headings: [], stream: null },
        storedAt: Date.now(),
      } as any;

      await store.set("clear-key", payload);
      await store.clear();
      const result = await store.get("clear-key");
      assertEquals(result, undefined);
    });

    it("returns undefined when local cache is disabled", async () => {
      const store = new APICacheStore({ enableLocalCache: false });
      const payload = {
        result: { html: "<p>x</p>", frontmatter: {}, headings: [], stream: null },
        storedAt: Date.now(),
      } as any;

      await store.set("no-local", payload);
      const result = await store.get("no-local");
      assertEquals(result, undefined);
    });

    it("waits for distributed writes when local cache is disabled", async () => {
      const previousApiBaseUrl = getEnv("VERYFRONT_API_BASE_URL");
      const previousApiToken = getEnv("VERYFRONT_API_TOKEN");

      const setStarted = Promise.withResolvers<void>();
      const releaseSet = Promise.withResolvers<void>();
      let setCompleted = false;
      let setPromise: Promise<void> | undefined;
      setEnv("VERYFRONT_API_BASE_URL", TEST_PUBLIC_API_ORIGIN);
      setEnv("VERYFRONT_API_TOKEN", "test-token");
      const store = new APICacheStore({ enableLocalCache: false });
      const payload = {
        result: { html: "<p>x</p>", frontmatter: {}, headings: [], stream: null },
        storedAt: Date.now(),
      } as any;

      try {
        await withMockFetch(
          async (input: string | URL | Request, init?: RequestInit) => {
            const request = input instanceof Request ? input : new Request(input, init);
            const url = new URL(request.url);
            if (
              request.method !== "PUT" ||
              url.origin !== TEST_PUBLIC_API_ORIGIN ||
              !url.pathname.startsWith("/projects/api-store-test-project/cache/entries/")
            ) {
              return Response.json({ error: "not found" }, { status: 404 });
            }

            setStarted.resolve();
            await releaseSet.promise;
            setCompleted = true;
            return Response.json({ success: true });
          },
          async () => {
            let setResolved = false;
            setPromise = runWithApiStoreRequestContext(
              "api-store-test-project",
              () => store.set("distributed-key", payload),
            ).then(() => {
              setResolved = true;
            });

            await withTimeoutThrow(
              setStarted.promise,
              10_000,
              "distributed cache write to start",
            );
            assertEquals(setResolved, false);
            assertEquals(setCompleted, false);

            releaseSet.resolve();
            await setPromise;

            assertEquals(setCompleted, true);
            assertEquals(setResolved, true);
          },
        );
      } finally {
        releaseSet.resolve();
        try {
          await withTimeoutThrow(
            Promise.all([
              store.destroy(),
              setPromise ?? Promise.resolve(),
            ]),
            10_000,
            "distributed cache write test cleanup",
          );
        } finally {
          if (previousApiBaseUrl === undefined) {
            deleteEnv("VERYFRONT_API_BASE_URL");
          } else {
            setEnv("VERYFRONT_API_BASE_URL", previousApiBaseUrl);
          }
          if (previousApiToken === undefined) {
            deleteEnv("VERYFRONT_API_TOKEN");
          } else {
            setEnv("VERYFRONT_API_TOKEN", previousApiToken);
          }
        }
      }
    });

    it("preserves Dates through an API transport round-trip", async () => {
      const previousApiBaseUrl = getEnv("VERYFRONT_API_BASE_URL");
      const previousApiToken = getEnv("VERYFRONT_API_TOKEN");
      const values = new Map<string, string>();
      setEnv("VERYFRONT_API_BASE_URL", TEST_PUBLIC_API_ORIGIN);
      setEnv("VERYFRONT_API_TOKEN", "test-token");
      const store = new APICacheStore({ enableLocalCache: false });
      const publishedAt = new Date("2026-07-24T08:30:00.000Z");
      const payload: CachePayload = {
        result: {
          html: "<p>dated</p>",
          frontmatter: { publishedAt } as unknown as CachePayload["result"]["frontmatter"],
          stream: null,
        },
        storedAt: Date.now(),
      };

      try {
        await withMockFetch(
          async (input: string | URL | Request, init?: RequestInit) => {
            const request = input instanceof Request ? input : new Request(input, init);
            const url = new URL(request.url);
            if (
              request.method === "PUT" &&
              url.origin === TEST_PUBLIC_API_ORIGIN &&
              url.pathname.startsWith("/projects/api-store-date-project/cache/entries/")
            ) {
              const body = await request.json() as { value: string };
              values.set(cacheEntryKey(url), body.value);
              return Response.json({ success: true });
            }
            if (
              request.method === "GET" &&
              url.origin === TEST_PUBLIC_API_ORIGIN &&
              url.pathname.startsWith("/projects/api-store-date-project/cache/entries/")
            ) {
              return Response.json(
                cacheEntryResponse(cacheEntryKey(url), values.get(cacheEntryKey(url))),
              );
            }
            return Response.json({ error: "not found" }, { status: 404 });
          },
          async () => {
            const result = await runWithApiStoreRequestContext(
              "api-store-date-project",
              async () => {
                await store.set("dated-key", payload);
                return await store.get("dated-key");
              },
            );

            assertEquals(result?.result.frontmatter as unknown, { publishedAt });
          },
        );
      } finally {
        await store.destroy();
        if (previousApiBaseUrl === undefined) {
          deleteEnv("VERYFRONT_API_BASE_URL");
        } else {
          setEnv("VERYFRONT_API_BASE_URL", previousApiBaseUrl);
        }
        if (previousApiToken === undefined) {
          deleteEnv("VERYFRONT_API_TOKEN");
        } else {
          setEnv("VERYFRONT_API_TOKEN", previousApiToken);
        }
      }
    });

    it("clears every page of a prefix, whatever its name and query hold", async () => {
      const values = new Map<string, string>();
      const previous = ["VERYFRONT_API_BASE_URL", "VERYFRONT_API_TOKEN"].map((name) =>
        [name, getEnv(name)] as const
      );
      setEnv("VERYFRONT_API_BASE_URL", TEST_PUBLIC_API_ORIGIN);
      setEnv("VERYFRONT_API_TOKEN", "test-token");
      const store = new APICacheStore({ enableLocalCache: false });
      const payload: CachePayload = {
        result: { html: "<p>page</p>", frontmatter: {}, stream: null },
        storedAt: Date.now(),
      };
      const addresses = [
        ["list", "?sort_by=name"],
        ["list", "?sort-by=name&tab=user_settings"],
        ["list", "?q=a%20b:c*"],
        ["my_page", ""],
        ["a:b*c [1]", ""],
        ["list", `?${"a=1&".repeat(300)}`],
        ["_".repeat(300), `?q=${"_".repeat(300)}`],
      ] as const;
      const keys = addresses.map(([slug, query]) => {
        const url = new URL(query, "https://example.com/");
        return `project:page:${buildQueryAwareCacheKey(slug, url)}`;
      });

      try {
        await withMockFetch(
          async (input: string | URL | Request, init?: RequestInit) => {
            const request = input instanceof Request ? input : new Request(input, init);
            const url = new URL(request.url);
            const key = cacheEntryKey(url);
            if (request.method === "PUT") {
              values.set(key, (await request.json() as { value: string }).value);
              return Response.json({ success: true });
            }
            if (request.method === "DELETE") {
              const start = url.searchParams.get("pattern")!.replace(/\*$/, "");
              for (const name of values.keys()) if (name.startsWith(start)) values.delete(name);
              return Response.json({ ok: true });
            }
            return Response.json(cacheEntryResponse(key, values.get(key)));
          },
          () =>
            runWithApiStoreRequestContext("api-store-clear-project", async () => {
              for (const key of keys) {
                await store.set(key, payload);
                assertEquals((await store.get(key))?.result.html, "<p>page</p>", key);
              }
              await store.deleteByPrefix("project:");
              for (const key of keys) assertEquals(await store.get(key), undefined, key);
            }),
        );
      } finally {
        await store.destroy();
        for (const [name, value] of previous) {
          if (value === undefined) deleteEnv(name);
          else setEnv(name, value);
        }
      }
    });

    it("namespaces distributed cache keys with the configured keyPrefix", async () => {
      const previousApiBaseUrl = getEnv("VERYFRONT_API_BASE_URL");
      const previousApiToken = getEnv("VERYFRONT_API_TOKEN");
      let receivedKey: string | undefined;
      setEnv("VERYFRONT_API_BASE_URL", TEST_PUBLIC_API_ORIGIN);
      setEnv("VERYFRONT_API_TOKEN", "test-token");
      const store = new APICacheStore({ enableLocalCache: false, keyPrefix: "custom" });
      const payload: CachePayload = {
        result: { html: "<p>prefixed</p>", frontmatter: {}, stream: null },
        storedAt: Date.now(),
      };

      try {
        await withMockFetch(
          async (input: string | URL | Request, init?: RequestInit) => {
            const request = input instanceof Request ? input : new Request(input, init);
            const url = new URL(request.url);
            if (
              request.method === "PUT" &&
              url.origin === TEST_PUBLIC_API_ORIGIN &&
              url.pathname.startsWith("/projects/api-store-prefix-project/cache/entries/")
            ) {
              receivedKey = cacheEntryKey(url);
              return Response.json({ success: true });
            }
            return Response.json({ error: "not found" }, { status: 404 });
          },
          async () => {
            await runWithApiStoreRequestContext(
              "api-store-prefix-project",
              () => store.set("prefix-key", payload),
            );

            assertEquals(
              receivedKey,
              "custom:prefix-key",
              "keyPrefix namespaces distributed cache keys",
            );
          },
        );
      } finally {
        await store.destroy();
        if (previousApiBaseUrl === undefined) {
          deleteEnv("VERYFRONT_API_BASE_URL");
        } else {
          setEnv("VERYFRONT_API_BASE_URL", previousApiBaseUrl);
        }
        if (previousApiToken === undefined) {
          deleteEnv("VERYFRONT_API_TOKEN");
        } else {
          setEnv("VERYFRONT_API_TOKEN", previousApiToken);
        }
      }
    });

    it("serves a distributed hit from the local cache on the next read", async () => {
      const previousApiBaseUrl = getEnv("VERYFRONT_API_BASE_URL");
      const previousApiToken = getEnv("VERYFRONT_API_TOKEN");
      const values = new Map<string, string>();
      let backendGets = 0;
      setEnv("VERYFRONT_API_BASE_URL", TEST_PUBLIC_API_ORIGIN);
      setEnv("VERYFRONT_API_TOKEN", "test-token");
      // The seeding store keeps the distributed entry out of the reading
      // store's local cache, so the first read must come from the backend.
      const seeder = new APICacheStore({ enableLocalCache: false });
      const store = new APICacheStore({ enableLocalCache: true });
      const payload: CachePayload = {
        result: { html: "<p>write-through</p>", frontmatter: {}, stream: null },
        storedAt: Date.now(),
      };

      try {
        await withMockFetch(
          async (input: string | URL | Request, init?: RequestInit) => {
            const request = input instanceof Request ? input : new Request(input, init);
            const url = new URL(request.url);
            if (
              request.method === "PUT" &&
              url.origin === TEST_PUBLIC_API_ORIGIN &&
              url.pathname.startsWith("/projects/api-store-writethrough-project/cache/entries/")
            ) {
              const body = await request.json() as { value: string };
              values.set(cacheEntryKey(url), body.value);
              return Response.json({ success: true });
            }
            if (
              request.method === "GET" &&
              url.origin === TEST_PUBLIC_API_ORIGIN &&
              url.pathname.startsWith("/projects/api-store-writethrough-project/cache/entries/")
            ) {
              backendGets += 1;
              return Response.json(
                cacheEntryResponse(cacheEntryKey(url), values.get(cacheEntryKey(url))),
              );
            }
            return Response.json({ error: "not found" }, { status: 404 });
          },
          async () => {
            const { first, second } = await runWithApiStoreRequestContext(
              "api-store-writethrough-project",
              async () => {
                await seeder.set("write-through-key", payload);
                return {
                  first: await store.get("write-through-key"),
                  second: await store.get("write-through-key"),
                };
              },
            );

            assertEquals(
              first?.result.html,
              "<p>write-through</p>",
              "the first read comes from the distributed cache",
            );
            assertEquals(
              second?.result.html,
              "<p>write-through</p>",
              "the second read returns the same entry",
            );
            assertEquals(
              backendGets,
              1,
              "a distributed hit must be written through to the local cache",
            );
          },
        );
      } finally {
        await seeder.destroy();
        await store.destroy();
        if (previousApiBaseUrl === undefined) {
          deleteEnv("VERYFRONT_API_BASE_URL");
        } else {
          setEnv("VERYFRONT_API_BASE_URL", previousApiBaseUrl);
        }
        if (previousApiToken === undefined) {
          deleteEnv("VERYFRONT_API_TOKEN");
        } else {
          setEnv("VERYFRONT_API_TOKEN", previousApiToken);
        }
      }
    });

    it("retains distributed entries through staleUntil instead of only the fresh TTL", async () => {
      using _time = new FakeTime();
      const previousApiBaseUrl = getEnv("VERYFRONT_API_BASE_URL");
      const previousApiToken = getEnv("VERYFRONT_API_TOKEN");

      let receivedTtl: number | undefined;
      let receivedValue = "";
      setEnv("VERYFRONT_API_BASE_URL", TEST_PUBLIC_API_ORIGIN);
      setEnv("VERYFRONT_API_TOKEN", "test-token");

      const store = new APICacheStore({ enableLocalCache: false, ttlSeconds: 5 });
      const staleUntil = Date.now() + 60_000;
      const payload = {
        result: { html: "<p>stale</p>", frontmatter: {}, headings: [], stream: null },
        storedAt: Date.now() - 10_000,
        expiresAt: Date.now() - 1,
        staleUntil,
      } as any;

      try {
        await withMockFetch(
          async (input: string | URL | Request, init?: RequestInit) => {
            const request = input instanceof Request ? input : new Request(input, init);
            const url = new URL(request.url);
            if (
              request.method !== "PUT" ||
              url.origin !== TEST_PUBLIC_API_ORIGIN ||
              !url.pathname.startsWith("/projects/api-store-test-project/cache/entries/")
            ) {
              return Response.json({ error: "not found" }, { status: 404 });
            }

            const body = await request.json() as { ttl_seconds?: number; value?: string };
            receivedTtl = body.ttl_seconds;
            receivedValue = body.value ?? "";
            return Response.json({ success: true });
          },
          async () => {
            await runWithApiStoreRequestContext(
              "api-store-test-project",
              () => store.set("distributed-stale-key", payload),
            );

            assertEquals(receivedTtl, 60, "backend ttl must cover the full stale window");
            assertEquals(
              receivedValue.includes('"staleUntil"'),
              true,
              "the stale window is persisted with the distributed entry",
            );
          },
        );
      } finally {
        await store.destroy();
        if (previousApiBaseUrl === undefined) {
          deleteEnv("VERYFRONT_API_BASE_URL");
        } else {
          setEnv("VERYFRONT_API_BASE_URL", previousApiBaseUrl);
        }
        if (previousApiToken === undefined) {
          deleteEnv("VERYFRONT_API_TOKEN");
        } else {
          setEnv("VERYFRONT_API_TOKEN", previousApiToken);
        }
      }
    });

    it("expires local entries without payload expiresAt using store TTL", async () => {
      await withStoreTtlEnabled(async () => {
        const store = new APICacheStore({ enableLocalCache: true, ttlSeconds: 1 });
        try {
          const payload = {
            result: {
              html: "<p>ttl</p>",
              frontmatter: {},
              headings: [],
              stream: null,
            },
            storedAt: Date.now(),
          } as any;

          await store.set("ttl-key", payload);
          await new Promise((resolve) => setTimeout(resolve, 1_100));

          const result = await store.get("ttl-key");
          assertEquals(result, undefined);
        } finally {
          await store.destroy();
        }
      });
    });
  });
});
