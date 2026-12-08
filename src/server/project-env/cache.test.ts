import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert";
import { describe, it } from "#veryfront/testing/bdd";
import { FakeTime } from "#std/testing/time";
import { observeFetchRequestInit, withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import {
  EnvironmentVariableCache,
  type EnvironmentVariableCacheOptions,
  type ProjectEnvironmentScope,
  unwrapReplayedProjectEnvironmentFailure,
} from "./cache.ts";
import { fetchProjectEnvVars } from "./fetcher.ts";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

function scope(overrides: Partial<ProjectEnvironmentScope> = {}): ProjectEnvironmentScope {
  return {
    projectSlug: "project-a",
    projectId: "project-id-a",
    environmentId: "env-shared",
    token: "token-a",
    ...overrides,
  };
}

describe("project-env/cache", () => {
  it("fetches cold data for the complete canonical scope", async () => {
    let received: ProjectEnvironmentScope | undefined;
    const cache = new EnvironmentVariableCache(async (input) => {
      received = input;
      return { API_KEY: "secret" };
    });

    const input = scope();
    assertEquals(await cache.get(input), { API_KEY: "secret" });
    assertEquals(received, input);
  });

  it("snapshots scope and fetched values before retaining them", async () => {
    let received: ProjectEnvironmentScope | undefined;
    const cache = new EnvironmentVariableCache(async (input) => {
      received = input;
      return { API_KEY: "secret" };
    });
    const input = scope();

    const pending = cache.get(input);
    input.projectSlug = "mutated-project";
    input.token = "mutated-token";
    const result = await pending;

    assertEquals(received?.projectSlug, "project-a");
    assertEquals(received?.token, "token-a");
    assertEquals(Object.isFrozen(received), true);
    assertEquals(Object.isFrozen(result), true);
    assertEquals(Object.getPrototypeOf(result), null);
  });

  it("reuses warm data only for the identical scope and credential", async () => {
    let fetchCount = 0;
    const cache = new EnvironmentVariableCache(async () => {
      fetchCount++;
      return { API_KEY: `v${fetchCount}` };
    });

    assertEquals(await cache.get(scope()), { API_KEY: "v1" });
    assertEquals(await cache.get(scope()), { API_KEY: "v1" });
    assertEquals(fetchCount, 1);
  });

  it("does not share a warm environment ID across projects", async () => {
    let fetchCount = 0;
    const cache = new EnvironmentVariableCache(async (input) => {
      fetchCount++;
      return { OWNER: input.projectSlug };
    });

    const projectA = await cache.get(scope());
    const projectB = await cache.get(scope({
      projectSlug: "project-b",
      projectId: "project-id-b",
    }));

    assertEquals(projectA, { OWNER: "project-a" });
    assertEquals(projectB, { OWNER: "project-b" });
    assertEquals(fetchCount, 2);
  });

  it("does not share a warm project environment across credential principals", async () => {
    let fetchCount = 0;
    const cache = new EnvironmentVariableCache(async (input) => {
      fetchCount++;
      return { PRINCIPAL: input.token };
    });

    assertEquals(await cache.get(scope()), { PRINCIPAL: "token-a" });
    assertEquals(await cache.get(scope({ token: "token-b" })), {
      PRINCIPAL: "token-b",
    });
    assertEquals(fetchCount, 2);
  });

  it("deduplicates identical in-flight work without coalescing other tenants", async () => {
    let fetchCount = 0;
    const cache = new EnvironmentVariableCache(async (input) => {
      fetchCount++;
      await delay(20);
      return { OWNER: `${input.projectSlug}:${input.token}` };
    });

    const [a1, a2, b] = await Promise.all([
      cache.get(scope()),
      cache.get(scope()),
      cache.get(scope({
        projectSlug: "project-b",
        projectId: "project-id-b",
        token: "token-b",
      })),
    ]);

    assertEquals(a1, { OWNER: "project-a:token-a" });
    assertEquals(a2, a1);
    assertEquals(b, { OWNER: "project-b:token-b" });
    assertEquals(fetchCount, 2);
  });

  it("fails closed after TTL instead of serving stale secrets", async () => {
    using time = new FakeTime(Date.now());
    let fetchCount = 0;
    const cache = new EnvironmentVariableCache(async () => {
      fetchCount++;
      if (fetchCount === 1) return { API_KEY: "now-stale" };
      throw new Error("credential revoked");
    }, 20);

    assertEquals(await cache.get(scope()), { API_KEY: "now-stale" });
    time.tick(20);
    await assertRejects(() => cache.get(scope()), Error, "credential revoked");
  });

  it("fails closed on a cold fetch error", async () => {
    const cache = new EnvironmentVariableCache(() => Promise.reject(new Error("network error")));
    await assertRejects(() => cache.get(scope()), Error, "network error");
  });

  it("does not refetch a failed environment within the failure TTL", async () => {
    // Mirrors the production incident: a persistent upstream refusal must not
    // be refetched on every request (223 Sentry events from one misconfig).
    let fetchCount = 0;
    const cache = new EnvironmentVariableCache(() => {
      fetchCount++;
      return Promise.reject(new Error("Refusing masked environment variable response"));
    });

    const first = await assertRejects(
      () => cache.get(scope()),
      Error,
      "Refusing masked environment variable response",
    );
    // Await the first rejection before the second call so inflight
    // deduplication cannot mask missing negative caching.
    const second = await assertRejects(
      () => cache.get(scope()),
      Error,
      "Refusing masked environment variable response",
    );
    assertEquals(fetchCount, 1);
    assertEquals(second, first);
  });

  it("marks an opted-in failure replay without replacing the original failure", async () => {
    const failure = new Error("upstream refused the environment request");
    const cache = new EnvironmentVariableCache(
      () => Promise.reject(failure),
      60_000,
      100,
      { markFailureReplays: true },
    );

    const first = await assertRejects(() => cache.get(scope()));
    const second = await assertRejects(() => cache.get(scope()));

    assertEquals(first, failure);
    assertEquals(unwrapReplayedProjectEnvironmentFailure(first), {
      error: failure,
      replayed: false,
    });
    assertEquals(unwrapReplayedProjectEnvironmentFailure(second), {
      error: failure,
      replayed: true,
    });
  });

  it("marks opted-in in-flight failure joiners as replays", async () => {
    const failure = new Error("shared upstream failure");
    let fetchCount = 0;
    const cache = new EnvironmentVariableCache(
      async () => {
        fetchCount += 1;
        await delay(20);
        throw failure;
      },
      60_000,
      100,
      { markFailureReplays: true },
    );

    const failures = await Promise.all([
      assertRejects(() => cache.get(scope())),
      assertRejects(() => cache.get(scope())),
    ]);
    const unwrapped = failures
      .map(unwrapReplayedProjectEnvironmentFailure)
      .sort((left, right) => Number(left.replayed) - Number(right.replayed));

    assertEquals(fetchCount, 1);
    assertEquals(unwrapped, [
      { error: failure, replayed: false },
      { error: failure, replayed: true },
    ]);
  });

  it("retries the upstream once the failure TTL has elapsed", async () => {
    using time = new FakeTime(Date.now());
    let fetchCount = 0;
    const cache = new EnvironmentVariableCache(
      () => {
        fetchCount++;
        return Promise.reject(new Error(`refused ${fetchCount}`));
      },
      60_000,
      100,
      { failureTtlMs: 20 },
    );

    await assertRejects(() => cache.get(scope()), Error, "refused 1");
    await assertRejects(() => cache.get(scope()), Error, "refused 1");
    time.tick(19);
    await assertRejects(() => cache.get(scope()), Error, "refused 1");
    assertEquals(fetchCount, 1);
    time.tick(1);
    await assertRejects(() => cache.get(scope()), Error, "refused 2");
    assertEquals(fetchCount, 2);
  });

  it("clears a recorded failure once a fetch succeeds", async () => {
    using time = new FakeTime(Date.now());
    let fetchCount = 0;
    const cache = new EnvironmentVariableCache(
      () => {
        fetchCount++;
        if (fetchCount === 1) return Promise.reject(new Error("refused"));
        return Promise.resolve({ VALUE: "recovered" });
      },
      60_000,
      100,
      { failureTtlMs: 20 },
    );

    await assertRejects(() => cache.get(scope()), Error, "refused");
    time.tick(20);
    assertEquals(await cache.get(scope()), { VALUE: "recovered" });
    assertEquals(await cache.get(scope()), { VALUE: "recovered" });
    assertEquals(fetchCount, 2);
  });

  it("does not record an invalidated fetch as a negative-cache failure", async () => {
    const oldFetch = deferred<Record<string, string>>();
    const started = deferred<void>();
    let fetchCount = 0;
    const cache = new EnvironmentVariableCache(async () => {
      fetchCount++;
      if (fetchCount === 1) {
        started.resolve();
        return await oldFetch.promise;
      }
      return { VALUE: "fresh" };
    });

    const oldWaiter = cache.get(scope());
    await started.promise;
    cache.invalidate("env-shared");
    await assertRejects(
      () => oldWaiter,
      Error,
      "Project environment fetch was invalidated",
    );

    // The invalidation error must not be replayed to the newer epoch.
    assertEquals(await cache.get(scope()), { VALUE: "fresh" });
    oldFetch.reject(new Error("stale rejection"));
    await delay(0);
    assertEquals(await cache.get(scope()), { VALUE: "fresh" });
    assertEquals(fetchCount, 2);
  });

  it("does not leak another scope's stale value after a failed fetch", async () => {
    const cache = new EnvironmentVariableCache(async (input) => {
      if (input.projectSlug === "project-a") return { OWNER: "project-a" };
      throw new Error("project-b denied");
    }, 1);

    assertEquals(await cache.get(scope()), { OWNER: "project-a" });
    await delay(5);
    await assertRejects(
      () =>
        cache.get(scope({
          projectSlug: "project-b",
          projectId: "project-id-b",
          token: "token-b",
        })),
      Error,
      "project-b denied",
    );
  });

  it("invalidates every credential-scoped entry for an environment", async () => {
    let fetchCount = 0;
    const cache = new EnvironmentVariableCache(async () => ({ VALUE: `${++fetchCount}` }));

    await cache.get(scope());
    await cache.get(scope({ token: "token-b" }));
    cache.invalidate("env-shared");
    await cache.get(scope());
    await cache.get(scope({ token: "token-b" }));

    assertEquals(fetchCount, 4);
  });

  it("rejects invalidated in-flight work and never commits its old result", async () => {
    const oldFetch = deferred<Record<string, string>>();
    const started = deferred<void>();
    let fetchCount = 0;
    const cache = new EnvironmentVariableCache(async () => {
      fetchCount++;
      if (fetchCount === 1) {
        started.resolve();
        return await oldFetch.promise;
      }
      return { VALUE: "fresh" };
    });

    const oldWaiter = cache.get(scope());
    await started.promise;
    cache.invalidate("env-shared");

    await assertRejects(
      () => oldWaiter,
      Error,
      "Project environment fetch was invalidated",
    );
    assertEquals(await cache.get(scope()), { VALUE: "fresh" });

    oldFetch.resolve({ VALUE: "stale" });
    await delay(0);
    assertEquals(await cache.get(scope()), { VALUE: "fresh" });
    assertEquals(fetchCount, 2);
  });

  it("rejects all in-flight work after global invalidation", async () => {
    const oldFetch = deferred<Record<string, string>>();
    const started = deferred<void>();
    let fetchCount = 0;
    const cache = new EnvironmentVariableCache(async () => {
      fetchCount++;
      if (fetchCount === 1) {
        started.resolve();
        return await oldFetch.promise;
      }
      return { VALUE: "fresh" };
    });

    const oldWaiter = cache.get(scope());
    await started.promise;
    cache.invalidate();

    await assertRejects(
      () => oldWaiter,
      Error,
      "Project environment fetch was invalidated",
    );
    assertEquals(await cache.get(scope()), { VALUE: "fresh" });

    oldFetch.resolve({ VALUE: "stale" });
    await delay(0);
    assertEquals(await cache.get(scope()), { VALUE: "fresh" });
    assertEquals(fetchCount, 2);
  });

  it("invalidating one environment leaves other in-flight work intact", async () => {
    const envAFetch = deferred<Record<string, string>>();
    const envBFetch = deferred<Record<string, string>>();
    let started = 0;
    const bothStarted = deferred<void>();
    const cache = new EnvironmentVariableCache(async (input) => {
      started++;
      if (started === 2) bothStarted.resolve();
      return await (input.environmentId === "env-a" ? envAFetch.promise : envBFetch.promise);
    });

    const envAWaiter = cache.get(scope({ environmentId: "env-a" }));
    const envBWaiter = cache.get(scope({ environmentId: "env-b" }));
    await bothStarted.promise;
    cache.invalidate("env-a");

    await assertRejects(
      () => envAWaiter,
      Error,
      "Project environment fetch was invalidated",
    );
    envBFetch.resolve({ VALUE: "env-b" });
    assertEquals(await envBWaiter, { VALUE: "env-b" });

    envAFetch.resolve({ VALUE: "old-env-a" });
    await delay(0);
    assertEquals(await cache.get(scope({ environmentId: "env-b" })), {
      VALUE: "env-b",
    });
  });

  it("clears timed-out in-flight capacity so a retry can succeed", async () => {
    let fetchCount = 0;
    const cache = new EnvironmentVariableCache(
      async () => {
        fetchCount++;
        if (fetchCount === 1) return await new Promise<Record<string, string>>(() => {});
        return { VALUE: "recovered" };
      },
      60_000,
      100,
      // This test's subject is in-flight capacity cleanup, not retry pacing.
      { fetchTimeoutMs: 10, maxInflight: 1, failureTtlMs: 0, maxAttempts: 1 },
    );

    await assertRejects(
      () => cache.get(scope()),
      Error,
      "Project environment fetch timed out",
    );
    assertEquals(await cache.get(scope()), { VALUE: "recovered" });
    assertEquals(fetchCount, 2);
  });

  it("clears rejected in-flight work so a retry can succeed", async () => {
    let fetchCount = 0;
    const cache = new EnvironmentVariableCache(
      async () => {
        fetchCount++;
        if (fetchCount === 1) throw new Error("temporary failure");
        return { VALUE: "recovered" };
        // failureTtlMs: 0 — this test's subject is in-flight capacity cleanup,
        // not retry pacing.
      },
      60_000,
      100,
      { failureTtlMs: 0 },
    );

    await assertRejects(() => cache.get(scope()), Error, "temporary failure");
    assertEquals(await cache.get(scope()), { VALUE: "recovered" });
    assertEquals(fetchCount, 2);
  });

  it("rejects excess global work without invoking the fetcher and recovers capacity", async () => {
    const firstFetch = deferred<Record<string, string>>();
    const firstFetchStarted = deferred<void>();
    let fetchCount = 0;
    const cache = new EnvironmentVariableCache(
      async (input) => {
        fetchCount++;
        if (input.projectSlug === "project-a") {
          firstFetchStarted.resolve();
          return await firstFetch.promise;
        }
        return { OWNER: input.projectSlug };
      },
      60_000,
      100,
      { maxInflight: 1, maxInflightPerProject: 1 },
    );

    const first = cache.get(scope());
    await firstFetchStarted.promise;
    const overload = await assertRejects(() =>
      cache.get(scope({
        projectSlug: "project-b",
        projectId: "project-id-b",
        token: "token-b",
      }))
    );
    assertEquals((overload as { slug?: string }).slug, "service-overloaded");
    assertEquals(fetchCount, 1);

    firstFetch.resolve({ OWNER: "project-a" });
    assertEquals(await first, { OWNER: "project-a" });
    assertEquals(
      await cache.get(scope({
        projectSlug: "project-b",
        projectId: "project-id-b",
        token: "token-b",
      })),
      { OWNER: "project-b" },
    );
    assertEquals(fetchCount, 2);
  });

  it("bounds distinct in-flight work per project while preserving exact deduplication", async () => {
    const firstFetch = deferred<Record<string, string>>();
    const firstFetchStarted = deferred<void>();
    let fetchCount = 0;
    const cache = new EnvironmentVariableCache(
      async () => {
        fetchCount++;
        firstFetchStarted.resolve();
        return await firstFetch.promise;
      },
      60_000,
      100,
      { maxInflight: 10, maxInflightPerProject: 1 },
    );

    const first = cache.get(scope());
    const deduplicated = cache.get(scope());
    await firstFetchStarted.promise;
    const overload = await assertRejects(() => cache.get(scope({ environmentId: "env-other" })));
    assertEquals((overload as { slug?: string }).slug, "service-overloaded");
    assertEquals(fetchCount, 1);

    firstFetch.resolve({ VALUE: "same" });
    assertEquals(await Promise.all([first, deduplicated]), [
      { VALUE: "same" },
      { VALUE: "same" },
    ]);
  });

  it("cleans the cache-owned deadline after a successful fetch", async () => {
    let fetchSignal: AbortSignal | undefined;
    const cache = new EnvironmentVariableCache(
      async (_input, signal) => {
        fetchSignal = signal;
        return { VALUE: "done" };
      },
      60_000,
      100,
      { fetchTimeoutMs: 10 },
    );

    assertEquals(await cache.get(scope()), { VALUE: "done" });
    await delay(20);
    assertEquals(fetchSignal?.aborted, false);
  });

  it("keeps the scoped cache bounded", async () => {
    let fetchCount = 0;
    const cache = new EnvironmentVariableCache(
      async () => ({ VALUE: `${++fetchCount}` }),
      60_000,
      2,
    );

    await cache.get(scope({ environmentId: "env-1" }));
    await cache.get(scope({ environmentId: "env-2" }));
    await cache.get(scope({ environmentId: "env-3" }));

    await cache.get(scope({ environmentId: "env-2" }));
    await cache.get(scope({ environmentId: "env-3" }));
    assertEquals(
      fetchCount,
      3,
      "inserting env-3 must evict only the oldest entry, not flush the warm tenants",
    );

    await cache.get(scope({ environmentId: "env-1" }));
    assertEquals(fetchCount, 4, "the evicted oldest entry must refetch");
  });

  it("keeps the recorded failures bounded", async () => {
    let fetchCount = 0;
    const cache = new EnvironmentVariableCache(
      () => {
        fetchCount++;
        return Promise.reject(new Error(`upstream refused ${fetchCount}`));
      },
      60_000,
      2,
      { failureTtlMs: 60_000 },
    );

    await assertRejects(() => cache.get(scope({ environmentId: "env-1" })));
    await assertRejects(() => cache.get(scope({ environmentId: "env-2" })));
    await assertRejects(() => cache.get(scope({ environmentId: "env-3" })));
    assertEquals(fetchCount, 3, "each distinct scope fetches once");

    await assertRejects(() => cache.get(scope({ environmentId: "env-3" })));
    assertEquals(fetchCount, 3, "the newest failure replays from the failure map");

    await assertRejects(() => cache.get(scope({ environmentId: "env-1" })));
    assertEquals(
      fetchCount,
      4,
      "the oldest failure is evicted once the map exceeds maxEntries and refetches",
    );
  });
});

const API_BASE_URL = "https://api.veryfront.test";
const INTERNAL_CREDENTIAL_ENVS = ["VERYFRONT_API_INTERNAL_USER", "VERYFRONT_API_INTERNAL_PASS"];
/** Retry pacing that keeps real-time tests fast. */
const FAST_RETRY: EnvironmentVariableCacheOptions = { retryBaseDelayMs: 1, retryMaxDelayMs: 1 };

type MockReply = number | "reject" | "ok";

/**
 * Run `fn` with the management endpoint stubbed. `reply` picks the outcome of
 * each request from the bearer credential; an `ok` reply returns the
 * credential as the PRINCIPAL value so a test can see whose data it got.
 */
async function withEnvironmentApi(
  reply: (token: string) => MockReply,
  fn: (calls: Map<string, number>) => Promise<void>,
): Promise<void> {
  const previous = INTERNAL_CREDENTIAL_ENVS.map((name) => [name, Deno.env.get(name)] as const);
  for (const name of INTERNAL_CREDENTIAL_ENVS) Deno.env.delete(name);
  const calls = new Map<string, number>();
  const mock = ((_input: string | URL | Request, init?: RequestInit) => {
    const authorization = new Headers(observeFetchRequestInit(init).headers).get("authorization");
    const token = authorization?.replace(/^Bearer /, "") ?? "";
    calls.set(token, (calls.get(token) ?? 0) + 1);
    const outcome = reply(token);
    if (outcome === "reject") return Promise.reject(new TypeError("connection refused"));
    if (outcome === "ok") {
      return Promise.resolve(Response.json({ data: [{ key: "PRINCIPAL", value: token }] }));
    }
    return Promise.resolve(new Response("upstream detail", { status: outcome }));
  }) as typeof fetch;
  try {
    await withMockFetch(mock, () => fn(calls));
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) Deno.env.delete(name);
      else Deno.env.set(name, value);
    }
  }
}

