import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import {
  clearLayoutDiscoveryCache,
  discoverNestedLayouts,
  getLayoutDiscoveryCacheStats,
  mayHaveWrapper,
} from "./discovery.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { FILE_NOT_FOUND } from "#veryfront/errors";

function createMockAdapter(
  existingFiles: Set<string> = new Set(),
  counter: { statCalls: number } = { statCalls: 0 },
): RuntimeAdapter {
  return {
    fs: {
      readFile: async (path: string) => {
        if (existingFiles.has(path)) return `content of ${path}`;
        throw new Error(`File not found: ${path}`);
      },
      exists: async (path: string) => existingFiles.has(path),
      readDir: async function* () {},
      writeFile: async () => {},
      mkdir: async () => {},
      stat: async (path: string) => {
        counter.statCalls++;
        if (existingFiles.has(path)) {
          return { isFile: true, isDirectory: false, size: 100 };
        }
        throw new Error(`ENOENT: ${path}`);
      },
      remove: async () => {},
    },
    env: { get: () => undefined },
  } as unknown as RuntimeAdapter;
}

describe("rendering/layouts/utils/discovery", () => {
  describe("mayHaveWrapper", () => {
    beforeEach(() => clearLayoutDiscoveryCache());

    const missing = () => Promise.reject(FILE_NOT_FOUND.create({ detail: "File not found" }));
    const check = (
      existing: string | null,
      unreadable?: string,
      page = "/app/pages/blog/open.tsx",
    ) =>
      mayHaveWrapper(page, "/app", {
        fs: {
          stat: (path: string) => {
            if (path === existing) return Promise.resolve({ isFile: true });
            return Promise.reject(
              path === unreadable
                ? new Error("Temporarily unavailable")
                : FILE_NOT_FOUND.create({ detail: "File not found" }),
            );
          },
        },
      } as unknown as RuntimeAdapter);

    it("reuses wrapper lookups only within an adapter source snapshot", async () => {
      let version: number | undefined = 1;
      let calls = 0;
      let failure = false;
      const files = new Set<string>();
      const adapter = {
        fs: {
          getSourceSnapshotVersion: () => version,
          stat: (path: string) => {
            calls++;
            if (failure) return Promise.reject(new Error("Temporarily unavailable"));
            if (files.has(path)) return Promise.resolve({ isFile: true });
            return missing();
          },
        },
      } as unknown as RuntimeAdapter;
      const check = () => mayHaveWrapper("pages/blog/open.tsx", "/app", adapter);
      assertEquals(await check(), false);
      const firstCalls = calls;
      assertEquals(firstCalls > 0, true);
      assertEquals(await check(), false);
      assertEquals(calls, firstCalls, "same snapshot must not repeat missing-file searches");
      files.add("/app/pages/layout.tsx");
      version++;
      assertEquals(await check(), true);
      assertEquals(calls > firstCalls, true);
      files.clear();
      clearLayoutDiscoveryCache("/app");
      assertEquals(await check(), false);
      version++;
      failure = true;
      assertEquals(await check(), true, "uncertain lookups must remain wrapped");
      failure = false;
      assertEquals(await check(), false, "lookup failures must be retried");
      version = undefined;
      assertEquals(await check(), false);
      files.add("/app/components/app.tsx");
      assertEquals(await check(), true, "mutable sources without snapshots must not cache");
    });

    it("keeps the same snapshot number on different filesystems separate", async () => {
      const page = "pages/blog/open.tsx";
      const wrapped = createMockAdapter();
      const bare = createMockAdapter();
      wrapped.fs.getSourceSnapshotVersion = () => 1;
      bare.fs.getSourceSnapshotVersion = () => 1;
      bare.fs.stat = missing;
      wrapped.fs.stat = (path) =>
        path === "/app/pages/layout.tsx"
          ? Promise.resolve({
            isFile: true,
            isDirectory: false,
            size: 100,
            isSymlink: false,
            mtime: null,
          })
          : missing();
      assertEquals(await mayHaveWrapper(page, "/app", wrapped), true);
      assertEquals(await mayHaveWrapper(page, "/app", bare), false);
    });

    it("does not cache a scan that crosses a snapshot change", async () => {
      const adapter = createMockAdapter();
      let version = 1;
      let calls = 0;
      adapter.fs.getSourceSnapshotVersion = () => version;
      adapter.fs.stat = () => {
        calls++;
        version = 2;
        return missing();
      };
      const check = () => mayHaveWrapper("pages/blog/open.tsx", "/app", adapter);
      assertEquals(await check(), false);
      const firstCalls = calls;
      // Revisit the original key to detect a result published under the stale version.
      version = 1;
      assertEquals(await check(), false);
      assertEquals(calls > firstCalls, true);
    });

    it("treats a failed snapshot read before or after scanning as uncertain", async () => {
      for (const failAt of [1, 2]) {
        const adapter = createMockAdapter();
        let reads = 0;
        adapter.fs.getSourceSnapshotVersion = () =>
          ++reads === failAt ? Promise.reject(new Error("Snapshot unavailable")) : failAt;
        adapter.fs.stat = missing;
        const check = () => mayHaveWrapper("pages/blog/open.tsx", "/app", adapter);
        assertEquals(await check(), true);
        assertEquals(await check(), false, "retry after the snapshot becomes available");
      }
    });

    it("is false only if every file is known to be missing", async () => {
      assertEquals(await check(null), false);
      assertEquals(await check(null, undefined, "pages/blog/open.tsx"), false);
      for (
        const file of [
          "/app/pages/blog/layout.tsx",
          "/app/pages/layout.mdx",
          "/app/layout.js",
          "/app/components/layout.tsx",
          "/app/components/app.tsx",
        ]
      ) {
        assertEquals(await check(file), true, file);
        assertEquals(await check(null, file), true, `unreadable ${file}`);
      }
    });
  });

  describe("clearLayoutDiscoveryCache", () => {
    it("should clear entire cache when no projectDir given", () => {
      clearLayoutDiscoveryCache();
      const stats = getLayoutDiscoveryCacheStats();
      assertEquals(stats.size, 0);
    });

    it("should clear cache for specific project", async () => {
      clearLayoutDiscoveryCache();
      const counterA = { statCalls: 0 };
      const counterB = { statCalls: 0 };
      const adapterA = createMockAdapter(
        new Set(["/project-a/pages/layout.mdx"]),
        counterA,
      );
      const adapterB = createMockAdapter(
        new Set(["/project-b/pages/layout.mdx"]),
        counterB,
      );

      await discoverNestedLayouts(
        "/project-a/pages/index.mdx",
        "/project-a",
        "/project-a",
        adapterA,
        { projectId: "project-a", contentSourceId: "snapshot-a" },
      );
      await discoverNestedLayouts(
        "/project-b/pages/index.mdx",
        "/project-b",
        "/project-b",
        adapterB,
        { projectId: "project-b", contentSourceId: "snapshot-b" },
      );
      assertEquals(
        getLayoutDiscoveryCacheStats().size,
        2,
        "each project must get its own discovery cache entry",
      );

      clearLayoutDiscoveryCache("/project-a");
      assertEquals(
        getLayoutDiscoveryCacheStats().size,
        1,
        "clearing one project must evict only that project's entries",
      );

      const statCallsA = counterA.statCalls;
      const statCallsB = counterB.statCalls;

      await discoverNestedLayouts(
        "/project-a/pages/index.mdx",
        "/project-a",
        "/project-a",
        adapterA,
        { projectId: "project-a", contentSourceId: "snapshot-a" },
      );
      assertEquals(
        counterA.statCalls > statCallsA,
        true,
        "the cleared project must re-stat the filesystem instead of serving a stale cache entry",
      );

      await discoverNestedLayouts(
        "/project-b/pages/index.mdx",
        "/project-b",
        "/project-b",
        adapterB,
        { projectId: "project-b", contentSourceId: "snapshot-b" },
      );
      assertEquals(
        counterB.statCalls,
        statCallsB,
        "clearing one project must leave another project's cache entry intact",
      );
    });
  });

  describe("getLayoutDiscoveryCacheStats", () => {
    it("should return size and maxSize", () => {
      const stats = getLayoutDiscoveryCacheStats();
      assertEquals(typeof stats.size, "number");
      assertEquals(typeof stats.maxSize, "number");
      assertEquals(stats.maxSize, 500);
    });
  });

  describe("discoverNestedLayouts", () => {
    it("should return empty array when no layout files exist", async () => {
      const adapter = createMockAdapter();
      clearLayoutDiscoveryCache();
      const layouts = await discoverNestedLayouts(
        "/project/pages/index.mdx",
        "/project",
        "/project",
        adapter,
        { projectId: "project", contentSourceId: "snapshot-empty" },
      );
      assertEquals(layouts.length, 0);
    });

    it("should discover mdx layout in same directory", async () => {
      const files = new Set(["/project/pages/layout.mdx"]);
      const adapter = createMockAdapter(files);
      clearLayoutDiscoveryCache();
      const layouts = await discoverNestedLayouts(
        "/project/pages/index.mdx",
        "/project",
        "/project",
        adapter,
        { projectId: "project", contentSourceId: "snapshot-mdx" },
      );
      assertEquals(layouts.length, 1);
      assertEquals(layouts[0].kind, "mdx");
      assertEquals(layouts[0].path, "/project/pages/layout.mdx");
    });

    it("should discover tsx layout in same directory", async () => {
      const files = new Set(["/project/pages/layout.tsx"]);
      const adapter = createMockAdapter(files);
      clearLayoutDiscoveryCache();
      const layouts = await discoverNestedLayouts(
        "/project/pages/index.mdx",
        "/project",
        "/project",
        adapter,
        { projectId: "project", contentSourceId: "snapshot-tsx" },
      );
      assertEquals(layouts.length, 1);
      assertEquals(layouts[0].kind, "tsx");
      assertEquals(
        layouts[0].path,
        "/project/pages/layout.tsx",
        "tsx layout path must be the discovered file",
      );
      assertEquals(
        layouts[0].componentPath,
        "/project/pages/layout.tsx",
        "tsx layouts must carry componentPath or the compiler and applicator skip them",
      );
    });

    it("should discover layout in root directory", async () => {
      const files = new Set(["/project/layout.mdx"]);
      const adapter = createMockAdapter(files);
      clearLayoutDiscoveryCache();
      const layouts = await discoverNestedLayouts(
        "/project/pages/index.mdx",
        "/project",
        "/project",
        adapter,
        { projectId: "project", contentSourceId: "snapshot-root" },
      );
      assertEquals(layouts.length, 1);
      assertEquals(layouts[0].path, "/project/layout.mdx");
    });

    it("should discover layouts in ancestor directories", async () => {
      const files = new Set([
        "/project/pages/blog/layout.mdx",
        "/project/pages/layout.tsx",
      ]);
      const adapter = createMockAdapter(files);
      clearLayoutDiscoveryCache();
      const layouts = await discoverNestedLayouts(
        "/project/pages/blog/post.mdx",
        "/project",
        "/project",
        adapter,
        { projectId: "project", contentSourceId: "snapshot-ancestors" },
      );
      assertEquals(
        layouts.map((l) => l.path),
        ["/project/pages/layout.tsx", "/project/pages/blog/layout.mdx"],
        "ancestor layouts must be ordered outermost (root) first so the applicator wraps the innermost layout last",
      );
      assertEquals(
        layouts.map((l) => l.kind),
        ["tsx", "mdx"],
        "each discovered layout must keep the kind matching its extension",
      );
    });

    it("should use cache on repeated calls", async () => {
      const files = new Set(["/project/layout.mdx"]);
      const counter = { statCalls: 0 };
      const adapter = createMockAdapter(files, counter);
      clearLayoutDiscoveryCache();

      const layouts1 = await discoverNestedLayouts(
        "/project/page.mdx",
        "/project",
        "/project",
        adapter,
        { projectId: "project", contentSourceId: "snapshot-cache" },
      );
      const statCallsAfterFirst = counter.statCalls;
      const layouts2 = await discoverNestedLayouts(
        "/project/page.mdx",
        "/project",
        "/project",
        adapter,
        { projectId: "project", contentSourceId: "snapshot-cache" },
      );
      assertEquals(layouts1.length, layouts2.length);
      assertEquals(
        layouts1 === layouts2,
        true,
        "repeat discovery must return the cached layout array, not a recomputed one",
      );
      assertEquals(
        counter.statCalls,
        statCallsAfterFirst,
        "a cached discovery must not re-stat the ancestor chain",
      );
      const stats = getLayoutDiscoveryCacheStats();
      assertEquals(stats.size >= 1, true);
    });

    it("should handle deeply nested page paths", async () => {
      const adapter = createMockAdapter(new Set());
      clearLayoutDiscoveryCache();
      const layouts = await discoverNestedLayouts(
        "/project/a/b/c/d/e/page.mdx",
        "/project",
        "/project",
        adapter,
        { projectId: "project", contentSourceId: "snapshot-nested" },
      );
      assertEquals(Array.isArray(layouts), true);
    });
  });
});
