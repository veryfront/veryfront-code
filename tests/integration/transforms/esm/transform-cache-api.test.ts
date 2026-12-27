import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { ApiCacheBackend, createTokenizingGateway } from "#veryfront/cache/backend.ts";
import { runWithCacheBatching } from "#veryfront/cache/request-cache-batcher.ts";
import { runWithRuntimeRequestContext } from "#veryfront/platform/runtime-request-context.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import {
  __injectCachesForTests,
  getCachedTransformAsync,
} from "#veryfront/transforms/esm/transform-cache.ts";

describe("transform cache API request batches", () => {
  async function readInRequest(backend: ApiCacheBackend, keys: string[]) {
    __injectCachesForTests({
      cacheBackend: createTokenizingGateway(backend, "test-transform"),
      localFallback: new Map(),
    });
    try {
      const entries = await runWithRuntimeRequestContext({
        projectId: "project",
        projectSlug: "project",
        token: "token",
        productionMode: true,
      }, () => runWithCacheBatching(() => Promise.all(keys.map(getCachedTransformAsync))));
      return entries.map((entry) => entry?.code);
    } finally {
      __injectCachesForTests(null);
    }
  }

  it("recovers individual hits when the API batch exceeds the response limit", async () => {
    const backend = new ApiCacheBackend({
      apiBaseUrl: "https://93.184.216.34",
      apiToken: "test-explicit-token",
      maxResponseBytes: 512,
      circuitBreakerName: "transform-cache-batch-overflow",
    });
    const keys = ["a", "b", "c"];
    const entry = (key: string) => ({
      key,
      found: true,
      value: JSON.stringify({ code: key.repeat(256), hash: "h", timestamp: 1 }),
    });
    const requests: string[] = [];
    await withMockFetch((input, init) => {
      const path = new URL(String(input)).pathname;
      const key = path.slice(path.lastIndexOf("/") + 1);
      requests.push(key);
      if (init?.method === "POST") return Promise.resolve(Response.json({ data: keys.map(entry) }));
      return Promise.resolve(Response.json(entry(key)));
    }, async () => {
      const values = await readInRequest(backend, keys);
      assertEquals(values, keys.map((key) => key.repeat(256)));
      assertEquals(requests.toSorted(), ["a", "b", "c", "read"]);
    });
  });

  it("does not fan out a timeout or credential refusal into individual requests", async () => {
    for (const failure of ["timeout", "refused"]) {
      const backend = new ApiCacheBackend({
        apiBaseUrl: "https://93.184.216.34",
        apiToken: "test-explicit-token",
        circuitBreakerName: `transform-cache-batch-${failure}`,
      });
      const methods: string[] = [];
      await withMockFetch((_input, init) => {
        methods.push(init?.method ?? "GET");
        return failure === "timeout"
          ? Promise.reject(new DOMException("Request timed out", "AbortError"))
          : Promise.resolve(new Response(null, { status: 403 }));
      }, async () => {
        assertEquals(await readInRequest(backend, ["a", "b"]), [undefined, undefined]);
        assertEquals(methods, ["POST"]);
      });
    }
  });
});
