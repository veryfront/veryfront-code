import { __subscribeLogRecordEmitter } from "#veryfront/utils/logger/logger.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { deleteEnv, getEnv, setEnv } from "#veryfront/testing/deno-compat.ts";
import "#veryfront/schemas/_test-setup.ts";
import { installMockFetch, restoreMockFetch } from "#veryfront/testing/mock-fetch.ts";
/**
 * Cache Backend Tests
 *
 * Tests MemoryCacheBackend, ApiCacheBackend, RedisCacheBackend,
 * isDistributedBackend, createDistributedCacheAccessor, and
 * CacheBackends factory functions.
 *
 * @module cache/backend.test
 */

import {
  assertEquals,
  assertExists,
  assertMatch,
  assertRejects,
} from "#veryfront/testing/assert.ts";
import {
  _resetShimForTests,
  type AttributeValue,
  setGlobalTracerProvider,
  type Span,
  type Tracer,
} from "#veryfront/observability/tracing/api-shim.ts";
import type { RedisClient } from "#veryfront/utils/redis-client.ts";
import { verifyControlPlaneRequest } from "#veryfront/internal-agents/control-plane-auth.ts";
import {
  createControlPlaneSignature,
  createCtx,
} from "#veryfront/server/handlers/request/internal-agent-run.test-helpers.ts";
import { runWithVerifiedCacheApiCredential } from "./verified-api-credential-context.ts";
import { isValidCacheKey } from "./keys.ts";
import { runWithRequestContext } from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import {
  deleteHostSecret,
  markEnvFileValue,
  setHostSecret,
} from "#veryfront/platform/compat/process/env.ts";
import { resolveCacheRequestAuthority } from "./request-authority.ts";
import { __resetEnvLoaderForTests } from "#veryfront/utils/env-loader.ts";

const API_CACHE_KEY_MAX_LENGTH = 512;
const API_CACHE_KEY_PATTERN = /^[a-zA-Z0-9_:.\-/]+$/;

type RecordedSpan = {
  name: string;
  attributes: Record<string, AttributeValue>;
};

async function importBackend(): Promise<typeof import("./backend.ts")> {
  const backend = await import("./backend.ts");
  class ModeledApiCacheBackend extends backend.ApiCacheBackend {
    constructor(...args: ConstructorParameters<typeof backend.ApiCacheBackend>) {
      super(...args);
      return new Proxy(this, {
        get(target, property) {
          const value = Reflect.get(target, property, target) as unknown;
          if (typeof value !== "function") return value;
          return (...methodArgs: unknown[]) => {
            const adapter = (globalThis as Record<string, unknown>).__vf_multi_project_adapter;
            const getContext = typeof adapter === "object" && adapter !== null &&
                "getCurrentRequestContext" in adapter &&
                typeof adapter.getCurrentRequestContext === "function"
              ? adapter.getCurrentRequestContext
              : undefined;
            const context = getContext?.();
            if (typeof context !== "object" || context === null) {
              return Reflect.apply(value, target, methodArgs);
            }
            const requestContext = context as Record<string, unknown>;
            return runWithRequestContext(
              {
                projectSlug: typeof requestContext.projectSlug === "string"
                  ? requestContext.projectSlug
                  : "",
                projectId: typeof requestContext.projectId === "string"
                  ? requestContext.projectId
                  : undefined,
                token: typeof requestContext.token === "string" ? requestContext.token : "",
                productionMode: requestContext.productionMode === true,
                releaseId: typeof requestContext.releaseId === "string"
                  ? requestContext.releaseId
                  : null,
                branch: typeof requestContext.branch === "string" ? requestContext.branch : null,
                environmentName: typeof requestContext.environmentName === "string"
                  ? requestContext.environmentName
                  : null,
              },
              () => Reflect.apply(value, target, methodArgs) as Promise<unknown>,
            );
          };
        },
      });
    }
  }
  return {
    ...backend,
    ApiCacheBackend: ModeledApiCacheBackend,
  } as typeof backend;
}

