import "#veryfront/schemas/_test-setup.ts";
/**
 * Tests for framework file resolution in the MDX module loader.
 *
 * These tests ensure that framework files under _veryfront/ are
 * properly resolved from the framework source directory.
 */
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { resolveModuleFile } from "./file-finder.ts";
import { asyncLocalStorage } from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";

import { API_CLIENT_ERROR } from "#veryfront/errors";
import type { VeryfrontApiClient } from "#veryfront/platform/adapters/veryfront-api-client/index.ts";
import { FileCache } from "#veryfront/platform/adapters/fs/cache/file-cache.ts";
import { PathNormalizer } from "#veryfront/platform/adapters/fs/veryfront/path-normalizer.ts";
import { ReadOperations } from "#veryfront/platform/adapters/fs/veryfront/read-operations.ts";

const mockAdapter = createMockAdapter();

function createResolveFileTrackingAdapter(): {
  adapter: typeof mockAdapter;
  wasCalled: () => boolean;
} {
  let resolveFileCalled = false;

  const adapter = {
    ...mockAdapter,
    fs: {
      ...mockAdapter.fs,
      resolveFile: async (_path: string): Promise<string | null> => {
        resolveFileCalled = true;
        return null;
      },
    },
  };

  return { adapter, wasCalled: () => resolveFileCalled };
}

