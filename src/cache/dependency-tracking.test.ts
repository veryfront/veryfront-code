import "#veryfront/schemas/_test-setup.ts";
import "#veryfront/transforms/mdx/compiler/__tests__/content-processor-setup.ts";
import { afterAll, describe, it } from "#veryfront/testing/bdd.ts";
import { expect } from "#std/expect.ts";
import { assertRejects } from "#veryfront/testing/assert.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { register, resolve } from "#veryfront/extensions/contracts.ts";
import { stop } from "veryfront/extensions/bundler";
import type { Bundler } from "#veryfront/extensions/bundler/bundler.ts";
import {
  computeDepsHash,
  createDependencyHashCache,
  invalidateDependencyHashCache,
} from "./dependency-graph.ts";
import { computeConfigHash } from "./config-hash.ts";
import { buildTransformCacheKey } from "./keys.ts";

function createGetContent(files: Map<string, string>): (p: string) => Promise<string> {
  return (p) => {
    const content = files.get(p);
    if (content == null) {
      return Promise.reject(Object.assign(new Error(`not found: ${p}`), { code: "ENOENT" }));
    }
    return Promise.resolve(content);
  };
}

describe("Dependency tracking cache invalidation", () => {
  afterAll(async () => {
    await stop();
  });
  describe("computeDepsHash", () => {
    it("keeps dependency edges for legacy parameter decorators", async () => {
      const page = "/project/decorated.ts";
      const dependency = "/project/value.ts";
      const files = new Map([
        [
          page,
          `import { value } from "./value.ts";
          function inject(..._args: unknown[]) {}
          export class Example { constructor(@inject public item: string = value) {} }`,
        ],
        [dependency, 'export const value = "before";'],
      ]);
      const adapter = createMockAdapter();
      await adapter.fs.writeFile(
        "/project/tsconfig.json",
        JSON.stringify({
          compilerOptions: { experimentalDecorators: true },
        }),
      );
      const cache = createDependencyHashCache();
      const before = await computeDepsHash(
        page,
        createGetContent(files),
        "/project",
        cache,
        adapter,
      );
      expect(cache.graph.getDirectDependencies(page)).toContain(dependency);
      files.set(dependency, 'export const value = "after";');
      invalidateDependencyHashCache(cache, [dependency]);
      expect(await computeDepsHash(page, createGetContent(files), "/project", cache, adapter))
        .not.toBe(before);
    });

    it("retains imported components in MDX with closing JSX tags", async () => {
      const page = "/project/doc.mdx";
      const card = "/project/card.js";
      const files = new Map([
        [page, 'import { Card } from "./card.js";\n\n# Heading\n\n<Card>text</Card>'],
        [card, 'export const Card = () => "before";'],
      ]);
      const cache = createDependencyHashCache();
      await computeDepsHash(page, createGetContent(files), "/project", cache);
      expect(cache.graph.getDirectDependencies(page)).toContain(card);
    });

    it("retains imports in raw MDX roots and nested Markdown modules", async () => {
      for (const extension of ["mdx", "md"]) {
        const document = `/project/document.${extension}`;
        const page = "/project/page.tsx";
        const card = "/project/card.js";
        const files = new Map([
          [document, 'import { Card } from "./card.js";\n\n# Heading\n\nSome prose.\n\n<Card />'],
          [page, `import Doc from "./document.${extension}"; export default () => <Doc />;`],
          [card, 'export const Card = () => "before";'],
        ]);
        for (const root of [document, page]) {
          const cache = createDependencyHashCache();
          const before = await computeDepsHash(root, createGetContent(files), "/project", cache);
          expect(cache.graph.getTransitiveDependencies(root)).toContain(card);
          files.set(card, 'export const Card = () => "changed";');
          invalidateDependencyHashCache(cache, [card]);
          const after = await computeDepsHash(root, createGetContent(files), "/project", cache);
          expect(after).not.toBe(before);
          files.set(card, 'export const Card = () => "before";');
        }
      }
    });

    it("tracks imports through TSX closing tags and invalidates imported components", async () => {
      const page = "/project/app/page.tsx";
      const component = "/project/components/card.tsx";
      const source = `import { Card } from "../components/card.tsx";
        export default function Page() { return <main><Card /></main>; }`;
      const files = new Map<string, string>([
        [page, source],
        [component, `export function Card() { return <p>before</p>; }`],
      ]);
      const cache = createDependencyHashCache();
      const getContent = createGetContent(files);
      const before = await computeDepsHash(page, getContent, "/project", cache);

      expect(cache.graph.getDirectDependencies(page)).toContain(component);
      files.set(component, `export function Card() { return <p>after</p>; }`);
      expect(invalidateDependencyHashCache(cache, [component])).toBe(2);
      const after = await computeDepsHash(page, getContent, "/project", cache);
      expect(after).not.toBe(before);
      expect(buildTransformCacheKey(page, "unchanged-page", false, true, { depsHash: after }))
        .not.toBe(
          buildTransformCacheKey(page, "unchanged-page", false, true, { depsHash: before }),
        );
    });

    it("changes the hash for an unchanged TSX page when a transitive component changes", async () => {
      const page = "/project/app/page.tsx";
      const files = new Map<string, string>([
        [
          page,
          `import { Card } from "../components/card.tsx";
          export default function Page() { return <main><Card /></main>; }`,
        ],
        [
          "/project/components/card.js",
          `import { label } from "./label.ts";
          export function Card() { return <p>{label}</p>; }`,
        ],
        ["/project/components/label.js", `export const label = "before";`],
      ]);
      const before = await computeDepsHash(page, createGetContent(files), "/project");
      files.set("/project/components/label.js", `export const label = "after";`);
      const after = await computeDepsHash(page, createGetContent(files), "/project");
      expect(after).not.toBe(before);
    });

    it("keeps transitive imports in normalized TypeScript files with angle assertions", async () => {
      const page = "/project/app/page.tsx";
      const files = new Map<string, string>([
        [
          page,
          `import { value } from "./value.ts";
          export default function Page() { return <main>{value}</main>; }`,
        ],
        [
          "/project/app/value.js",
          `import { label } from "./label.ts";
          export const value = <string>label;`,
        ],
        ["/project/app/label.js", `export const label = "before";`],
      ]);
      const cache = createDependencyHashCache();
      const before = await computeDepsHash(page, createGetContent(files), "/project", cache);
      expect(cache.graph.getTransitiveDependencies(page)).toContain("/project/app/label.js");
      files.set("/project/app/label.js", `export const label = "after";`);
      expect(invalidateDependencyHashCache(cache, ["/project/app/label.js"])).toBe(3);
      const after = await computeDepsHash(page, createGetContent(files), "/project", cache);
      expect(after).not.toBe(before);
    });

    it("rebuilds the same page after a transient compiler failure in a dependency", async () => {
      const page = "/project/page.tsx";
      const card = `import { label } from "./label.ts"; export const Card = () => <p>{label}</p>;`;
      const getContent = createGetContent(
        new Map([
          [
            page,
            `import "./left.js"; import "./right.js"; export default () => <main>page</main>;`,
          ],
          ["/project/left.js", `export { Card } from "./card.tsx";`],
          ["/project/right.js", `export { Card } from "./card.tsx";`],
          ["/project/card.js", card],
          ["/project/label.js", `export const label = "ready";`],
        ]),
      );
      const cache = createDependencyHashCache();
      const bundler = resolve<Bundler>("Bundler");
      let failed = false;
      register<Bundler>("Bundler", {
        bundle: (options) => bundler.bundle(options),
        transform: (options) => {
          if (!failed && options.code === card) {
            failed = true;
            return Promise.reject(new Error("compiler unavailable"));
          }
          return bundler.transform(options);
        },
      });
      try {
        await assertRejects(
          () => computeDepsHash(page, getContent, "/project", cache),
          Error,
          "compiler unavailable",
        );
        expect(cache.completedModules.size).toBe(0);
        const recovered = await computeDepsHash(page, getContent, "/project", cache);
        expect(cache.graph.getTransitiveDependencies(page)).toContain("/project/label.js");
        expect(recovered).toBe(await computeDepsHash(page, getContent, "/project"));
      } finally {
        register("Bundler", bundler);
      }
    });

    it("does not substitute a sibling JS file when a TSX read fails transiently", async () => {
      const page = "/project/page.tsx";
      const component = "/project/card.tsx";
      const read = createGetContent(
        new Map([
          [page, `import { Card } from "./card.tsx"; export default () => <main><Card /></main>;`],
          [component, `export const Card = () => <p>current</p>;`],
          ["/project/card.js", `export const Card = () => "unrelated";`],
        ]),
      );
      const cache = createDependencyHashCache();
      const busy = (path: string) =>
        path === component ? Promise.reject(new Error("EBUSY")) : read(path);
      await assertRejects(() => computeDepsHash(page, busy, "/project", cache), Error, "EBUSY");
      await computeDepsHash(page, read, "/project", cache);
      expect(cache.graph.getDirectDependencies(page)).toEqual([component]);
    });

    it("should produce different hash when dependency content changes", async () => {
      const helperV1 = "export function helper() { return 'v1'; }\n";
      const helperV2 = "export function helper() { return 'v2'; }\n";
      const mainCode =
        `import { helper } from "./helper.ts";\nexport default function() { return helper(); }\n`;

      const files1 = new Map<string, string>([
        ["/project/pages/index.js", mainCode],
        ["/project/pages/helper.js", helperV1],
      ]);

      const hash1 = await computeDepsHash(
        "/project/pages/index.js",
        createGetContent(files1),
        "/project",
      );

      const files2 = new Map<string, string>([
        ["/project/pages/index.js", mainCode],
        ["/project/pages/helper.js", helperV2],
      ]);

      const hash2 = await computeDepsHash(
        "/project/pages/index.js",
        createGetContent(files2),
        "/project",
      );

      expect(hash1).not.toBe(hash2);
    });

    it("should produce same hash when unrelated file changes", async () => {
      const mainCode =
        `import { helper } from "./helper.ts";\nexport default function() { return helper(); }\n`;
      const helperCode = "export function helper() { return 'stable'; }\n";

      const files = new Map<string, string>([
        ["/project/pages/index.js", mainCode],
        ["/project/pages/helper.js", helperCode],
      ]);

      const getContent = createGetContent(files);

      const hash1 = await computeDepsHash("/project/pages/index.js", getContent, "/project");
      const hash2 = await computeDepsHash("/project/pages/index.js", getContent, "/project");

      expect(hash1).toBe(hash2);
    });

    it("should detect transitive dependency changes", async () => {
      const mainCode =
        `import { format } from "./formatter.ts";\nexport default function() { return format(); }\n`;
      const formatterCode =
        `import { utils } from "./utils.ts";\nexport function format() { return utils(); }\n`;
      const utilsV1 = "export function utils() { return 'v1'; }\n";
      const utilsV2 = "export function utils() { return 'v2'; }\n";

      const files1 = new Map<string, string>([
        ["/project/pages/index.js", mainCode],
        ["/project/pages/formatter.js", formatterCode],
        ["/project/pages/utils.js", utilsV1],
      ]);

      const hash1 = await computeDepsHash(
        "/project/pages/index.js",
        createGetContent(files1),
        "/project",
      );

      const files2 = new Map<string, string>([
        ["/project/pages/index.js", mainCode],
        ["/project/pages/formatter.js", formatterCode],
        ["/project/pages/utils.js", utilsV2],
      ]);

      const hash2 = await computeDepsHash(
        "/project/pages/index.js",
        createGetContent(files2),
        "/project",
      );

      expect(hash1).not.toBe(hash2);
    });

    it("should hash dependencies stored as compiled framework .src files", async () => {
      const entryPath = "/framework/dist/framework-src/react/context/index.tsx.src";
      const dependencyPath = "/framework/dist/framework-src/react/runtime/core.ts.src";
      const entryCode =
        `import { core } from "../runtime/core.ts";\nexport const context = core;\n`;

      const filesV1 = new Map<string, string>([
        [entryPath, entryCode],
        [dependencyPath, `export const core = "v1";\n`],
      ]);
      const filesV2 = new Map<string, string>([
        [entryPath, entryCode],
        [dependencyPath, `export const core = "v2";\n`],
      ]);

      const hash1 = await computeDepsHash(
        entryPath,
        createGetContent(filesV1),
        "/project",
      );
      const hash2 = await computeDepsHash(
        entryPath,
        createGetContent(filesV2),
        "/project",
      );

      expect(hash1).not.toBe(hash2);
    });

    it("should reuse cached content for overlapping dependency graphs", async () => {
      const files = new Map<string, string>([
        [
          "/project/pages/a.js",
          `import { shared } from "../components/shared.ts";\nexport const a = shared;\n`,
        ],
        [
          "/project/pages/b.js",
          `import { shared } from "../components/shared.ts";\nexport const b = shared;\n`,
        ],
        ["/project/components/shared.js", "export const shared = 1;\n"],
      ]);
      const reads = new Map<string, number>();
      const cache = createDependencyHashCache();

      const getContent = (path: string): Promise<string> => {
        reads.set(path, (reads.get(path) ?? 0) + 1);
        return createGetContent(files)(path);
      };

      await computeDepsHash("/project/pages/a.js", getContent, "/project", cache);
      await computeDepsHash("/project/pages/b.js", getContent, "/project", cache);

      expect(reads.get("/project/components/shared.js")).toBe(1);
    });

    it("re-scans a dependency whose read failed transiently", async () => {
      const files = new Map<string, string>([
        [
          "/project/pages/a.js",
          `import { shared } from "../components/shared.ts";\nexport const a = shared;\n`,
        ],
        [
          "/project/pages/b.js",
          `import { shared } from "../components/shared.ts";\nexport const b = shared;\n`,
        ],
        ["/project/components/shared.js", "export const shared = 1;\n"],
      ]);
      const cache = createDependencyHashCache();
      let sharedReadable = false;

      const getContent = (path: string): Promise<string> => {
        if (path === "/project/components/shared.js" && !sharedReadable) {
          return Promise.reject(new Error("EBUSY mid-write"));
        }
        return createGetContent(files)(path);
      };

      // The shared module is unreadable while a.js is traversed. A transient read
      // failure must not be cached as a completed module, otherwise b.js keeps an
      // empty dependency hash for it until the process restarts.
      await assertRejects(
        () => computeDepsHash("/project/pages/a.js", getContent, "/project", cache),
        Error,
        "EBUSY mid-write",
      );
      expect(cache.completedModules.has("/project/pages/a.js")).toBe(false);
      sharedReadable = true;

      const hash = await computeDepsHash("/project/pages/b.js", getContent, "/project", cache);
      const expected = await computeDepsHash(
        "/project/pages/b.js",
        createGetContent(files),
        "/project",
      );

      expect(hash).toBe(expected);
    });

    it("recomputes changed files and their dependents after explicit invalidation", async () => {
      const files = new Map<string, string>([
        [
          "/project/pages/index.js",
          `import { helper } from "./helper.ts";\nexport default helper;\n`,
        ],
        ["/project/pages/helper.js", "export const helper = 'v1';\n"],
      ]);
      const cache = createDependencyHashCache();

      const hash1 = await computeDepsHash(
        "/project/pages/index.js",
        createGetContent(files),
        "/project",
        cache,
      );

      files.set("/project/pages/helper.js", "export const helper = 'v2';\n");
      const invalidated = invalidateDependencyHashCache(cache, ["/project/pages/helper.js"]);
      const hash2 = await computeDepsHash(
        "/project/pages/index.js",
        createGetContent(files),
        "/project",
        cache,
      );

      expect(invalidated).toBe(2);
      expect(hash2).not.toBe(hash1);
    });

    it("does not deadlock concurrent roots with circular local imports in one cache", async () => {
      const files = new Map<string, string>([
        ["/project/pages/a.js", `import { b } from "./b.ts"; export const a = b;`],
        ["/project/pages/b.js", `import { a } from "./a.ts"; export const b = a;`],
      ]);
      const reads = new Map<string, number>();
      const cache = createDependencyHashCache();

      const getContent = async (path: string): Promise<string> => {
        reads.set(path, (reads.get(path) ?? 0) + 1);
        await Promise.resolve();
        return createGetContent(files)(path);
      };

      let timeout: ReturnType<typeof setTimeout> | undefined;
      const hashes = await Promise.race([
        Promise.all([
          computeDepsHash("/project/pages/a.js", getContent, "/project", cache),
          computeDepsHash("/project/pages/b.js", getContent, "/project", cache),
        ]),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(
            () => reject(new Error("timed out waiting for dependency hashes")),
            100,
          );
        }),
      ]).finally(() => {
        if (timeout !== undefined) clearTimeout(timeout);
      });

      expect(hashes[0]).toBe(hashes[1]);
      expect(reads.get("/project/pages/a.js")).toBe(1);
      expect(reads.get("/project/pages/b.js")).toBe(1);
    });
  });

  describe("computeConfigHash", () => {
    it("should produce different hash for different react version", async () => {
      const hash1 = await computeConfigHash({
        reactVersion: "19.0.0",
        jsxImportSource: "react",
        dev: true,
      });

      const hash2 = await computeConfigHash({
        reactVersion: "19.1.0",
        jsxImportSource: "react",
        dev: true,
      });

      expect(hash1).not.toBe(hash2);
    });

    it("should produce same hash for same config", async () => {
      const config = {
        reactVersion: "19.0.0",
        jsxImportSource: "react",
        dev: true,
        studioEmbed: false,
      };

      const hash1 = await computeConfigHash(config);
      const hash2 = await computeConfigHash(config);

      expect(hash1).toBe(hash2);
    });

    it("should produce different hash for dev vs production", async () => {
      const hash1 = await computeConfigHash({ dev: true });
      const hash2 = await computeConfigHash({ dev: false });

      expect(hash1).not.toBe(hash2);
    });
  });

  describe("buildTransformCacheKey with dependency tracking", () => {
    it("should include depsHash in cache key when provided", () => {
      const key = buildTransformCacheKey("file.tsx", "content123", false, false, {
        depsHash: "abcdef0123456789",
        projectId: "proj1",
      });

      expect(key).toContain("deps:abcdef01");
    });

    it("should include configHash in cache key when provided", () => {
      const key = buildTransformCacheKey("file.tsx", "content123", false, false, {
        configHash: "cfg1234567890abc",
        projectId: "proj1",
      });

      expect(key).toContain("cfg:cfg12345");
    });

    it("should produce different keys when depsHash differs", () => {
      const key1 = buildTransformCacheKey("file.tsx", "content123", false, false, {
        depsHash: "aaaa1111bbbb2222",
        projectId: "proj1",
      });

      const key2 = buildTransformCacheKey("file.tsx", "content123", false, false, {
        depsHash: "cccc3333dddd4444",
        projectId: "proj1",
      });

      expect(key1).not.toBe(key2);
    });

    it("should produce different keys when configHash differs", () => {
      const key1 = buildTransformCacheKey("file.tsx", "content123", false, false, {
        configHash: "aaaa1111bbbb2222",
        projectId: "proj1",
      });

      const key2 = buildTransformCacheKey("file.tsx", "content123", false, false, {
        configHash: "cccc3333dddd4444",
        projectId: "proj1",
      });

      expect(key1).not.toBe(key2);
    });

    it("should work without dependency tracking (backward compatible)", () => {
      const key = buildTransformCacheKey("file.tsx", "content123", false, false);

      expect(key).not.toContain("deps:");
      expect(key).not.toContain("cfg:");
      expect(key).toContain("file.tsx");
      expect(key).toContain("content123");
    });
  });
});