async function createVerifiedCacheClaims(options: {
  token: string;
  projectId: string;
  projectSlug: string;
}) {
  const rawBody = JSON.stringify({
    credentials: { authToken: options.token },
  });
  const { jws, publicKeyPem } = await createControlPlaneSignature(rawBody, {
    audience: options.projectSlug,
    projectId: options.projectId,
  });
  const ctx = createCtx(publicKeyPem);
  ctx.projectId = options.projectId;
  ctx.projectSlug = options.projectSlug;
  const signingKeyEnv = "CHANNEL_DISPATCH_SIGNING_PUBLIC_KEY";
  const originalSigningKey = getEnv(signingKeyEnv);
  setEnv(signingKeyEnv, publicKeyPem);

  try {
    return await verifyControlPlaneRequest(
      new Request("https://example.test/api/control-plane/runs/run-1/stream", {
        method: "POST",
        headers: { "x-veryfront-control-plane-jws": jws },
      }),
      ctx,
      rawBody,
    );
  } finally {
    if (originalSigningKey === undefined) deleteEnv(signingKeyEnv);
    else setEnv(signingKeyEnv, originalSigningKey);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createRecordingSpan(record: RecordedSpan): Span {
  return {
    setAttribute(key, value) {
      record.attributes[key] = value;
      return this;
    },
    setAttributes(attrs) {
      Object.assign(record.attributes, attrs);
      return this;
    },
    setStatus() {
      return this;
    },
    recordException() {},
    addEvent() {
      return this;
    },
    end() {},
    spanContext() {
      return {
        traceId: "0".repeat(32),
        spanId: "0".repeat(16),
        traceFlags: 0,
      };
    },
    updateName() {},
  };
}

function installRecordingTracer(records: RecordedSpan[]): void {
  const tracer = {
    startSpan(name: string, options?: { attributes?: Record<string, AttributeValue> }) {
      const record = { name, attributes: { ...(options?.attributes ?? {}) } };
      records.push(record);
      return createRecordingSpan(record);
    },
  } as unknown as Tracer;

  setGlobalTracerProvider({ getTracer: () => tracer });
}

it({
  name: "backend.ts imports without circular dependency",
  sanitizeOps: false,
  sanitizeResources: false,
}, async () => {
  const mod = await importBackend();

  assertExists(mod.MemoryCacheBackend);
  assertExists(mod.RedisCacheBackend);
  assertExists(mod.ApiCacheBackend);
  assertExists(mod.createCacheBackend);
  assertExists(mod.CacheBackends);
  assertExists(mod.isApiCacheAvailable);
});

it("MemoryCacheBackend basic operations", async () => {
  const { MemoryCacheBackend } = await importBackend();

  const cache = new MemoryCacheBackend(10);
  assertEquals(cache.type, "memory");

  await cache.set("key1", "value1", 60);
  assertEquals(await cache.get("key1"), "value1");

  await cache.del("key1");
  assertEquals(await cache.get("key1"), null);

  await cache.set("a", "1");
  await cache.set("b", "2");
  assertEquals(cache.size, 2);

  cache.clear();
  assertEquals(cache.size, 0);
});

it("MemoryCacheBackend TTL expiration", async () => {
  const { MemoryCacheBackend } = await importBackend();

  const cache = new MemoryCacheBackend(10);

  await cache.set("expires", "soon", 1);
  assertEquals(await cache.get("expires"), "soon");

  await sleep(1100);

  assertEquals(await cache.get("expires"), null);
});

it("MemoryCacheBackend reports remaining TTL without extending it", async () => {
  const { MemoryCacheBackend } = await importBackend();
  const cache = new MemoryCacheBackend(10);

  await cache.set("ttl", "value", 0.1);
  const remaining = await cache.getRemainingTtlSeconds("ttl");

  assertEquals(typeof remaining, "number");
  assertEquals(remaining! > 0 && remaining! <= 0.1, true);
});

it("MemoryCacheBackend evicts oldest on capacity", async () => {
  const { MemoryCacheBackend } = await importBackend();

  const cache = new MemoryCacheBackend(3);

  await cache.set("a", "1");
  await cache.set("b", "2");
  await cache.set("c", "3");
  assertEquals(cache.size, 3);

  await cache.set("d", "4");
  assertEquals(cache.size, 3);
  assertEquals(await cache.get("a"), null);
  assertEquals(await cache.get("d"), "4");
});

it("MemoryCacheBackend delByPattern", async () => {
  const { MemoryCacheBackend } = await importBackend();

  const cache = new MemoryCacheBackend(10);

  await cache.set("http:mod1", "v1");
  await cache.set("http:mod2", "v2");
  await cache.set("other:key", "v3");

  assertEquals(await cache.delByPattern("http:*"), 2);
  assertEquals(await cache.get("http:mod1"), null);
  assertEquals(await cache.get("http:mod2"), null);
  assertEquals(await cache.get("other:key"), "v3");
});

it("MemoryCacheBackend getBatch returns all requested keys", async () => {
  const { MemoryCacheBackend } = await importBackend();

  const cache = new MemoryCacheBackend(10);
  await cache.set("k1", "v1");
  await cache.set("k2", "v2");

  const results = await cache.getBatch(["k1", "k2", "missing"]);
  assertEquals(results.get("k1"), "v1");
  assertEquals(results.get("k2"), "v2");
  assertEquals(results.get("missing"), null);
});

it("MemoryCacheBackend getBatch handles expired entries", async () => {
  const { MemoryCacheBackend } = await importBackend();

  const cache = new MemoryCacheBackend(10);
  await cache.set("exp", "val", 0); // TTL of 0 means expires immediately

  const results = await cache.getBatch(["exp"]);
  assertEquals(results.get("exp"), null);
});

it("MemoryCacheBackend expires a zero TTL immediately", async () => {
  const { MemoryCacheBackend } = await importBackend();

  const cache = new MemoryCacheBackend(10);
  await cache.set("k", "v", 60);
  await cache.set("k", "v", 0);

  // Read the store before any get(): get() lazily deletes an expired entry and
  // would hide a retained one.
  assertEquals(cache.size, 0, "a zero TTL must remove the existing entry and store nothing");
  assertEquals(await cache.get("k"), null, "a zero-TTL key must read as a miss");
});

it("MemoryCacheBackend expires a negative TTL immediately", async () => {
  const { MemoryCacheBackend } = await importBackend();

  const cache = new MemoryCacheBackend(10);
  await cache.set("k", "v", 60);
  await cache.set("k", "v", -5);

  assertEquals(cache.size, 0, "a negative TTL must remove the existing entry and store nothing");
  assertEquals(await cache.get("k"), null, "a negative-TTL key must read as a miss");
});

it("MemoryCacheBackend expires oversized non-positive TTL overwrites immediately", async () => {
  const { MemoryCacheBackend } = await importBackend();

  const cache = new MemoryCacheBackend(10, { maxSizeBytes: 8 });
  await cache.set("k", "small", 60);
  await cache.set("k", "value-too-large", 0);

  assertEquals(cache.size, 0, "an oversized zero-TTL overwrite must remove the old entry");
  assertEquals(await cache.get("k"), null, "the old value must not survive size admission");
});

it("MemoryCacheBackend setBatch expires a non-positive TTL immediately", async () => {
  const { MemoryCacheBackend } = await importBackend();

  const cache = new MemoryCacheBackend(10);
  await cache.set("k", "v", 60);
  await cache.setBatch([{ key: "k", value: "v", ttl: 0 }]);

  assertEquals(
    cache.size,
    0,
    "a batched zero TTL must remove the existing entry and store nothing",
  );
  assertEquals(await cache.get("k"), null, "a batched zero-TTL key must read as a miss");
});

it("MemoryCacheBackend setBatch expires oversized non-positive TTL overwrites immediately", async () => {
  const { MemoryCacheBackend } = await importBackend();

  const cache = new MemoryCacheBackend(10, { maxSizeBytes: 8 });
  await cache.set("k", "small", 60);
  await cache.setBatch([{ key: "k", value: "value-too-large", ttl: 0 }]);

  assertEquals(cache.size, 0, "a batched oversized zero-TTL overwrite must remove the old entry");
  assertEquals(await cache.get("k"), null, "the old value must not survive batch size admission");
});

it("MemoryCacheBackend preserves an existing value for an oversized positive-TTL overwrite", async () => {
  const { MemoryCacheBackend } = await importBackend();

  const cache = new MemoryCacheBackend(10, { maxSizeBytes: 8 });
  await cache.set("k", "small", 60);
  await cache.set("k", "value-too-large", 60);

  assertEquals(await cache.get("k"), "small");
});

it("MemoryCacheBackend rejects a non-finite TTL", async () => {
  const { MemoryCacheBackend } = await importBackend();

  const cache = new MemoryCacheBackend(10);
  await assertRejects(
    () => cache.set("k", "v", Number.POSITIVE_INFINITY),
    RangeError,
    "finite number of seconds",
    "a non-finite TTL must be rejected before it is persisted",
  );
  assertEquals(cache.size, 0, "a rejected TTL must not leave an entry behind");
});

it("MemoryCacheBackend setBatch rejects a non-finite TTL without throwing synchronously", async () => {
  const { MemoryCacheBackend } = await importBackend();

  const cache = new MemoryCacheBackend(10);
  // `assertRejects` fails when the call throws synchronously, which is exactly
  // the contract at stake: callers hold a declared `Promise<void>`, so an
  // invalid TTL must surface through `.catch()` the way `set` and the
  // API/Redis backends surface it.
  await assertRejects(
    () => cache.setBatch([{ key: "k", value: "v", ttl: Number.POSITIVE_INFINITY }]),
    RangeError,
    "finite number of seconds",
    "a batched non-finite TTL must reject the returned promise",
  );
  assertEquals(cache.size, 0, "a rejected batch TTL must not leave an entry behind");
});

it("MemoryCacheBackend setBatch sets multiple entries", async () => {
  const { MemoryCacheBackend } = await importBackend();

  const cache = new MemoryCacheBackend(10);
  await cache.setBatch([
    { key: "a", value: "1" },
    { key: "b", value: "2", ttl: 60 },
    { key: "c", value: "3" },
  ]);

  assertEquals(await cache.get("a"), "1");
  assertEquals(await cache.get("b"), "2");
  assertEquals(await cache.get("c"), "3");
  assertEquals(cache.size, 3);
});

it("MemoryCacheBackend setBatch evicts when at capacity", async () => {
  const { MemoryCacheBackend } = await importBackend();

  const cache = new MemoryCacheBackend(2);
  await cache.set("existing", "old");

  await cache.setBatch([
    { key: "new1", value: "v1" },
    { key: "new2", value: "v2" },
  ]);

  assertEquals(cache.size, 2);
});

it("MemoryCacheBackend delByPattern uses compiled glob cache", async () => {
  const { MemoryCacheBackend } = await importBackend();

  const cache = new MemoryCacheBackend(20);
  await cache.set("prefix:a", "1");
  await cache.set("prefix:b", "2");
  await cache.set("other:c", "3");

  // First call creates compiled glob
  assertEquals(await cache.delByPattern("prefix:*"), 2);

  // Add more matching entries
  await cache.set("prefix:d", "4");

  // Second call reuses cached compiled glob
  assertEquals(await cache.delByPattern("prefix:*"), 1);
});

it("MemoryCacheBackend delByPattern with ? wildcard", async () => {
  const { MemoryCacheBackend } = await importBackend();

  const cache = new MemoryCacheBackend(10);
  await cache.set("key-a", "1");
  await cache.set("key-b", "2");
  await cache.set("key-ab", "3");

  assertEquals(await cache.delByPattern("key-?"), 2);
  assertEquals(await cache.get("key-ab"), "3");
});

it("MemoryCacheBackend delByPattern treats regex syntax as literals", async () => {
  const { MemoryCacheBackend } = await importBackend();

  const cache = new MemoryCacheBackend(10);
  await cache.set("file.(js)", "1");
  await cache.set("fileXjs", "2");

  assertEquals(await cache.delByPattern("file.(*)"), 1);
  assertEquals(await cache.get("file.(js)"), null);
  assertEquals(await cache.get("fileXjs"), "2");
});

it("MemoryCacheBackend delByPattern rejects excessive wildcards", async () => {
  const { MemoryCacheBackend } = await importBackend();

  const cache = new MemoryCacheBackend(10);
  await cache.set("keep:a", "1");
  await cache.set("keep:b", "2");

  const deleted = await cache.delByPattern("*".repeat(65));

  assertEquals(deleted, 0);
  assertEquals(await cache.get("keep:a"), "1");
  assertEquals(await cache.get("keep:b"), "2");
});

it("MemoryCacheBackend delByPattern rejects backtracking-shaped glob misses", async () => {
  const { MemoryCacheBackend } = await importBackend();

  const cache = new MemoryCacheBackend(10);
  const longKey = "a".repeat(1000);
  await cache.set(longKey, "1");

  const deleted = await cache.delByPattern(`${"a*".repeat(20)}b`);

  assertEquals(deleted, 0);
  assertEquals(await cache.get(longKey), "1");
});

it("MemoryCacheBackend set overwrites existing entry without eviction", async () => {
  const { MemoryCacheBackend } = await importBackend();

  const cache = new MemoryCacheBackend(2);
  await cache.set("a", "1");
  await cache.set("b", "2");

  // Overwrite existing key - should not evict
  await cache.set("a", "updated");
  assertEquals(cache.size, 2);
  assertEquals(await cache.get("a"), "updated");
  assertEquals(await cache.get("b"), "2");
});

it("MemoryCacheBackend evicts when byte size limit exceeded", async () => {
  const { MemoryCacheBackend } = await importBackend();

  // maxSizeBytes=20 chars (key.length + value.length as estimate)
  const cache = new MemoryCacheBackend(100, { maxSizeBytes: 20 });

  // "a" + "12345678" = 9 chars
  await cache.set("a", "12345678");
  assertEquals(cache.size, 1);
  assertEquals(cache.sizeBytes, 9);

  // "b" + "12345678" = 9 chars, total 18 — fits within 20
  await cache.set("b", "12345678");
  assertEquals(cache.size, 2);
  assertEquals(cache.sizeBytes, 18);

  // "c" + "12345678" = 9 chars, total would be 27 — evict oldest ("a") until it fits
  await cache.set("c", "12345678");
  assertEquals(cache.size, 2);
  assertEquals(await cache.get("a"), null);
  assertEquals(await cache.get("b"), "12345678");
  assertEquals(await cache.get("c"), "12345678");
});

it("MemoryCacheBackend sizeBytes tracks correctly through operations", async () => {
  const { MemoryCacheBackend } = await importBackend();

  const cache = new MemoryCacheBackend(100, { maxSizeBytes: 1000 });

  await cache.set("key1", "value1");
  const size1 = cache.sizeBytes;
  assertEquals(size1 > 0, true);

  // Overwrite with larger value — sizeBytes should update
  await cache.set("key1", "a-much-longer-value");
  assertEquals(cache.sizeBytes > size1, true);

  // Delete — sizeBytes should decrease
  await cache.del("key1");
  assertEquals(cache.sizeBytes, 0);

  // setBatch
  await cache.setBatch([
    { key: "x", value: "111" },
    { key: "y", value: "222" },
  ]);
  const batchSize = cache.sizeBytes;
  assertEquals(batchSize > 0, true);

  // delByPattern — sizeBytes should decrease
  await cache.delByPattern("*");
  assertEquals(cache.sizeBytes, 0);

  // clear — sizeBytes should reset
  await cache.set("z", "data");
  cache.clear();
  assertEquals(cache.sizeBytes, 0);
});

it("MemoryCacheBackend setBatch evicts by byte size", async () => {
  const { MemoryCacheBackend } = await importBackend();

  // maxSizeBytes=15
  const cache = new MemoryCacheBackend(100, { maxSizeBytes: 15 });

  // "a" + "1234" = 5, "b" + "1234" = 5 — total 10
  await cache.setBatch([
    { key: "a", value: "1234" },
    { key: "b", value: "1234" },
  ]);
  assertEquals(cache.size, 2);

  // "c" + "1234567890" = 11 — total would be 21, must evict both a and b
  await cache.setBatch([
    { key: "c", value: "1234567890" },
  ]);
  assertEquals(await cache.get("a"), null);
  assertEquals(await cache.get("b"), null);
  assertEquals(await cache.get("c"), "1234567890");
});

it("MemoryCacheBackend rejects single entry exceeding maxSizeBytes", async () => {
  const { MemoryCacheBackend } = await importBackend();

  // maxSizeBytes=10
  const cache = new MemoryCacheBackend(100, { maxSizeBytes: 10 });

  // "k" + "small" = 6 — fits
  await cache.set("k", "small");
  assertEquals(await cache.get("k"), "small");
  assertEquals(cache.sizeBytes, 6);

  // "x" + "this-value-is-way-too-large" = 28 — exceeds limit, silently dropped
  await cache.set("x", "this-value-is-way-too-large");
  assertEquals(await cache.get("x"), null);
  assertEquals(cache.sizeBytes, 6);

  // Existing entries should be untouched
  assertEquals(await cache.get("k"), "small");
});

it("ApiCacheBackend requires auth and project context", async () => {
  const { ApiCacheBackend } = await importBackend();
  let fetchCalls = 0;
  installMockFetch(
    (() => {
      fetchCalls++;
      return Promise.resolve(Response.json({ value: null }));
    }) as typeof fetch,
  );

  try {
    const cache = new ApiCacheBackend({});
    assertEquals(
      await cache.get("test-key"),
      null,
      "a request without auth or project context must miss",
    );
    assertEquals(
      fetchCalls,
      0,
      "the cache API must not be contacted without a token and a project ref",
    );
  } finally {
    restoreMockFetch();
  }
});

it("ApiCacheBackend type property", async () => {
  const { ApiCacheBackend } = await importBackend();

  const cache = new ApiCacheBackend({});
  assertEquals(cache.type, "api");
});

it("ApiCacheBackend enforces exact bounded decoded values", async () => {
  const { ApiCacheBackend, CacheValueTooLargeError } = await importBackend();
  const globals = globalThis as Record<string, unknown>;
  const originalAdapter = globals.__vf_multi_project_adapter;
  globals.__vf_multi_project_adapter = {
    getCurrentRequestContext: () => ({
      token: "request-token",
      projectSlug: "project-slug",
    }),
  };
  installMockFetch((() => Promise.resolve(Response.json({ value: "é" }))) as typeof fetch);

  try {
    const cache = new ApiCacheBackend({
      apiBaseUrl: "https://93.184.216.34",
      apiToken: "test-explicit-token",
      circuitBreakerName: "api-cache-bounded-value-test",
    });
    assertEquals(await cache.getWithinLimit("key", 2), "é");
    await assertRejects(
      () => cache.getWithinLimit("key", 1),
      CacheValueTooLargeError,
      "1 UTF-8 bytes",
    );
  } finally {
    if (originalAdapter === undefined) delete globals.__vf_multi_project_adapter;
    else globals.__vf_multi_project_adapter = originalAdapter;
    restoreMockFetch();
  }
});

it("ApiCacheBackend bounded reads accept the cache entry envelope and its misses", async () => {
  const { ApiCacheBackend } = await importBackend();
  const globals = globalThis as Record<string, unknown>;
  const originalAdapter = globals.__vf_multi_project_adapter;
  const paths: string[] = [];
  globals.__vf_multi_project_adapter = {
    getCurrentRequestContext: () => ({
      token: "request-token",
      projectSlug: "project-slug",
    }),
  };
  installMockFetch(
    ((input: RequestInfo | URL) => {
      const url = new URL(String(input));
      paths.push(url.pathname);
      return Promise.resolve(Response.json(
        url.pathname.endsWith("/missing")
          ? {
            project_id: "project-id",
            key: "missing",
            found: false,
            value: null,
            expires_at: null,
          }
          : {
            project_id: "project-id",
            key: "render:page",
            found: true,
            value: "html",
            expires_at: "2026-10-08T00:05:00Z",
          },
      ));
    }) as typeof fetch,
  );

  try {
    const cache = new ApiCacheBackend({
      apiBaseUrl: "https://93.184.216.34",
      apiToken: "test-explicit-token",
      circuitBreakerName: "api-cache-bounded-envelope-test",
    });
    assertEquals(await cache.getWithinLimit("render:page", 4), "html");
    assertEquals(await cache.getWithinLimit("missing", 4), null);
    assertEquals(paths, [
      "/projects/project-slug/cache/entries/render%3Apage",
      "/projects/project-slug/cache/entries/missing",
    ]);
  } finally {
    if (originalAdapter === undefined) delete globals.__vf_multi_project_adapter;
    else globals.__vf_multi_project_adapter = originalAdapter;
    restoreMockFetch();
  }
});

it("ApiCacheBackend reserves JSON escape bytes outside its response policy", async () => {
  const { ApiCacheBackend } = await importBackend();
  const globals = globalThis as Record<string, unknown>;
  const originalAdapter = globals.__vf_multi_project_adapter;
  const body = '{"value":"\\u0000\\u0000"}';
  assertEquals(new TextEncoder().encode(body).byteLength, 24);
  globals.__vf_multi_project_adapter = {
    getCurrentRequestContext: () => ({
      token: "request-token",
      projectSlug: "project-slug",
    }),
  };
  installMockFetch((() => Promise.resolve(new Response(body))) as typeof fetch);

  try {
    const cache = new ApiCacheBackend({
      apiBaseUrl: "https://93.184.216.34",
      apiToken: "test-explicit-token",
      // The compact string envelope is 12 bytes; the selected value receives
      // its own deterministic six-bytes-per-logical-byte wire allowance.
      maxResponseBytes: 12,
      circuitBreakerName: "api-cache-bounded-wire-headroom-test",
    });
    assertEquals(await cache.getWithinLimit("key", 2), "\0\0");
  } finally {
    if (originalAdapter === undefined) delete globals.__vf_multi_project_adapter;
    else globals.__vf_multi_project_adapter = originalAdapter;
    restoreMockFetch();
  }
});

it("ApiCacheBackend keeps unused string headroom outside its response policy", async () => {
  const { ApiCacheBackend } = await importBackend();
  const globals = globalThis as Record<string, unknown>;
  const originalAdapter = globals.__vf_multi_project_adapter;
  const body = '{"value":"","x":0}';
  let fetchCalls = 0;
  assertEquals(new TextEncoder().encode(body).byteLength, 18);
  globals.__vf_multi_project_adapter = {
    getCurrentRequestContext: () => ({
      token: "request-token",
      projectSlug: "project-slug",
    }),
  };
  installMockFetch(
    (() => {
      fetchCalls++;
      return Promise.resolve(new Response(body));
    }) as typeof fetch,
  );

  try {
    const cache = new ApiCacheBackend({
      apiBaseUrl: "https://93.184.216.34",
      apiToken: "test-explicit-token",
      // The empty value uses none of its 12 bytes of wire headroom. The extra
      // metadata must still fail the independent 12-byte response policy.
      maxResponseBytes: 12,
      circuitBreakerName: "api-cache-independent-non-value-budget-test",
    });
    assertEquals(await cache.getWithinLimit("key", 2), null);
    assertEquals(fetchCalls, 1);
  } finally {
    if (originalAdapter === undefined) delete globals.__vf_multi_project_adapter;
    else globals.__vf_multi_project_adapter = originalAdapter;
    restoreMockFetch();
  }
});

it("ApiCacheBackend rejects unsafe combined response limits before fetching", async () => {
  const { ApiCacheBackend } = await importBackend();
  const globals = globalThis as Record<string, unknown>;
  const originalAdapter = globals.__vf_multi_project_adapter;
  let fetchCalls = 0;
  globals.__vf_multi_project_adapter = {
    getCurrentRequestContext: () => ({
      token: "request-token",
      projectSlug: "project-slug",
    }),
  };
  installMockFetch(
    (() => {
      fetchCalls++;
      return Promise.resolve(Response.json({ value: "small" }));
    }) as typeof fetch,
  );

  try {
    const cache = new ApiCacheBackend({
      apiBaseUrl: "https://93.184.216.34",
      apiToken: "test-explicit-token",
      maxResponseBytes: 1,
      circuitBreakerName: "api-cache-unsafe-combined-limit-test",
    });
    await assertRejects(
      () => cache.getWithinLimit("key", Number.MAX_SAFE_INTEGER),
      RangeError,
      "safe integer range",
    );
    assertEquals(fetchCalls, 0);
  } finally {
    if (originalAdapter === undefined) delete globals.__vf_multi_project_adapter;
    else globals.__vf_multi_project_adapter = originalAdapter;
    restoreMockFetch();
  }
});

it("ApiCacheBackend rejects oversized escaped values before JSON.parse", async () => {
  const { ApiCacheBackend, CacheValueTooLargeError } = await importBackend();
  const globals = globalThis as Record<string, unknown>;
  const originalAdapter = globals.__vf_multi_project_adapter;
  const originalJsonParse = JSON.parse;
  let parseCalls = 0;
  globals.__vf_multi_project_adapter = {
    getCurrentRequestContext: () => ({
      token: "request-token",
      projectSlug: "project-slug",
    }),
  };
  installMockFetch(
    (() =>
      Promise.resolve(
        new Response(JSON.stringify({ value: "\0".repeat(1_000) })),
      )) as typeof fetch,
  );
  JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
    parseCalls++;
    return Reflect.apply(originalJsonParse, JSON, args);
  }) as typeof JSON.parse;

  try {
    const cache = new ApiCacheBackend({
      apiBaseUrl: "https://93.184.216.34",
      apiToken: "test-explicit-token",
      circuitBreakerName: "api-cache-bounded-envelope-test",
    });
    await assertRejects(
      () => cache.getWithinLimit("key", 1),
      CacheValueTooLargeError,
      "1 UTF-8 bytes",
    );
    assertEquals(parseCalls, 0);
  } finally {
    JSON.parse = originalJsonParse;
    if (originalAdapter === undefined) delete globals.__vf_multi_project_adapter;
    else globals.__vf_multi_project_adapter = originalAdapter;
    restoreMockFetch();
  }
});