async function assertResolvedModuleFile(
  modulePath: string,
  expectedSuffix: string,
  sourceIncludes?: string,
): Promise<void> {
  const result = await resolveModuleFile(modulePath, mockAdapter, undefined);

  assertExists(result, `Should resolve ${modulePath}`);
  const suffixes = new Set<string>([expectedSuffix, `${expectedSuffix}.src`]);
  if (expectedSuffix.startsWith("src/")) {
    const embeddedSuffix = expectedSuffix.replace(/^src\//, "dist/framework-src/");
    suffixes.add(embeddedSuffix);
    suffixes.add(`${embeddedSuffix}.src`);
  }

  const matches = Array.from(suffixes).some((suffix) => result.actualFilePath.endsWith(suffix));
  assertEquals(
    matches,
    true,
    `Expected path to end with one of ${
      Array.from(suffixes).join(", ")
    }, got: ${result.actualFilePath}`,
  );
  assertExists(result.sourceCode, "Should have source code");

  if (!sourceIncludes) return;

  assertEquals(
    result.sourceCode.includes(sourceIncludes),
    true,
    `Should contain ${sourceIncludes} export`,
  );
}

function sourceGraph(source?: string) {
  let reads = 0;
  const adapter = {
    ...mockAdapter,
    fs: {
      ...mockAdapter.fs,
      getSourceSnapshotIdentity: () => "release:project:one",
      getSourceSnapshotVersion: () => 1,
    },
  };
  const readers = {
    project: (path: string) => {
      reads++;
      if (path.startsWith("src/") && path.endsWith(".tsx")) return Promise.resolve(source ?? path);
      return Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" }));
    },
    framework: () => Promise.resolve(""),
  };
  const load = async (id: number) => {
    const path = `lib/Tool${id}.tsx`;
    const result = await resolveModuleFile(`_vf_modules/${path}.js`, adapter, undefined, readers);
    assertEquals(result?.sourceCode, source ?? `src/${path}`);
  };
  return { load, reads: () => reads };
}

describe("resolveModuleFile", () => {
  it("retains all src fallbacks resolved concurrently on the first load", async () => {
    const { load, reads } = sourceGraph();
    const batch = () => Promise.all(Array.from({ length: 16 }, (_, id) => load(id)));
    await batch();
    const cold = reads();
    assertEquals(cold > 16, true);
    await batch();
    assertEquals(reads() - cold, 0, "warm concurrent storage calls");
  });

  it("reuses src fallbacks across a graph larger than one batch", async () => {
    const { load, reads } = sourceGraph();
    for (let id = 0; id < 17; id++) await load(id);
    const cold = reads();
    assertEquals(cold > 17, true);
    for (let id = 0; id < 17; id++) await load(id);
    assertEquals(reads() - cold, 0, "warm sequential storage calls");
  });

  it("evicts the least recently read source when the byte budget fills", async () => {
    // Eight 1.9 Mi-character sources fit in 32 MiB at two bytes per character.
    const { load, reads } = sourceGraph("x".repeat(1_990_000));
    for (let id = 0; id < 7; id++) await load(id);
    await Promise.all([load(7), load(7)]);
    const full = reads();
    await load(0);
    assertEquals(reads(), full, "duplicate inserts occupy one entry");
    await load(8);
    const afterEviction = reads();
    await load(0);
    assertEquals(reads(), afterEviction, "recently used source survives");
    await load(1);
    assertEquals(reads() > afterEviction, true, "least recently used source is read again");
  });

  it("caches source-qualified src fallback bytes per project, release and snapshot", async () => {
    let identity = "release:project-a:one";
    let version = 1;
    let failure = true;
    let present = false;
    let calls = 0;
    const files = new Map([["src/lib/Tool.tsx", "source"]]);
    const read = (path: string): Promise<string> => {
      calls++;
      if (failure) return Promise.reject(new Error("temporary storage failure"));
      if (present && files.has(path)) return Promise.resolve(files.get(path)!);
      return Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" }));
    };
    const adapter = {
      ...mockAdapter,
      fs: {
        ...mockAdapter.fs,
        resolveFile: () => Promise.resolve(null),
        getSourceSnapshotIdentity: () => identity,
        getSourceSnapshotVersion: () => version,
      },
    };
    const readers = { project: read, framework: () => Promise.resolve("") };
    const load = () =>
      resolveModuleFile("_vf_modules/lib/Tool.tsx.js", adapter, undefined, readers);
    await assertRejects(load, Error, "temporary storage failure");
    failure = false;
    assertEquals(await load(), null);
    present = true;
    calls = 0;
    assertEquals((await load())?.sourceCode, "source");
    const coldCalls = calls;
    assertEquals(coldCalls > 1, true, "cold lookup probes fallback candidates");
    calls = 0;
    assertEquals((await load())?.sourceCode, "source");
    assertEquals(calls, 0, "warm load makes no storage calls");
    for (const next of ["release:project-a:two", "release:project-b:two"]) {
      identity = next;
      calls = 0;
      await load();
      assertEquals(calls, coldCalls, "project and release changes resolve again");
    }
    version++;
    files.set("lib/Tool.tsx", "new exact source");
    calls = 0;
    assertEquals((await load())?.sourceCode, "new exact source");
    assertEquals(calls, 1, "new snapshots prefer newly added exact files");
  });

  it("keeps cached source reads in their request authority and stable snapshot", async () => {
    let version = 1;
    let calls = 0;
    let advance = true;
    const read = () => {
      calls++;
      if (advance) version++;
      return Promise.resolve("source");
    };
    const adapter = {
      ...mockAdapter,
      fs: {
        ...mockAdapter.fs,
        getSourceSnapshotIdentity: () => "release:project:one",
        getSourceSnapshotVersion: () => version,
      },
    };
    const load = (token: string) =>
      asyncLocalStorage.run({
        token,
        projectSlug: "project",
        productionMode: true,
      }, () =>
        resolveModuleFile("_vf_modules/lib/Tool.tsx.js", adapter, undefined, {
          project: read,
          framework: () => Promise.resolve(""),
        }));
    await load("test-reader-a");
    advance = false;
    await load("test-reader-a");
    assertEquals(calls, 2, "a snapshot change during reading must not populate the cache");
    await load("test-reader-a");
    assertEquals(calls, 2);
    await load("test-reader-b");
    assertEquals(calls, 3, "different request authorities read independently");
    await load("test-reader-a");
    assertEquals(calls, 3);
  });

  it("reads source-qualified files again without snapshot metadata", async () => {
    let calls = 0;
    const readers = {
      project: () => Promise.resolve(String(++calls)),
      framework: () => Promise.resolve(""),
    };
    const load = () =>
      resolveModuleFile("_vf_modules/lib/Tool.tsx.js", mockAdapter, undefined, readers);
    assertEquals((await load())?.sourceCode, "1");
    assertEquals((await load())?.sourceCode, "2");
  });

  for (const [extension, sibling] of [[".ts", ".tsx"], [".js", ".jsx"]]) {
    it(`uses exact hosted published reads for ${extension} references`, async () => {
      const source = `components/Counter${extension}`;
      let present = true;
      let fallbackCalls = 0;
      const missing = () => API_CLIENT_ERROR.create({ detail: "not found", status: 404 });
      const read = async (path: string): Promise<string> => {
        if (path === source && present) return "client source";
        throw missing();
      };
      const client = {
        getRequestBranch: () => "main",
        getPublishedFileContent: read,
        getPublishedFileContentBytesWithinLimit: async (path: string) =>
          new TextEncoder().encode(await read(path)),
        resolveFileWithExtension: () => {
          fallbackCalls++;
          return Promise.resolve({
            path: `components/Counter${sibling}`,
            content: "server sibling",
          });
        },
      } as unknown as VeryfrontApiClient;
      const reads = new ReadOperations(
        client,
        new FileCache({ enabled: false, ttl: 1000, maxSize: 10 }),
        new PathNormalizer(),
        {
          isProductionMode: () => true,
          getReleaseId: () => "test-release",
          getContentContext: () => ({
            sourceType: "release",
            projectSlug: "test",
            releaseId: "test-release",
          }),
          isPersistentCacheInvalidated: () => false,
          isReleaseBeingInvalidated: () => false,
        },
      );
      reads.setFileListReadyPromise(Promise.resolve());
      const adapter = {
        ...mockAdapter,
        fs: {
          ...mockAdapter.fs,
          readFile: async (path: string) => new TextDecoder().decode(await reads.readFile(path)),
          readFileBytesWithinLimit: reads.readFileBytesWithinLimit.bind(reads),
          resolveFile: () => Promise.resolve(source),
        },
      };
      const path = `_vf_modules/${source}.js?ssr=true`;
      assertEquals((await resolveModuleFile(path, adapter))?.sourceCode, "client source");
      present = false;
      // Establish that the ordinary reader really does fall back in this fixture.
      assertEquals(new TextDecoder().decode(await reads.readFile(source)), "server sibling");
      fallbackCalls = 0;
      assertEquals(await resolveModuleFile(path, adapter), null);
      assertEquals(fallbackCalls, 0);
      assertEquals(await resolveModuleFile("_vf_modules/components/Counter.js", adapter), null);
      assertEquals(fallbackCalls, 0);
    });
  }

  for (const indexed of [true, false]) {
    for (const extension of [".ts", ".tsx", ".js", ".jsx", ".mjs", ".mdx"]) {
      it(`preserves exact project source ${extension} with indexed=${indexed}`, async () => {
        const source = `components/Counter${extension}`;
        let sourcePresent = true;
        const reads: string[] = [];
        const read = (path: string): Promise<string> => {
          reads.push(path);
          const relative = path.replace(/^\/project\//, "");
          if (relative === source && sourcePresent) return Promise.resolve("client source");
          if (
            relative === (extension === ".tsx" ? "components/Counter.ts" : "components/Counter.tsx")
          ) return Promise.resolve("server sibling");
          return Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" }));
        };
        const adapter = {
          ...mockAdapter,
          fs: {
            ...mockAdapter.fs,
            readFile: read,
            resolveFile: indexed ? () => Promise.resolve("components/Counter.tsx") : undefined,
          },
        };
        const path = `_vf_modules/${source}.js?ssr=true`;
        const readers = { project: read, framework: () => Promise.resolve("") };
        const result = await resolveModuleFile(path, adapter, "/project", readers);
        assertEquals(result?.sourceCode, "client source");
        sourcePresent = false;
        reads.length = 0;
        // A missing exact file falls back in lookup order, as an authored
        // `./Counter.jsx` import of `Counter.tsx` does in the server render.
        const fallback = await resolveModuleFile(path, adapter, "/project", readers);
        assertEquals(reads[0], indexed ? source : `/project/${source}`);
        assertEquals(
          fallback?.sourceCode ?? null,
          // A `.mjs` import names only `.mjs` files.
          extension === ".mjs" ? null : "server sibling",
        );
      });
    }
  }

  for (const indexed of [false, true]) {
    it(`falls back to .mjs and under src/ like the module server (indexed=${indexed})`, async () => {
      const root = indexed ? "" : "/project/";
      const files: Record<string, string> = {
        [`${root}components/Widget.mjs`]: "mjs source",
        [`${root}components/Widget.mdx`]: "mdx source",
        [`${root}src/lib/Tool.mjs`]: "src mjs source",
      };
      const read = (path: string): Promise<string> =>
        path in files
          ? Promise.resolve(files[path]!)
          : Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" }));
      const adapter = {
        ...mockAdapter,
        fs: {
          ...mockAdapter.fs,
          readFile: read,
          // An index that prefers .mdx must not decide the fallback.
          resolveFile: indexed ? () => Promise.resolve("components/Widget.mdx") : undefined,
        },
      };
      const readers = { project: read, framework: () => Promise.resolve("") };
      const widget = await resolveModuleFile(
        "_vf_modules/components/Widget.jsx.js",
        adapter,
        "/project",
        readers,
      );
      assertEquals(widget?.sourceCode, "mjs source");
      const tool = await resolveModuleFile(
        "_vf_modules/lib/Tool.mjs.js",
        adapter,
        "/project",
        readers,
      );
      assertEquals(tool?.sourceCode, "src mjs source");
    });
  }

  it("strips a Markdown ending before falling back", async () => {
    const read = (path: string): Promise<string> =>
      path === "/project/components/Note.tsx"
        ? Promise.resolve("tsx source")
        : Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" }));
    const adapter = {
      ...mockAdapter,
      fs: { ...mockAdapter.fs, readFile: read, resolveFile: undefined },
    };
    const readers = { project: read, framework: () => Promise.resolve("") };
    const result = await resolveModuleFile(
      "_vf_modules/components/Note.md.js",
      adapter,
      "/project",
      readers,
    );
    assertEquals(result?.sourceCode, "tsx source");
  });

  it("skips directories named like the exact file or a fallback candidate", async () => {
    const DIRECTORIES = new Set(["components/Widget.jsx", "components/Widget.tsx"]);
    const read = (path: string): Promise<string> => {
      if (path === "components/Widget.ts") return Promise.resolve("ts source");
      if (DIRECTORIES.has(path)) return Promise.reject(new Error("Is a directory"));
      return Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" }));
    };
    const stat = (path: string) =>
      DIRECTORIES.has(path)
        ? Promise.resolve({
          size: 0,
          isFile: false,
          isDirectory: true,
          isSymlink: false,
          mtime: null,
        })
        : Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" }));
    const adapter = {
      ...mockAdapter,
      fs: { ...mockAdapter.fs, stat, resolveFile: () => Promise.resolve(null) },
    };
    const readers = { project: read, framework: () => Promise.resolve("") };
    const result = await resolveModuleFile(
      "_vf_modules/components/Widget.jsx.js",
      adapter,
      undefined,
      readers,
    );
    assertEquals(result?.sourceCode, "ts source");
  });

  it("rejects source-qualified reads without an exact capability", async () => {
    let unboundedCalls = 0;
    const adapter = {
      ...mockAdapter,
      fs: {
        ...mockAdapter.fs,
        readFileBytesWithinLimit: undefined,
        readFile: () => {
          unboundedCalls++;
          return Promise.resolve("");
        },
        resolveFile: () => Promise.resolve("components/Counter.ts"),
      },
    };
    await assertRejects(
      () => resolveModuleFile("_vf_modules/components/Counter.ts.js", adapter),
      TypeError,
      "exact bounded byte reader",
    );
    assertEquals(unboundedCalls, 0);
  });

  it("resolves source-qualified framework references without appending another ending", async () => {
    await assertResolvedModuleFile(
      "_vf_modules/_veryfront/html/managed-head-protocol.ts.js",
      "src/html/managed-head-protocol.ts",
    );
    await assertResolvedModuleFile(
      "_vf_modules/_veryfront/rendering/client/browser-logger.ts.js",
      "src/rendering/client/browser-logger.ts",
    );
    assertEquals(
      await resolveModuleFile(
        "_vf_modules/_veryfront/html/managed-head-protocol.tsx.js",
        mockAdapter,
      ),
      null,
      "framework references name exactly one file",
    );
  });

  it("does not call adapter.fs.resolveFile for framework paths", async () => {
    const { adapter, wasCalled } = createResolveFileTrackingAdapter();

    // Framework paths should skip the API adapter entirely
    const result = await resolveModuleFile(
      "_vf_modules/_veryfront/react/router/index.js",
      adapter as any,
      "/project",
    );

    assertExists(result, "Should resolve framework path locally");
    assertEquals(
      wasCalled(),
      false,
      "Should NOT call adapter.fs.resolveFile for framework paths",
    );
  });

  it("calls adapter.fs.resolveFile for project paths", async () => {
    const { adapter, wasCalled } = createResolveFileTrackingAdapter();

    await resolveModuleFile("_vf_modules/components/Button.js", adapter as any, "/project");
    assertEquals(wasCalled(), true, "Should call adapter.fs.resolveFile for project paths");
  });

  it("rejects traversal paths before consulting the filesystem adapter", async () => {
    for (
      const path of [
        "_vf_modules/../secret.js",
        "_vf_modules/../../secret.js",
        "../secret.js",
        "_vf_modules\\..\\secret.js",
        "C:/secret.js",
      ]
    ) {
      const { adapter, wasCalled } = createResolveFileTrackingAdapter();
      assertEquals(await resolveModuleFile(path, adapter as any, "/project"), null);
      assertEquals(wasCalled(), false);
    }
  });

  it("propagates operational read failures instead of treating them as missing", async () => {
    const permissionError = Object.assign(new Error("permission denied"), { code: "EACCES" });
    const adapter = {
      ...mockAdapter,
      fs: {
        ...mockAdapter.fs,
        resolveFile: () => Promise.resolve("/virtual/components/Button.tsx"),
        readFile: () => Promise.reject(permissionError),
        readFileBytesWithinLimit: () => Promise.reject(permissionError),
      },
    };

    const error = await assertRejects(
      () =>
        resolveModuleFile(
          "_vf_modules/components/Button.js",
          adapter,
          "/project",
        ),
      Error,
      "permission denied",
    );
    assertEquals(error, permissionError);
  });

  it("resolves framework react/* files", async () => {
    await assertResolvedModuleFile(
      "_vf_modules/_veryfront/react/router/index.js",
      "src/react/router/index.tsx",
      "useRouter",
    );
  });

  it("resolves framework react/context files", async () => {
    await assertResolvedModuleFile(
      "_vf_modules/_veryfront/react/context/index.js",
      "src/react/context/index.tsx",
      "usePageContext",
    );
  });

  it("resolves framework react/components/Head files", async () => {
    await assertResolvedModuleFile(
      "_vf_modules/_veryfront/react/components/Head.js",
      "src/react/components/Head.tsx",
      "Head",
    );
  });

  it("resolves framework react/fonts files", async () => {
    await assertResolvedModuleFile(
      "_vf_modules/_veryfront/react/fonts/index.js",
      "src/react/fonts/index.ts",
    );
  });

  // === Production path format tests ===
  // These tests use the EXACT paths that production generates, including:
  // - ?ssr=true query parameters (from SSR import rewriter)
  // This prevents regressions where tests pass but production fails.

  it("resolves paths with ?ssr=true query parameter", async () => {
    // SSR import rewriter appends ?ssr=true to framework imports
    await assertResolvedModuleFile(
      "_vf_modules/_veryfront/react/components/Head.js?ssr=true",
      "src/react/components/Head.tsx",
      "Head",
    );
  });

  it("resolves all production import map paths", async () => {
    // Contract test: verify all paths in default-import-map.ts are resolvable
    // This catches mismatches between import map output and file-finder expectations
    const productionPaths = [
      "/_vf_modules/_veryfront/react/components/Head.js",
      "/_vf_modules/_veryfront/react/router/index.js",
      "/_vf_modules/_veryfront/react/context/index.js",
      "/_vf_modules/_veryfront/react/fonts/index.js",
    ];

    for (const path of productionPaths) {
      // Strip leading slash (file-finder expects paths without leading /)
      const normalizedPath = path.replace(/^\//, "");
      const result = await resolveModuleFile(normalizedPath, mockAdapter, undefined);
      assertExists(result, `Production path should resolve: ${path}`);
    }
  });

  it("resolves all production import map paths with ?ssr=true", async () => {
    // Same as above but with SSR query parameter
    const productionPathsWithSSR = [
      "_vf_modules/_veryfront/react/components/Head.js?ssr=true",
      "_vf_modules/_veryfront/react/router/index.js?ssr=true",
      "_vf_modules/_veryfront/react/context/index.js?ssr=true",
      "_vf_modules/_veryfront/react/fonts/index.js?ssr=true",
    ];

    for (const path of productionPathsWithSSR) {
      const result = await resolveModuleFile(path, mockAdapter, undefined);
      assertExists(result, `Production SSR path should resolve: ${path}`);
    }
  });

  it("handles various query parameter formats", async () => {
    // Edge cases for query parameter stripping
    const pathsWithQueryParams = [
      "_vf_modules/_veryfront/react/router/index.js?ssr=true",
      "_vf_modules/_veryfront/react/router/index.js?ssr=true&cache=false",
      "_vf_modules/_veryfront/react/router/index.js?",
    ];

    for (const path of pathsWithQueryParams) {
      const result = await resolveModuleFile(path, mockAdapter, undefined);
      assertExists(result, `Should resolve path with query params: ${path}`);
    }
  });

  // No legacy prefixes supported.
});
