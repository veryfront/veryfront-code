import "#veryfront/schemas/_test-setup.ts";
import { API_CLIENT_ERROR, RESOURCE_NOT_FOUND } from "#veryfront/errors";
import { assertEquals, assertExists, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { __subscribeLogRecordEmitter, type LogEntry } from "#veryfront/utils/logger/logger.ts";
import {
  clearCachedReleaseAssetManifests,
  clearProjectReleaseAssetManifests,
  clearReleaseAssetManifestCache,
  getReadyManifestForBrowserModuleAdmission,
  getReadyManifestForRender,
  getReadyManifestForRenderAsync,
  isManifestUnread,
  registerManifestFetcherForRelease,
} from "./manifest-cache.ts";
import { FakeTime } from "#std/testing/time";
import type { ReleaseAssetManifest } from "./manifest-schema.ts";
import { RELEASE_ASSET_MANIFEST_SCHEMA_VERSION } from "./constants.ts";

/** Component the manifest cache logs under, and the only one these tests read. */
const MANIFEST_LOG_COMPONENT = "release-asset-manifest";

/**
 * Collect this component's structured log records for the duration of `run`.
 *
 * Reads the records operators actually consume rather than the rendered console
 * line: the reason exists to reach a log pipeline, so asserting on the record is
 * asserting on the thing that has to work. It also keeps the test off global
 * mutable state — patching `console.error` leaks across a file if a run throws
 * before it is restored, and couples every assertion to the text formatter.
 */
async function captureManifestLogs(run: () => Promise<void>): Promise<LogEntry[]> {
  const records: LogEntry[] = [];
  const unsubscribe = __subscribeLogRecordEmitter((entry) => {
    if (entry.component === MANIFEST_LOG_COMPONENT) records.push(entry);
  });
  try {
    await run();
  } finally {
    unsubscribe();
  }
  return records;
}

/** The single error-level rejection record, or undefined when none was emitted. */
function rejectionRecord(records: LogEntry[]): LogEntry | undefined {
  return records.find((entry) => entry.level === "error");
}

function manifest(releaseId: string, manifestVersion: number): ReleaseAssetManifest {
  return {
    schemaVersion: RELEASE_ASSET_MANIFEST_SCHEMA_VERSION,
    projectId: "project-1",
    releaseId,
    releaseVersion: 1,
    manifestVersion,
    builderVersion: "test",
    sourceContentHash: "a".repeat(64),
    createdAt: "2026-07-26T00:00:00.000Z",
    assetBasePath: "/_vf/assets",
    modules: {},
    css: [],
    routes: {},
    dependencyMode: "source",
    dependencies: {},
  };
}

function readyManifestResponse(releaseId: string, manifestVersion: number) {
  const value = manifest(releaseId, manifestVersion);
  return {
    state: "ready",
    manifest_version: value.manifestVersion,
    manifest: value,
  };
}

describe("release asset manifest fetcher ownership", () => {
  afterEach(() => {
    clearReleaseAssetManifestCache();
  });

  it("does not let an older adapter cleanup remove a newer fetcher", async () => {
    const calls: string[] = [];
    clearReleaseAssetManifestCache();

    const cleanupOlder = registerManifestFetcherForRelease("release-1", async () => {
      calls.push("older");
      return null;
    });
    const cleanupNewer = registerManifestFetcherForRelease("release-1", async () => {
      calls.push("newer");
      return null;
    });

    cleanupOlder();
    cleanupOlder();
    clearCachedReleaseAssetManifests();
    await getReadyManifestForRenderAsync("release-1");
    assertEquals(calls, ["newer"]);

    cleanupNewer();
    clearCachedReleaseAssetManifests();
    await getReadyManifestForRenderAsync("release-1");
    assertEquals(calls, ["newer"]);
  });

  it("reports why a ready manifest was rejected instead of only refusing it", async () => {
    // Even a ready manifest can be incompatible. A 503 alone cannot distinguish
    // version skew from payload corruption.
    const skewed = manifest("release-skew", 1);
    registerManifestFetcherForRelease("release-skew", () =>
      Promise.resolve({
        state: "ready",
        manifest_version: 1,
        manifest: {
          ...skewed,
          schemaVersion: RELEASE_ASSET_MANIFEST_SCHEMA_VERSION + 1,
        },
      }));

    const records = await captureManifestLogs(async () => {
      assertEquals(await getReadyManifestForRenderAsync("release-skew"), null);
    });

    // Error level is load-bearing: it is what separates "an operator must act"
    // from the debug-level "not ready yet" that is the normal path.
    const rejection = rejectionRecord(records);
    assertExists(rejection, "expected an error-level rejection record");
    assertEquals(rejection.context?.releaseId, "release-skew");

    // Assert on the versions the reason has to name, not its prose. Naming both
    // is what tells an operator to deploy a newer builder rather than rebuild.
    const reason = String(rejection.context?.reason ?? "");
    assertStringIncludes(reason, String(RELEASE_ASSET_MANIFEST_SCHEMA_VERSION + 1));
    assertStringIncludes(reason, String(RELEASE_ASSET_MANIFEST_SCHEMA_VERSION));
  });

  it("reports a ready response whose envelope has no usable manifest_version", async () => {
    // `state` is normalized to "invalid" when the envelope is unusable, so
    // classifying on it routed this rejection to debug, silencing one of the
    // exact reasons the diagnostic exists to surface. Classification follows
    // the publisher's claimed state instead.
    registerManifestFetcherForRelease("release-envelope", () =>
      Promise.resolve({
        state: "ready",
        manifest_version: -1,
        manifest: manifest("release-envelope", 1),
      } as unknown as ReturnType<typeof readyManifestResponse>));

    const records = await captureManifestLogs(async () => {
      assertEquals(await getReadyManifestForRenderAsync("release-envelope"), null);
    });

    // Classifying on the derived `state` routes this to debug, which the level
    // gate drops before it ever reaches a subscriber — so an empty record set is
    // exactly the regression, and this assertion is what catches it.
    const rejection = rejectionRecord(records);
    assertExists(rejection, "expected an error-level rejection record");
    assertEquals(rejection.context?.releaseId, "release-envelope");
    assertStringIncludes(String(rejection.context?.reason ?? ""), "manifest_version");
  });

  it("keeps cache identities distinct for delimiter-shaped release IDs", async () => {
    const calls: string[] = [];
    registerManifestFetcherForRelease("release", () => {
      calls.push("release");
      return Promise.resolve(readyManifestResponse("release", 1));
    });
    registerManifestFetcherForRelease("release:1", () => {
      calls.push("release:1");
      return Promise.resolve(readyManifestResponse("release:1", 2));
    });

    assertEquals((await getReadyManifestForRenderAsync("release"))?.releaseId, "release");
    assertEquals((await getReadyManifestForRenderAsync("release:1"))?.releaseId, "release:1");
    assertEquals(calls, ["release", "release:1"]);

    // A non-ready result for the delimiter-shaped sibling writes to its own
    // plain cache slot. Under a delimiter-joined key that slot is the same
    // string as `release` at manifestVersion 1, so the sibling would evict it.
    registerManifestFetcherForRelease("release:1", () => Promise.resolve(null));
    await getReadyManifestForRenderAsync("release:1");
    assertEquals(
      getReadyManifestForRender("release")?.manifestVersion,
      1,
      "a delimiter-shaped sibling release must not evict this release's cached ready manifest",
    );
  });

  it("serves the same manifest to browser-module admission and to rendering", async () => {
    clearReleaseAssetManifestCache();
    registerManifestFetcherForRelease(
      "release-1",
      () => Promise.resolve(readyManifestResponse("release-1", 1)),
    );

    assertEquals(
      (await getReadyManifestForBrowserModuleAdmission("release-1"))?.releaseId,
      "release-1",
    );
    assertEquals((await getReadyManifestForRenderAsync("release-1"))?.releaseId, "release-1");
  });

  it("does not let a superseded in-flight fetch publish stale state", async () => {
    let resolveOlder:
      | ((value: ReturnType<typeof readyManifestResponse>) => void)
      | undefined;
    const olderResult = new Promise<ReturnType<typeof readyManifestResponse>>(
      (resolve) => {
        resolveOlder = resolve;
      },
    );

    registerManifestFetcherForRelease("release-1", () => olderResult);
    const olderRead = getReadyManifestForRenderAsync("release-1");

    registerManifestFetcherForRelease(
      "release-1",
      () => Promise.resolve(readyManifestResponse("release-1", 2)),
    );
    const newerRead = getReadyManifestForRenderAsync("release-1");
    resolveOlder?.(readyManifestResponse("release-1", 1));

    assertEquals((await newerRead)?.manifestVersion, 2);
    await olderRead;
    assertEquals((await getReadyManifestForRenderAsync("release-1"))?.manifestVersion, 2);
  });

  it("hands parallel cold reads to the replacement fetcher", async () => {
    const started = Promise.withResolvers<void>();
    const oldResult = Promise.withResolvers<ReturnType<typeof readyManifestResponse>>();
    let oldSignal: AbortSignal | undefined;
    registerManifestFetcherForRelease("release-1", (_id, { signal }) => {
      oldSignal = signal;
      started.resolve();
      return oldResult.promise;
    });
    const reads = Array.from(
      { length: 60 },
      (_, i) =>
        i % 2 === 0
          ? getReadyManifestForBrowserModuleAdmission("release-1")
          : getReadyManifestForRenderAsync("release-1"),
    );
    await started.promise;

    let replacementCalls = 0;
    registerManifestFetcherForRelease("release-1", () => {
      replacementCalls++;
      return Promise.resolve(readyManifestResponse("release-1", 2));
    });
    reads.push(getReadyManifestForBrowserModuleAdmission("release-1"));
    assertEquals(oldSignal?.aborted, true);
    const results = await Promise.all(reads);
    assertEquals(results.map((value) => value?.manifestVersion), Array(61).fill(2));
    assertEquals(replacementCalls, 1);

    oldResult.resolve(readyManifestResponse("release-1", 1));
    assertEquals((await getReadyManifestForRenderAsync("release-1"))?.manifestVersion, 2);
  });

  it("keeps one deadline across successive owner handoffs", async () => {
    using time = new FakeTime();
    const firstStarted = Promise.withResolvers<void>();
    const secondStarted = Promise.withResolvers<void>();
    const thirdStarted = Promise.withResolvers<void>();
    registerManifestFetcherForRelease("release-1", () => {
      firstStarted.resolve();
      return new Promise(() => undefined);
    });
    const pending = getReadyManifestForBrowserModuleAdmission("release-1");
    await firstStarted.promise;
    await time.tickAsync(4_000);
    registerManifestFetcherForRelease("release-1", () => {
      secondStarted.resolve();
      return new Promise(() => undefined);
    });
    await secondStarted.promise;
    await time.tickAsync(4_000);
    registerManifestFetcherForRelease("release-1", () => {
      thirdStarted.resolve();
      return new Promise(() => undefined);
    });
    await thirdStarted.promise;
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await time.tickAsync(1_999);
    assertEquals(settled, false);
    await time.tickAsync(1);
    await time.tickAsync(0);
    assertEquals(settled, true);
    assertEquals(await pending, null);
    // The shared successor fetch has its own consumers and lifetime.
    clearReleaseAssetManifestCache();
  });

  it("returns null when the replacement registration is removed", async () => {
    const started = Promise.withResolvers<void>();
    const cleanup = registerManifestFetcherForRelease("release-1", () => {
      started.resolve();
      return new Promise(() => undefined);
    });
    const pending = getReadyManifestForBrowserModuleAdmission("release-1");
    await started.promise;
    cleanup();
    assertEquals(await pending, null);
  });

  it("keeps replacement reads closed when the new manifest is unavailable", async () => {
    registerManifestFetcherForRelease("release-1", () => new Promise(() => undefined));
    const pending = getReadyManifestForBrowserModuleAdmission("release-1");
    registerManifestFetcherForRelease("release-1", () => Promise.resolve(null));
    assertEquals(await pending, null);
  });

  it("does not follow a replacement across a cache clear", async () => {
    registerManifestFetcherForRelease("release-1", () => new Promise(() => undefined));
    const pending = getReadyManifestForBrowserModuleAdmission("release-1");
    clearCachedReleaseAssetManifests();
    registerManifestFetcherForRelease(
      "release-1",
      () => Promise.resolve(readyManifestResponse("release-1", 2)),
    );
    assertEquals(await pending, null);
    assertEquals(
      (await getReadyManifestForBrowserModuleAdmission("release-1"))?.manifestVersion,
      2,
    );
  });

  it("does not follow a replacement across a clear of its project", async () => {
    registerManifestFetcherForRelease("release-1", () => new Promise(() => undefined));
    const pending = getReadyManifestForBrowserModuleAdmission("release-1");
    clearProjectReleaseAssetManifests([]);
    registerManifestFetcherForRelease(
      "release-1",
      () => Promise.resolve(readyManifestResponse("release-1", 2)),
    );
    assertEquals(await pending, null);
    assertEquals(
      (await getReadyManifestForBrowserModuleAdmission("release-1"))?.manifestVersion,
      2,
    );
  });

  it("does not follow a replacement registered after its project was cleared and it was removed", async () => {
    const remove = registerManifestFetcherForRelease(
      "release-1",
      () => new Promise(() => undefined),
    );
    const pending = getReadyManifestForBrowserModuleAdmission("release-1");
    clearProjectReleaseAssetManifests([]);
    remove();
    registerManifestFetcherForRelease(
      "release-1",
      () => Promise.resolve(readyManifestResponse("release-1", 2)),
    );
    assertEquals(await pending, null);
    assertEquals(
      (await getReadyManifestForBrowserModuleAdmission("release-1"))?.manifestVersion,
      2,
    );
  });

  it("aborts a pending fetch when its cache generation is cleared", async () => {
    let signal: AbortSignal | undefined;
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });

    registerManifestFetcherForRelease("release-1", (_releaseId, context) => {
      signal = context.signal;
      markStarted?.();
      return new Promise(() => undefined);
    });

    const pendingRead = getReadyManifestForRenderAsync("release-1");
    await started;
    clearCachedReleaseAssetManifests();

    assertEquals(signal?.aborted, true);
    assertEquals(await pendingRead, null);
  });

  it("clears the manifests of one project and keeps those of others", async () => {
    const calls: string[] = [];
    const register = (releaseId: string, projectNames?: string[]) =>
      registerManifestFetcherForRelease(releaseId, () => {
        calls.push(releaseId);
        return Promise.resolve(readyManifestResponse(releaseId, calls.length));
      }, projectNames && (() => projectNames));
    register("by-id-and-slug", ["id-a", "a"]);
    register("by-old-slug", ["id-a", "old-a"]);
    register("by-slug", ["a"]);
    register("other", ["id-b", "b"]);
    register("unknown");
    const readAll = async () => {
      for (const releaseId of ["by-id-and-slug", "by-old-slug", "by-slug", "other", "unknown"]) {
        assertExists(await getReadyManifestForRenderAsync(releaseId));
      }
      return calls.splice(0);
    };
    assertEquals((await readAll()).length, 5);
    clearProjectReleaseAssetManifests(["id-a", "a"]);
    assertEquals(await readAll(), ["by-id-and-slug", "by-old-slug", "by-slug", "unknown"]);
  });

  it("ends only the pending reads of the project whose manifests are cleared", async () => {
    const releases = ["a", "unknown", "b"];
    const signals = new Map<string, AbortSignal>();
    const allStarted = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    for (const releaseId of releases) {
      registerManifestFetcherForRelease(releaseId, async (_releaseId, { signal }) => {
        signals.set(releaseId, signal);
        if (signals.size === releases.length) allStarted.resolve();
        await answer.promise;
        return readyManifestResponse(releaseId, 1);
      }, () => releaseId === "unknown" ? [] : [releaseId]);
    }
    const pending = releases.map((releaseId) => getReadyManifestForRenderAsync(releaseId));
    await allStarted.promise;
    clearProjectReleaseAssetManifests(["a"]);
    // Clears of many other releases don't make the ended reads current again.
    for (let i = 0; i < 10_001; i++) {
      const unregister = registerManifestFetcherForRelease("c", () => Promise.resolve(null));
      clearProjectReleaseAssetManifests(["c"]);
      unregister();
    }
    assertEquals(releases.map((id) => signals.get(id)?.aborted), [true, true, false]);
    answer.resolve();
    const read = await Promise.all(pending);
    assertEquals(read.map((found) => found?.manifestVersion), [undefined, undefined, 1]);
    // The reads that were ended say nothing about their releases.
    for (const releaseId of releases) {
      assertEquals((await getReadyManifestForRenderAsync(releaseId))?.manifestVersion, 1);
    }
  });

  it("reports a timed out refresh and lets the next readers share a new fetch", async () => {
    using time = new FakeTime();
    const releaseId = "release-timeout";
    let reads = 0;
    registerManifestFetcherForRelease(releaseId, () => {
      if (++reads === 1) return Promise.resolve(null);
      if (reads === 2) return new Promise(() => undefined);
      return Promise.resolve(readyManifestResponse(releaseId, 1));
    });
    const read = () =>
      getReadyManifestForBrowserModuleAdmission(releaseId, { refreshCachedNull: true });
    assertEquals(await read(), null);
    assertEquals(await read(), null);
    assertEquals(reads, 1);

    await time.tickAsync(5_000);
    const records = await captureManifestLogs(async () => {
      const refresh = read();
      await time.tickAsync(10_000);
      assertEquals(await refresh, null);
    });
    const warning = records.find((entry) => entry.level === "warn");
    assertEquals(warning?.context?.releaseId, releaseId);
    assertStringIncludes(String(warning?.context?.reason), "10000ms");
    assertEquals(isManifestUnread(releaseId), true);
    const [page, file] = await Promise.all([getReadyManifestForRenderAsync(releaseId), read()]);
    assertEquals(page?.manifestVersion, 1);
    assertEquals(file?.manifestVersion, 1);
    assertEquals(reads, 3);
  });

  it("bounds fetches and warnings during an outage without treating failures as misses", async () => {
    using time = new FakeTime();
    for (const status of [503, 401, 403]) {
      const releaseId = `outage-${status}`;
      const failure = API_CLIENT_ERROR.create({ status });
      let reads = 0;
      let healthy = false;
      registerManifestFetcherForRelease(releaseId, async () => {
        reads++;
        if (!healthy) throw failure;
        return readyManifestResponse(releaseId, 1);
      });
      const read = () =>
        getReadyManifestForBrowserModuleAdmission(releaseId, { refreshCachedNull: true });
      const records = await captureManifestLogs(async () => {
        for (let i = 0; i < 50; i++) assertEquals(await read(), null);
      });
      const attempts = status === 503 ? 2 : 1;
      assertEquals(reads, attempts);
      assertEquals(records.filter((entry) => entry.level === "warn").length, attempts);
      assertEquals(isManifestUnread(releaseId), true);
      healthy = true;
      await time.tickAsync(999);
      assertEquals(await read(), null);
      assertEquals(reads, attempts);
      await time.tickAsync(1);
      assertEquals((await read())?.manifestVersion, 1);
      assertEquals(reads, attempts + 1);
    }
  });

  it("logs the API failure without its response body and keeps a 404 cached", async () => {
    const releaseId = "release-api";
    const unavailable = API_CLIENT_ERROR.create({
      status: 503,
      detail: "Service unavailable",
      context: { details: { responseText: "private response" } },
    });
    const missing = RESOURCE_NOT_FOUND.create({ status: 404 });
    let reads = 0;
    registerManifestFetcherForRelease(releaseId, async () => {
      if (++reads === 1) throw unavailable;
      throw missing;
    });
    const records = await captureManifestLogs(async () => {
      for (let i = 0; i < 3; i++) {
        assertEquals(await getReadyManifestForRenderAsync(releaseId), null);
      }
    });
    const warnings = records.filter((entry) => entry.level === "warn");
    assertEquals(warnings.length, 1);
    assertEquals(warnings[0]?.context?.status, 503);
    assertStringIncludes(String(warnings[0]?.context?.reason), "Service unavailable");
    assertEquals(JSON.stringify(warnings).includes("private response"), false);
    assertEquals(reads, 2);
    assertEquals(isManifestUnread(releaseId), false);
  });

  it("tells a failed read from a release without a usable manifest", async () => {
    const fail = (name: string) => () =>
      Promise.reject(Object.assign(new Error("failed"), { name }));
    const missing = RESOURCE_NOT_FOUND.create({ detail: "missing", status: 404 });
    const cases: Array<[Parameters<typeof registerManifestFetcherForRelease>[1], boolean]> = [
      [() => Promise.resolve(null), false],
      [() => Promise.reject(missing), false],
      [fail("ZodError"), false],
      [() => Promise.resolve(readyManifestResponse("release-2", 1)), false],
      [fail("TypeError"), true],
    ];
    for (const [fetcher, isUnread] of cases) {
      registerManifestFetcherForRelease("release-1", fetcher);
      assertEquals(await getReadyManifestForRenderAsync("release-1"), null);
      assertEquals(isManifestUnread("release-1"), isUnread);
    }
    assertEquals(isManifestUnread("release-without-a-server"), false);
  });

  it("rejects a manifest returned for a different release", async () => {
    registerManifestFetcherForRelease(
      "release-1",
      () => Promise.resolve(readyManifestResponse("release-2", 1)),
    );

    assertEquals(await getReadyManifestForRenderAsync("release-1"), null);
  });

  it("never invokes another release owner's fetcher", async () => {
    const calls: string[] = [];
    registerManifestFetcherForRelease("release-a", (releaseId) => {
      calls.push(releaseId);
      return Promise.resolve(readyManifestResponse("release-a", 1));
    });

    assertEquals(await getReadyManifestForRenderAsync("release-b"), null);
    assertEquals(calls, []);
    assertEquals(
      (await getReadyManifestForRenderAsync("release-a"))?.releaseId,
      "release-a",
    );
    assertEquals(calls, ["release-a"]);
  });
});