it("ApiCacheBackend bounded overflows do not open the dependency circuit", async () => {
  const { ApiCacheBackend, CacheValueTooLargeError } = await importBackend();
  const globals = globalThis as Record<string, unknown>;
  const originalAdapter = globals.__vf_multi_project_adapter;
  let fetchCalls = 0;
  globals.__vf_multi_project_adapter = {
    getCurrentRequestContext: () => ({
      token: "request-token",
      projectSlug: "project-slug",
    }),
  };
  installMockFetch(
    (() => {
      fetchCalls++;
      return Promise.resolve(new Response(JSON.stringify({ value: "xx" })));
    }) as typeof fetch,
  );

  try {
    const cache = new ApiCacheBackend({
      apiBaseUrl: "https://93.184.216.34",
      apiToken: "test-explicit-token",
      circuitBreakerName: "api-cache-neutral-bounded-overflow-test",
    });
    for (let attempt = 0; attempt < 12; attempt++) {
      await assertRejects(
        () => cache.getWithinLimit("key", 1),
        CacheValueTooLargeError,
      );
    }
    assertEquals(fetchCalls, 12);
  } finally {
    if (originalAdapter === undefined) delete globals.__vf_multi_project_adapter;
    else globals.__vf_multi_project_adapter = originalAdapter;
    restoreMockFetch();
  }
});

it("ApiCacheBackend set returns without auth context", async () => {
  const { ApiCacheBackend } = await importBackend();
  let fetchCalls = 0;
  installMockFetch(
    (() => {
      fetchCalls++;
      return Promise.resolve(Response.json({ ok: true }));
    }) as typeof fetch,
  );

  try {
    const cache = new ApiCacheBackend({});
    await cache.set("key", "value"); // Should not throw
    assertEquals(
      fetchCalls,
      0,
      "the cache API must not be contacted without a token and a project ref",
    );
  } finally {
    restoreMockFetch();
  }
});

it("ApiCacheBackend del returns without auth context", async () => {
  const { ApiCacheBackend } = await importBackend();

  const cache = new ApiCacheBackend({});
  await cache.del("key"); // Should not throw
});

it("ApiCacheBackend delByPattern returns 0 without auth context", async () => {
  const { ApiCacheBackend } = await importBackend();

  const cache = new ApiCacheBackend({});
  assertEquals(await cache.delByPattern("prefix:*"), 0);
});

it("ApiCacheBackend propagates attempted delete failures", async () => {
  const { ApiCacheBackend } = await importBackend();
  const globals = globalThis as Record<string, unknown>;
  const originalAdapter = globals.__vf_multi_project_adapter;
  const originalToken = getEnv("VERYFRONT_API_TOKEN");

  setEnv("VERYFRONT_API_TOKEN", "host-framework-token");
  globals.__vf_multi_project_adapter = {
    getCurrentRequestContext: () => ({ projectSlug: "project-slug" }),
  };
  installMockFetch(
    (() =>
      Promise.resolve(
        new Response("cache unavailable", { status: 503 }),
      )) as typeof fetch,
  );

  try {
    const cache = new ApiCacheBackend({
      apiBaseUrl: "https://93.184.216.34",
      apiToken: "test-explicit-token",
      circuitBreakerName: "api-cache-delete-failure-test",
    });

    await assertRejects(() => cache.del("key"));
    await assertRejects(() => cache.delByPattern("prefix:*"));
  } finally {
    if (originalAdapter === undefined) {
      delete globals.__vf_multi_project_adapter;
    } else {
      globals.__vf_multi_project_adapter = originalAdapter;
    }
    restoreMockFetch();
    if (originalToken === undefined) {
      deleteEnv("VERYFRONT_API_TOKEN");
    } else {
      setEnv("VERYFRONT_API_TOKEN", originalToken);
    }
  }
});

/** Runs `fn` in a request context for `projectId`. */
function inProject<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
  return runWithRequestContext(
    { projectSlug: projectId, projectId, token: "", productionMode: false },
    fn,
  );
}

it("ApiCacheBackend reports deadline timing for a stalled entry body without request data", async () => {
  const { ApiCacheBackend } = await importBackend();
  const records: Record<string, unknown>[] = [];
  const unsubscribe = __subscribeLogRecordEmitter((entry) => {
    if (entry.message === "Cache entry deadline reached" && entry.context) {
      records.push(entry.context);
    }
  });
  installMockFetch(() =>
    Promise.resolve(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"value":"private-payload'));
          },
        }),
      ),
    )
  );
  try {
    const cache = new ApiCacheBackend({
      apiBaseUrl: "https://93.184.216.34",
      apiToken: "private-token",
      timeoutMs: 50,
      circuitBreakerName: "api-cache-deadline-timing",
    });
    assertEquals(await inProject("project-123", () => cache.get("private-key")), null);
    assertEquals(records.length, 1);
    const record = records[0]!;
    assertEquals(record.phase, "body");
    assertEquals(record.method, "GET");
    assertEquals(record.timeoutMs, 50);
    assertEquals(typeof record.dispatchMs, "number");
    assertEquals(typeof record.headersMs, "number");
    assertEquals(typeof record.bodyMs, "number");
    assertEquals(typeof record.deadlineLagMs, "number");

    await inProject(
      "project-123",
      () => cache.setBatch([{ key: "private-key", value: "private-value" }]),
    );
    assertEquals(records.length, 2);
    assertEquals(record.operation, "/entries/{key}");
    assertEquals(records[1]!.method, "POST");
    assertEquals(records[1]!.operation, "/entries/write");
    assertEquals(records[1]!.phase, "body");
    assertEquals(JSON.stringify(records).includes("private-"), false);
  } finally {
    restoreMockFetch();
    unsubscribe();
  }
});

it("ApiCacheBackend surfaces a pattern delete 503 and accepts a later successful invalidation", async () => {
  const { ApiCacheBackend } = await importBackend();
  let requests = 0;
  installMockFetch((_url, init) => {
    assertEquals(init?.method, "DELETE");
    requests++;
    return Promise.resolve(
      requests === 1
        ? Response.json({ slug: "service-unavailable" }, { status: 503 })
        : Response.json({ ok: true }),
    );
  });
  try {
    const cache = new ApiCacheBackend({
      apiBaseUrl: "https://93.184.216.34",
      apiToken: "test-explicit-token",
      circuitBreakerName: "api-cache-invalidation-503-test",
    });
    await inProject("project-123", async () => {
      await assertRejects(() => cache.delByPattern("dir:*"), Error, "HTTP 503");
      assertEquals(requests, 1);
      assertEquals(await cache.delByPattern("dir:*"), 0);
      assertEquals(requests, 2);
    });
  } finally {
    restoreMockFetch();
  }
});

it("ApiCacheBackend del-pattern timeouts do not open the read breaker", async () => {
  const { ApiCacheBackend } = await importBackend();
  const reads: string[] = [];
  const otherProjectDeletes: string[] = [];
  let attemptedDeletes = 0;
  installMockFetch(
    ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("/projects/project-456/")) {
        otherProjectDeletes.push(url);
        return Promise.resolve(Response.json({ ok: true }));
      }
      if (url.includes("/cache/entries?pattern=")) {
        attemptedDeletes++;
        if (url.includes("/projects/bounded-")) {
          return Promise.resolve(Response.json({ ok: true }));
        }
        // A slow invalidation backend: never answers before the client timeout.
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("The operation was aborted.", "AbortError"));
          });
        });
      }
      reads.push(url);
      return Promise.resolve(Response.json({ value: "cached" }));
    }) as typeof fetch,
  );

  try {
    const cache = new ApiCacheBackend({
      apiBaseUrl: "https://93.184.216.34",
      apiToken: "test-explicit-token",
      timeoutMs: 5,
      circuitBreakerName: "api-cache-invalidation-isolation-test",
    });

    await inProject("project-123", async () => {
      for (let attempt = 0; attempt < 12; attempt++) {
        await assertRejects(() => cache.delByPattern(`file:branch:*:note-${attempt}.md`));
      }
      assertEquals(await cache.get("file:branch:main:note.md"), "cached");
    });
    assertEquals(reads.length, 1);
    // The open invalidation breaker belongs to the churning project only.
    assertEquals(
      await inProject("project-456", () => cache.delByPattern("file:branch:*:note.md")),
      0,
    );
    assertEquals(otherProjectDeletes.length, 1);

    // Project breakers are bounded per backend: once enough other projects
    // have invalidated, the churning project's open breaker is dropped and
    // its next delete is tried again instead of failing fast.
    for (let project = 0; project < 256; project++) {
      await inProject(`bounded-${project}`, () => cache.delByPattern("file:branch:*:x.md"));
    }
    const attemptsBefore = attemptedDeletes;
    await inProject("project-123", () => assertRejects(() => cache.delByPattern("dir:*")));
    assertEquals(attemptedDeletes, attemptsBefore + 1);
  } finally {
    restoreMockFetch();
  }
});

it("ApiCacheBackend scopes the read/write breaker to the project", async () => {
  const { ApiCacheBackend } = await importBackend();
  const requests: string[] = [];
  installMockFetch(
    ((input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      requests.push(url);
      if (url.includes("/projects/failing-project/")) {
        return Promise.resolve(new Response("unavailable", { status: 503 }));
      }
      return Promise.resolve(Response.json({
        project_id: "p",
        key: "k",
        found: true,
        value: "cached",
        expires_at: null,
      }));
    }) as typeof fetch,
  );

  try {
    const cache = new ApiCacheBackend({
      apiBaseUrl: "https://93.184.216.34",
      apiToken: "test-explicit-token",
      circuitBreakerName: `api-cache-project-breaker-isolation-${crypto.randomUUID()}`,
    });

    // Enough failures to open the failing project's breaker.
    await inProject("failing-project", async () => {
      for (let attempt = 0; attempt < 12; attempt++) {
        assertEquals(await cache.get("k"), null);
      }
    });
    const failingAttempts = requests.length;
    // Its breaker is open: the next read fails fast without a request.
    assertEquals(await inProject("failing-project", () => cache.get("k")), null);
    assertEquals(requests.length, failingAttempts);

    // Another project's reads and writes still reach the API.
    assertEquals(await inProject("healthy-project", () => cache.get("k")), "cached");
    await inProject("healthy-project", () => cache.set("k", "v", 60));
    assertEquals(
      requests.slice(failingAttempts).map((url) => new URL(url).pathname.split("/")[2]),
      ["healthy-project", "healthy-project"],
    );
  } finally {
    restoreMockFetch();
  }
});

async function withStreamDeletes(
  respond: (pattern: string, authorization: string, sent: number) => Promise<Response>,
  test: (context: {
    deleteFromStream: (token: string, pattern: string) => Promise<number>;
    requests: Array<{ pattern: string; authorization: string }>;
    sent: (count: number) => Promise<void>;
  }) => Promise<void>,
): Promise<void> {
  // Unwrapped: each call must keep the calling stream's own request context.
  const { ApiCacheBackend } = await import("./backend.ts");
  const originalBaseUrl = getEnv("VERYFRONT_API_BASE_URL");
  const requests: Array<{ pattern: string; authorization: string }> = [];
  const waiters: Array<{ count: number; resolve: () => void }> = [];
  setEnv("VERYFRONT_API_BASE_URL", "https://93.184.216.34");
  installMockFetch((input: RequestInfo | URL, init?: RequestInit) => {
    const pattern = new URL(String(input)).searchParams.get("pattern") ?? "";
    const authorization = new Headers(init?.headers).get("authorization") ?? "";
    requests.push({ pattern, authorization });
    for (const waiter of waiters) if (requests.length >= waiter.count) waiter.resolve();
    return respond(pattern, authorization, requests.length);
  });

  try {
    const cache = new ApiCacheBackend({
      circuitBreakerName: `api-cache-stream-deletes-${crypto.randomUUID()}`,
    });
    await test({
      deleteFromStream: (token, pattern) =>
        runWithRequestContext(
          { projectSlug: "project-slug", projectId: "project-123", token, productionMode: false },
          () => cache.delByPattern(pattern),
        ),
      requests,
      sent: (count) =>
        requests.length >= count
          ? Promise.resolve()
          : new Promise((resolve) => waiters.push({ count, resolve })),
    });
  } finally {
    restoreMockFetch();
    if (originalBaseUrl === undefined) deleteEnv("VERYFRONT_API_BASE_URL");
    else setEnv("VERYFRONT_API_BASE_URL", originalBaseUrl);
  }
}

