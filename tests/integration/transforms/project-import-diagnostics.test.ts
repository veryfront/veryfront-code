import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterAll, describe, it } from "#veryfront/testing/bdd.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { FileCache } from "#veryfront/platform/adapters/fs/cache/file-cache.ts";
import { PathNormalizer } from "#veryfront/platform/adapters/fs/veryfront/path-normalizer.ts";
import { StatOperations } from "#veryfront/platform/adapters/fs/veryfront/stat-operations.ts";
import type { VeryfrontApiClient } from "#veryfront/platform/adapters/veryfront-api-client/index.ts";
import { stop as stopEsbuild } from "#veryfront/platform/compat/esbuild.ts";
import { parseLocalImports } from "#veryfront/transforms/esm/import-parser.ts";
import { isProjectSourceDiagnostic } from "#veryfront/transforms/shared/source-diagnostics.ts";

describe("hosted project import diagnostics", () => {
  afterAll(() => stopEsbuild());
  function hostedIndex(root: string, paths: string[], searchFails = false) {
    const searches: string[] = [];
    const files = paths.map((path) => ({ path, size: 10, type: "component" }));
    const client = {
      getRequestBranch: () => "main",
      searchFiles: (pattern: string) => {
        searches.push(pattern);
        if (searchFails) return Promise.reject(new Error("Search unavailable (503)"));
        return Promise.resolve([]);
      },
    } as unknown as VeryfrontApiClient;
    const ops = new StatOperations(
      client,
      new FileCache({ enabled: true, ttl: 1000, maxSize: 100 }),
      new PathNormalizer(root),
      {
        isProductionMode: () => false,
        getReleaseId: () => null,
        getContentContext: () => ({ sourceType: "branch", projectSlug: "test", branch: "main" }),
        getFileList: () => Promise.resolve(files),
        hasCachedFileList: () => Promise.resolve(true),
      },
    );
    const adapter = {
      fs: {
        symlinkSemantics: "none",
        stat: (path: string) => ops.stat(path),
        resolveFile: (path: string) => ops.resolveFile(path),
      },
    } as unknown as RuntimeAdapter;
    return { adapter, searches, ops };
  }

  for (const searchFails of [false, true]) {
    it(`keeps hosted alias absence on adapter authority (searchFails=${searchFails})`, async () => {
      const { adapter, ops } = hostedIndex("/app", ["app/alias/page.tsx"], searchFails);
      const originalNow = Date.now;
      let now = originalNow();
      Date.now = () => now;
      try {
        await ops.stat("app/alias/page.tsx");
        now += 6 * 60 * 1000;
        const { missing } = await parseLocalImports(
          'import "@/X"; import "@/lib/api"; import "@/X.tsx"; import "./X";',
          "app/alias/page.tsx",
          "/app",
          adapter,
        );
        assertEquals(missing.map((entry) => entry.specifier), [
          "@/X",
          "@/lib/api",
          "@/X.tsx",
          "./X",
        ]);
        assertEquals(missing.map(isProjectSourceDiagnostic), Array(4).fill(!searchFails));
      } finally {
        Date.now = originalNow;
      }
    });
  }
});
