import {
  loadMiddlewareFile,
  ProjectMiddlewareHostExecutionDeniedError,
} from "#veryfront/server/dev-server/middleware.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import {
  resolveRequestSignal,
  runWithAmbientAbortSignal,
} from "#veryfront/platform/adapters/veryfront-api-client/ambient-abort.ts";
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { isNotFoundError } from "#veryfront/platform/compat/fs.ts";
import type { ProjectFile, VeryfrontApiClient } from "../../veryfront-api-client/index.ts";
import { FileCache } from "../cache/file-cache.ts";
import type { ContentContextProvider } from "./file-list-access.ts";
import { PathNormalizer } from "./path-normalizer.ts";
import type { ResolvedContentContext } from "./types.ts";
import { StatOperations } from "./stat-operations.ts";
import { buildStatCacheKeyPrefix } from "./cache-keys.ts";
import { getCurrentRequestContext, runWithRequestContext } from "./request-context.ts";
import { scopeFileOperationCacheKeyPrefix } from "#veryfront/cache/keys/builders/file.ts";
import {
  getRequestCacheContext,
  runWithCacheBatching,
} from "#veryfront/cache/request-cache-batcher.ts";

function createMockClient(overrides: Record<string, unknown> = {}): VeryfrontApiClient {
  return {
    getRequestBranch: () => "main",
    listAllFiles: () => Promise.resolve([]),
    listPublishedFiles: () => Promise.resolve([]),
    searchFiles: () => Promise.resolve([]),
    ...overrides,
  } as unknown as VeryfrontApiClient;
}

function makeFile(path: string, opts: Partial<ProjectFile> = {}): ProjectFile {
  return {
    path,
    size: opts.size ?? 100,
    type: opts.type ?? "component",
    updated_at: opts.updated_at ?? "2025-01-01T00:00:00Z",
    ...opts,
  } as ProjectFile;
}

/**
 * Models a distributed cache's request-scoped tier: each request keeps what it
 * read or wrote for its whole lifetime, and a prefix deletion clears only the
 * deleting request's copy before it reaches the shared tier. A held deletion
 * leaves the shared tier holding its old values, as an in-flight backend
 * deletion would.
 */
class RequestHeldFileCache extends FileCache {
  private readonly held = new WeakMap<object, Map<string, unknown>>();
  private deletionGate: Promise<void> | null = null;
  private markDeletionStarted: (() => void) | null = null;
  deletionStarted: Promise<void> = Promise.resolve();

  holdDeletions(): () => void {
    let release: () => void = () => {};
    this.deletionGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.deletionStarted = new Promise<void>((resolve) => {
      this.markDeletionStarted = resolve;
    });
    return () => {
      this.deletionGate = null;
      release();
    };
  }

  private view(): Map<string, unknown> | undefined {
    const requestCache = getRequestCacheContext();
    if (!requestCache) return undefined;
    let view = this.held.get(requestCache);
    if (!view) {
      view = new Map();
      this.held.set(requestCache, view);
    }
    return view;
  }

  override async getAsync<T>(key: string): Promise<T | undefined> {
    const view = this.view();
    if (view?.has(key)) return view.get(key) as T;
    const value = await super.getAsync<T>(key);
    if (value !== undefined) view?.set(key, value);
    return value;
  }

  override set<T>(key: string, value: T): void {
    super.set(key, value);
    this.view()?.set(key, value);
  }

  override async deleteByPrefixAsync(prefix: string): Promise<number> {
    const view = this.view();
    for (const key of [...(view?.keys() ?? [])]) {
      if (key.startsWith(prefix)) view?.delete(key);
    }
    const gate = this.deletionGate;
    if (gate) {
      this.markDeletionStarted?.();
      await gate;
    }
    return await super.deleteByPrefixAsync(prefix);
  }
}

const releaseContext: ResolvedContentContext = {
  sourceType: "release",
  projectSlug: "test",
  releaseId: "release-1",
};

function createReleaseProviderWithLateFile(files: ProjectFile[]): ContentContextProvider {
  return {
    isProductionMode: () => true,
    getReleaseId: () => "release-1",
    getContentContext: () => ({
      sourceType: "release",
      projectSlug: "test",
      releaseId: "release-1",
    }),
    getFileList: () => Promise.resolve(files),
    getFileListVerifiedAt: () => Date.now(),
    hasCachedFileList: () => Promise.resolve(true),
    isPersistentCacheInvalidated: () => false,
  };
}

function createBranchContextWithFiles(files: ProjectFile[]): ContentContextProvider {
  return {
    isProductionMode: () => false,
    getReleaseId: () => null,
    getContentContext: () => ({
      sourceType: "branch" as const,
      projectSlug: "test",
      branch: "main",
    }),
    getFileList: () => Promise.resolve(files),
    hasCachedFileList: () => Promise.resolve(files.length > 0),
    isPersistentCacheInvalidated: () => false,
  };
}

function createStatOps(
  client: VeryfrontApiClient = createMockClient(),
  pathNormalizer: PathNormalizer = new PathNormalizer(),
  contextProvider?: ContentContextProvider,
  cacheTtlMs = 1000,
): StatOperations {
  return new StatOperations(
    client,
    new FileCache({ enabled: true, ttl: cacheTtlMs, maxSize: 100 }),
    pathNormalizer,
    contextProvider,
  );
}