it("ApiCacheBackend coalesces concurrent identical del-pattern calls per project", async () => {
  const written = "file:branch:*:knowledge/churn/note.md";
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => releaseFirst = resolve);

  await withStreamDeletes(
    async (_pattern, _authorization, sent) => {
      if (sent === 1) await firstGate;
      return Response.json({ ok: true });
    },
    async ({ deleteFromStream, requests, sent }) => {
      const streams = 8;
      // One write seen by every active run stream on the project, each
      // stream holding its own scoped credential.
      const first = deleteFromStream("stream-token-0", written);
      await sent(1);
      const joined = Array.from(
        { length: streams - 1 },
        (_, stream) => deleteFromStream(`stream-token-${stream + 1}`, written),
      );
      const otherPattern = deleteFromStream("stream-token-0", "dir:branch:*:knowledge/churn");
      await sent(2);
      assertEquals(requests.map((request) => request.pattern), [
        written,
        "dir:branch:*:knowledge/churn",
      ]);

      releaseFirst();
      assertEquals(await Promise.all([first, ...joined]), Array(streams).fill(0));
      assertEquals(await otherPattern, 0);
      // Callers that arrived while a delete was in flight share one queued
      // delete, so none of them relies on a scan that started before its call.
      assertEquals(requests.filter((request) => request.pattern === written).length, 2);

      assertEquals(await deleteFromStream("stream-token-1", written), 0);
      assertEquals(requests.filter((request) => request.pattern === written).length, 3);
    },
  );
});

it("ApiCacheBackend retries a coalesced del-pattern under a caller's own credential when the shared one is refused", async () => {
  const written = "file:branch:*:knowledge/churn/note.md";
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => releaseFirst = resolve);

  await withStreamDeletes(
    async (_pattern, authorization, sent) => {
      if (sent === 1) await firstGate;
      if (authorization === "Bearer revoked-token") {
        return new Response("credential revoked", { status: 401 });
      }
      return Response.json({ ok: true });
    },
    async ({ deleteFromStream, requests, sent }) => {
      const first = deleteFromStream("stream-token-0", written);
      await sent(1);
      const revoked = deleteFromStream("revoked-token", written);
      const valid = deleteFromStream("stream-token-2", written);
      const sameAsRevoked = deleteFromStream("revoked-token", written);
      releaseFirst();

      assertEquals(await first, 0);
      await assertRejects(() => revoked);
      await assertRejects(() => sameAsRevoked);
      assertEquals(await valid, 0);
      assertEquals(requests.map((request) => request.authorization), [
        "Bearer stream-token-0",
        "Bearer revoked-token",
        "Bearer stream-token-2",
      ]);

      // A refused credential does not open the project's invalidation breaker.
      for (let attempt = 0; attempt < 12; attempt++) {
        await assertRejects(() => deleteFromStream("revoked-token", `dir:branch:*:${attempt}`));
      }
      assertEquals(await deleteFromStream("stream-token-2", written), 0);
    },
  );
});

it("ApiCacheBackend prefers the request runtime token over the host fallback", async () => {
  const { ApiCacheBackend } = await importBackend();
  const globals = globalThis as Record<string, unknown>;
  const originalAdapter = globals.__vf_multi_project_adapter;
  const originalBaseUrl = getEnv("VERYFRONT_API_BASE_URL");
  const originalToken = getEnv("VERYFRONT_API_TOKEN");
  let authorization = "";

  setEnv("VERYFRONT_API_BASE_URL", "https://93.184.216.34");
  setEnv("VERYFRONT_API_TOKEN", "host-framework-token");
  globals.__vf_multi_project_adapter = {
    getCurrentRequestContext: () => ({
      token: "project-runtime-token",
      projectId: "project-123",
    }),
  };
  installMockFetch(
    ((_input: RequestInfo | URL, init?: RequestInit) => {
      authorization = new Headers(init?.headers).get("authorization") ?? "";
      return Promise.resolve(Response.json({ ok: true }));
    }) as typeof fetch,
  );

  try {
    const cache = new ApiCacheBackend({
      circuitBreakerName: "api-cache-request-runtime-token-test",
    });
    assertEquals(await cache.delByPattern("agent:*"), 0);
    assertEquals(authorization, "Bearer project-runtime-token");
  } finally {
    if (originalAdapter === undefined) delete globals.__vf_multi_project_adapter;
    else globals.__vf_multi_project_adapter = originalAdapter;
    restoreMockFetch();
    if (originalBaseUrl === undefined) deleteEnv("VERYFRONT_API_BASE_URL");
    else setEnv("VERYFRONT_API_BASE_URL", originalBaseUrl);
    if (originalToken === undefined) deleteEnv("VERYFRONT_API_TOKEN");
    else setEnv("VERYFRONT_API_TOKEN", originalToken);
  }
});

it("ApiCacheBackend refuses host fallback for an uncredentialed tenant context", async () => {
  const { ApiCacheBackend } = await importBackend();
  const globals = globalThis as Record<string, unknown>;
  const originalAdapter = globals.__vf_multi_project_adapter;
  const originalBaseUrl = getEnv("VERYFRONT_API_BASE_URL");
  const originalToken = getEnv("VERYFRONT_API_TOKEN");
  let fetchCalls = 0;

  setEnv("VERYFRONT_API_BASE_URL", "https://93.184.216.34");
  setEnv("VERYFRONT_API_TOKEN", "host-framework-token");
  globals.__vf_multi_project_adapter = {
    getCurrentRequestContext: () => ({
      projectId: "attacker-selected-project",
    }),
  };
  installMockFetch(() => {
    fetchCalls += 1;
    return Promise.resolve(Response.json({ ok: true }));
  });

  try {
    const cache = new ApiCacheBackend({
      circuitBreakerName: "api-cache-uncredentialed-context-test",
    });
    assertEquals(await cache.delByPattern("agent:*"), 0);
    assertEquals(fetchCalls, 0);
  } finally {
    if (originalAdapter === undefined) delete globals.__vf_multi_project_adapter;
    else globals.__vf_multi_project_adapter = originalAdapter;
    restoreMockFetch();
    if (originalBaseUrl === undefined) deleteEnv("VERYFRONT_API_BASE_URL");
    else setEnv("VERYFRONT_API_BASE_URL", originalBaseUrl);
    if (originalToken === undefined) deleteEnv("VERYFRONT_API_TOKEN");
    else setEnv("VERYFRONT_API_TOKEN", originalToken);
  }
});

it("ApiCacheBackend getBatch returns nulls without auth context", async () => {
  const { ApiCacheBackend } = await importBackend();

  const cache = new ApiCacheBackend({});
  const results = await cache.getBatch(["k1", "k2"]);
  assertEquals(results.size, 2, "getBatch must return one entry per requested key");
  assertEquals(results.get("k1"), null, "missing keys must map to null, not undefined");
  assertEquals(results.get("k2"), null, "missing keys must map to null, not undefined");
});

it("ApiCacheBackend getBatch reads entries in one request and maps misses to null", async () => {
  const { ApiCacheBackend } = await importBackend();
  const globals = globalThis as Record<string, unknown>;
  const originalAdapter = globals.__vf_multi_project_adapter;
  const requests: Array<{ method: string; path: string; body: unknown }> = [];

  globals.__vf_multi_project_adapter = {
    getCurrentRequestContext: () => ({
      token: "request-token",
      projectSlug: "project-slug",
    }),
  };
  installMockFetch(
    ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      requests.push({
        method: init?.method ?? "GET",
        path: url.pathname,
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return Promise.resolve(Response.json({
        data: [
          {
            project_id: "project-id",
            key: "k1",
            found: true,
            value: "v-k1",
            expires_at: "2026-10-08T00:05:00Z",
          },
          { project_id: "project-id", key: "k2", found: false, value: null, expires_at: null },
        ],
      }));
    }) as typeof fetch,
  );

  try {
    const cache = new ApiCacheBackend({
      apiBaseUrl: "https://93.184.216.34",
      apiToken: "test-explicit-token",
      circuitBreakerName: "api-cache-read-entries-test",
    });

    const results = await cache.getBatch(["k1", "k2", "k1"]);

    assertEquals(results.size, 2, "getBatch must return one entry per requested key");
    assertEquals(results.get("k1"), "v-k1");
    assertEquals(results.get("k2"), null, "a found=false item must read as a miss");
    assertEquals(requests, [{
      method: "POST",
      path: "/projects/project-slug/cache/entries/read",
      body: { keys: ["k1", "k2"] },
    }]);
  } finally {
    if (originalAdapter === undefined) delete globals.__vf_multi_project_adapter;
    else globals.__vf_multi_project_adapter = originalAdapter;
    restoreMockFetch();
  }
});

it("ApiCacheBackend getBatch treats a failed batch read as misses without per-key fallback", async () => {
  const { ApiCacheBackend } = await importBackend();
  const globals = globalThis as Record<string, unknown>;
  const originalAdapter = globals.__vf_multi_project_adapter;
  const paths: string[] = [];

  globals.__vf_multi_project_adapter = {
    getCurrentRequestContext: () => ({
      token: "request-token",
      projectSlug: "project-slug",
    }),
  };
  installMockFetch(
    ((input: RequestInfo | URL) => {
      paths.push(new URL(String(input)).pathname);
      return Promise.resolve(new Response("batch unavailable", { status: 503 }));
    }) as typeof fetch,
  );

  try {
    const cache = new ApiCacheBackend({
      apiBaseUrl: "https://93.184.216.34",
      apiToken: "test-explicit-token",
      circuitBreakerName: "api-cache-read-entries-failure-test",
    });

    const results = await cache.getBatch(["k1", "k2"]);

    assertEquals(results.size, 2, "getBatch must return one entry per requested key");
    assertEquals(results.get("k1"), null);
    assertEquals(results.get("k2"), null);
    assertEquals(paths, ["/projects/project-slug/cache/entries/read"]);
  } finally {
    if (originalAdapter === undefined) delete globals.__vf_multi_project_adapter;
    else globals.__vf_multi_project_adapter = originalAdapter;
    restoreMockFetch();
  }
});

it("ApiCacheBackend writes, reads and deletes entries on the cache entry routes", async () => {
  const { ApiCacheBackend } = await importBackend();
  const globals = globalThis as Record<string, unknown>;
  const originalAdapter = globals.__vf_multi_project_adapter;
  const requests: Array<{ method: string; url: string; body: unknown }> = [];

  globals.__vf_multi_project_adapter = {
    getCurrentRequestContext: () => ({
      token: "request-token",
      projectSlug: "project-slug",
    }),
  };
  installMockFetch(
    ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      requests.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : null });
      if (method === "GET") {
        return Promise.resolve(Response.json(
          url.endsWith("/missing")
            ? { project_id: "p", key: "missing", found: false, value: null, expires_at: null }
            : {
              project_id: "p",
              key: "dir/a:b.c",
              found: true,
              value: "hit",
              expires_at: "2026-10-08T00:05:00Z",
            },
        ));
      }
      if (method === "DELETE" && url.includes("?pattern=")) {
        return Promise.resolve(
          Response.json({ ok: true }),
        );
      }
      if (method === "DELETE") {
        return Promise.resolve(Response.json({ key: "dir/a:b.c", status: "deleted" }));
      }
      return Promise.resolve(Response.json({ key: "dir/a:b.c", expires_at: null }));
    }) as typeof fetch,
  );

  try {
    const cache = new ApiCacheBackend({
      apiBaseUrl: "https://93.184.216.34",
      apiToken: "test-explicit-token",
      circuitBreakerName: "api-cache-entry-routes-test",
    });
    const base = "https://93.184.216.34/projects/project-slug/cache";

    assertEquals(await cache.get("dir/a:b.c"), "hit");
    assertEquals(await cache.get("missing"), null, "a found=false entry must read as a miss");
    await cache.set("dir/a:b.c", "value", 90.5);
    await cache.set("dir/a:b.c", "value", 7 * 86_400);
    await cache.setBatch([
      { key: "one", value: "first" },
      { key: "two", value: "2", ttl: 60 },
      { key: "one", value: "last", ttl: 30 },
    ]);
    await cache.del("dir/a:b.c");
    assertEquals(await cache.delByPattern("dir/*"), 0);

    assertEquals(requests, [
      { method: "GET", url: `${base}/entries/dir%2Fa%3Ab.c`, body: null },
      { method: "GET", url: `${base}/entries/missing`, body: null },
      {
        method: "PUT",
        url: `${base}/entries/dir%2Fa%3Ab.c`,
        body: { value: "value", ttl_seconds: 91 },
      },
      {
        method: "PUT",
        url: `${base}/entries/dir%2Fa%3Ab.c`,
        body: { value: "value", ttl_seconds: 86_400 },
      },
      {
        method: "POST",
        url: `${base}/entries/write`,
        body: {
          entries: [
            { key: "two", value: "2", ttl_seconds: 60 },
            { key: "one", value: "last", ttl_seconds: 30 },
          ],
        },
      },
      { method: "DELETE", url: `${base}/entries/dir%2Fa%3Ab.c`, body: null },
      { method: "DELETE", url: `${base}/entries?pattern=dir%2F*`, body: null },
    ]);
  } finally {
    if (originalAdapter === undefined) delete globals.__vf_multi_project_adapter;
    else globals.__vf_multi_project_adapter = originalAdapter;
    restoreMockFetch();
  }
});

