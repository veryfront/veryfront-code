import {
  resolveRequestSignal,
  runWithAmbientAbortSignal,
} from "#veryfront/platform/adapters/veryfront-api-client/ambient-abort.ts";
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { FileCache } from "../cache/file-cache.ts";
import { buildDirCacheKeyPrefix, buildFileListCacheKey } from "./cache-keys.ts";
import { DirectoryOperations } from "./directory-operations.ts";
import { PathNormalizer } from "./path-normalizer.ts";
import { getCurrentRequestContext, runWithRequestContext } from "./request-context.ts";
import { scopeFileOperationCacheKeyPrefix } from "#veryfront/cache/keys/builders/file.ts";

describe("DirectoryOperations", () => {
  it("should export DirectoryOperations class", () => {
    assertExists(DirectoryOperations);
    assertEquals(typeof DirectoryOperations, "function");
  });

  describe("methods", () => {
    const mockClient = {
      getRequestBranch: () => "main",
      listAllFiles: () => Promise.resolve([]),
      listPublishedFiles: () => Promise.resolve([]),
    } as any;

    const cache = new FileCache({ enabled: true, ttl: 1000, maxSize: 100 });
    const normalizer = new PathNormalizer();

    function createDirOps(): DirectoryOperations {
      return new DirectoryOperations(mockClient, cache, normalizer);
    }

    it("should be instantiable", () => {
      assertExists(createDirOps());
    });

    it("should have readdir method", () => {
      const dirOps = createDirOps();
      assertExists(dirOps.readdir);
      assertEquals(typeof dirOps.readdir, "function");
    });

    it("should have clearTree method", () => {
      const dirOps = createDirOps();
      assertExists(dirOps.clearTree);
      assertEquals(typeof dirOps.clearTree, "function");
    });

    it("should be callable to clear tree", () => {
      createDirOps().clearTree();
    });
  });

  describe("readdir with mock data", () => {
    function createDirOpsHarness(
      files: Array<{ path: string; type?: string }>,
    ): {
      dirOps: DirectoryOperations;
      files: Array<{ path: string; type?: string }>;
      cache: FileCache;
    } {
      const mockClient = {
        getRequestBranch: () => "main",
        listAllFiles: () => Promise.resolve(files),
        listPublishedFiles: () => Promise.resolve(files),
      } as any;

      const cache = new FileCache({ enabled: true, ttl: 60000, maxSize: 100 });
      const normalizer = new PathNormalizer();
      return { dirOps: new DirectoryOperations(mockClient, cache, normalizer), files, cache };
    }

    function createDirOpsWithFiles(
      files: Array<{ path: string; type?: string }>,
    ): DirectoryOperations {
      return createDirOpsHarness(files).dirOps;
    }

    it("should return empty array for empty project", async () => {
      const dirOps = createDirOpsWithFiles([]);
      const entries = await dirOps.readdir("");
      assertEquals(entries.length, 0);
    });

    it("should list root-level files", async () => {
      const dirOps = createDirOpsWithFiles([
        { path: "index.tsx" },
        { path: "about.tsx" },
      ]);

      const entries = await dirOps.readdir("");
      assertEquals(entries.length, 2);
      const names = entries.map((e) => e.name).sort();
      assertEquals(names, ["about.tsx", "index.tsx"]);
      assertEquals(entries.every((e) => e.isFile), true);
      assertEquals(entries.every((e) => !e.isDirectory), true);
    });

    it("should list directories at root level", async () => {
      const dirOps = createDirOpsWithFiles([
        { path: "pages/index.tsx" },
        { path: "pages/about.tsx" },
        { path: "components/button.tsx" },
      ]);

      const entries = await dirOps.readdir("");
      const dirEntries = entries.filter((e) => e.isDirectory);
      const dirNames = dirEntries.map((e) => e.name).sort();
      assertEquals(dirNames, ["components", "pages"]);
    });

    it("should list files within a subdirectory", async () => {
      const dirOps = createDirOpsWithFiles([
        { path: "pages/index.tsx" },
        { path: "pages/about.tsx" },
        { path: "pages/nested/deep.tsx" },
      ]);

      const entries = await dirOps.readdir("pages");
      const names = entries.map((e) => e.name).sort();
      assertEquals(names, ["about.tsx", "index.tsx", "nested"]);
    });

    it("should return empty for non-existent directory", async () => {
      const dirOps = createDirOpsWithFiles([{ path: "pages/index.tsx" }]);
      const entries = await dirOps.readdir("nonexistent");
      assertEquals(entries.length, 0);
    });

    it("should handle trailing slash paths", async () => {
      const dirOps = createDirOpsWithFiles([
        { path: "pages/", type: "page" },
      ]);

      const entries = await dirOps.readdir("pages");
      assertEquals(entries.length, 1);
      assertEquals(entries[0].name, "index.mdx");
    });

    it("should cache readdir results", async () => {
      const { dirOps, files, cache } = createDirOpsHarness([
        { path: "index.tsx" },
      ]);

      assertEquals(
        (await dirOps.readdir("")).map((entry) => entry.name),
        ["index.tsx"],
        "the first listing is built from the file list",
      );

      // Drop everything the second listing could rebuild from, so only the
      // readdir cache can still produce the original answer.
      files.push({ path: "added.tsx" });
      dirOps.clearTree();
      cache.delete(buildFileListCacheKey(undefined));

      assertEquals(
        (await dirOps.readdir("")).map((entry) => entry.name),
        ["index.tsx"],
        "readdir must answer from its cache, not rebuild the tree",
      );

      cache.clear();
      dirOps.clearTree();
      assertEquals(
        (await dirOps.readdir("")).map((entry) => entry.name).sort(),
        ["added.tsx", "index.tsx"],
        "clearing the cache must let the new listing through",
      );
    });

    it("bypasses stale directory state while its branch cache is being cleared", async () => {
      let files = [{ path: "stale.ts" }];
      let invalidated = false;
      const contentContext = {
        sourceType: "branch" as const,
        projectSlug: "test-project",
        branch: "main",
      };
      const cache = new FileCache({ enabled: true, ttl: 60_000, maxSize: 100 });
      const dirOps = new DirectoryOperations(
        {
          getRequestBranch: () => "main",
          listAllFiles: () => Promise.resolve(files),
          listPublishedFiles: () => Promise.resolve(files),
        } as any,
        cache,
        new PathNormalizer(),
        {
          isProductionMode: () => false,
          getReleaseId: () => null,
          getContentContext: () => contentContext,
          getFileList: () => Promise.resolve(files),
          isPersistentCacheInvalidated: () => invalidated,
        },
      );

      assertEquals((await dirOps.readdir("")).map((entry) => entry.name), ["stale.ts"]);
      files = [{ path: "fresh.ts" }];
      invalidated = true;

      assertEquals(
        (await dirOps.readdir("")).map((entry) => entry.name),
        ["fresh.ts"],
      );
      assertEquals(
        cache.get<Array<{ name: string }>>(
          `${scopeFileOperationCacheKeyPrefix(buildDirCacheKeyPrefix(contentContext))}:`,
        )?.map(
          (entry) => entry.name,
        ),
        ["stale.ts"],
        "a read during invalidation must not repopulate the persistent directory cache",
      );
    });

    it("scopes directory trees to the request authority", async () => {
      let listCalls = 0;
      const contentContext = {
        sourceType: "branch" as const,
        projectSlug: "test-project",
        branch: "main",
      };
      const dirOps = new DirectoryOperations(
        {
          getRequestBranch: () => "main",
          listAllFiles: () => {
            listCalls++;
            return Promise.resolve([{ path: `${getCurrentRequestContext()?.token}.ts` }]);
          },
          listPublishedFiles: () => Promise.resolve([]),
        } as any,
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
        { projectSlug: "test-project", token: "token-a", branch: "main" },
        () => dirOps.readdir(""),
      );
      const tokenB = await runWithRequestContext(
        { projectSlug: "test-project", token: "token-b", branch: "main" },
        () => dirOps.readdir(""),
      );

      assertEquals(tokenA.map((entry) => entry.name), ["token-a.ts"]);
      assertEquals(tokenB.map((entry) => entry.name), ["token-b.ts"]);
      assertEquals(listCalls, 2);
    });

    it("does not publish a directory cache entry after its generation is cleared", async () => {
      const listing = Promise.withResolvers<Array<{ path: string }>>();
      const cache = new FileCache({ enabled: true, ttl: 60_000, maxSize: 100 });
      const contextProvider = {
        isProductionMode: () => false,
        getReleaseId: () => null,
        getContentContext: () => null,
        getFileList: () => listing.promise,
      };
      const dirOps = new DirectoryOperations(
        {
          getRequestBranch: () => "main",
          listAllFiles: () => Promise.resolve([]),
          listPublishedFiles: () => Promise.resolve([]),
        } as any,
        cache,
        new PathNormalizer(),
        contextProvider,
      );

      const pending = dirOps.readdir("");
      await Promise.resolve();
      dirOps.clearTree();
      listing.resolve([{ path: "stale.ts" }]);

      assertEquals((await pending).map((entry) => entry.name), ["stale.ts"]);
      assertEquals(
        cache.get(`${scopeFileOperationCacheKeyPrefix(buildDirCacheKeyPrefix(null))}:`),
        undefined,
      );
    });

    it("rebuilds a same-scope waiter after an in-flight tree is cleared", async () => {
      const firstListing = Promise.withResolvers<Array<{ path: string }>>();
      let listingCalls = 0;
      const dirOps = new DirectoryOperations(
        {
          getRequestBranch: () => "main",
          listAllFiles: () => Promise.resolve([]),
          listPublishedFiles: () => Promise.resolve([]),
        } as any,
        new FileCache({ enabled: false, ttl: 60_000, maxSize: 100 }),
        new PathNormalizer(),
        {
          isProductionMode: () => false,
          getReleaseId: () => null,
          getContentContext: () => null,
          getFileList: () => {
            listingCalls++;
            return listingCalls === 1
              ? firstListing.promise
              : Promise.resolve([{ path: "new.ts" }]);
          },
        },
      );

      const oldRead = dirOps.readdir("");
      await Promise.resolve();
      dirOps.clearTree();
      const newRead = dirOps.readdir("");
      firstListing.resolve([{ path: "old.ts" }]);

      assertEquals((await oldRead).map((entry) => entry.name), ["old.ts"]);
      assertEquals((await newRead).map((entry) => entry.name), ["new.ts"]);
      assertEquals(listingCalls, 2);
    });

    it("should clear tree on clearTree call", async () => {
      const dirOps = createDirOpsWithFiles([
        { path: "index.tsx" },
      ]);

      await dirOps.readdir(""); // build tree
      dirOps.clearTree(); // clear it
      // Should rebuild on next call
      const entries = await dirOps.readdir("");
      assertEquals(entries.length, 1);
    });

    it("should normalize leading slashes", async () => {
      const dirOps = createDirOpsWithFiles([
        { path: "/pages/index.tsx" },
      ]);

      const entries = await dirOps.readdir("pages");
      assertEquals(entries.length, 1);
      assertEquals(entries[0].name, "index.tsx");
    });

    it("should handle deeply nested files", async () => {
      const dirOps = createDirOpsWithFiles([
        { path: "a/b/c/d/file.tsx" },
      ]);

      const rootEntries = await dirOps.readdir("");
      assertEquals(rootEntries.length, 1);
      assertEquals(rootEntries[0].name, "a");
      assertEquals(rootEntries[0].isDirectory, true);

      const aEntries = await dirOps.readdir("a");
      assertEquals(aEntries.length, 1);
      assertEquals(aEntries[0].name, "b");

      const deepEntries = await dirOps.readdir("a/b/c/d");
      assertEquals(deepEntries.length, 1);
      assertEquals(deepEntries[0].name, "file.tsx");
      assertEquals(deepEntries[0].isFile, true);
    });
  });
});