describe("StatOperations", () => {
  describe("published index authority", () => {
    it("retains a fresh scoped snapshot when another credential replaces the shared index", async () => {
      const listing = Promise.withResolvers<ProjectFile[]>();
      const started = Promise.withResolvers<void>();
      let refreshes = 0;
      const files = [makeFile("existing.tsx")];
      const statOps = createStatOps(
        createMockClient({
          listPublishedFiles: () => {
            refreshes++;
            return Promise.reject(new Error("unexpected refresh"));
          },
        }),
        new PathNormalizer(),
        {
          isProductionMode: () => true,
          getReleaseId: () => "release-1",
          getContentContext: () => ({
            sourceType: "release",
            projectSlug: "test",
            releaseId: "release-1",
          }),
          getFileList: () => {
            if (getCurrentRequestContext()?.token === "token-b") {
              started.resolve();
              return listing.promise;
            }
            return Promise.resolve(files);
          },
          getFileListVerifiedAt: () => Date.now(),
          isPersistentCacheInvalidated: () => false,
        },
      );
      const request = (token: string, path: string) =>
        runWithRequestContext(
          { projectSlug: "test", token, releaseId: "release-1" },
          () => statOps.exists(path),
        );
      await request("token-a", "existing.tsx");
      const other = request("token-b", "existing.tsx");
      await started.promise;
      listing.resolve(files);
      await Promise.resolve();
      await Promise.resolve();
      assertEquals(await request("token-a", "missing.tsx"), false);
      assertEquals(await other, true);
      assertEquals(refreshes, 0);
    });
    it("isolates refresh errors by credential and invalidation generation", async () => {
      const originalNow = Date.now;
      let now = originalNow();
      Date.now = () => now;
      const oldRefresh = Promise.withResolvers<ProjectFile[]>();
      const oldError = new Error("obsolete refresh failed");
      const currentError = new Error("current refresh failed");
      let currentCalls = 0;
      let pending: Promise<unknown> | undefined;
      try {
        const statOps = createStatOps(
          createMockClient({
            listPublishedFiles: () => {
              if (getCurrentRequestContext()?.token === "token-a") return oldRefresh.promise;
              currentCalls++;
              return Promise.reject(currentError);
            },
          }),
          new PathNormalizer(),
          {
            isProductionMode: () => true,
            getReleaseId: () => "release-1",
            getContentContext: () => ({
              sourceType: "release",
              projectSlug: "test",
              releaseId: "release-1",
            }),
            getFileList: () => Promise.resolve([makeFile("pages/index.tsx")]),
            getFileListVerifiedAt: () => Date.now(),
            isPersistentCacheInvalidated: () => false,
          },
        );
        const request = (token: string, path: string) =>
          runWithRequestContext(
            { projectSlug: "test", token, releaseId: "release-1" },
            () => statOps.stat(path),
          );
        await request("token-a", "pages/index.tsx");
        now += 5 * 60_000 + 1;
        pending = request("token-a", "missing.tsx").catch((error) => error);
        await new Promise((resolve) => setTimeout(resolve, 0));
        statOps.clearIndex();
        const fresh = request("token-b", "pages/index.tsx");
        oldRefresh.reject(oldError);
        assertEquals(await pending, oldError);
        assertEquals((await fresh).isFile, true, "obsolete errors cannot reject a new generation");
        now += 5 * 60_000 + 1;
        assertEquals(await request("token-b", "missing.tsx").catch((error) => error), currentError);
        assertEquals(await request("token-b", "other.tsx").catch((error) => error), currentError);
        assertEquals(currentCalls, 1, "backoff retains the original scoped error");
        assertEquals((await request("token-c", "pages/index.tsx")).isFile, true);
        assertEquals(
          await runWithRequestContext(
            { projectSlug: "test", token: "token-c", releaseId: "release-1" },
            () => Promise.resolve(statOps.isIndexAuthoritative()),
          ),
          true,
        );
      } finally {
        oldRefresh.resolve([]);
        await pending;
        Date.now = originalNow;
      }
    });
    it("refreshes an expired published index once for concurrent and repeated missing paths", async () => {
      const originalNow = Date.now;
      let now = originalNow();
      Date.now = () => now;
      const refreshed = Promise.withResolvers<void>();
      let misses: Promise<boolean[]> | undefined;
      try {
        let listings = 0;
        let searches = 0;
        const files = [makeFile("pages/index.tsx")];
        const contextProvider: ContentContextProvider = {
          isProductionMode: () => true,
          getReleaseId: () => "release-1",
          getContentContext: () => ({
            sourceType: "release",
            projectSlug: "test",
            releaseId: "release-1",
          }),
          getFileList: () => Promise.resolve(files),
          getSourceSnapshotVersion: () => 1,
          isPersistentCacheInvalidated: () => false,
        };
        const statOps = createStatOps(
          createMockClient({
            async listPublishedFiles(pattern: string | undefined, releaseId: string) {
              listings++;
              assertEquals(pattern, undefined, "refresh must fetch a complete listing");
              assertEquals(releaseId, "release-1");
              await refreshed.promise;
              return [...files, makeFile("components/Late.tsx")];
            },
            searchFiles: () => {
              searches++;
              return Promise.resolve([]);
            },
          }),
          new PathNormalizer(),
          contextProvider,
        );
        await statOps.stat("pages/index.tsx");
        now += 5 * 60_000 + 1;
        misses = Promise.all(
          [
            "pages/api",
            "middleware.mjs",
            "components/app.tsx",
            "components/app.jsx",
            "components/app.ts",
            "components/app.js",
          ].map((path) => statOps.exists(path)),
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
        assertEquals(listings, 1, "expired misses must coalesce one verified listing refresh");
        refreshed.resolve();
        assertEquals(await misses, [false, false, false, false, false, false]);
        assertEquals(await statOps.exists("components/app.tsx"), false);
        assertEquals((await statOps.stat("components/Late.tsx")).isFile, true);
        assertEquals(listings, 1);
        assertEquals(searches, 0);
        assertEquals(statOps.isIndexAuthoritative(), true);
      } finally {
        refreshed.resolve();
        await misses;
        Date.now = originalNow;
      }
    });

    it("does not renew environment authority after a failed verified refresh", async () => {
      const originalNow = Date.now;
      let now = originalNow();
      Date.now = () => now;
      try {
        let denied = true;
        let listings = 0;
        const files = [makeFile("pages/index.tsx")];
        const statOps = createStatOps(
          createMockClient({
            listPublishedFiles: (
              _: undefined,
              releaseId: string | undefined,
              environment: string,
            ) => {
              listings++;
              assertEquals(releaseId, "release-1");
              assertEquals(environment, "production");
              return denied ? Promise.reject(new Error("Refresh denied")) : Promise.resolve([]);
            },
            searchFiles: () => {
              throw new Error("An exact search cannot replace a failed refresh");
            },
          }),
          new PathNormalizer(),
          {
            isProductionMode: () => true,
            getReleaseId: () => "release-1",
            getContentContext: () => ({
              sourceType: "environment",
              projectSlug: "test",
              environmentName: "production",
              releaseId: "release-1",
            }),
            getFileList: () => Promise.resolve(files),
            isPersistentCacheInvalidated: () => false,
          },
        );
        await statOps.stat("pages/index.tsx");
        now += 5 * 60_000 + 1;
        await assertRejects(() => statOps.stat("components/app.tsx"), Error, "Refresh denied");
        assertEquals(statOps.isIndexAuthoritative(), false);
        denied = false;
        await assertRejects(() => statOps.stat("components/app.jsx"), Error, "Refresh denied");
        assertEquals(listings, 1, "refresh errors back off without certifying absence");
        now += 30_001;
        assertEquals(await statOps.exists("components/app.tsx"), false);
        assertEquals(listings, 2, "a failed refresh must not create a negative lease");
        assertEquals(
          statOps.isIndexAuthoritative(),
          true,
          "a verified empty listing is authoritative",
        );
        now += 5 * 60_000 + 1;
        assertEquals(await statOps.exists("components/app.jsx"), false);
        assertEquals(listings, 3, "the renewed authority must still expire");
      } finally {
        Date.now = originalNow;
      }
    });

    it("discards a refresh superseded by index invalidation before admitting negative authority", async () => {
      const originalNow = Date.now;
      let now = originalNow();
      Date.now = () => now;
      const firstListing = Promise.withResolvers<ProjectFile[]>();
      let pending: Promise<boolean> | undefined;
      try {
        let version = 1;
        let listings = 0;
        const files = [makeFile("pages/index.tsx")];
        const statOps = createStatOps(
          createMockClient({
            listPublishedFiles: () => {
              listings++;
              return listings === 1
                ? firstListing.promise
                : Promise.resolve([makeFile("components/app.tsx")]);
            },
          }),
          new PathNormalizer(),
          {
            isProductionMode: () => true,
            getReleaseId: () => "release-1",
            getContentContext: () => ({
              sourceType: "release",
              projectSlug: "test",
              releaseId: "release-1",
            }),
            getFileList: () => Promise.resolve(files),
            getSourceSnapshotVersion: () => version,
            getSourceSnapshotIdentity: () => "release:test:release-1",
            isPersistentCacheInvalidated: () => false,
          },
        );
        await statOps.stat("pages/index.tsx");
        now += 5 * 60_000 + 1;
        pending = statOps.exists("components/app.tsx");
        await new Promise((resolve) => setTimeout(resolve, 0));
        assertEquals(listings, 1);
        version++;
        statOps.clearIndex();
        firstListing.resolve([]);
        assertEquals(await pending, true, "an orphaned empty listing must not hide the new file");
        assertEquals(
          listings,
          3,
          "snapshot and generation retries must also bypass stale cached listings",
        );
        assertEquals((await statOps.stat("components/app.tsx")).isFile, true);
      } finally {
        firstListing.resolve([]);
        await pending;
        Date.now = originalNow;
      }
    });

    it("does not join a published refresh or index across request credentials", async () => {
      const originalNow = Date.now;
      let now = originalNow();
      Date.now = () => now;
      const firstListing = Promise.withResolvers<ProjectFile[]>();
      const pending: Promise<boolean>[] = [];
      try {
        const requestedTokens: Array<string | undefined> = [];
        const statOps = createStatOps(
          createMockClient({
            listPublishedFiles: () => {
              requestedTokens.push(getCurrentRequestContext()?.token);
              return firstListing.promise;
            },
          }),
          new PathNormalizer(),
          {
            isProductionMode: () => true,
            getReleaseId: () => "release-1",
            getContentContext: () => ({
              sourceType: "release",
              projectSlug: "test",
              releaseId: "release-1",
            }),
            getFileList: () =>
              Promise.resolve([makeFile(`${getCurrentRequestContext()?.token}.tsx`)]),
            getFileListVerifiedAt: () => Date.now(),
            isPersistentCacheInvalidated: () => false,
          },
        );
        const request = (token: string, fn: () => Promise<boolean>) =>
          runWithRequestContext({
            projectSlug: "test",
            token,
            productionMode: true,
            releaseId: "release-1",
          }, fn);
        assertEquals(await request("token-a", () => statOps.exists("token-a.tsx")), true);
        now += 5 * 60_000 + 1;
        pending.push(request("token-a", () => statOps.exists("components/app.tsx")));
        await new Promise((resolve) => setTimeout(resolve, 0));
        pending.push(request("token-b", () => statOps.exists("token-a.tsx")));
        firstListing.resolve([makeFile("token-a.tsx")]);
        assertEquals(await Promise.all(pending), [false, false]);
        assertEquals(await request("token-b", () => statOps.exists("token-b.tsx")), true);
        assertEquals(requestedTokens, ["token-a"]);
      } finally {
        firstListing.resolve([]);
        await Promise.all(pending);
        Date.now = originalNow;
      }
    });

    it("answers unknown paths from an authoritative published listing without remote lookups", async () => {
      let searches = 0;
      let listings = 0;
      let cacheReads = 0;
      class CountingFileCache extends FileCache {
        override getAsync<T>(key: string): Promise<T | undefined> {
          cacheReads++;
          return super.getAsync<T>(key);
        }
      }
      const files = [
        makeFile("pages/index.tsx"),
        makeFile("pages/about.mdx"),
        makeFile("notes/readme.txt", { updated_at: "2025-01-01T00:00:00Z" }),
        makeFile("notes/readme.json", { updated_at: "2025-02-01T00:00:00Z" }),
      ];
      const statOps = new StatOperations(
        createMockClient({
          listPublishedFiles: () => {
            listings++;
            return Promise.resolve([...files]);
          },
          searchFiles: () => {
            searches++;
            return Promise.resolve([]);
          },
        }),
        new CountingFileCache({ enabled: true, ttl: 60 * 60_000, maxSize: 100 }),
        new PathNormalizer(),
        createReleaseProviderWithLateFile(files),
      );
      assertEquals(await statOps.resolveFile("pages/index"), "pages/index.tsx");
      searches = 0;
      listings = 0;
      cacheReads = 0;

      // A vulnerability scanner probing one site sends paths no release holds.
      for (const probe of ["adminer.php", "go.mod", "debug/pprof", "api-docs", "openapi.json"]) {
        assertEquals(await statOps.resolveFile(probe), null, probe);
        assertEquals(await statOps.resolveFile(`pages/${probe}`), null, `pages/${probe}`);
      }
      assertEquals(await statOps.resolveFile("about"), "pages/about.mdx");
      // The API search matches `notes/readme.*` and lists the newest first.
      assertEquals(await statOps.resolveFile("notes/readme"), "notes/readme.json");

      assertEquals(searches, 0, "an authoritative listing needs no API search");
      assertEquals(cacheReads, 0, "an authoritative listing needs no persistent cache read");
      assertEquals(listings, 0);
    });

    it("renews lapsed authority with one listing instead of searching each unknown path", async () => {
      const originalNow = Date.now;
      let now = originalNow();
      Date.now = () => now;
      try {
        let searches = 0;
        let listings = 0;
        const files = [makeFile("pages/index.tsx")];
        const statOps = createStatOps(
          createMockClient({
            listPublishedFiles: () => {
              listings++;
              return Promise.resolve([...files]);
            },
            searchFiles: () => {
              searches++;
              return Promise.resolve([]);
            },
          }),
          new PathNormalizer(),
          createReleaseProviderWithLateFile(files),
          60 * 60_000,
        );
        assertEquals(await statOps.resolveFile("pages/index"), "pages/index.tsx");
        now += 5 * 60_000 + 1;

        const probes = ["adminer.php", "go.mod", "debug/pprof", "api-docs"];
        assertEquals(
          await Promise.all(probes.map((probe) => statOps.resolveFile(probe))),
          [null, null, null, null],
        );
        assertEquals(listings, 1, "concurrent misses share one verified listing refresh");
        assertEquals(searches, 0);
        assertEquals(statOps.isIndexAuthoritative(), true);
      } finally {
        Date.now = originalNow;
      }
    });

    it("keeps the API search for branch contexts", async () => {
      let searches = 0;
      const files = [makeFile("pages/index.tsx")];
      const statOps = createStatOps(
        createMockClient({
          listAllFiles: () => Promise.resolve([...files]),
          searchFiles: () => {
            searches++;
            return Promise.resolve([]);
          },
        }),
        new PathNormalizer(),
        createBranchContextWithFiles(files),
      );
      assertEquals(await statOps.resolveFile("pages/index"), "pages/index.tsx");
      assertEquals(await statOps.resolveFile("adminer.php"), null);
      assertEquals(searches > 0, true, "branch listings are not published absence authority");
    });

    it("answers a branch path its own index holds without a persistent cache read", async () => {
      let cacheReads = 0;
      let invalidated = false;
      class CountingFileCache extends FileCache {
        override getAsync<T>(key: string): Promise<T | undefined> {
          cacheReads++;
          return super.getAsync<T>(key);
        }
      }
      const files = [makeFile("app/page.tsx")];
      const statOps = new StatOperations(
        createMockClient({ listAllFiles: () => Promise.resolve([...files]) }),
        new CountingFileCache({ enabled: true, ttl: 60_000, maxSize: 100 }),
        new PathNormalizer(),
        {
          ...createBranchContextWithFiles(files),
          isPersistentCacheInvalidated: () => invalidated,
        },
      );
      // The first request's file checks build the index for this branch.
      await statOps.stat("app/page.tsx");
      cacheReads = 0;

      assertEquals(await statOps.resolveFile("app/page"), "app/page.tsx");
      assertEquals(cacheReads, 0, "the index already holds the answer");

      assertEquals(await statOps.resolveFile("app/missing"), null);
      assertEquals(cacheReads > 0, true, "a branch index is not proof that a path is absent");

      files.splice(0, 1, makeFile("app/page.mdx"));
      invalidated = true;
      assertEquals(
        await statOps.resolveFile("app/page"),
        "app/page.mdx",
        "an index being invalidated must not answer",
      );
    });

    it("drops cached not-found resolutions when a refresh finds new files", async () => {
      const originalNow = Date.now;
      let now = originalNow();
      Date.now = () => now;
      try {
        let listings = 0;
        let searches = 0;
        const files = [makeFile("pages/index.tsx")];
        const statOps = createStatOps(
          createMockClient({
            listPublishedFiles: () => {
              listings++;
              return Promise.resolve([...files, makeFile("components/Late.tsx")]);
            },
            searchFiles: () => {
              searches++;
              return Promise.resolve([]);
            },
          }),
          new PathNormalizer(),
          {
            isProductionMode: () => true,
            getReleaseId: () => "release-1",
            getContentContext: () => ({
              sourceType: "release",
              projectSlug: "test",
              releaseId: "release-1",
            }),
            getFileList: () => Promise.resolve(files),
            getFileListVerifiedAt: () => Date.now(),
            hasCachedFileList: () => Promise.resolve(true),
            isPersistentCacheInvalidated: () => false,
          },
          60 * 60_000,
        );
        assertEquals(await statOps.resolveFile("components/Late"), null);
        assertEquals(await statOps.resolveFile("components/Gone"), null);
        const searchesBeforeRefresh = searches;

        now += 5 * 60_000 + 1;
        assertEquals(await statOps.exists("components/Late.tsx"), true);
        assertEquals(listings, 1);
        assertEquals(
          await statOps.resolveFile("components/Late"),
          "components/Late.tsx",
          "a refreshed listing must not be hidden by a pre-refresh not-found",
        );
        assertEquals(searches, searchesBeforeRefresh, "the refreshed index answers on its own");
      } finally {
        Date.now = originalNow;
      }
    });

    it("does not answer from a resolution a request held before another request's refresh", async () => {
      const originalNow = Date.now;
      let now = originalNow();
      Date.now = () => now;
      try {
        const files = [makeFile("pages/index.tsx")];
        const statOps = new StatOperations(
          createMockClient({
            listPublishedFiles: () => Promise.resolve([...files, makeFile("components/Late.tsx")]),
          }),
          new RequestHeldFileCache({ enabled: true, ttl: 60 * 60_000, maxSize: 100 }),
          new PathNormalizer(),
          createReleaseProviderWithLateFile(files),
        );

        await runWithCacheBatching(async () => {
          assertEquals(await statOps.resolveFile("components/Late"), null);

          now += 5 * 60_000 + 1;
          await runWithCacheBatching(async () => {
            assertEquals(await statOps.exists("components/Late.tsx"), true);
          });

          assertEquals(
            await statOps.resolveFile("components/Late"),
            "components/Late.tsx",
            "a not-found this request held from before the refresh must not hide the file",
          );
        });
      } finally {
        Date.now = originalNow;
      }
    });

    it("does not answer from a resolution read while a refresh drops it", async () => {
      const originalNow = Date.now;
      let now = originalNow();
      Date.now = () => now;
      try {
        const files = [makeFile("pages/index.tsx")];
        const cache = new RequestHeldFileCache({ enabled: true, ttl: 60 * 60_000, maxSize: 100 });
        // The late file is published when the refresh lists it.
        let published = [...files];
        const statOps = new StatOperations(
          createMockClient({
            listPublishedFiles: () => {
              published = [...files, makeFile("components/Late.tsx")];
              return Promise.resolve([...published]);
            },
            // A read that overlaps the refresh may still answer from the older
            // index; the API search it then falls back to sees the new file.
            searchFiles: (pattern: string) => {
              const prefix = pattern.replace(/\*.*$/, "");
              return Promise.resolve(published.filter((file) => file.path.startsWith(prefix)));
            },
          }),
          cache,
          new PathNormalizer(),
          createReleaseProviderWithLateFile(files),
        );
        assertEquals(
          await runWithCacheBatching(() => statOps.resolveFile("components/Late")),
          null,
        );

        now += 5 * 60_000 + 1;
        const releaseDeletions = cache.holdDeletions();
        const refresh = runWithCacheBatching(() => statOps.exists("components/Late.tsx"));
        await cache.deletionStarted;
        const reader = runWithCacheBatching(() => statOps.resolveFile("components/Late"));
        releaseDeletions();

        assertEquals(await refresh, true);
        assertEquals(
          await reader,
          "components/Late.tsx",
          "a not-found read while the refresh was dropping it must not hide the file",
        );
      } finally {
        Date.now = originalNow;
      }
    });

    it("keeps cached resolutions when a refresh confirms the same listing", async () => {
      const originalNow = Date.now;
      let now = originalNow();
      Date.now = () => now;
      try {
        let searches = 0;
        const files = [makeFile("pages/index.tsx")];
        const statOps = createStatOps(
          createMockClient({
            listPublishedFiles: () => Promise.resolve([...files]),
            searchFiles: () => {
              searches++;
              return Promise.resolve([]);
            },
          }),
          new PathNormalizer(),
          {
            isProductionMode: () => true,
            getReleaseId: () => "release-1",
            getContentContext: () => ({
              sourceType: "release",
              projectSlug: "test",
              releaseId: "release-1",
            }),
            getFileList: () => Promise.resolve(files),
            getFileListVerifiedAt: () => Date.now(),
            hasCachedFileList: () => Promise.resolve(true),
            isPersistentCacheInvalidated: () => false,
          },
          60 * 60_000,
        );
        assertEquals(await statOps.resolveFile("components/Gone"), null);
        const searchesBeforeRefresh = searches;
        now += 5 * 60_000 + 1;
        assertEquals(await statOps.exists("components/Gone.tsx"), false);
        assertEquals(await statOps.resolveFile("components/Gone"), null);
        assertEquals(searches, searchesBeforeRefresh);
      } finally {
        Date.now = originalNow;
      }
    });

    it("does not open absence authority from a cached listing it cannot date", async () => {
      let listings = 0;
      const statOps = createStatOps(
        createMockClient({
          listPublishedFiles: () => {
            listings++;
            return Promise.resolve([makeFile("pages/index.tsx"), makeFile("components/Late.tsx")]);
          },
        }),
        new PathNormalizer(),
        {
          isProductionMode: () => true,
          getReleaseId: () => "release-1",
          getContentContext: () => ({
            sourceType: "release",
            projectSlug: "test",
            releaseId: "release-1",
          }),
          getFileList: () => Promise.resolve([makeFile("pages/index.tsx")]),
          isPersistentCacheInvalidated: () => false,
        },
      );
      assertEquals(await statOps.exists("pages/index.tsx"), true);
      assertEquals(statOps.isIndexAuthoritative(), false);
      assertEquals(await statOps.exists("components/Late.tsx"), true);
      assertEquals(listings, 1);
      assertEquals(statOps.isIndexAuthoritative(), true);
    });

    it("does not renew authority from a stale cached listing after a credential switch", async () => {
      const originalNow = Date.now;
      let now = originalNow();
      Date.now = () => now;
      try {
        const listedAt = now;
        const requestedTokens: Array<string | undefined> = [];
        const statOps = createStatOps(
          createMockClient({
            listPublishedFiles: () => {
              requestedTokens.push(getCurrentRequestContext()?.token);
              return Promise.resolve([
                makeFile("pages/index.tsx"),
                makeFile("components/Late.tsx"),
              ]);
            },
          }),
          new PathNormalizer(),
          {
            isProductionMode: () => true,
            getReleaseId: () => "release-1",
            getContentContext: () => ({
              sourceType: "release",
              projectSlug: "test",
              releaseId: "release-1",
            }),
            // Each credential's cached listing predates the late file.
            getFileList: () => Promise.resolve([makeFile("pages/index.tsx")]),
            getFileListVerifiedAt: () => listedAt,
            isPersistentCacheInvalidated: () => false,
          },
        );
        const request = (token: string, path: string) =>
          runWithRequestContext(
            { projectSlug: "test", token, productionMode: true, releaseId: "release-1" },
            () => statOps.exists(path),
          );
        assertEquals(await request("token-a", "pages/index.tsx"), true);
        now += 5 * 60_000 + 1;
        assertEquals(await request("token-a", "components/Late.tsx"), true);
        assertEquals(await request("token-b", "pages/index.tsx"), true);
        assertEquals(
          await request("token-a", "components/Late.tsx"),
          true,
          "a rebuild from the older cached listing must not answer absent",
        );
        assertEquals(await request("token-a", "components/Missing.tsx"), false);
        assertEquals(requestedTokens, ["token-a"], "one listing per credential per expiry");
        assertEquals(await request("token-b", "components/Late.tsx"), true);
        assertEquals(requestedTokens, ["token-a", "token-b"]);
      } finally {
        Date.now = originalNow;
      }
    });

    it("keeps each scope's verified refresh while many credentials take turns", async () => {
      const requestedTokens: Array<string | undefined> = [];
      const statOps = createStatOps(
        createMockClient({
          listPublishedFiles: () => {
            requestedTokens.push(getCurrentRequestContext()?.token);
            return Promise.resolve([makeFile("pages/index.tsx")]);
          },
        }),
        new PathNormalizer(),
        {
          isProductionMode: () => true,
          getReleaseId: () => "release-1",
          getContentContext: () => ({
            sourceType: "release",
            projectSlug: "test",
            releaseId: "release-1",
          }),
          // A listing of unknown age: each scope verifies it once.
          getFileList: () => Promise.resolve([makeFile("pages/index.tsx")]),
          isPersistentCacheInvalidated: () => false,
        },
      );
      const probe = (token: string) =>
        runWithRequestContext(
          { projectSlug: "test", token, productionMode: true, releaseId: "release-1" },
          () => statOps.exists("components/Missing.tsx"),
        );
      const tokens = Array.from({ length: 16 }, (_, index) => `token-${index}`);
      for (const token of tokens) assertEquals(await probe(token), false);
      assertEquals(requestedTokens, tokens, "one verified listing per scope");

      // Using the oldest scope again keeps it ahead of the next eviction.
      assertEquals(await probe("token-0"), false);
      assertEquals(await probe("token-16"), false);
      assertEquals(await probe("token-0"), false);
      for (const token of tokens.slice(2)) assertEquals(await probe(token), false);
      assertEquals(
        requestedTokens,
        [...tokens, "token-16"],
        "scopes taking turns must not evict each other's verified refresh",
      );
    });

    it("renews the scope's retained snapshot along with the index", async () => {
      const originalNow = Date.now;
      let now = originalNow();
      Date.now = () => now;
      try {
        const requestedTokens: Array<string | undefined> = [];
        const statOps = createStatOps(
          createMockClient({
            listPublishedFiles: () => {
              requestedTokens.push(getCurrentRequestContext()?.token);
              return Promise.resolve([makeFile("pages/index.tsx")]);
            },
          }),
          new PathNormalizer(),
          {
            isProductionMode: () => true,
            getReleaseId: () => "release-1",
            getContentContext: () => ({
              sourceType: "release",
              projectSlug: "test",
              releaseId: "release-1",
            }),
            // A listing of unknown age: each scope verifies it once.
            getFileList: () => Promise.resolve([makeFile("pages/index.tsx")]),
            isPersistentCacheInvalidated: () => false,
          },
        );
        const inScope = <T>(token: string, fn: () => Promise<T>) =>
          runWithRequestContext(
            { projectSlug: "test", token, productionMode: true, releaseId: "release-1" },
            fn,
          );
        const probe = (token: string) =>
          inScope(token, () => statOps.exists("components/Missing.tsx"));

        assertEquals(await probe("token-a"), false);
        const authority = await inScope(
          "token-a",
          () => Promise.resolve(statOps.captureIndexAuthority()),
        );
        now += 5 * 60_000 + 1;
        // An unchanged source refresh confirms token-a's listing again.
        statOps.renewIndexAuthority(authority, now);
        assertEquals(await probe("token-b"), false);
        assertEquals(await probe("token-a"), false);
        assertEquals(
          requestedTokens,
          ["token-a", "token-b"],
          "a renewed scope must reuse its snapshot after another credential's turn",
        );
      } finally {
        Date.now = originalNow;
      }
    });

    it("does not renew another credential's index from a listing fetched under this one", async () => {
      const originalNow = Date.now;
      let now = originalNow();
      Date.now = () => now;
      try {
        const requestedTokens: Array<string | undefined> = [];
        const statOps = createStatOps(
          createMockClient({
            listPublishedFiles: () => {
              requestedTokens.push(getCurrentRequestContext()?.token);
              return Promise.resolve([makeFile("pages/index.tsx")]);
            },
          }),
          new PathNormalizer(),
          {
            isProductionMode: () => true,
            getReleaseId: () => "release-1",
            getContentContext: () => ({
              sourceType: "release",
              projectSlug: "test",
              releaseId: "release-1",
            }),
            getFileList: () => Promise.resolve([makeFile("pages/index.tsx")]),
            isPersistentCacheInvalidated: () => false,
          },
        );
        const inScope = <T>(token: string, fn: () => Promise<T>) =>
          runWithRequestContext(
            { projectSlug: "test", token, productionMode: true, releaseId: "release-1" },
            fn,
          );
        const probe = (token: string) =>
          inScope(token, () => statOps.exists("components/Missing.tsx"));

        assertEquals(await probe("token-a"), false);
        // token-a's source refresh starts; token-b replaces the shared index
        // while its listing is in flight.
        const authority = await inScope(
          "token-a",
          () => Promise.resolve(statOps.captureIndexAuthority()),
        );
        assertEquals(await probe("token-b"), false);
        now += 5 * 60_000 + 1;
        statOps.renewIndexAuthority(authority, now);

        assertEquals(
          await inScope("token-b", () => Promise.resolve(statOps.isIndexAuthoritative())),
          false,
          "token-a's listing must not renew token-b's index",
        );
        assertEquals(await probe("token-b"), false);
        assertEquals(
          requestedTokens,
          ["token-a", "token-b", "token-b"],
          "token-b needs its own listing once its window expires",
        );
      } finally {
        Date.now = originalNow;
      }
    });

    it("dates a renewal by when its listing was fetched", async () => {
      const originalNow = Date.now;
      let now = originalNow();
      Date.now = () => now;
      try {
        let listings = 0;
        const statOps = createStatOps(
          createMockClient({
            listPublishedFiles: () => {
              listings++;
              return Promise.resolve([makeFile("pages/index.tsx")]);
            },
          }),
          new PathNormalizer(),
          createReleaseProviderWithLateFile([makeFile("pages/index.tsx")]),
        );
        assertEquals(await statOps.exists("components/Missing.tsx"), false);
        const authority = statOps.captureIndexAuthority();
        const fetchStartedAt = now + 60_000;
        now += 5 * 60_000 + 1;
        statOps.renewIndexAuthority(authority, fetchStartedAt);
        assertEquals(statOps.isIndexAuthoritative(), true);

        now = fetchStartedAt + 5 * 60_000;
        assertEquals(
          statOps.isIndexAuthoritative(),
          false,
          "the renewed window runs from the fetch start, not from when it was applied",
        );
        assertEquals(await statOps.exists("components/Missing.tsx"), false);
        assertEquals(listings, 1, "the expired window costs one verified listing");
      } finally {
        Date.now = originalNow;
      }
    });

    it("does not renew an index cleared while its listing was in flight", async () => {
      const statOps = createStatOps(
        createMockClient(),
        new PathNormalizer(),
        createReleaseProviderWithLateFile([makeFile("pages/index.tsx")]),
      );
      assertEquals(await statOps.exists("pages/index.tsx"), true);
      const authority = statOps.captureIndexAuthority();
      statOps.clearIndex();
      assertEquals(await statOps.exists("pages/index.tsx"), true);
      const originalNow = Date.now;
      const builtAt = Date.now();
      Date.now = () => builtAt + 5 * 60_000 + 1;
      try {
        statOps.renewIndexAuthority(authority, Date.now());
        assertEquals(statOps.isIndexAuthoritative(), false);
      } finally {
        Date.now = originalNow;
      }
    });

    it("does not answer from a resolution a request held before the index was cleared", async () => {
      const files = [makeFile("pages/index.tsx")];
      const cache = new RequestHeldFileCache({ enabled: true, ttl: 60 * 60_000, maxSize: 100 });
      const statOps = new StatOperations(
        createMockClient(),
        cache,
        new PathNormalizer(),
        createReleaseProviderWithLateFile(files),
      );

      await runWithCacheBatching(async () => {
        assertEquals(await statOps.resolveFile("components/Late"), null);

        // A source change publishes the file; another request applies it,
        // clearing the index and the shared stat entries.
        files.push(makeFile("components/Late.tsx"));
        await runWithCacheBatching(async () => {
          statOps.clearIndex();
          await cache.deleteByPrefixAsync(buildStatCacheKeyPrefix(releaseContext));
        });

        assertEquals(
          await statOps.resolveFile("components/Late"),
          "components/Late.tsx",
          "a not-found this request held from the cleared index must not hide the file",
        );
      });
    });

    it("does not trust a resolution read while a source change drops it", async () => {
      const files = [makeFile("pages/index.tsx")];
      const cache = new RequestHeldFileCache({ enabled: true, ttl: 60 * 60_000, maxSize: 100 });
      const statOps = new StatOperations(
        createMockClient(),
        cache,
        new PathNormalizer(),
        createReleaseProviderWithLateFile(files),
      );
      assertEquals(
        await runWithCacheBatching(() => statOps.resolveFile("components/Late")),
        null,
      );

      files.push(makeFile("components/Late.tsx"));
      const releaseDeletions = cache.holdDeletions();
      const change = runWithCacheBatching(async () => {
        statOps.clearIndex();
        await statOps.dropCachedResolutions(() =>
          cache.deleteByPrefixAsync(buildStatCacheKeyPrefix(releaseContext))
        );
      });
      await cache.deletionStarted;
      const reader = runWithCacheBatching(() => statOps.resolveFile("components/Late"));
      const readerResult = await reader;
      releaseDeletions();
      await change;

      assertEquals(
        readerResult,
        "components/Late.tsx",
        "a not-found read while its deletion was in flight must not hide the file",
      );
      assertEquals(
        await runWithCacheBatching(() => statOps.resolveFile("components/Late")),
        "components/Late.tsx",
      );
    });

    it("answers index authority only for the credential the index was built for", async () => {
      const statOps = createStatOps(
        createMockClient(),
        new PathNormalizer(),
        createReleaseProviderWithLateFile([makeFile("pages/index.tsx")]),
      );
      const inScope = <T>(token: string, fn: () => Promise<T>) =>
        runWithRequestContext(
          { projectSlug: "test", token, productionMode: true, releaseId: "release-1" },
          fn,
        );
      assertEquals(await inScope("token-a", () => statOps.exists("pages/index.tsx")), true);
      assertEquals(
        await inScope("token-a", () => Promise.resolve(statOps.isIndexAuthoritative())),
        true,
      );
      assertEquals(
        await inScope("token-b", () => Promise.resolve(statOps.isIndexAuthoritative())),
        false,
      );
    });
  });

  it("keeps branch absence authority for a listing the provider cannot date", async () => {
    // A branch has no verified refresh to renew authority, so a listing read
    // back from the cache keeps answering "absent" from its build time.
    let searches = 0;
    const statOps = createStatOps(
      createMockClient({
        searchFiles: () => {
          searches++;
          return Promise.resolve([]);
        },
      }),
      new PathNormalizer(),
      createBranchContextWithFiles([makeFile("pages/index.tsx")]),
    );
    assertEquals(await statOps.exists("pages/index.tsx"), true);
    assertEquals(statOps.isIndexAuthoritative(), true);
    assertEquals(await statOps.exists("components/Missing.tsx"), false);
    assertEquals(await statOps.exists("components/Other.tsx"), false);
    assertEquals(searches, 0, "an authoritative branch index must not search per probe");
  });
  it("does not certify an invalidated branch snapshot with another credential's index", async () => {
    const searchedTokens: Array<string | undefined> = [];
    const statOps = createStatOps(
      createMockClient({
        searchFiles: () => {
          searchedTokens.push(getCurrentRequestContext()?.token);
          return Promise.resolve([makeFile("components/private.tsx")]);
        },
      }),
      new PathNormalizer(),
      {
        ...createBranchContextWithFiles([makeFile("pages/index.tsx")]),
        isPersistentCacheInvalidated: () => getCurrentRequestContext()?.token === "token-b",
      },
    );
    const request = (token: string, path: string) =>
      runWithRequestContext(
        { projectSlug: "test", token, branch: "main" },
        () => statOps.exists(path),
      );
    assertEquals(await request("token-a", "pages/index.tsx"), true);
    assertEquals(await request("token-b", "components/private.tsx"), true);
    assertEquals(searchedTokens, ["token-b"]);
  });
  it("treats the requested name as literal text", async () => {
    const files = ["pages/docs/intro.tsx", "pages/a*b.tsx", "pages/notes.old.tsx"].map((path) =>
      makeFile(path)
    );
    // The API reads `*` as any characters.
    const searchFiles = (pattern: string) => {
      const source = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*");
      return Promise.resolve(files.filter((file) => new RegExp(`^${source}$`).test(file.path)));
    };
    const statOps = createStatOps(
      createMockClient({ listAllFiles: () => Promise.resolve(files), searchFiles }),
      new PathNormalizer(),
    );

    for (
      const name of [
        "pages/docs/*tro",
        "pages/*tro",
        "*tro",
        "pages/*tro.tsx",
        "pages/notes",
        "notes",
      ]
    ) {
      assertEquals(await statOps.resolveFile(name), null, name);
    }
    assertEquals(await statOps.resolveFile("pages/docs/intro"), "pages/docs/intro.tsx");
    assertEquals(await statOps.resolveFile("pages/a*b"), "pages/a*b.tsx");
    assertEquals(await statOps.resolveFile("pages/notes.old"), "pages/notes.old.tsx");
  });

  it("treats the requested name as literal text in cached resolutions", async () => {
    const files = [makeFile("pages/docs/intro.tsx")];
    const contentContext = {
      sourceType: "branch" as const,
      projectSlug: "test",
      branch: "main",
    };
    const cache = new FileCache({ enabled: true, ttl: 60_000, maxSize: 100 });
    const statOps = new StatOperations(
      createMockClient({ listAllFiles: () => Promise.resolve(files) }),
      cache,
      new PathNormalizer(),
      {
        isProductionMode: () => false,
        getReleaseId: () => null,
        getContentContext: () => contentContext,
        hasCachedFileList: () => Promise.resolve(false),
        isPersistentCacheInvalidated: () => false,
      },
    );
    const scope = scopeFileOperationCacheKeyPrefix(buildStatCacheKeyPrefix(contentContext));
    const prefix = `${scope}:resolve:`;
    await cache.setAsync(`${prefix}pages/docs/*tro`, "pages/docs/intro.tsx");
    await cache.setAsync(`${prefix}a*b`, "pages/a*b.tsx");
    assertEquals(await statOps.resolveFile("pages/docs/*tro"), null);
    assertEquals(await statOps.resolveFile("a*b"), "pages/a*b.tsx");
    await cache.setAsync(`${prefix}pages/docs/int`, "pages/docs/int.old.tsx");
    assertEquals(await statOps.resolveFile("pages/docs/int"), null);
  });

  describe("class", () => {
    it("should export StatOperations class", () => {
      assertExists(StatOperations);
      assertEquals(typeof StatOperations, "function");
    });
  });

  describe("instance", () => {
    it("should be instantiable without context provider", () => {
      assertExists(createStatOps());
    });

    it("should be instantiable with context provider", () => {
      assertExists(
        createStatOps(createMockClient(), new PathNormalizer(), createBranchContextWithFiles([])),
      );
    });

    it("should have all required methods", () => {
      const statOps = createStatOps();
      assertEquals(typeof statOps.stat, "function");
      assertEquals(typeof statOps.exists, "function");
      assertEquals(typeof statOps.resolveFile, "function");
      assertEquals(typeof statOps.clearIndex, "function");
      assertEquals(typeof statOps.getOriginalApiPath, "function");
    });
  });

  describe("getOriginalApiPath", () => {
    it("should return input path when no mapping exists", () => {
      const statOps = createStatOps();
      assertEquals(statOps.getOriginalApiPath("test/path.ts"), "test/path.ts");
    });

    it("should return input path for unmapped paths", () => {
      const statOps = createStatOps();
      assertEquals(statOps.getOriginalApiPath("pages/index.tsx"), "pages/index.tsx");
      assertEquals(statOps.getOriginalApiPath("components/Header.tsx"), "components/Header.tsx");
    });
  });

  describe("clearIndex", () => {
    it("should clear without error", () => {
      const statOps = createStatOps();
      statOps.clearIndex();
    });

    it("should allow clearing multiple times", () => {
      const statOps = createStatOps();
      statOps.clearIndex();
      statOps.clearIndex();
    });
  });

  describe("stat", () => {
    it("should stat a file from the index", async () => {
      const files = [
        makeFile("pages/index.tsx", { size: 250, updated_at: "2025-06-15T10:30:00Z" }),
        makeFile("pages/about.tsx", { size: 180 }),
      ];

      const statOps = createStatOps(
        createMockClient(),
        new PathNormalizer(),
        createBranchContextWithFiles(files),
      );

      const info = await statOps.stat("pages/index.tsx");
      assertEquals(info.isFile, true);
      assertEquals(info.isDirectory, false);
      assertEquals(info.isSymlink, false);
      assertEquals(info.size, 250);
      assertExists(info.mtime);
    });

    it("should stat a directory from the index", async () => {
      const files = [makeFile("pages/index.tsx"), makeFile("pages/about.tsx")];
      const statOps = createStatOps(
        createMockClient(),
        new PathNormalizer(),
        createBranchContextWithFiles(files),
      );

      const info = await statOps.stat("pages");
      assertEquals(info.isDirectory, true);
      assertEquals(info.isFile, false);
      assertEquals(info.size, 0);
    });

    it("should throw a recognized not-found error for a non-existent path", async () => {
      const statOps = createStatOps(
        createMockClient(),
        new PathNormalizer(),
        createBranchContextWithFiles([makeFile("pages/index.tsx")]),
      );

      try {
        await statOps.stat("nonexistent/file.tsx");
        assertEquals(true, false, "Should have thrown");
      } catch (e) {
        assertExists(e);
        assertEquals(isNotFoundError(e), true);
      }
    });

    it("should recover a file missing from a stale index via API search", async () => {
      let searchCalls = 0;
      let searchedBranch: string | undefined;
      const client = createMockClient({
        searchFiles: (pattern: string, context?: { type: "branch"; name: string }) => {
          searchCalls++;
          searchedBranch = context?.name;
          return Promise.resolve(
            pattern === "components/Late.tsx"
              ? [{ id: "late-1", path: "components/Late.tsx" }]
              : [],
          );
        },
      });
      const statOps = createStatOps(
        client,
        new PathNormalizer(),
        createBranchContextWithFiles([makeFile("pages/index.tsx")]),
      );

      await statOps.stat("pages/index.tsx");
      (statOps as unknown as { indexBuiltAt: number }).indexBuiltAt = Date.now() -
        (5 * 60 * 1000 + 1);

      const info = await statOps.stat("components/Late.tsx");
      assertEquals(
        info.isFile,
        true,
        "a file missing from a stale index must be recovered via searchFiles",
      );
      assertEquals(info.isDirectory, false, "the recovered entry is a file, not a directory");
      assertEquals(searchCalls, 1, "the stale index must fall back to exactly one API search");
      assertEquals(searchedBranch, "main");

      await statOps.stat("components/Late.tsx");
      assertEquals(
        searchCalls,
        1,
        "the recovered file must be inserted into the index, not re-searched",
      );
    });

    it("should normalize paths with project dir", async () => {
      const statOps = createStatOps(
        createMockClient(),
        new PathNormalizer("/project/root/"),
        createBranchContextWithFiles([makeFile("pages/index.tsx", { size: 100 })]),
      );

      const info = await statOps.stat("/project/root/pages/index.tsx");
      assertEquals(info.isFile, true);
      assertEquals(info.size, 100);
    });

    it("should handle deeply nested directories", async () => {
      const statOps = createStatOps(
        createMockClient(),
        new PathNormalizer(),
        createBranchContextWithFiles([makeFile("src/components/ui/buttons/PrimaryButton.tsx")]),
      );

      const srcInfo = await statOps.stat("src");
      assertEquals(srcInfo.isDirectory, true);

      const componentsInfo = await statOps.stat("src/components");
      assertEquals(componentsInfo.isDirectory, true);

      const uiInfo = await statOps.stat("src/components/ui");
      assertEquals(uiInfo.isDirectory, true);

      const buttonsInfo = await statOps.stat("src/components/ui/buttons");
      assertEquals(buttonsInfo.isDirectory, true);
    });

    it("should handle trailing slash paths by normalizing to index file", async () => {
      const statOps = createStatOps(
        createMockClient(),
        new PathNormalizer(),
        createBranchContextWithFiles([makeFile("pages/blog/", { type: "page" })]),
      );

      const info = await statOps.stat("pages/blog/index.mdx");
      assertEquals(info.isFile, true);
    });

    it("should map trailing slash path to original for getOriginalApiPath", async () => {
      const statOps = createStatOps(
        createMockClient(),
        new PathNormalizer(),
        createBranchContextWithFiles([makeFile("pages/blog/", { type: "page" })]),
      );

      await statOps.stat("pages/blog/index.mdx");
      assertEquals(statOps.getOriginalApiPath("pages/blog/index.mdx"), "pages/blog/");
    });

    it("keeps a resolved original path scoped to its request snapshot", async () => {
      let files = [makeFile("pages/blog/", { type: "page" })];
      const statOps = createStatOps(
        createMockClient({ listAllFiles: () => Promise.resolve(files) }),
        new PathNormalizer(),
        // The adapter listing follows the source, as a real adapter's does.
        { ...createBranchContextWithFiles(files), getFileList: () => Promise.resolve(files) },
      );

      await runWithRequestContext(
        { projectSlug: "test", token: "request-token", branch: "main" },
        async () => {
          assertEquals(
            await statOps.resolveFile("pages/blog/index.mdx"),
            "pages/blog/index.mdx",
          );

          files = [makeFile("pages/other/", { type: "page" })];
          statOps.clearIndex();
          await statOps.stat("pages/other/index.mdx");

          assertEquals(statOps.getOriginalApiPath("pages/blog/index.mdx"), "pages/blog/");
        },
      );
    });
  });

  describe("exists", () => {
    it("should return true for existing file", async () => {
      const statOps = createStatOps(
        createMockClient(),
        new PathNormalizer(),
        createBranchContextWithFiles([makeFile("pages/index.tsx")]),
      );

      assertEquals(await statOps.exists("pages/index.tsx"), true);
    });

    it("should return true for existing directory", async () => {
      const statOps = createStatOps(
        createMockClient(),
        new PathNormalizer(),
        createBranchContextWithFiles([makeFile("pages/index.tsx")]),
      );

      assertEquals(await statOps.exists("pages"), true);
    });

    it("should return false for non-existent path", async () => {
      const statOps = createStatOps(
        createMockClient(),
        new PathNormalizer(),
        createBranchContextWithFiles([makeFile("pages/index.tsx")]),
      );

      assertEquals(await statOps.exists("nonexistent.tsx"), false);
    });

    it("should propagate non-not-found failures instead of reporting absence", async () => {
      const statOps = createStatOps(createMockClient(), new PathNormalizer(), {
        isProductionMode: () => false,
        getReleaseId: () => null,
        getContentContext: () => ({
          sourceType: "branch" as const,
          projectSlug: "test",
          branch: "main",
        }),
        getFileList: () => Promise.reject(new Error("upstream down")),
        hasCachedFileList: () => Promise.resolve(false),
        isPersistentCacheInvalidated: () => false,
      });

      await assertRejects(
        () => statOps.exists("pages/index.tsx"),
        Error,
        "upstream down",
        "an upstream listing failure must surface, not be reported as absence",
      );
    });

    it("should not route existence misses through the public stat span", async () => {
      const statOps = createStatOps(
        createMockClient(),
        new PathNormalizer(),
        createBranchContextWithFiles([makeFile("pages/index.tsx")]),
      );
      let publicStatCalled = false;
      statOps.stat = async () => {
        publicStatCalled = true;
        throw new Error("stat should not be called by exists");
      };

      assertEquals(await statOps.exists("nonexistent.tsx"), false);
      assertEquals(publicStatCalled, false);
    });
  });

  describe("resolveFile", () => {
    it("should resolve exact path match", async () => {
      const statOps = createStatOps(
        createMockClient(),
        new PathNormalizer(),
        createBranchContextWithFiles([makeFile("pages/index.tsx")]),
      );

      assertEquals(await statOps.resolveFile("pages/index.tsx"), "pages/index.tsx");
    });

    it("should resolve with extension fallback", async () => {
      const statOps = createStatOps(
        createMockClient(),
        new PathNormalizer(),
        createBranchContextWithFiles([makeFile("pages/index.tsx")]),
      );

      assertEquals(await statOps.resolveFile("pages/index"), "pages/index.tsx");
    });

    it("should resolve with extension priority order", async () => {
      const statOps = createStatOps(
        createMockClient(),
        new PathNormalizer(),
        createBranchContextWithFiles([makeFile("pages/index.mdx"), makeFile("pages/index.tsx")]),
      );

      assertEquals(await statOps.resolveFile("pages/index"), "pages/index.mdx");
    });

    it("should resolve index file in directory", async () => {
      const statOps = createStatOps(
        createMockClient(),
        new PathNormalizer(),
        createBranchContextWithFiles([makeFile("components/index.tsx")]),
      );

      assertEquals(await statOps.resolveFile("components"), "components/index.tsx");
    });

    it("should return null for non-existent file with complete index", async () => {
      const statOps = createStatOps(
        createMockClient(),
        new PathNormalizer(),
        createBranchContextWithFiles([makeFile("pages/index.tsx")]),
      );

      assertEquals(await statOps.resolveFile("nonexistent"), null);
    });

    it("should skip API search for framework paths", async () => {
      let searchCalled = false;
      const client = createMockClient({
        listAllFiles: () => Promise.resolve([makeFile("pages/index.tsx")]),
        searchFiles: () => {
          searchCalled = true;
          return Promise.resolve([]);
        },
      });

      const statOps = createStatOps(client, new PathNormalizer(), {
        isProductionMode: () => false,
        getReleaseId: () => null,
        getContentContext: () => ({
          sourceType: "branch" as const,
          projectSlug: "test",
          branch: "main",
        }),
        isPersistentCacheInvalidated: () => false,
      });

      await statOps.resolveFile("_veryfront/react/component");
      assertEquals(searchCalled, false);

      await statOps.resolveFile("_veryfront/platform/polyfills/node-noop");
      assertEquals(searchCalled, false);
    });

    it("should try pages/ prefix for non-pages paths", async () => {
      const statOps = createStatOps(
        createMockClient(),
        new PathNormalizer(),
        createBranchContextWithFiles([makeFile("pages/about.tsx")]),
      );

      assertEquals(await statOps.resolveFile("about"), "pages/about.tsx");
    });

    it("should not add pages/ prefix when path already starts with pages/", async () => {
      const statOps = createStatOps(
        createMockClient(),
        new PathNormalizer(),
        createBranchContextWithFiles([makeFile("pages/index.tsx")]),
      );

      assertEquals(await statOps.resolveFile("pages/index"), "pages/index.tsx");
    });

    it("should not add pages/ prefix when disabled for source resolution", async () => {
      const statOps = createStatOps(
        createMockClient(),
        new PathNormalizer(),
        createBranchContextWithFiles([makeFile("pages/about.tsx")]),
      );

      assertEquals(await statOps.resolveFile("about", { allowPagesPrefix: false }), null);
    });

    it("should resolve with different extension when original not found", async () => {
      const statOps = createStatOps(
        createMockClient(),
        new PathNormalizer(),
        createBranchContextWithFiles([makeFile("utils/helpers.ts")]),
      );

      assertEquals(await statOps.resolveFile("utils/helpers.tsx"), "utils/helpers.ts");
    });

    it("should reuse negative cache and avoid duplicate API search for same missing path", async () => {
      let searchCallCount = 0;
      const client = createMockClient({
        searchFiles: () => {
          searchCallCount++;
          return Promise.resolve([]);
        },
      });

      const statOps = new StatOperations(
        client,
        new FileCache({ enabled: true, ttl: 60_000, maxSize: 100 }),
        new PathNormalizer(),
        createBranchContextWithFiles([]),
      );

      assertEquals(await statOps.resolveFile("missing/component"), null);
      assertEquals(await statOps.resolveFile("missing/component"), null);
      assertEquals(searchCallCount, 4);
    });

    it("should treat an empty provided file list as authoritative", async () => {
      let searchCallCount = 0;
      const client = createMockClient({
        searchFiles: () => {
          searchCallCount++;
          return Promise.resolve([]);
        },
      });
      const contextProvider = createBranchContextWithFiles([]);
      contextProvider.hasCachedFileList = undefined;
      const statOps = createStatOps(client, new PathNormalizer(), contextProvider);

      assertEquals(await statOps.resolveFile("missing/component"), null);
      assertEquals(searchCallCount, 0);
    });

    it("should resolve via API search without building the full index", async () => {
      let listAllFilesCallCount = 0;
      let searchCallCount = 0;

      const client = createMockClient({
        listAllFiles: () => {
          listAllFilesCallCount++;
          return Promise.resolve([]);
        },
        searchFiles: (pattern: string) => {
          searchCallCount++;
          if (pattern === "pages/about.*") {
            return Promise.resolve([{ path: "pages/about.tsx" }]);
          }
          return Promise.resolve([]);
        },
      });

      const statOps = new StatOperations(
        client,
        new FileCache({ enabled: true, ttl: 60_000, maxSize: 100 }),
        new PathNormalizer(),
        {
          isProductionMode: () => false,
          getReleaseId: () => null,
          getContentContext: () => ({
            sourceType: "branch" as const,
            projectSlug: "test",
            branch: "main",
          }),
          isPersistentCacheInvalidated: () => false,
        },
      );

      assertEquals(await statOps.resolveFile("pages/about"), "pages/about.tsx");
      assertEquals(searchCallCount, 1);
      assertEquals(listAllFilesCallCount, 0);
    });

    it("keeps API resolution on the context captured before an async lookup", async () => {
      let currentBranch = "main";
      let releaseLookup: (() => void) | undefined;
      const lookupBlocked = new Promise<void>((resolve) => {
        releaseLookup = resolve;
      });
      let markLookupStarted: (() => void) | undefined;
      const lookupStarted = new Promise<void>((resolve) => {
        markLookupStarted = resolve;
      });
      const searchedBranches: Array<string | undefined> = [];
      const client = createMockClient({
        searchFiles: (
          pattern: string,
          context?: { type: "branch"; name: string },
        ) => {
          searchedBranches.push(context?.name);
          return Promise.resolve(pattern === "pages/about.*" ? [{ path: "pages/about.tsx" }] : []);
        },
      });
      const contextProvider: ContentContextProvider = {
        isProductionMode: () => false,
        getReleaseId: () => null,
        getContentContext: () => ({
          sourceType: "branch",
          projectSlug: "test",
          branch: currentBranch,
        }),
        hasCachedFileList: async () => {
          markLookupStarted?.();
          await lookupBlocked;
          return false;
        },
        isPersistentCacheInvalidated: () => false,
      };
      const statOps = createStatOps(client, new PathNormalizer(), contextProvider);

      const pending = statOps.resolveFile("pages/about");
      await lookupStarted;
      currentBranch = "draft";
      releaseLookup?.();

      assertEquals(await pending, "pages/about.tsx");
      assertEquals(searchedBranches, ["main"]);
    });

    it("does not publish a negative resolution after its generation is cleared", async () => {
      const lookup = Promise.withResolvers<boolean>();
      const contextProvider: ContentContextProvider = {
        isProductionMode: () => false,
        getReleaseId: () => null,
        getContentContext: () => ({
          sourceType: "branch",
          projectSlug: "test",
          branch: "main",
        }),
        hasCachedFileList: () => lookup.promise,
        isPersistentCacheInvalidated: () => false,
      };
      const cache = new FileCache({ enabled: true, ttl: 60_000, maxSize: 100 });
      const statOps = new StatOperations(
        createMockClient(),
        cache,
        new PathNormalizer(),
        contextProvider,
      );
      const pending = statOps.resolveFile("pages/missing");
      await Promise.resolve();
      statOps.clearIndex();
      lookup.resolve(false);

      assertEquals(await pending, null);
      const cacheKey = `${
        buildStatCacheKeyPrefix(contextProvider.getContentContext())
      }:resolve:pages/missing`;
      assertEquals(await cache.getAsync(cacheKey), undefined);
    });

    it("bypasses stale resolutions while their branch cache is being cleared", async () => {
      let invalidated = false;
      let resolvedPath = "pages/about.tsx";
      let searchCalls = 0;
      const contentContext = {
        sourceType: "branch" as const,
        projectSlug: "test",
        branch: "main",
      };
      const cache = new FileCache({ enabled: true, ttl: 60_000, maxSize: 100 });
      const statOps = new StatOperations(
        createMockClient({
          searchFiles: () => {
            searchCalls++;
            return Promise.resolve([{ path: resolvedPath }]);
          },
        }),
        cache,
        new PathNormalizer(),
        {
          isProductionMode: () => false,
          getReleaseId: () => null,
          getContentContext: () => contentContext,
          hasCachedFileList: () => Promise.resolve(false),
          isPersistentCacheInvalidated: () => invalidated,
        },
      );
      const cacheKey = `${
        scopeFileOperationCacheKeyPrefix(buildStatCacheKeyPrefix(contentContext))
      }:resolve:pages/about`;

      assertEquals(await statOps.resolveFile("pages/about"), "pages/about.tsx");
      resolvedPath = "pages/about.mdx";
      invalidated = true;
      assertEquals(await statOps.resolveFile("pages/about"), "pages/about.mdx");
      assertEquals(searchCalls, 2);
      assertEquals(
        await cache.getAsync(cacheKey),
        "pages/about.tsx",
        "a read during invalidation must not overwrite the persistent stat cache",
      );
    });

    it("rebuilds a stale stat index while its branch cache is being cleared", async () => {
      let invalidated = false;
      let files = [makeFile("stale.ts")];
      const contentContext = {
        sourceType: "branch" as const,
        projectSlug: "test",
        branch: "main",
      };
      const statOps = new StatOperations(
        createMockClient({ listAllFiles: () => Promise.resolve(files) }),
        new FileCache({ enabled: true, ttl: 60_000, maxSize: 100 }),
        new PathNormalizer(),
        {
          isProductionMode: () => false,
          getReleaseId: () => null,
          getContentContext: () => contentContext,
          getFileList: () => Promise.resolve(files),
          isPersistentCacheInvalidated: () => invalidated,
        },
      );

      assertEquals((await statOps.stat("stale.ts")).isFile, true);
      files = [makeFile("fresh.ts")];
      invalidated = true;
      assertEquals((await statOps.stat("fresh.ts")).isFile, true);
      await assertRejects(() => statOps.stat("stale.ts"));
    });

    it("scopes stat indexes to the request authority", async () => {
      let listCalls = 0;
      const contentContext = {
        sourceType: "branch" as const,
        projectSlug: "test",
        branch: "main",
      };
      const statOps = new StatOperations(
        createMockClient({
          listAllFiles: () => {
            listCalls++;
            return Promise.resolve([makeFile(`${getCurrentRequestContext()?.token}.ts`)]);
          },
        }),
        new FileCache({ enabled: false, ttl: 60_000, maxSize: 100 }),
        new PathNormalizer(),
        {
          isProductionMode: () => false,
          getReleaseId: () => null,
          getContentContext: () => contentContext,
          isPersistentCacheInvalidated: () => false,
        },
      );

      const tokenA = await runWithRequestContext(
        { projectSlug: "test", token: "token-a", branch: "main" },
        () => statOps.stat("token-a.ts"),
      );
      const tokenB = await runWithRequestContext(
        { projectSlug: "test", token: "token-b", branch: "main" },
        () => statOps.stat("token-b.ts"),
      );

      assertEquals(tokenA.isFile, true);
      assertEquals(tokenB.isFile, true);
      assertEquals(listCalls, 2);
    });

    it("should retry pages-prefixed API patterns after an incomplete index miss", async () => {
      const patterns: string[] = [];

      const client = createMockClient({
        searchFiles: (pattern: string) => {
          patterns.push(pattern);
          if (pattern === "pages/about.*") {
            return Promise.resolve([{ path: "pages/about.tsx" }]);
          }
          return Promise.resolve([]);
        },
      });

      const statOps = createStatOps(
        client,
        new PathNormalizer(),
        createBranchContextWithFiles([makeFile("pages/index.tsx")]),
      );

      assertEquals(await statOps.resolveFile("about"), "pages/about.tsx");
      assertEquals(patterns, ["about.*", "pages/about.*"]);
    });

    it("should retry index-file API patterns after an incomplete index miss", async () => {
      const patterns: string[] = [];

      const client = createMockClient({
        searchFiles: (pattern: string) => {
          patterns.push(pattern);
          if (pattern === "components/index.*") {
            return Promise.resolve([{ path: "components/index.tsx" }]);
          }
          return Promise.resolve([]);
        },
      });

      const statOps = createStatOps(
        client,
        new PathNormalizer(),
        createBranchContextWithFiles([makeFile("pages/index.tsx")]),
      );

      assertEquals(await statOps.resolveFile("components"), "components/index.tsx");
      assertEquals(patterns, ["components.*", "pages/components.*", "components/index.*"]);
    });

    it("should keep wildcard extension fallback after an incomplete index miss", async () => {
      const patterns: string[] = [];

      const client = createMockClient({
        searchFiles: (pattern: string) => {
          patterns.push(pattern);
          if (pattern === "components/Button.*") {
            return Promise.resolve([{ path: "components/Button.ts" }]);
          }
          return Promise.resolve([]);
        },
      });

      const statOps = createStatOps(
        client,
        new PathNormalizer(),
        createBranchContextWithFiles([makeFile("pages/index.tsx")]),
      );

      assertEquals(await statOps.resolveFile("components/Button.tsx"), "components/Button.ts");
      assertEquals(patterns, ["components/Button.*"]);
    });

    it("should skip pages/ API search patterns when pages prefix is disabled", async () => {
      const patterns: string[] = [];

      const client = createMockClient({
        searchFiles: (pattern: string) => {
          patterns.push(pattern);
          return Promise.resolve([]);
        },
      });

      const statOps = new StatOperations(
        client,
        new FileCache({ enabled: true, ttl: 60_000, maxSize: 100 }),
        new PathNormalizer(),
        {
          isProductionMode: () => false,
          getReleaseId: () => null,
          getContentContext: () => ({
            sourceType: "branch" as const,
            projectSlug: "test",
            branch: "main",
          }),
          hasCachedFileList: () => Promise.resolve(false),
          isPersistentCacheInvalidated: () => false,
        },
      );

      assertEquals(await statOps.resolveFile("about", { allowPagesPrefix: false }), null);
      assertEquals(patterns, ["about.*", "about/index.*"]);
    });
  });

  describe("index building", () => {
    it("should build index from file list provider", async () => {
      const files = [
        makeFile("pages/index.tsx", { size: 100 }),
        makeFile("pages/about.tsx", { size: 200 }),
        makeFile("components/Header.tsx", { size: 300 }),
      ];

      const statOps = createStatOps(
        createMockClient(),
        new PathNormalizer(),
        createBranchContextWithFiles(files),
      );

      assertEquals((await statOps.stat("pages/index.tsx")).isFile, true);
      assertEquals((await statOps.stat("pages/about.tsx")).isFile, true);
      assertEquals((await statOps.stat("components/Header.tsx")).isFile, true);
      assertEquals((await statOps.stat("pages")).isDirectory, true);
      assertEquals((await statOps.stat("components")).isDirectory, true);
    });

    it("should rebuild index after clearIndex", async () => {
      const statOps = createStatOps(
        createMockClient(),
        new PathNormalizer(),
        createBranchContextWithFiles([makeFile("pages/index.tsx")]),
      );

      assertEquals(await statOps.exists("pages/index.tsx"), true);

      statOps.clearIndex();

      assertEquals(await statOps.exists("pages/index.tsx"), true);
    });

    it("should handle concurrent index build requests", async () => {
      let buildCount = 0;
      const files = [makeFile("pages/index.tsx")];

      const contextProvider: ContentContextProvider = {
        isProductionMode: () => false,
        getReleaseId: () => null,
        getContentContext: () => ({
          sourceType: "branch" as const,
          projectSlug: "test",
          branch: "main",
        }),
        getFileList: async () => {
          buildCount++;
          await new Promise((r) => setTimeout(r, 10));
          return files;
        },
        isPersistentCacheInvalidated: () => false,
      };

      const statOps = createStatOps(createMockClient(), new PathNormalizer(), contextProvider);

      const [exists1, exists2, exists3] = await Promise.all([
        statOps.exists("pages/index.tsx"),
        statOps.exists("pages/index.tsx"),
        statOps.exists("pages/index.tsx"),
      ]);

      assertEquals(exists1, true);
      assertEquals(exists2, true);
      assertEquals(exists3, true);
      assertEquals(buildCount, 1);
    });

    it("rebuilds a same-scope waiter after an in-flight index is cleared", async () => {
      const firstListing = Promise.withResolvers<ProjectFile[]>();
      let listingCalls = 0;
      const contextProvider: ContentContextProvider = {
        isProductionMode: () => false,
        getReleaseId: () => null,
        getContentContext: () => ({
          sourceType: "branch",
          projectSlug: "test",
          branch: "main",
        }),
        getFileList: () => {
          listingCalls++;
          return listingCalls === 1 ? firstListing.promise : Promise.resolve([makeFile("new.ts")]);
        },
        isPersistentCacheInvalidated: () => false,
      };
      const statOps = createStatOps(createMockClient(), new PathNormalizer(), contextProvider);

      const oldStat = statOps.stat("old.ts");
      await Promise.resolve();
      statOps.clearIndex();
      const newStat = statOps.stat("new.ts");
      firstListing.resolve([makeFile("old.ts")]);

      await oldStat.catch(() => undefined);
      assertEquals((await newStat).isFile, true);
      assertEquals(listingCalls, 2);
    });

    it("should fall back to API when no file list provider exists", async () => {
      let apiCalled = false;
      const client = createMockClient({
        listAllFiles: () => {
          apiCalled = true;
          return Promise.resolve([makeFile("pages/index.tsx")]);
        },
      });

      const statOps = createStatOps(client, new PathNormalizer(), {
        isProductionMode: () => false,
        getReleaseId: () => null,
        getContentContext: () => ({
          sourceType: "branch" as const,
          projectSlug: "test",
          branch: "main",
        }),
        isPersistentCacheInvalidated: () => false,
      });

      assertEquals(await statOps.exists("pages/index.tsx"), true);
      assertEquals(apiCalled, true);
    });

    it("should use published files API for release context", async () => {
      let publishedCalled = false;
      const client = createMockClient({
        listPublishedFiles: () => {
          publishedCalled = true;
          return Promise.resolve([makeFile("pages/index.tsx")]);
        },
      });

      const statOps = createStatOps(client, new PathNormalizer(), {
        isProductionMode: () => true,
        getReleaseId: () => "rel-1",
        getContentContext: () => ({
          sourceType: "release" as const,
          projectSlug: "test",
          releaseId: "rel-1",
        }),
        isPersistentCacheInvalidated: () => false,
        isReleaseBeingInvalidated: () => false,
      });

      assertEquals(await statOps.exists("pages/index.tsx"), true);
      assertEquals(publishedCalled, true);
    });
  });

  describe("circuit breaker for API search", () => {
    it("bounds stat fallback failures after index expiry and recovers after cooldown", async () => {
      const originalNow = Date.now;
      let now = originalNow();
      Date.now = () => now;
      try {
        let searchCalls = 0;
        let failing = true;
        const client = createMockClient({
          searchFiles: (path: string) => {
            searchCalls++;
            if (failing) {
              return Promise.reject(searchCalls === 1 ? new Error("offline") : "offline");
            }
            return Promise.resolve([{ id: path, path }]);
          },
        });
        const statOps = createStatOps(
          client,
          new PathNormalizer(),
          createBranchContextWithFiles([makeFile("pages/index.tsx")]),
        );
        await statOps.stat("pages/index.tsx");
        assertEquals(statOps.isIndexAuthoritative(), true);
        now += 5 * 60_000 + 1;
        assertEquals(statOps.isIndexAuthoritative(), false);

        for (let attempt = 0; attempt < 5; attempt++) {
          await assertRejects(() => statOps.stat(`pages/missing-${attempt}.tsx`));
        }
        assertEquals(searchCalls, 5);
        await assertRejects(() => statOps.stat("pages/recovered.tsx"));
        assertEquals(searchCalls, 5);

        failing = false;
        now += 30_001;
        assertEquals((await statOps.stat("pages/recovered.tsx")).isFile, true);
        assertEquals(searchCalls, 6);
        assertEquals((await statOps.stat("pages/recovered.tsx")).isFile, true);
        assertEquals(searchCalls, 6);
      } finally {
        Date.now = originalNow;
      }
    });

    it("retains an exact API resolution without repeating the search", async () => {
      const searches: string[] = [];
      let listings = 0;
      const statOps = createStatOps(
        createMockClient({
          searchFiles: (path: string) => {
            searches.push(path);
            return Promise.resolve([{ id: path, path }]);
          },
          listAllFiles: () => {
            listings++;
            return Promise.resolve([]);
          },
        }),
        new PathNormalizer(),
        createBranchContextWithFiles([]),
      );

      assertEquals(await statOps.resolveFile("pages/late.tsx"), "pages/late.tsx");
      assertEquals(await statOps.resolveFile("pages/late.tsx"), "pages/late.tsx");
      assertEquals(searches, ["pages/late.tsx"]);
      assertEquals(listings, 0);
    });

    it("should disable API search after repeated failures", async () => {
      let searchCallCount = 0;
      const client = createMockClient({
        listAllFiles: () => Promise.resolve([makeFile("pages/index.tsx")]),
        searchFiles: () => {
          searchCallCount++;
          return Promise.reject(new Error("API error"));
        },
      });

      const statOps = new StatOperations(
        client,
        new FileCache({ enabled: false, ttl: 1000, maxSize: 100 }),
        new PathNormalizer(),
        {
          isProductionMode: () => false,
          getReleaseId: () => null,
          getContentContext: () => ({
            sourceType: "branch" as const,
            projectSlug: "test",
            branch: "main",
          }),
          isPersistentCacheInvalidated: () => false,
        },
      );

      for (let i = 0; i < 5; i++) {
        await statOps.resolveFile(`nonexistent-${i}`);
      }

      const searchCallsBefore = searchCallCount;

      await statOps.resolveFile("nonexistent-6");

      assertEquals(searchCallCount, searchCallsBefore);
    });

    it("should attempt API search again after circuit breaker cooldown", async () => {
      const originalNow = Date.now;
      let now = originalNow();
      Date.now = () => now;

      try {
        let searchCallCount = 0;
        const client = createMockClient({
          searchFiles: () => {
            searchCallCount++;
            return Promise.reject(new Error("API error"));
          },
        });

        const statOps = new StatOperations(
          client,
          new FileCache({ enabled: false, ttl: 1000, maxSize: 100 }),
          new PathNormalizer(),
          createBranchContextWithFiles([]),
        );

        for (let i = 0; i < 5; i++) {
          await statOps.resolveFile(`missing-trip-${i}`);
        }
        assertEquals(searchCallCount, 5);

        await statOps.resolveFile("missing-while-open");
        assertEquals(searchCallCount, 5);

        now += 30_001;

        await statOps.resolveFile("missing-after-cooldown");
        // First request exhausts 4 patterns, second request trips the breaker on its first pattern,
        // and the post-cooldown request gets another full 4-pattern attempt.
        assertEquals(searchCallCount, 9);
      } finally {
        Date.now = originalNow;
      }
    });

    it("should not negatively cache a path it could not search while the breaker was open", async () => {
      const originalNow = Date.now;
      let now = originalNow();
      Date.now = () => now;

      try {
        let failing = true;
        const client = createMockClient({
          searchFiles: (pattern: string) => {
            if (failing) return Promise.reject(new Error("API error"));
            return Promise.resolve(
              pattern === "pages/late.*" ? [{ path: "pages/late.tsx" }] : [],
            );
          },
        });

        const statOps = new StatOperations(
          client,
          new FileCache({ enabled: true, ttl: 60_000, maxSize: 100 }),
          new PathNormalizer(),
          createBranchContextWithFiles([makeFile("pages/index.tsx")]),
        );

        for (let i = 0; i < 5; i++) {
          await statOps.resolveFile(`missing-trip-${i}`);
        }

        assertEquals(
          await statOps.resolveFile("pages/late"),
          null,
          "a path that could not be searched while the breaker was open resolves to null",
        );

        failing = false;
        now += 30_001;

        assertEquals(
          await statOps.resolveFile("pages/late"),
          "pages/late.tsx",
          "a path probed while the breaker was open must not be negatively cached",
        );
      } finally {
        Date.now = originalNow;
      }
    });
  });
});

Deno.test("shared StatOperations build does not inherit a caller abort", async () => {
  const controller = new AbortController();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let seen: AbortSignal | undefined;
  const client = {
    getRequestBranch: () => "main",
    listPublishedFiles: async () => {
      seen = resolveRequestSignal(undefined);
      entered();
      await gate;
      seen?.throwIfAborted();
      return [];
    },
    listAllFiles: async () => {
      seen = resolveRequestSignal(undefined);
      entered();
      await gate;
      seen?.throwIfAborted();
      return [];
    },
  } as any;
  const ops = new StatOperations(
    client,
    new FileCache({ enabled: true, ttl: 1000, maxSize: 100 }),
    new PathNormalizer(),
  );
  const first = runWithAmbientAbortSignal(
    controller.signal,
    () => (ops as any).ensureIndexBuilt(undefined),
  );
  const checkedFirst = first.catch((error: unknown) => error);
  await started;
  const second = (ops as any).ensureIndexBuilt(undefined);
  const checkedSecond = second.catch((error: unknown) => error);
  controller.abort(new DOMException("caller deadline", "TimeoutError"));
  release();
  await checkedFirst;
  const result = await checkedSecond;
  assertEquals(result instanceof Error, false, "joiner must survive the first caller cancellation");
  assertExists(seen);
  assertEquals(seen === controller.signal, false);
});

Deno.test("cancelled API search propagates after a successful empty pattern", async () => {
  const controller = new AbortController();
  const reason = new DOMException("deadline", "TimeoutError");
  let calls = 0;
  const ops = createStatOps(createMockClient({
    searchFiles: () => {
      if (++calls === 1) return Promise.resolve([]);
      controller.abort(reason);
      return Promise.reject(reason);
    },
  }));
  await assertRejects(
    () =>
      runWithAmbientAbortSignal(
        controller.signal,
        () => (ops as any).tryResolveViaApiSearch("about", undefined),
      ),
    DOMException,
    "deadline",
  );
});

Deno.test("StatOperations cancels physical listing when its last waiter aborts", async () => {
  const caller = new AbortController();
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let physical: AbortSignal | undefined;
  const list = () => {
    physical = resolveRequestSignal(undefined);
    entered();
    return new Promise<never>((_resolve, reject) => {
      physical?.addEventListener("abort", () => reject(physical?.reason as Error), { once: true });
    });
  };
  const ops = new StatOperations(
    { getRequestBranch: () => "main", listAllFiles: list, listPublishedFiles: list } as any,
    new FileCache({ enabled: true, ttl: 1000, maxSize: 100 }),
    new PathNormalizer(),
  );
  const pending = runWithAmbientAbortSignal(
    caller.signal,
    () => (ops as any).ensureIndexBuilt(undefined),
  );
  const rejected = pending.catch((error: unknown) => error);
  await started;
  caller.abort(new DOMException("deadline", "TimeoutError"));
  await rejected;
  assertExists(physical);
  assertEquals(physical.aborted, true);
});

it("does not report absence for failed stale branch searches or an open circuit", async () => {
  const originalNow = Date.now;
  let now = originalNow();
  Date.now = () => now;
  try {
    let failing = true;
    let searches = 0;
    const ops = createStatOps(
      createMockClient({
        searchFiles: (path: string) => {
          searches++;
          if (failing) return Promise.reject(new Error("search unavailable"));
          return Promise.resolve([{ id: path, path }]);
        },
      }),
      new PathNormalizer(),
      createBranchContextWithFiles([makeFile("existing.ts")]),
    );
    await ops.stat("existing.ts");
    now += 5 * 60_000 + 1;
    const adapter = createMockAdapter();
    adapter.fs.stat = (path) => ops.stat(path);
    await assertRejects(
      () => loadMiddlewareFile("/", adapter),
      ProjectMiddlewareHostExecutionDeniedError,
    );
    assertEquals(searches, 1);
    for (let i = 0; i < 5; i++) {
      const error = await assertRejects(() => ops.stat("middleware.ts"));
      assertEquals(isNotFoundError(error), false);
    }
    assertEquals(searches, 5);
    const directoryError = await assertRejects(() => ops.stat("pages/api"));
    assertEquals(isNotFoundError(directoryError), false);
    await assertRejects(
      () => loadMiddlewareFile("/", adapter),
      ProjectMiddlewareHostExecutionDeniedError,
    );
    failing = false;
    now += 30_001;
    assertEquals((await ops.stat("middleware.ts")).isFile, true);
  } finally {
    Date.now = originalNow;
  }
});

it("recovers stale branch files with other extensions and directories through search", async () => {
  const originalNow = Date.now;
  let now = originalNow();
  Date.now = () => now;
  try {
    const searches: string[] = [];
    const ops = createStatOps(
      createMockClient({
        searchFiles: (path: string) => {
          searches.push(path);
          if (path === "pages/api/*") {
            return Promise.resolve([{ path: "pages/api/example.ts" }]);
          }
          if (path === "middleware.mjs") return Promise.resolve([{ path }]);
          return Promise.resolve([]);
        },
      }),
      new PathNormalizer(),
      createBranchContextWithFiles([makeFile("existing.ts")]),
    );
    await ops.stat("existing.ts");
    now += 5 * 60_000 + 1;
    assertEquals((await ops.stat("middleware.mjs")).isFile, true);
    assertEquals((await ops.stat("pages/api")).isDirectory, true);
    assertEquals(searches, ["middleware.mjs", "pages/api", "pages/api/*"]);
  } finally {
    Date.now = originalNow;
  }
});