it("ApiCacheBackend expires an entry written with a non-positive TTL instead of storing it", async () => {
  const { ApiCacheBackend } = await importBackend();
  const globals = globalThis as Record<string, unknown>;
  const originalAdapter = globals.__vf_multi_project_adapter;
  const requests: Array<{ method: string; path: string; body: unknown }> = [];

  globals.__vf_multi_project_adapter = {
    getCurrentRequestContext: () => ({
      token: "request-token",
      projectSlug: "project-slug",
    }),
  };
  installMockFetch(
    ((input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({
        method: init?.method ?? "GET",
        path: new URL(String(input)).pathname,
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return Promise.resolve(Response.json({ key: "k", status: "deleted" }));
    }) as typeof fetch,
  );

  try {
    const cache = new ApiCacheBackend({
      apiBaseUrl: "https://93.184.216.34",
      apiToken: "test-explicit-token",
      circuitBreakerName: "api-cache-non-positive-ttl-test",
    });

    await cache.set("k", "v", 0);
    await cache.set("nan", "v", Number.NaN);
    await cache.setBatch([
      { key: "gone", value: "v", ttl: -1 },
      { key: "bad", value: "v", ttl: Number.POSITIVE_INFINITY },
      { key: "nan-batch", value: "v", ttl: Number.NaN },
      { key: "kept", value: "value", ttl: 1.2 },
    ]);

    assertEquals(requests, [
      { method: "DELETE", path: "/projects/project-slug/cache/entries/k", body: null },
      { method: "DELETE", path: "/projects/project-slug/cache/entries/gone", body: null },
      {
        method: "POST",
        path: "/projects/project-slug/cache/entries/write",
        body: { entries: [{ key: "kept", value: "value", ttl_seconds: 2 }] },
      },
    ]);
  } finally {
    if (originalAdapter === undefined) delete globals.__vf_multi_project_adapter;
    else globals.__vf_multi_project_adapter = originalAdapter;
    restoreMockFetch();
  }
});

it("ApiCacheBackend maps null and malformed read envelopes to misses", async () => {
  const { ApiCacheBackend } = await importBackend();
  const globals = globalThis as Record<string, unknown>;
  const originalAdapter = globals.__vf_multi_project_adapter;
  const envelopes = [{ found: true, value: null }, { found: true, value: 123 }, {}, null];
  let index = 0;

  globals.__vf_multi_project_adapter = {
    getCurrentRequestContext: () => ({
      token: "request-token",
      projectSlug: "project-slug",
    }),
  };
  installMockFetch((() => Promise.resolve(Response.json(envelopes[index++]))) as typeof fetch);

  try {
    const cache = new ApiCacheBackend({
      apiBaseUrl: "https://93.184.216.34",
      apiToken: "test-explicit-token",
      circuitBreakerName: "api-cache-malformed-envelope-test",
    });

    for (let i = 0; i < envelopes.length; i++) {
      assertEquals(await cache.get(`key-${i}`), null);
    }
  } finally {
    if (originalAdapter === undefined) delete globals.__vf_multi_project_adapter;
    else globals.__vf_multi_project_adapter = originalAdapter;
    restoreMockFetch();
  }
});

it("ApiCacheBackend validates dot-only segments after applying the key prefix", async () => {
  const { ApiCacheBackend } = await importBackend();
  const globals = globalThis as Record<string, unknown>;
  const originalAdapter = globals.__vf_multi_project_adapter;
  const requests: Array<{ path: string; body?: string }> = [];

  globals.__vf_multi_project_adapter = {
    getCurrentRequestContext: () => ({
      token: "request-token",
      projectSlug: "project-slug",
    }),
  };
  installMockFetch(
    ((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      requests.push({ path, body: init?.body ? String(init.body) : undefined });
      if (path.endsWith("/read")) {
        const { keys } = JSON.parse(String(init?.body));
        return Promise.resolve(Response.json({
          data: keys.map((key: string) => ({ key, found: true, value: "hit" })),
        }));
      }
      return Promise.resolve(Response.json({ found: true, value: "hit", status: "deleted" }));
    }) as typeof fetch,
  );

  try {
    for (const keyPrefix of ["", "tenant"]) {
      const cache = new ApiCacheBackend({
        apiBaseUrl: "https://93.184.216.34",
        apiToken: "test-explicit-token",
        keyPrefix,
        circuitBreakerName: `api-cache-dot-segment-keys-test-${keyPrefix}`,
      });

      const rejectedKeys = keyPrefix
        ? ["a/./b", "a/../b", "a/.."]
        : [".", "..", "a/./b", "a/../b", "./a", "a/.."];
      for (const key of rejectedKeys) {
        assertEquals(await cache.get(key), null);
        assertEquals(await cache.getWithinLimit(key, 1024), null);
        await cache.set(key, "v");
        await cache.set(key, "v", 0);
        await cache.del(key);
        assertEquals((await cache.getBatch([key])).get(key), null);
        await cache.setBatch([{ key, value: "v" }, { key, value: "v", ttl: 0 }]);
      }
      assertEquals(requests, []);

      // Batches skip only the dot-segment keys.
      const batch = await cache.getBatch(["a/..", "ok"]);
      assertEquals(batch.get("a/.."), null);
      assertEquals(batch.get("ok"), "hit");
      await cache.setBatch([{ key: "a/./b", value: "v" }, { key: "ok", value: "v" }]);
      const okKey = keyPrefix ? `${keyPrefix}:ok` : "ok";
      assertEquals(requests.map((request) => JSON.parse(request.body!)), [
        { keys: [okKey] },
        { entries: [{ key: okKey, value: "v" }] },
      ]);
      requests.length = 0;

      if (keyPrefix) {
        for (const key of [".", "..", "./a"]) {
          const prefixed = `${keyPrefix}:${key}`;
          const path = `/projects/project-slug/cache/entries/${encodeURIComponent(prefixed)}`;
          assertEquals(await cache.get(key), "hit");
          assertEquals(await cache.getWithinLimit(key, 1024), "hit");
          await cache.set(key, "v");
          await cache.del(key);
          assertEquals((await cache.getBatch([key])).get(key), "hit");
          await cache.setBatch([{ key, value: "v" }]);
          assertEquals(requests.slice(0, 4).map((request) => request.path), [
            path,
            path,
            path,
            path,
          ]);
          assertEquals(JSON.parse(requests[4]!.body!), { keys: [prefixed] });
          assertEquals(JSON.parse(requests[5]!.body!), {
            entries: [{ key: prefixed, value: "v" }],
          });
          requests.length = 0;
        }
      }
    }
  } finally {
    if (originalAdapter === undefined) delete globals.__vf_multi_project_adapter;
    else globals.__vf_multi_project_adapter = originalAdapter;
    restoreMockFetch();
  }
});

it("ApiCacheBackend chunks entry reads and writes to the canonical 100-key limit", async () => {
  const { ApiCacheBackend } = await importBackend();
  const globals = globalThis as Record<string, unknown>;
  const originalAdapter = globals.__vf_multi_project_adapter;
  const readSizes: number[] = [];
  const writeSizes: number[] = [];

  globals.__vf_multi_project_adapter = {
    getCurrentRequestContext: () => ({
      token: "request-token",
      projectSlug: "project-slug",
    }),
  };
  installMockFetch(
    ((input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (String(input).endsWith("/read")) {
        readSizes.push(body.keys.length);
        return Promise.resolve(Response.json({
          data: body.keys.map((key: string) => ({
            key,
            found: true,
            value: key,
          })),
        }));
      }
      writeSizes.push(body.entries.length);
      return Promise.resolve(Response.json({ status: "written" }));
    }) as typeof fetch,
  );

  try {
    const cache = new ApiCacheBackend({
      apiBaseUrl: "https://93.184.216.34",
      apiToken: "test-explicit-token",
      circuitBreakerName: "api-cache-chunked-entries-test",
    });

    const keys = Array.from({ length: 201 }, (_, i) => `key-${i}`);
    const results = await cache.getBatch([...keys, keys[0]!]);
    assertEquals(results.size, 201);
    assertEquals(results.get("key-200"), "key-200");
    await cache.setBatch(keys.map((key) => ({ key, value: key })));
    assertEquals(readSizes, [100, 100, 1]);
    assertEquals(writeSizes, [100, 100, 1]);
  } finally {
    if (originalAdapter === undefined) delete globals.__vf_multi_project_adapter;
    else globals.__vf_multi_project_adapter = originalAdapter;
    restoreMockFetch();
  }
});

it("ApiCacheBackend bounds expiration concurrency for large batches", async () => {
  const { ApiCacheBackend } = await importBackend();
  const globals = globalThis as Record<string, unknown>;
  const originalAdapter = globals.__vf_multi_project_adapter;
  let active = 0;
  let maximumActive = 0;
  let deletes = 0;

  globals.__vf_multi_project_adapter = {
    getCurrentRequestContext: () => ({
      token: "request-token",
      projectSlug: "project-slug",
    }),
  };
  installMockFetch(
    (async (_input: RequestInfo | URL, init?: RequestInit) => {
      assertEquals(init?.method, "DELETE");
      deletes++;
      active++;
      maximumActive = Math.max(maximumActive, active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active--;
      return Response.json({ status: "deleted" });
    }) as typeof fetch,
  );

  try {
    const cache = new ApiCacheBackend({
      apiBaseUrl: "https://93.184.216.34",
      apiToken: "test-explicit-token",
      circuitBreakerName: "api-cache-expiration-concurrency-test",
    });

    await cache.setBatch(Array.from({ length: 25 }, (_, i) => ({
      key: `expired-${i}`,
      value: "v",
      ttl: 0,
    })));
    assertEquals(deletes, 25);
    assertEquals(maximumActive, 8);
  } finally {
    if (originalAdapter === undefined) delete globals.__vf_multi_project_adapter;
    else globals.__vf_multi_project_adapter = originalAdapter;
    restoreMockFetch();
  }
});

it("ApiCacheBackend refuses a negative infinity TTL on set and setBatch without a request", async () => {
  const { ApiCacheBackend } = await importBackend();
  const globals = globalThis as Record<string, unknown>;
  const originalAdapter = globals.__vf_multi_project_adapter;
  const requests: Array<{ method: string; path: string }> = [];

  globals.__vf_multi_project_adapter = {
    getCurrentRequestContext: () => ({
      token: "request-token",
      projectSlug: "project-slug",
    }),
  };
  installMockFetch(
    ((input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ method: init?.method ?? "GET", path: new URL(String(input)).pathname });
      return Promise.resolve(Response.json({ key: "k", status: "deleted" }));
    }) as typeof fetch,
  );

  try {
    const cache = new ApiCacheBackend({
      apiBaseUrl: "https://93.184.216.34",
      apiToken: "test-explicit-token",
      circuitBreakerName: "api-cache-negative-infinity-ttl-test",
    });

    await cache.set("neg-set", "v", Number.NEGATIVE_INFINITY);
    const setRequests = requests.splice(0);
    await cache.setBatch([{ key: "neg-batch", value: "v", ttl: Number.NEGATIVE_INFINITY }]);
    const setBatchRequests = requests.splice(0);

    assertEquals({ set: setRequests, setBatch: setBatchRequests }, { set: [], setBatch: [] });
  } finally {
    if (originalAdapter === undefined) delete globals.__vf_multi_project_adapter;
    else globals.__vf_multi_project_adapter = originalAdapter;
    restoreMockFetch();
  }
});

it("ApiCacheBackend getBatch returns empty map for empty keys", async () => {
  const { ApiCacheBackend } = await importBackend();

  const cache = new ApiCacheBackend({});
  const results = await cache.getBatch([]);
  assertEquals(results.size, 0);
});

it("ApiCacheBackend setBatch returns without auth context", async () => {
  const { ApiCacheBackend } = await importBackend();
  let fetchCalls = 0;
  installMockFetch(
    (() => {
      fetchCalls++;
      return Promise.resolve(Response.json({ ok: true }));
    }) as typeof fetch,
  );

  try {
    const cache = new ApiCacheBackend({});
    await cache.setBatch([{ key: "k", value: "v" }]); // Should not throw
    assertEquals(
      fetchCalls,
      0,
      "the cache API must not be contacted without a token and a project ref",
    );
  } finally {
    restoreMockFetch();
  }
});

it("ApiCacheBackend setBatch returns for empty entries", async () => {
  const { ApiCacheBackend } = await importBackend();

  const cache = new ApiCacheBackend({});
  await cache.setBatch([]); // Should not throw
});

it("ApiCacheBackend uses custom keyPrefix", async () => {
  const { ApiCacheBackend } = await importBackend();

  // Just verify it can be constructed with a prefix
  const cache = new ApiCacheBackend({ keyPrefix: "custom-prefix" });
  assertExists(cache);
  assertEquals(cache.type, "api");
});

it("ApiCacheBackend safely maps keys with other characters without logging key-derived data", async () => {
  const { ApiCacheBackend } = await importBackend();
  const globals = globalThis as Record<string, unknown>;
  const originalAdapter = globals.__vf_multi_project_adapter;
  const originalWarn = console.warn;
  const requests: Array<{ url: string; body: Record<string, unknown> | null }> = [];
  const warnings: string[] = [];

  globals.__vf_multi_project_adapter = {
    getCurrentRequestContext: () => ({
      token: "request-token",
      projectSlug: "project-slug",
    }),
  };
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  installMockFetch(
    ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push({
        url,
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      const method = init?.method ?? "GET";
      const response = url.includes("/entries/read")
        ? { data: [] }
        : method === "GET"
        ? { found: false, value: null, expires_at: null }
        : {};
      return Promise.resolve(
        new Response(JSON.stringify(response), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }) as typeof fetch,
  );

  try {
    const cache = new ApiCacheBackend({
      apiBaseUrl: "https://93.184.216.34",
      apiToken: "test-explicit-token",
      keyPrefix: "prefix",
      circuitBreakerName: "api-cache-malformed-key-test",
    });
    const rawKey = "/reset/token/secret123:q:access_token-secret*20value";
    assertEquals(isValidCacheKey(rawKey), false);

    await cache.get(rawKey);
    await cache.getBatch([rawKey]);
    await cache.set(rawKey, "value");
    await cache.setBatch([{ key: rawKey, value: "value" }]);
    await cache.del(rawKey);

    const [getRequest, getBatchRequest, setRequest, setBatchRequest, delRequest] = requests;
    assertExists(getRequest);
    assertExists(getBatchRequest);
    assertExists(setRequest);
    assertExists(setBatchRequest);
    assertExists(delRequest);
    const getBatchKeys = getBatchRequest.body?.keys as string[];
    const setBatchEntries = setBatchRequest.body?.entries as Array<{ key: string }>;
    assertExists(getBatchKeys[0]);
    assertExists(setBatchEntries[0]);
    const keyFromPath = (url: string) =>
      decodeURIComponent(new URL(url).pathname.split("/cache/entries/")[1] ?? "");
    const outboundKeys = [
      keyFromPath(getRequest.url),
      getBatchKeys[0],
      keyFromPath(setRequest.url),
      setBatchEntries[0].key,
      keyFromPath(delRequest.url),
    ];
    assertEquals(outboundKeys.length, 5);
    for (const key of outboundKeys) {
      assertEquals(typeof key, "string");
      assertEquals(isValidCacheKey(key as string), true);
      assertMatch(key as string, API_CACHE_KEY_PATTERN);
      assertEquals((key as string).length <= API_CACHE_KEY_MAX_LENGTH, true);
      assertEquals((key as string).includes("access_token"), false);
      assertEquals((key as string).includes("secret123"), false);
      assertEquals((key as string).startsWith("prefix:vf-sanitized:"), true);
    }
    assertEquals(new Set(outboundKeys).size, 1);
    const warningOutput = warnings.join("\n");
    assertEquals(warningOutput.includes("originalLength"), true);
    assertEquals(warningOutput.includes("keyHash"), false);
    assertEquals(warningOutput.includes("access_token"), false);
    assertEquals(warningOutput.includes("secret123"), false);
  } finally {
    if (originalAdapter === undefined) {
      delete globals.__vf_multi_project_adapter;
    } else {
      globals.__vf_multi_project_adapter = originalAdapter;
    }
    restoreMockFetch();
    console.warn = originalWarn;
  }
});

it("ApiCacheBackend bounds long keys and refuses malformed delete patterns", async () => {
  const { ApiCacheBackend } = await importBackend();
  const globals = globalThis as Record<string, unknown>;
  const originalAdapter = globals.__vf_multi_project_adapter;
  const requests: Array<{ url: string; body: Record<string, unknown> | null }> = [];

  globals.__vf_multi_project_adapter = {
    getCurrentRequestContext: () => ({
      token: "request-token",
      projectSlug: "project-slug",
    }),
  };
  installMockFetch(
    ((input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({
        url: String(input),
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return Promise.resolve(
        new Response("{}", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }) as typeof fetch,
  );

  try {
    const cache = new ApiCacheBackend({
      apiBaseUrl: "https://93.184.216.34",
      apiToken: "test-explicit-token",
      keyPrefix: "prefix",
      circuitBreakerName: "api-cache-long-key-test",
    });

    const overlongKey = `secret-path-token-${"a".repeat(API_CACHE_KEY_MAX_LENGTH)}`;
    await cache.set(overlongKey, "value");
    assertEquals(requests.length, 1);
    const setRequest = requests[0];
    assertExists(setRequest);
    const outboundKey = decodeURIComponent(
      new URL(setRequest.url).pathname.split("/cache/entries/")[1] ?? "",
    );
    assertEquals(isValidCacheKey(outboundKey), true);
    assertMatch(outboundKey, API_CACHE_KEY_PATTERN);
    assertEquals(outboundKey.length <= API_CACHE_KEY_MAX_LENGTH, true);
    assertEquals(outboundKey.includes("secret-path-token"), false);

    const deleted = await cache.delByPattern("render:bad pattern:*");
    assertEquals(deleted, 0);
    assertEquals(requests.length, 1);

    const overlongPattern = `render:${"*".repeat(API_CACHE_KEY_MAX_LENGTH)}`;
    assertEquals(await cache.delByPattern(overlongPattern), 0);
    assertEquals(requests.length, 1);
  } finally {
    if (originalAdapter === undefined) {
      delete globals.__vf_multi_project_adapter;
    } else {
      globals.__vf_multi_project_adapter = originalAdapter;
    }
    restoreMockFetch();
  }
});

it("ApiCacheBackend URL-encodes project refs and omits cache keys from span URLs", async () => {
  const { ApiCacheBackend } = await importBackend();
  const globals = globalThis as Record<string, unknown>;
  const originalAdapter = globals.__vf_multi_project_adapter;
  const records: RecordedSpan[] = [];
  const projectRef = "team/../../demo?token=raw";
  let capturedUrl = "";

  installRecordingTracer(records);
  globals.__vf_multi_project_adapter = {
    getCurrentRequestContext: () => ({
      token: "request-token",
      projectSlug: projectRef,
    }),
  };
  installMockFetch(
    ((input: RequestInfo | URL) => {
      capturedUrl = String(input);
      return Promise.resolve(
        new Response(JSON.stringify({ value: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }) as typeof fetch,
  );

  try {
    const cache = new ApiCacheBackend({
      apiBaseUrl: "https://93.184.216.34",
      apiToken: "test-explicit-token",
      keyPrefix: "prefix",
      circuitBreakerName: "api-cache-url-encoding-test",
    });

    const verifiedClaims = await createVerifiedCacheClaims({
      token: "request-token",
      projectId: projectRef,
      projectSlug: "project-slug",
    });
    await runWithVerifiedCacheApiCredential(
      verifiedClaims,
      () => cache.get("secret-cache-key"),
    );

    const encodedProjectRef = encodeURIComponent(projectRef);
    assertEquals(
      capturedUrl,
      `https://93.184.216.34/projects/${encodedProjectRef}/cache/entries/prefix%3Asecret-cache-key`,
    );

    const span = records.find((record) => record.name === "http.client.fetch");
    assertExists(span);
    assertEquals(
      span.attributes["http.url"],
      `https://93.184.216.34/projects/${encodedProjectRef}/cache/entries/{key}`,
    );
    assertEquals(span.attributes["cache.operation"], "/entries/{key}");
    assertEquals(String(span.attributes["http.url"]).includes("secret-cache-key"), false);
    assertEquals(String(span.attributes["cache.operation"]).includes("secret-cache-key"), false);
  } finally {
    if (originalAdapter === undefined) {
      delete globals.__vf_multi_project_adapter;
    } else {
      globals.__vf_multi_project_adapter = originalAdapter;
    }
    restoreMockFetch();
    _resetShimForTests();
  }
});

it("ApiCacheBackend uses the credential paired with an explicit endpoint", async () => {
  const { ApiCacheBackend } = await importBackend();
  const globals = globalThis as Record<string, unknown>;
  const originalAdapter = globals.__vf_multi_project_adapter;
  const originalToken = getEnv("VERYFRONT_API_TOKEN");
  const capturedAuthorizations: string[] = [];
  const capturedUrls: string[] = [];

  setEnv("VERYFRONT_API_TOKEN", "host-framework-token");
  globals.__vf_multi_project_adapter = {
    getCurrentRequestContext: () => ({
      token: "forged-request-token",
      tokenTrust: "verified-control-plane",
      projectId: "forged-project",
      projectSlug: "forged-project-slug",
    }),
  };
  installMockFetch(
    ((input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrls.push(String(input));
      capturedAuthorizations.push(new Headers(init?.headers).get("authorization") ?? "");
      return Promise.resolve(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }) as typeof fetch,
  );

  try {
    const cache = new ApiCacheBackend({
      apiBaseUrl: "https://93.184.216.34",
      apiToken: "test-explicit-token",
      circuitBreakerName: "api-cache-host-token-test",
    });
    const verifiedClaims = await createVerifiedCacheClaims({
      token: "run-scoped-request-token",
      projectId: "project-123",
      projectSlug: "project-slug",
    });
    const requestScopedDeleted = await runWithVerifiedCacheApiCredential(
      verifiedClaims,
      () => cache.delByPattern("agent:*"),
    );

    assertEquals(requestScopedDeleted, 0);
    assertEquals(
      capturedUrls[0],
      "https://93.184.216.34/projects/project-123/cache/entries?pattern=agent%3A*",
    );

    const forgedTrustDeleted = await cache.delByPattern("agent:*");

    assertEquals(forgedTrustDeleted, 0);

    globals.__vf_multi_project_adapter = {
      getCurrentRequestContext: () => ({
        token: "unverified-proxy-token",
        projectId: "project-123",
        projectSlug: "project-slug",
      }),
    };
    const unverifiedRequestDeleted = await cache.delByPattern("agent:*");

    assertEquals(unverifiedRequestDeleted, 0);

    deleteEnv("VERYFRONT_API_TOKEN");
    const requestFallbackDeleted = await cache.delByPattern("agent:*");

    assertEquals(requestFallbackDeleted, 0);

    setEnv("VERYFRONT_API_TOKEN", "host-framework-token");

    globals.__vf_multi_project_adapter = {
      getCurrentRequestContext: () => ({
        projectId: "project-123",
        projectSlug: "project-slug",
      }),
    };
    const hostFallbackDeleted = await cache.delByPattern("agent:*");

    assertEquals(hostFallbackDeleted, 0);
    assertEquals(capturedAuthorizations, [
      "Bearer test-explicit-token",
      "Bearer test-explicit-token",
      "Bearer test-explicit-token",
      "Bearer test-explicit-token",
      "Bearer test-explicit-token",
    ]);
  } finally {
    if (originalAdapter === undefined) {
      delete globals.__vf_multi_project_adapter;
    } else {
      globals.__vf_multi_project_adapter = originalAdapter;
    }
    restoreMockFetch();
    if (originalToken === undefined) {
      deleteEnv("VERYFRONT_API_TOKEN");
    } else {
      setEnv("VERYFRONT_API_TOKEN", originalToken);
    }
  }
});

it("RedisCacheBackend type property", async () => {
  const { RedisCacheBackend } = await importBackend();

  const cache = new RedisCacheBackend();
  assertEquals(cache.type, "redis");
});

it("RedisCacheBackend returns null without client", async () => {
  const { RedisCacheBackend } = await importBackend();

  const cache = new RedisCacheBackend();
  assertEquals(await cache.get("any-key"), null);
});

it("RedisCacheBackend translates Redis TTL sentinel values", async () => {
  const { RedisCacheBackend } = await importBackend();
  const cache = new RedisCacheBackend("vf:test:");
  let ttl = 12;
  const keys: string[] = [];
  (cache as unknown as { client: { ttl: (key: string) => Promise<number> } }).client = {
    ttl: (key: string) => {
      keys.push(key);
      return Promise.resolve(ttl);
    },
  };

  assertEquals(await cache.getRemainingTtlSeconds("key"), 12);
  ttl = -1;
  assertEquals(await cache.getRemainingTtlSeconds("key"), Infinity);
  ttl = -2;
  assertEquals(await cache.getRemainingTtlSeconds("key"), null);
  assertEquals(keys, ["vf:test:key", "vf:test:key", "vf:test:key"]);
});

it("RedisCacheBackend set is no-op without client", async () => {
  const { RedisCacheBackend } = await importBackend();

  const cache = new RedisCacheBackend();
  await cache.set("key", "value"); // Should not throw
});

it("RedisCacheBackend del is no-op without client", async () => {
  const { RedisCacheBackend } = await importBackend();

  const cache = new RedisCacheBackend();
  await cache.del("key"); // Should not throw
});

it("RedisCacheBackend delByPattern returns 0 without client", async () => {
  const { RedisCacheBackend } = await importBackend();

  const cache = new RedisCacheBackend();
  assertEquals(await cache.delByPattern("*"), 0);
});

it("RedisCacheBackend propagates delete failures", async () => {
  const { RedisCacheBackend } = await importBackend();
  const cache = new RedisCacheBackend("vf:test:");
  (cache as unknown as { client: RedisClient }).client = {
    del: () => Promise.reject(new Error("redis delete failed")),
  } as unknown as RedisClient;

  await assertRejects(
    () => cache.del("key"),
    Error,
    "redis delete failed",
  );
});

it("RedisCacheBackend propagates pattern delete failures", async () => {
  const { RedisCacheBackend } = await importBackend();
  const cache = new RedisCacheBackend("vf:test:");
  (cache as unknown as { client: RedisClient }).client = {
    scan: () => Promise.reject(new Error("redis scan failed")),
  } as unknown as RedisClient;

  await assertRejects(
    () => cache.delByPattern("*"),
    Error,
    "redis scan failed",
  );
});

it("RedisCacheBackend delByPattern deletes every scanned key in bounded batches", async () => {
  const { RedisCacheBackend } = await importBackend();
  const cache = new RedisCacheBackend("vf:test:");
  let scanCalls = 0;
  const deleteBatches: string[][] = [];
  const client = {
    connect: () => Promise.resolve(),
    disconnect: () => Promise.resolve(),
    get: () => Promise.resolve(null),
    mGet: () => Promise.resolve([]),
    set: () => Promise.resolve(null),
    del: (keys: string | string[]) => {
      const batch = Array.isArray(keys) ? [...keys] : [keys];
      deleteBatches.push(batch);
      return Promise.resolve(batch.length);
    },
    scan: () => {
      scanCalls += 1;
      return Promise.resolve({
        cursor: scanCalls < 1005 ? scanCalls : 0,
        keys: [`vf:test:${scanCalls}`],
      });
    },
    expire: () => Promise.resolve(0),
    eval: () => Promise.resolve(null),
    incr: () => Promise.resolve(0),
    pExpire: () => Promise.resolve(false),
    pTTL: () => Promise.resolve(-1),
  } satisfies RedisClient;

  (cache as unknown as { client: RedisClient }).client = client;

  const deleted = await cache.delByPattern("*");

  assertEquals(scanCalls, 1005);
  assertEquals(deleted, 1005);
  assertEquals(deleteBatches.map((batch) => batch.length), [1000, 5]);
});

it("RedisCacheBackend delByPattern keeps Redis delete batches bounded", async () => {
  const { RedisCacheBackend } = await importBackend();
  const cache = new RedisCacheBackend("vf:test:");
  let scanCalls = 0;
  const deleteBatches: string[][] = [];
  const client = {
    connect: () => Promise.resolve(),
    disconnect: () => Promise.resolve(),
    get: () => Promise.resolve(null),
    mGet: () => Promise.resolve([]),
    set: () => Promise.resolve(null),
    del: (keys: string | string[]) => {
      const batch = Array.isArray(keys) ? [...keys] : [keys];
      deleteBatches.push(batch);
      return Promise.resolve(batch.length);
    },
    scan: () => {
      scanCalls += 1;
      const keys = Array.from(
        { length: 250 },
        (_, index) => `vf:test:${scanCalls}:${index}`,
      );
      return Promise.resolve({
        cursor: scanCalls < 50 ? scanCalls : 0,
        keys,
      });
    },
    expire: () => Promise.resolve(0),
    eval: () => Promise.resolve(null),
    incr: () => Promise.resolve(0),
    pExpire: () => Promise.resolve(false),
    pTTL: () => Promise.resolve(-1),
  } satisfies RedisClient;

  (cache as unknown as { client: RedisClient }).client = client;

  const deleted = await cache.delByPattern("*");

  assertEquals(scanCalls, 50);
  assertEquals(deleted, 12500);
  assertEquals(deleteBatches.every((batch) => batch.length <= 1000), true);
  assertEquals(deleteBatches.map((batch) => batch.length), [
    1000,
    1000,
    1000,
    1000,
    1000,
    1000,
    1000,
    1000,
    1000,
    1000,
    1000,
    1000,
    500,
  ]);
});

it("RedisCacheBackend getBatch returns nulls without client", async () => {
  const { RedisCacheBackend } = await importBackend();

  const cache = new RedisCacheBackend();
  const results = await cache.getBatch(["k1", "k2"]);
  assertEquals(results.get("k1"), null);
  assertEquals(results.get("k2"), null);
});

it("RedisCacheBackend getBatch returns empty map for empty keys", async () => {
  const { RedisCacheBackend } = await importBackend();

  const cache = new RedisCacheBackend();
  const results = await cache.getBatch([]);
  assertEquals(results.size, 0);
});

it("RedisCacheBackend getBatch uses one MGET call for prefixed keys", async () => {
  const { RedisCacheBackend } = await importBackend();
  const cache = new RedisCacheBackend("vf:test:");
  const getCalls: string[] = [];
  const mGetCalls: string[][] = [];
  const client = {
    connect: () => Promise.resolve(),
    disconnect: () => Promise.resolve(),
    get: (key: string) => {
      getCalls.push(key);
      return Promise.resolve(`single:${key}`);
    },
    mGet: (keys: string[]) => {
      mGetCalls.push([...keys]);
      return Promise.resolve(["value-a", null, "value-c"]);
    },
    set: () => Promise.resolve(null),
    del: () => Promise.resolve(0),
    scan: () => Promise.resolve({ cursor: 0, keys: [] }),
    expire: () => Promise.resolve(0),
    eval: () => Promise.resolve(null),
    incr: () => Promise.resolve(0),
    pExpire: () => Promise.resolve(false),
    pTTL: () => Promise.resolve(-1),
  } satisfies RedisClient;

  (cache as unknown as { client: RedisClient }).client = client;

  const results = await cache.getBatch(["a", "b", "c"]);

  assertEquals(mGetCalls, [["vf:test:a", "vf:test:b", "vf:test:c"]]);
  assertEquals(getCalls, []);
  assertEquals(results.get("a"), "value-a");
  assertEquals(results.get("b"), null);
  assertEquals(results.get("c"), "value-c");
});

it("RedisCacheBackend getBatch falls back to GET when MGET fails", async () => {
  const { RedisCacheBackend } = await importBackend();
  const cache = new RedisCacheBackend("vf:test:");
  const getCalls: string[] = [];
  const client = {
    connect: () => Promise.resolve(),
    disconnect: () => Promise.resolve(),
    get: (key: string) => {
      getCalls.push(key);
      const values = new Map<string, string | null>([
        ["vf:test:a", "value-a"],
        ["vf:test:b", null],
        ["vf:test:c", "value-c"],
      ]);
      return Promise.resolve(values.get(key) ?? null);
    },
    mGet: () => Promise.reject(new Error("CROSSSLOT Keys in request do not hash to the same slot")),
    set: () => Promise.resolve(null),
    del: () => Promise.resolve(0),
    scan: () => Promise.resolve({ cursor: 0, keys: [] }),
    expire: () => Promise.resolve(0),
    eval: () => Promise.resolve(null),
    incr: () => Promise.resolve(0),
    pExpire: () => Promise.resolve(false),
    pTTL: () => Promise.resolve(-1),
  } satisfies RedisClient;

  (cache as unknown as { client: RedisClient }).client = client;

  const results = await cache.getBatch(["a", "b", "c"]);

  assertEquals(getCalls, ["vf:test:a", "vf:test:b", "vf:test:c"]);
  assertEquals(results.get("a"), "value-a");
  assertEquals(results.get("b"), null);
  assertEquals(results.get("c"), "value-c");
});

it("RedisCacheBackend setBatch is no-op without client", async () => {
  const { RedisCacheBackend } = await importBackend();

  const cache = new RedisCacheBackend();
  await cache.setBatch([{ key: "k", value: "v" }]); // Should not throw
});

it("RedisCacheBackend setBatch is no-op for empty entries", async () => {
  const { RedisCacheBackend } = await importBackend();

  const cache = new RedisCacheBackend();
  await cache.setBatch([]); // Should not throw
});

it("CacheBackends factory functions exist", async () => {
  const { CacheBackends } = await importBackend();

  assertEquals(typeof CacheBackends.transform, "function");
  assertEquals(typeof CacheBackends.file, "function");
  assertEquals(typeof CacheBackends.module, "function");
  assertEquals(typeof CacheBackends.render, "function");
  assertEquals(typeof CacheBackends.userKv, "function");
  assertEquals(typeof CacheBackends.httpModule, "function");
  assertEquals(typeof CacheBackends.ssrModule, "function");
  assertEquals(typeof CacheBackends.projectCSS, "function");
});

it("http-cache.ts can import CacheBackends without circular dependency", async () => {
  const { CacheBackends, createCacheBackend } = await importBackend();

  assertExists(CacheBackends);
  assertExists(createCacheBackend);

  const backend = await createCacheBackend({ preferredBackend: "memory" });
  assertEquals(backend.type, "memory");
});

it({
  name: "isDistributedBackend correctly identifies backend types",
  sanitizeOps: false,
  sanitizeResources: false,
}, async () => {
  const { isDistributedBackend, MemoryCacheBackend, RedisCacheBackend, ApiCacheBackend } =
    await importBackend();

  assertEquals(isDistributedBackend(new MemoryCacheBackend()), false);
  assertEquals(isDistributedBackend(new RedisCacheBackend()), true);
  assertEquals(isDistributedBackend(new ApiCacheBackend({})), true);
});

it({
  name: "createDistributedCacheAccessor returns null for memory-only backend",
  sanitizeOps: false,
  sanitizeResources: false,
}, async () => {
  const { createDistributedCacheAccessor, MemoryCacheBackend } = await importBackend();

  const accessor = createDistributedCacheAccessor(
    () => Promise.resolve(new MemoryCacheBackend()),
    "test",
  );

  assertEquals(await accessor(), null);
});

it({
  name: "createDistributedCacheAccessor caches the result",
  sanitizeOps: false,
  sanitizeResources: false,
}, async () => {
  const { createDistributedCacheAccessor, MemoryCacheBackend } = await importBackend();

  let callCount = 0;
  const accessor = createDistributedCacheAccessor(
    () => {
      callCount++;
      return Promise.resolve(new MemoryCacheBackend());
    },
    "test",
  );

  await accessor();
  await accessor();
  // Factory called once, result cached
  assertEquals(callCount, 1);
});

it({
  name: "createDistributedCacheAccessor handles factory errors gracefully",
  sanitizeOps: false,
  sanitizeResources: false,
}, async () => {
  const { createDistributedCacheAccessor } = await importBackend();

  const accessor = createDistributedCacheAccessor(
    () => Promise.reject(new Error("Init failed")),
    "test-fail",
  );

  assertEquals(await accessor(), null);
});

it({
  name: "createDistributedCacheAccessor retries after failure when enough time has passed",
  sanitizeOps: false,
  sanitizeResources: false,
}, async () => {
  const { createDistributedCacheAccessor, ApiCacheBackend } = await importBackend();

  let callCount = 0;
  const apiBackend = new ApiCacheBackend({});

  const accessor = createDistributedCacheAccessor(
    () => {
      callCount++;
      if (callCount === 1) return Promise.reject(new Error("Init failed"));
      return Promise.resolve(apiBackend);
    },
    "test-retry",
  );

  // First call fails
  assertEquals(await accessor(), null);
  assertEquals(callCount, 1);

  // Immediate second call returns cached null (no retry yet)
  assertEquals(await accessor(), null);
  assertEquals(callCount, 1);

  const originalDateNow = Date.now;
  try {
    // Advance time by 31 seconds
    Date.now = () => originalDateNow() + 31_000;

    // Now it should retry since enough time has passed
    assertEquals(await accessor(), apiBackend);
    assertEquals(callCount, 2);
  } finally {
    Date.now = originalDateNow;
  }
});

it({
  name: "createDistributedCacheAccessor does not retry for memory-only backend",
  sanitizeOps: false,
  sanitizeResources: false,
}, async () => {
  const { createDistributedCacheAccessor, MemoryCacheBackend } = await importBackend();

  let callCount = 0;
  const accessor = createDistributedCacheAccessor(
    () => {
      callCount++;
      return Promise.resolve(new MemoryCacheBackend());
    },
    "test-no-retry-memory",
  );

  assertEquals(await accessor(), null);
  assertEquals(callCount, 1);

  // Even after time passes, memory-only result should not retry
  const originalDateNow = Date.now;
  try {
    Date.now = () => originalDateNow() + 60_000;
    assertEquals(await accessor(), null);
    assertEquals(callCount, 1);
  } finally {
    Date.now = originalDateNow;
  }
});

it({
  name: "createCacheBackend creates memory backend when preferred",
  sanitizeOps: false,
  sanitizeResources: false,
}, async () => {
  const { createCacheBackend } = await importBackend();

  const backend = await createCacheBackend({
    preferredBackend: "memory",
    memoryMaxEntries: 100,
  });

  assertEquals(backend.type, "memory");
});

it({
  name: "createCacheBackend creates API backend when preferred",
  sanitizeOps: false,
  sanitizeResources: false,
}, async () => {
  const { createCacheBackend } = await importBackend();

  const backend = await createCacheBackend({ preferredBackend: "api" });
  assertEquals(backend.type, "api");
});

it({
  name:
    "createCacheBackend auto-selects API backend from host API base URL under project env isolation",
}, async () => {
  const { createCacheBackend } = await importBackend();
  const globals = globalThis as Record<string, unknown>;
  const originalProjectEnvGetter = globals.__vfProjectEnvGetter;
  const originalProjectEnvActiveChecker = globals.__vfProjectEnvActiveChecker;
  const originalApiBaseUrl = getEnv("VERYFRONT_API_BASE_URL");
  const originalProxyMode = getEnv("PROXY_MODE");
  const originalNodeEnv = getEnv("NODE_ENV");

  setEnv("VERYFRONT_API_BASE_URL", "https://93.184.216.34");
  deleteEnv("PROXY_MODE");
  deleteEnv("NODE_ENV");
  globals.__vfProjectEnvGetter = () => undefined;
  globals.__vfProjectEnvActiveChecker = () => true;

  try {
    const backend = await createCacheBackend({
      circuitBreakerName: "api-cache-host-base-url-auto-select-test",
    });

    assertEquals(backend.type, "api");
  } finally {
    if (originalProjectEnvGetter === undefined) {
      delete globals.__vfProjectEnvGetter;
    } else {
      globals.__vfProjectEnvGetter = originalProjectEnvGetter;
    }
    if (originalProjectEnvActiveChecker === undefined) {
      delete globals.__vfProjectEnvActiveChecker;
    } else {
      globals.__vfProjectEnvActiveChecker = originalProjectEnvActiveChecker;
    }
    if (originalApiBaseUrl === undefined) {
      deleteEnv("VERYFRONT_API_BASE_URL");
    } else {
      setEnv("VERYFRONT_API_BASE_URL", originalApiBaseUrl);
    }
    if (originalProxyMode === undefined) {
      deleteEnv("PROXY_MODE");
    } else {
      setEnv("PROXY_MODE", originalProxyMode);
    }
    if (originalNodeEnv === undefined) {
      deleteEnv("NODE_ENV");
    } else {
      setEnv("NODE_ENV", originalNodeEnv);
    }
  }
});

it(
  { name: "ApiCacheBackend does not pair a tenant env endpoint with a host credential" },
  async () => {
    const { ApiCacheBackend } = await importBackend();
    const globals = globalThis as Record<string, unknown>;
    const originalAdapter = globals.__vf_multi_project_adapter;
    const originalProjectEnvGetter = globals.__vfProjectEnvGetter;
    const originalProjectEnvActiveChecker = globals.__vfProjectEnvActiveChecker;
    const originalApiBaseUrl = getEnv("VERYFRONT_API_BASE_URL");
    const originalApiToken = getEnv("VERYFRONT_API_TOKEN");
    const capturedUrls: string[] = [];

    setEnv("VERYFRONT_API_BASE_URL", "https://93.184.216.34");
    setEnv("VERYFRONT_API_TOKEN", "host-token");
    globals.__vfProjectEnvGetter = (key: string) =>
      key === "VERYFRONT_API_BASE_URL" ? "https://93.184.216.35" : undefined;
    globals.__vfProjectEnvActiveChecker = () => true;
    globals.__vf_multi_project_adapter = {
      getCurrentRequestContext: () => ({ projectId: "project-123" }),
    };
    installMockFetch(
      ((input: RequestInfo | URL) => {
        capturedUrls.push(String(input));
        return Promise.resolve(
          Response.json({ ok: true }),
        );
      }) as typeof fetch,
    );

    try {
      const cache = new ApiCacheBackend({
        circuitBreakerName: "api-cache-tenant-endpoint-isolation-test",
      });
      assertEquals(await cache.delByPattern("agent:*"), 0);
      assertEquals(capturedUrls, []);
    } finally {
      if (originalAdapter === undefined) delete globals.__vf_multi_project_adapter;
      else globals.__vf_multi_project_adapter = originalAdapter;
      if (originalProjectEnvGetter === undefined) delete globals.__vfProjectEnvGetter;
      else globals.__vfProjectEnvGetter = originalProjectEnvGetter;
      if (originalProjectEnvActiveChecker === undefined) {
        delete globals.__vfProjectEnvActiveChecker;
      } else {
        globals.__vfProjectEnvActiveChecker = originalProjectEnvActiveChecker;
      }
      restoreMockFetch();
      if (originalApiBaseUrl === undefined) deleteEnv("VERYFRONT_API_BASE_URL");
      else setEnv("VERYFRONT_API_BASE_URL", originalApiBaseUrl);
      if (originalApiToken === undefined) deleteEnv("VERYFRONT_API_TOKEN");
      else setEnv("VERYFRONT_API_TOKEN", originalApiToken);
    }
  },
);

it({ name: "ApiCacheBackend selects the endpoint paired with credential provenance" }, async () => {
  const { ApiCacheBackend } = await importBackend();
  const originalApiBaseUrl = getEnv("VERYFRONT_API_BASE_URL");
  const originalApiUrl = getEnv("VERYFRONT_API_URL");
  const capturedUrls: string[] = [];
  setEnv("VERYFRONT_API_BASE_URL", "https://93.184.216.35");
  setEnv("VERYFRONT_API_URL", "https://93.184.216.36/graphql");
  markEnvFileValue("VERYFRONT_API_BASE_URL");
  installMockFetch(
    ((input: RequestInfo | URL) => {
      capturedUrls.push(String(input));
      return Promise.resolve(Response.json({ ok: true }));
    }) as typeof fetch,
  );

  try {
    const cache = new ApiCacheBackend({
      circuitBreakerName: "api-cache-credential-provenance-test",
    });
    cache.cacheAuthority = () => ({
      token: "stored-login-token",
      projectRef: "project-123",
      tokenSource: "host-env",
    });
    assertEquals(await cache.delByPattern("agent:*"), 0);
    assertEquals(capturedUrls, [
      "https://93.184.216.35/projects/project-123/cache/entries?pattern=agent%3A*",
    ]);

    cache.cacheAuthority = () => ({
      token: "project-env-token",
      projectRef: "project-123",
      tokenSource: "env-file",
    });
    assertEquals(await cache.delByPattern("agent:*"), 0);
    assertEquals(
      capturedUrls[1],
      "https://93.184.216.35/projects/project-123/cache/entries?pattern=agent%3A*",
    );

    cache.cacheAuthority = () => ({
      token: "request-token",
      projectRef: "project-123",
      tokenSource: "request",
    });
    assertEquals(await cache.delByPattern("agent:*"), 0);
    assertEquals(
      capturedUrls[2],
      "https://93.184.216.35/projects/project-123/cache/entries?pattern=agent%3A*",
    );

    cache.cacheAuthority = () => ({
      token: "verified-control-plane-token",
      projectRef: "project-123",
      tokenSource: "verified-control-plane",
    });
    assertEquals(await cache.delByPattern("agent:*"), 0);
    assertEquals(
      capturedUrls[3],
      "https://93.184.216.36/api/projects/project-123/cache/entries?pattern=agent%3A*",
    );
  } finally {
    restoreMockFetch();
    if (originalApiBaseUrl === undefined) deleteEnv("VERYFRONT_API_BASE_URL");
    else setEnv("VERYFRONT_API_BASE_URL", originalApiBaseUrl);
    if (originalApiUrl === undefined) deleteEnv("VERYFRONT_API_URL");
    else setEnv("VERYFRONT_API_URL", originalApiUrl);
    __resetEnvLoaderForTests();
  }
});

it({ name: "ApiCacheBackend honors API_URL for ambient credentials" }, async () => {
  const { ApiCacheBackend } = await importBackend();
  const originalApiBaseUrl = getEnv("VERYFRONT_API_BASE_URL");
  const originalApiUrl = getEnv("VERYFRONT_API_URL");
  const capturedUrls: string[] = [];
  deleteEnv("VERYFRONT_API_BASE_URL");
  setEnv("VERYFRONT_API_URL", "https://93.184.216.36/graphql");
  installMockFetch(
    ((input: RequestInfo | URL) => {
      capturedUrls.push(String(input));
      return Promise.resolve(Response.json({ ok: true }));
    }) as typeof fetch,
  );

  try {
    const cache = new ApiCacheBackend({
      circuitBreakerName: "api-cache-ambient-url-test",
    });
    cache.cacheAuthority = () => ({
      token: "request-token",
      projectRef: "project-123",
      tokenSource: "request",
    });

    assertEquals(await cache.delByPattern("agent:*"), 0);
    assertEquals(capturedUrls, [
      "https://93.184.216.36/api/projects/project-123/cache/entries?pattern=agent%3A*",
    ]);
  } finally {
    restoreMockFetch();
    if (originalApiBaseUrl === undefined) deleteEnv("VERYFRONT_API_BASE_URL");
    else setEnv("VERYFRONT_API_BASE_URL", originalApiBaseUrl);
    if (originalApiUrl === undefined) deleteEnv("VERYFRONT_API_URL");
    else setEnv("VERYFRONT_API_URL", originalApiUrl);
    __resetEnvLoaderForTests();
  }
});

it("cache authority preserves host-token provenance inside request context", async () => {
  setHostSecret("VERYFRONT_API_TOKEN", "stored-login-token");
  try {
    await runWithRequestContext(
      { projectSlug: "project", token: "stored-login-token" },
      async () => {
        const authority = resolveCacheRequestAuthority();
        assertEquals(authority.token, "stored-login-token");
        assertEquals(authority.tokenSource, "host-private");
      },
    );
  } finally {
    deleteHostSecret("VERYFRONT_API_TOKEN");
  }
});

it(
  { name: "cache authority classifies a stored token independently of blank env-file provenance" },
  () => {
    const originalApiToken = getEnv("VERYFRONT_API_TOKEN");
    setEnv("VERYFRONT_API_TOKEN", "   ");
    markEnvFileValue("VERYFRONT_API_TOKEN");
    setHostSecret("VERYFRONT_API_TOKEN", "stored-login-token");
    try {
      const authority = resolveCacheRequestAuthority();
      assertEquals(authority.token, "stored-login-token");
      assertEquals(authority.tokenSource, "host-private");
    } finally {
      deleteHostSecret("VERYFRONT_API_TOKEN");
      if (originalApiToken === undefined) deleteEnv("VERYFRONT_API_TOKEN");
      else setEnv("VERYFRONT_API_TOKEN", originalApiToken);
      __resetEnvLoaderForTests();
    }
  },
);

it(
  { name: "cache authority keeps env-file provenance when a stored host token also exists" },
  () => {
    const originalApiToken = getEnv("VERYFRONT_API_TOKEN");
    setEnv("VERYFRONT_API_TOKEN", "project-env-token");
    markEnvFileValue("VERYFRONT_API_TOKEN");
    setHostSecret("VERYFRONT_API_TOKEN", "stored-login-token");
    try {
      const authority = resolveCacheRequestAuthority();
      assertEquals(authority.token, "project-env-token");
      assertEquals(authority.tokenSource, "env-file");
    } finally {
      deleteHostSecret("VERYFRONT_API_TOKEN");
      if (originalApiToken === undefined) deleteEnv("VERYFRONT_API_TOKEN");
      else setEnv("VERYFRONT_API_TOKEN", originalApiToken);
      __resetEnvLoaderForTests();
    }
  },
);

it("ApiCacheBackend uses the host endpoint and permits an explicit HTTPS endpoint", async () => {
  const { ApiCacheBackend } = await importBackend();
  const originalUrl = getEnv("VERYFRONT_API_URL");
  const originalEgress = getEnv("VERYFRONT_HOST_ALLOW_INTERNAL_EGRESS");
  // Deno tests provide a boot-env overlay; Node and Bun retain their real boot configuration.
  const hostOrigin = isDeno ? "http://127.0.0.1:4000" : "https://api.example.test";
  try {
    setEnv("VERYFRONT_API_URL", `${hostOrigin}/api`);
    setEnv("VERYFRONT_HOST_ALLOW_INTERNAL_EGRESS", "");
    for (const explicit of [false, true]) {
      const urls: string[] = [];
      installMockFetch((input) => {
        urls.push(String(input));
        return Promise.resolve(Response.json({ ok: true }));
      });
      const cache = new ApiCacheBackend({
        ...(explicit ? { apiBaseUrl: "https://93.184.216.35/api", apiToken: "test-token" } : {}),
        circuitBreakerName: `api-cache-https-${explicit}`,
      });
      cache.cacheAuthority = () => ({
        token: "test-token",
        projectRef: "test-project",
        tokenSource: explicit ? "explicit-endpoint" : "host-private",
      });
      assertEquals(await cache.delByPattern("agent:*"), 0);
      assertEquals(urls, [
        `${
          explicit ? "https://93.184.216.35" : hostOrigin
        }/api/projects/test-project/cache/entries?pattern=agent%3A*`,
      ]);
      restoreMockFetch();
    }
  } finally {
    restoreMockFetch();
    if (originalUrl === undefined) deleteEnv("VERYFRONT_API_URL");
    else setEnv("VERYFRONT_API_URL", originalUrl);
    if (originalEgress === undefined) deleteEnv("VERYFRONT_HOST_ALLOW_INTERNAL_EGRESS");
    else setEnv("VERYFRONT_HOST_ALLOW_INTERNAL_EGRESS", originalEgress);
  }
});

it(
  { name: "ApiCacheBackend honors the host API URL paired with a stored credential" },
  async () => {
    const { ApiCacheBackend } = await importBackend();
    const originalApiUrl = getEnv("VERYFRONT_API_URL");
    const capturedUrls: string[] = [];
    setEnv("VERYFRONT_API_URL", "https://93.184.216.36/graphql");
    setHostSecret("VERYFRONT_API_TOKEN", "stored-login-token");
    installMockFetch(
      ((input: RequestInfo | URL) => {
        capturedUrls.push(String(input));
        return Promise.resolve(Response.json({ ok: true }));
      }) as typeof fetch,
    );

    try {
      const cache = new ApiCacheBackend({
        circuitBreakerName: "api-cache-host-url-test",
      });
      cache.cacheAuthority = () => ({
        token: "stored-login-token",
        projectRef: "project-123",
        tokenSource: "host-private",
      });

      assertEquals(await cache.delByPattern("agent:*"), 0);
      assertEquals(capturedUrls, [
        "https://93.184.216.36/api/projects/project-123/cache/entries?pattern=agent%3A*",
      ]);
    } finally {
      restoreMockFetch();
      deleteHostSecret("VERYFRONT_API_TOKEN");
      if (originalApiUrl === undefined) deleteEnv("VERYFRONT_API_URL");
      else setEnv("VERYFRONT_API_URL", originalApiUrl);
    }
  },
);

it("ApiCacheBackend getBatch rejects an oversized batch only when asked to", async () => {
  const { ApiCacheBackend } = await importBackend();
  const globals = globalThis as Record<string, unknown>;
  const originalAdapter = globals.__vf_multi_project_adapter;
  globals.__vf_multi_project_adapter = {
    getCurrentRequestContext: () => ({
      token: "request-token",
      projectSlug: "project-slug",
    }),
  };
  const body = JSON.stringify({
    data: [
      { key: "a", found: true, value: "x".repeat(64) },
      { key: "b", found: true, value: "y".repeat(64) },
    ],
  });
  installMockFetch((() => Promise.resolve(new Response(body))) as typeof fetch);

  try {
    const cache = new ApiCacheBackend({
      apiBaseUrl: "https://93.184.216.34",
      apiToken: "test-explicit-token",
      maxResponseBytes: 32,
      circuitBreakerName: "api-cache-batch-overflow-test",
    });
    assertEquals(
      await cache.getBatch(["a", "b"]),
      new Map([["a", null], ["b", null]]),
      "by default a failed batch reads as misses",
    );
    const error = await assertRejects(() =>
      cache.getBatch(["a", "b"], { rejectOnBatchFailure: true })
    );
    assertEquals((error as { context?: unknown }).context, { responseTooLarge: true });
  } finally {
    if (originalAdapter === undefined) delete globals.__vf_multi_project_adapter;
    else globals.__vf_multi_project_adapter = originalAdapter;
    restoreMockFetch();
  }
});