function apiCache(
  options: EnvironmentVariableCacheOptions = {},
  ttlMs = 60_000,
): EnvironmentVariableCache {
  return new EnvironmentVariableCache(
    (input, signal) =>
      fetchProjectEnvVars(
        API_BASE_URL,
        input.projectSlug,
        input.environmentId,
        input.token,
        signal,
      ),
    ttlMs,
    100,
    { ...FAST_RETRY, ...options },
  );
}

describe("project-env/cache transient upstream failures", () => {
  it("retries an attempt that timed out and returns the next attempt's value", async () => {
    let fetchCount = 0;
    const cache = new EnvironmentVariableCache(
      async () => {
        fetchCount++;
        if (fetchCount === 1) return await new Promise<Record<string, string>>(() => {});
        return { VALUE: "recovered" };
      },
      60_000,
      100,
      { ...FAST_RETRY, fetchTimeoutMs: 10 },
    );

    assertEquals(await cache.get(scope()), { VALUE: "recovered" });
    assertEquals(fetchCount, 2);
  });

  it("shares one retrying fetch between concurrent callers", async () => {
    let fetchCount = 0;
    const cache = new EnvironmentVariableCache(
      async () => {
        fetchCount++;
        if (fetchCount === 1) return await new Promise<Record<string, string>>(() => {});
        return { VALUE: "recovered" };
      },
      60_000,
      100,
      { ...FAST_RETRY, fetchTimeoutMs: 10 },
    );

    assertEquals(await Promise.all([cache.get(scope()), cache.get(scope())]), [
      { VALUE: "recovered" },
      { VALUE: "recovered" },
    ]);
    assertEquals(fetchCount, 2);
  });

  for (const status of [408, 429, 502, 503, 504] as const) {
    it(`retries a ${status} response from the environment API`, async () => {
      let replies = 0;
      await withEnvironmentApi(() => ++replies === 1 ? status : "ok", async (calls) => {
        assertEquals(await apiCache().get(scope()), { PRINCIPAL: "token-a" });
        assertEquals(calls.get("token-a"), 2);
      });
    });
  }

  it("retries a connection failure", async () => {
    let replies = 0;
    await withEnvironmentApi(() => ++replies === 1 ? "reject" : "ok", async (calls) => {
      assertEquals(await apiCache().get(scope()), { PRINCIPAL: "token-a" });
      assertEquals(calls.get("token-a"), 2);
    });
  });

  it("stops after the attempt limit and surfaces the last transient failure", async () => {
    await withEnvironmentApi(() => 503, async (calls) => {
      const error = await assertRejects(() => apiCache({ maxAttempts: 3 }).get(scope()));
      assertEquals((error as { slug?: string }).slug, "network-error");
      assertEquals(calls.get("token-a"), 3);
    });
  });

  it("serves the last value of the same scope when a refresh fails transiently", async () => {
    let apiDown = false;
    await withEnvironmentApi(() => apiDown ? 503 : "ok", async (calls) => {
      const cache = apiCache({ maxAttempts: 2 }, 1);
      assertEquals(await cache.get(scope()), { PRINCIPAL: "token-a" });
      await delay(5);
      apiDown = true;

      assertEquals(await cache.get(scope()), { PRINCIPAL: "token-a" });
      assertEquals(calls.get("token-a"), 3, "the refresh retried before serving stale");
      // A failure replay within the failure TTL keeps serving the stale value.
      assertEquals(await cache.get(scope()), { PRINCIPAL: "token-a" });
      assertEquals(calls.get("token-a"), 3);

      // Another credential, project or environment never receives that value.
      await assertRejects(() => cache.get(scope({ token: "token-b" })));
      await assertRejects(() =>
        cache.get(scope({ projectSlug: "project-b", projectId: "project-id-b" }))
      );
      await assertRejects(() => cache.get(scope({ environmentId: "env-other" })));
    });
  });

  it("stops serving a stale value once the staleness window has passed", async () => {
    let apiDown = false;
    await withEnvironmentApi(() => apiDown ? 503 : "ok", async () => {
      const cache = apiCache({ maxAttempts: 1, failureTtlMs: 0, staleIfErrorMs: 50 }, 1);
      assertEquals(await cache.get(scope()), { PRINCIPAL: "token-a" });
      await delay(5);
      apiDown = true;
      assertEquals(await cache.get(scope()), { PRINCIPAL: "token-a" });
      await delay(60);
      const error = await assertRejects(() => cache.get(scope()));
      assertEquals((error as { slug?: string }).slug, "network-error");
    });
  });

  for (const [status, slug] of [[401, "authentication-required"], [403, "permission-denied"]]) {
    it(`fails closed on a ${status} without retrying or serving stale`, async () => {
      const replies = new Map<string, MockReply>([["token-a", "ok"], ["token-b", "ok"]]);
      await withEnvironmentApi((token) => replies.get(token) ?? "ok", async (calls) => {
        const cache = apiCache({ failureTtlMs: 0 }, 1);
        const revoked = scope();
        const control = scope({ token: "token-b" });
        await cache.get(revoked);
        await cache.get(control);
        await delay(5);

        replies.set("token-a", status);
        replies.set("token-b", 503);
        const error = await assertRejects(() => cache.get(revoked));
        assertEquals((error as { slug?: string }).slug, slug);
        assertEquals(calls.get("token-a"), 2, "the refusal is not retried");
        // The control scope proves a transient failure would have served stale.
        assertEquals(await cache.get(control), { PRINCIPAL: "token-b" });

        // The refusal drops the retained value: a later transient failure for
        // the same scope must not resurrect it.
        replies.set("token-a", 503);
        const later = await assertRejects(() => cache.get(revoked));
        assertEquals((later as { slug?: string }).slug, "network-error");
      });
    });
  }

  it("does not retry a 404", async () => {
    let controlReplies = 0;
    await withEnvironmentApi(
      (token) => token === "token-a" ? 404 : ++controlReplies === 1 ? 503 : "ok",
      async (calls) => {
        const cache = apiCache();
        const error = await assertRejects(() => cache.get(scope()));
        assertEquals((error as { slug?: string }).slug, "permission-denied");
        assertEquals(calls.get("token-a"), 1);

        // Control: the same cache retries a transient status.
        assertEquals(await cache.get(scope({ token: "token-b" })), { PRINCIPAL: "token-b" });
        assertEquals(calls.get("token-b"), 2);
      },
    );
  });

  it("stops retrying when the environment is invalidated during backoff", async () => {
    let fetchCount = 0;
    const firstFailed = deferred<void>();
    const cache = new EnvironmentVariableCache(
      async () => {
        fetchCount++;
        firstFailed.resolve();
        return await new Promise<Record<string, string>>(() => {});
      },
      60_000,
      100,
      { fetchTimeoutMs: 10, retryBaseDelayMs: 1_000, retryMaxDelayMs: 1_000, random: () => 1 },
    );

    const pending = cache.get(scope());
    pending.catch(() => {});
    await firstFailed.promise;
    await delay(30);
    cache.invalidate("env-shared");
    await assertRejects(() => pending, Error, "Project environment fetch was invalidated");
    assertEquals(fetchCount, 1);
  });

  it("keeps every attempt and backoff inside the total deadline", async () => {
    using time = new FakeTime(Date.now());
    let fetchCount = 0;
    const started = deferred<void>();
    const cache = new EnvironmentVariableCache(
      () => {
        fetchCount++;
        started.resolve();
        return new Promise<Record<string, string>>(() => {});
      },
      60_000,
      100,
      {
        fetchTimeoutMs: 8_000,
        totalFetchTimeoutMs: 20_000,
        maxAttempts: 3,
        retryBaseDelayMs: 1_000,
        retryMaxDelayMs: 1_000,
        random: () => 1,
      },
    );

    const startedAt = Date.now();
    let settledAt: number | undefined;
    const pending = cache.get(scope()).finally(() => {
      settledAt = Date.now();
    });
    pending.catch(() => {});
    await started.promise;
    while (settledAt === undefined && Date.now() - startedAt < 60_000) {
      await time.tickAsync(100);
    }

    await assertRejects(() => pending, Error, "Project environment fetch timed out");
    assertEquals(fetchCount, 3);
    const elapsed = settledAt! - startedAt;
    assertEquals(elapsed <= 20_000, true, `waited ${elapsed} ms`);
    assertEquals(elapsed >= 19_900, true, `the last attempt used the remaining budget`);
  });
});