Deno.test("shared DirectoryOperations build does not inherit a caller abort", async () => {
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
  const ops = new DirectoryOperations(
    client,
    new FileCache({ enabled: true, ttl: 1000, maxSize: 100 }),
    new PathNormalizer(),
  );
  const first = runWithAmbientAbortSignal(
    controller.signal,
    () => (ops as any).ensureTreeBuilt(undefined),
  );
  const checkedFirst = first.catch((error: unknown) => error);
  await started;
  const second = (ops as any).ensureTreeBuilt(undefined);
  const checkedSecond = second.catch((error: unknown) => error);
  controller.abort(new DOMException("caller deadline", "TimeoutError"));
  release();
  await checkedFirst;
  const result = await checkedSecond;
  assertEquals(result instanceof Error, false, "joiner must survive the first caller cancellation");
  assertExists(seen);
  assertEquals(seen === controller.signal, false);
});

Deno.test("DirectoryOperations cancels physical listing when its last waiter aborts", async () => {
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
  const ops = new DirectoryOperations(
    { getRequestBranch: () => "main", listAllFiles: list, listPublishedFiles: list } as any,
    new FileCache({ enabled: true, ttl: 1000, maxSize: 100 }),
    new PathNormalizer(),
  );
  const pending = runWithAmbientAbortSignal(
    caller.signal,
    () => (ops as any).ensureTreeBuilt(undefined),
  );
  const rejected = pending.catch((error: unknown) => error);
  await started;
  caller.abort(new DOMException("deadline", "TimeoutError"));
  await rejected;
  assertExists(physical);
  assertEquals(physical.aborted, true);
});
