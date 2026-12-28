import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { appRouteExists, getAppRouteEntity } from "./app-route-resolver.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";

function createMockAdapter(
  files: Map<string, string>,
  dirs: Set<string> = new Set(),
): RuntimeAdapter {
  const allPaths = () => [...files.keys(), ...dirs];

  return {
    fs: {
      symlinkSemantics: "none",
      readFile: (path: string) => {
        const content = files.get(path);
        if (content === undefined) {
          return Promise.reject(Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" }));
        }
        return Promise.resolve(content);
      },
      readFileBytesWithinLimit: (path: string, byteLimit: number) => {
        const content = files.get(path);
        if (content === undefined) {
          return Promise.reject(Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" }));
        }
        const bytes = new TextEncoder().encode(content);
        if (bytes.byteLength > byteLimit) {
          return Promise.reject(new RangeError(`File exceeds ${byteLimit} bytes`));
        }
        return Promise.resolve(bytes);
      },
      stat: (path: string) => {
        if (files.has(path)) {
          return Promise.resolve({ isFile: true, isDirectory: false });
        }
        if (dirs.has(path)) {
          return Promise.resolve({ isFile: false, isDirectory: true });
        }
        return Promise.reject(
          Object.assign(new Error(`Not found: ${path}`), { code: "ENOENT" }),
        );
      },
      readDir: (path: string) =>
        (async function* () {
          const prefix = path.endsWith("/") ? path : `${path}/`;
          const seen = new Set<string>();

          for (const key of allPaths()) {
            if (!key.startsWith(prefix)) continue;

            const rest = key.slice(prefix.length);
            const name = rest.split("/")[0];
            if (!name || seen.has(name)) continue;

            seen.add(name);

            const full = `${prefix}${name}`;
            const isDir = dirs.has(full) || allPaths().some((k) => k.startsWith(`${full}/`));

            yield {
              name,
              isFile: files.has(full),
              isDirectory: isDir,
              isSymlink: false,
            };
          }
        })(),
      exists: (path: string) => Promise.resolve(files.has(path) || dirs.has(path)),
      writeFile: () => Promise.resolve(),
      remove: () => Promise.resolve(),
      mkdir: () => Promise.resolve(),
    },
    env: { get: () => undefined },
  } as unknown as RuntimeAdapter;
}

describe("rendering/app-route-resolver", () => {
  describe("getAppRouteEntity", () => {
    it("keeps group paths for layout lookup while matching public segments", async () => {
      const adapter = createMockAdapter(
        new Map([
          ["/project/app/(home)/page.mdx", "# Home"],
          ["/project/app/(one)/docs/(guide)/page.mdx", "# Guide"],
          ["/project/app/(two)/docs/[id]/(detail)/page.mdx", "# Detail"],
          ["/project/app/(three)/[id]/page.mdx", "# Fallback"],
        ]),
      );
      for (
        const [slug, expected] of [
          ["", "(home)"],
          ["docs", "(one)/docs/(guide)"],
          ["docs/7", "(two)/docs/[id]/(detail)"],
          ["7", "(three)/[id]"],
        ] as const
      ) {
        const page = await getAppRouteEntity("/project", slug, adapter);
        assertEquals(page?.entity.path, `/project/app/${expected}/page.mdx`);
        assertEquals(page?.entity.slug, slug);
      }
      assertEquals(await getAppRouteEntity("/project", "(two)/docs/7", adapter), null);
    });

    it("rejects equally specific pages across groups, including exact hits", async () => {
      for (
        const [first, second] of [
          ["(a)/plan", "(b)/plan"],
          ["plan", "(b)/plan"],
          ["(a)/[id]", "(b)/[name]"],
        ] as const
      ) {
        const adapter = createMockAdapter(
          new Map([
            [`/project/app/${first}/page.mdx`, "# First"],
            [`/project/app/${second}/page.mdx`, "# Second"],
          ]),
        );
        await assertRejects(
          () => getAppRouteEntity("/project", "plan", adapter),
          Error,
          "Multiple App Router pages",
        );
      }
    });

    it("does not expose the group path through a catch-all fallback", async () => {
      const adapter = createMockAdapter(
        new Map([
          ["/project/app/(team)/plan/page.mdx", "# Team plan"],
          ["/project/app/(team)/[...rest]/page.mdx", "# Other"],
          ["/project/app/items/[id]/page.mdx", "# Item"],
        ]),
      );
      assertEquals(await getAppRouteEntity("/project", "(team)/plan", adapter), null);
      assertEquals(
        (await getAppRouteEntity("/project", "items/(team)", adapter))?.entity.content,
        "# Item",
      );
      assertEquals(
        (await getAppRouteEntity("/project", "foo/bar", adapter))?.entity.content,
        "# Other",
      );
    });

    it("matches the most specific complete route across groups", async () => {
      const adapter = createMockAdapter(
        new Map([
          ["/project/app/(team)/[id]/page.mdx", "# Member"],
          ["/project/app/(other)/help/faq/page.mdx", "# FAQ"],
        ]),
      );
      assertEquals(
        (await getAppRouteEntity("/project", "help", adapter))?.entity.content,
        "# Member",
      );
      assertEquals(
        (await getAppRouteEntity("/project", "help/faq", adapter))?.entity.content,
        "# FAQ",
      );
    });

    it("preserves exact pages when conflict discovery reaches a directory limit", async () => {
      const page = "/project/app/blog/p5/page.mdx";
      const adapter = createMockAdapter(
        new Map([[page, "# Exact"]]),
        new Set(Array.from({ length: 2100 }, (_, i) => `/project/app/blog/p${i}`)),
      );
      assertEquals((await getAppRouteEntity("/project", "blog/p5", adapter))?.entity.path, page);
      assertEquals(await appRouteExists("/project", "blog/p5", adapter), true);
      await assertRejects(
        () => getAppRouteEntity("/project", "blog/missing", adapter),
        Error,
        "Route directory entries exceed",
      );
    });

    it("preserves ordinary directory precedence when an unrelated group exists", async () => {
      const files = new Map([
        ["/project/app/plan/settings/page.mdx", "# Settings"],
        ["/project/app/[id]/page.mdx", "# Member"],
      ]);
      assertEquals(await getAppRouteEntity("/project", "plan", createMockAdapter(files)), null);
      files.set("/project/app/(marketing)/about/page.mdx", "# About");
      assertEquals(await getAppRouteEntity("/project", "plan", createMockAdapter(files)), null);
    });

    it("should resolve an exact page.mdx match", async () => {
      const files = new Map([
        ["/project/app/page.mdx", "---\ntitle: Home\n---\n# Hello"],
      ]);
      const adapter = createMockAdapter(files);

      const result = await getAppRouteEntity("/project", "", adapter);
      assertEquals(result !== null, true);
      assertEquals(result?.entity.slug, "");
      assertEquals(result?.entity.type, "page");
    });

    it("should resolve a nested page", async () => {
      const files = new Map([
        ["/project/app/about/page.mdx", "---\ntitle: About\n---\nAbout page"],
      ]);
      const adapter = createMockAdapter(files);

      const result = await getAppRouteEntity("/project", "about", adapter);
      assertEquals(result !== null, true);
      assertEquals(result?.entity.slug, "about");
    });

    it("opens a directory's index file at the directory", async () => {
      const page = "export default () => null;";
      const adapter = createMockAdapter(
        new Map([["/project/app/index.tsx", page], ["/project/app/deep/index.tsx", page]]),
        new Set(["/project/app", "/project/app/deep"]),
      );

      for (const slug of ["", "deep"]) {
        assertExists(await getAppRouteEntity("/project", slug, adapter), slug);
      }
      assertEquals(await getAppRouteEntity("/project", "deep/index", adapter), null);
    });

    it("should resolve .tsx page files", async () => {
      const files = new Map([
        ["/project/app/dashboard/page.tsx", `export default function Dashboard() {}`],
      ]);
      const adapter = createMockAdapter(files);

      const result = await getAppRouteEntity("/project", "dashboard", adapter);
      assertEquals(result !== null, true);
      assertEquals(result?.entity.slug, "dashboard");
    });

    it("should return null for non-existent routes", async () => {
      const adapter = createMockAdapter(new Map());

      const result = await getAppRouteEntity("/project", "nonexistent", adapter);
      assertEquals(result, null);
    });

    it("should extract frontmatter from MDX files", async () => {
      const files = new Map([
        ["/project/app/page.mdx", "---\ntitle: My Page\ndescription: A test\n---\n# Content"],
      ]);
      const adapter = createMockAdapter(files);

      const result = await getAppRouteEntity("/project", "", adapter);
      assertEquals(result !== null, true);
      assertEquals(result?.entity.frontmatter?.title, "My Page");
      assertEquals(result?.entity.frontmatter?.description, "A test");
    });

    it("should handle pages without frontmatter", async () => {
      const files = new Map([
        ["/project/app/page.mdx", "# No frontmatter here"],
      ]);
      const adapter = createMockAdapter(files);

      const result = await getAppRouteEntity("/project", "", adapter);
      assertEquals(result !== null, true);
      assertEquals(result?.entity.content, "# No frontmatter here");
    });

    it("should prefer page.mdx over page.tsx", async () => {
      const files = new Map([
        ["/project/app/page.mdx", "---\ntitle: MDX\n---\nMDX content"],
        ["/project/app/page.tsx", `export default function Page() {}`],
      ]);
      const adapter = createMockAdapter(files);

      const result = await getAppRouteEntity("/project", "", adapter);
      assertEquals(result !== null, true);
      assertEquals(result?.entity.path.endsWith("page.mdx"), true);
    });

    it("should resolve dynamic route segments", async () => {
      const files = new Map([
        ["/project/app/blog/[slug]/page.mdx", "---\ntitle: Blog Post\n---\nPost"],
      ]);
      const dirs = new Set([
        "/project/app",
        "/project/app/blog",
        "/project/app/blog/[slug]",
      ]);
      const adapter = createMockAdapter(files, dirs);

      const result = await getAppRouteEntity("/project", "blog/hello-world", adapter);
      assertEquals(result !== null, true);
      assertEquals(result?.entity.slug, "blog/hello-world");
    });

    it("names the page file that exists when reads fall back to a sibling extension", async () => {
      const files = new Map([
        ["/project/app/items/[id]/page.tsx", "export default function Page() { return null; }"],
      ]);
      const dirs = new Set([
        "/project/app",
        "/project/app/items",
        "/project/app/items/[id]",
      ]);
      const adapter = createMockAdapter(files, dirs);
      // Published-source adapters answer a read for a missing extension with
      // the sibling file that does exist.
      const readExact = adapter.fs.readFileBytesWithinLimit!;
      adapter.fs.readFileBytesWithinLimit = (path: string, byteLimit: number) => {
        const exact = files.has(path) ? path : path.replace(/\.(mdx|md|jsx|ts|js)$/, ".tsx");
        return readExact(exact, byteLimit);
      };

      const result = await getAppRouteEntity("/project", "items/42", adapter);

      assertEquals(result?.entity.path, "/project/app/items/[id]/page.tsx");
      assertEquals(result?.entity.slug, "items/42");
    });

    it("keeps the extension priority among page files in one dynamic directory", async () => {
      const files = new Map([
        ["/project/app/items/[id]/page.tsx", "export default function Page() { return null; }"],
        ["/project/app/items/[id]/page.mdx", "# Item"],
      ]);
      const dirs = new Set([
        "/project/app",
        "/project/app/items",
        "/project/app/items/[id]",
      ]);
      const adapter = createMockAdapter(files, dirs);

      const result = await getAppRouteEntity("/project", "items/42", adapter);

      assertEquals(result?.entity.path, "/project/app/items/[id]/page.mdx");
    });

    it("resolves a nested optional catch-all page at its terminal directory", async () => {
      const files = new Map([
        ["/project/app/docs/[[...slug]]/page.mdx", "---\ntitle: Docs\n---\nDocs page"],
      ]);
      const dirs = new Set([
        "/project/app",
        "/project/app/docs",
        "/project/app/docs/[[...slug]]",
      ]);
      const adapter = createMockAdapter(files, dirs);

      const docs = await getAppRouteEntity("/project", "docs", adapter);
      const nestedDocs = await getAppRouteEntity("/project", "docs/a", adapter);

      assertEquals(docs?.entity.slug, "docs");
      assertEquals(nestedDocs?.entity.slug, "docs/a");
    });

    it("rejects traversal slugs before consulting the filesystem", async () => {
      const adapter = createMockAdapter(new Map());
      let resolveCalls = 0;
      adapter.fs.resolveFile = () => {
        resolveCalls++;
        return Promise.resolve("/outside/page.mdx");
      };

      assertEquals(
        await getAppRouteEntity("/project", "../../outside", adapter),
        null,
      );
      assertEquals(resolveCalls, 0);
    });

    it("does not read an adapter-resolved page outside the App Router root", async () => {
      const adapter = createMockAdapter(new Map());
      let reads = 0;
      adapter.fs.resolveFile = () => Promise.resolve("/outside/page.mdx");
      adapter.fs.readFileBytesWithinLimit = () => {
        reads++;
        return Promise.resolve(new TextEncoder().encode("# Secret"));
      };

      assertEquals(await getAppRouteEntity("/project", "about", adapter), null);
      assertEquals(reads, 0);
    });

    it("preserves adapter read failures instead of reporting a missing page", async () => {
      const outage = Object.freeze({ code: "ENOENT", detail: "remote source unavailable" });
      const adapter = createMockAdapter(new Map());
      adapter.fs.resolveFile = (path: string) =>
        Promise.resolve(path.endsWith("/page") ? `${path}.mdx` : null);
      adapter.fs.readFileBytesWithinLimit = () => Promise.reject(outage);

      let caught: unknown;
      try {
        await getAppRouteEntity("/project", "about", adapter);
      } catch (error) {
        caught = error;
      }
      assertEquals(caught === outage, true);
    });

    it("preserves adapter directory failures during dynamic discovery", async () => {
      const outage = Object.freeze({ code: "ENOENT", detail: "directory service unavailable" });
      const adapter = createMockAdapter(new Map());
      adapter.fs.readDir = () => ({
        [Symbol.asyncIterator]() {
          return {
            next: () => Promise.reject(outage),
          };
        },
      });

      let caught: unknown;
      try {
        await getAppRouteEntity("/project", "article", adapter);
      } catch (error) {
        caught = error;
      }
      assertEquals(caught === outage, true);
    });

    it("does not treat file-suffixed names as dynamic route directories", async () => {
      const files = new Map([
        ["/project/app/[id].tsx/page.tsx", "export default function Page() {}"],
      ]);
      const dirs = new Set(["/project/app", "/project/app/[id].tsx"]);

      assertEquals(
        await getAppRouteEntity("/project", "article", createMockAdapter(files, dirs)),
        null,
      );
    });

    it("uses the bounded reader and never the raw text reader", async () => {
      const adapter = createMockAdapter(
        new Map([
          ["/project/app/page.mdx", "# Page"],
        ]),
      );
      let rawReads = 0;
      adapter.fs.readFile = () => {
        rawReads++;
        return Promise.resolve("# Unbounded page");
      };

      const result = await getAppRouteEntity("/project", "", adapter);

      assertEquals(result?.entity.content, "# Page");
      assertEquals(rawReads, 0);
    });

    it("binds link-resolving App Router reads to the App root snapshot", async () => {
      const adapter = createMockAdapter(new Map());
      Reflect.deleteProperty(adapter.fs, "symlinkSemantics");
      let boundedReads = 0;
      const snapshotCalls: Array<[string, string, number]> = [];
      adapter.fs.readFileBytesWithinLimit = () => {
        boundedReads++;
        return Promise.resolve(new TextEncoder().encode("# Unbound"));
      };
      adapter.fs.readFileSnapshotWithinLimit = (
        path: string,
        root: string,
        byteLimit: number,
      ) => {
        snapshotCalls.push([path, root, byteLimit]);
        return Promise.resolve(new TextEncoder().encode("# Bound"));
      };

      const result = await getAppRouteEntity("/project", "", adapter);

      assertEquals(result?.entity.content, "# Bound");
      assertEquals(boundedReads, 0);
      assertEquals(snapshotCalls.length, 1);
      assertEquals(snapshotCalls[0]?.[0], "/project/app/page.mdx");
      assertEquals(snapshotCalls[0]?.[1], "/project/app");
      assertEquals(Number(snapshotCalls[0]?.[2]) > 0, true);
    });

    it("should convert boolean layout frontmatter to string", async () => {
      const files = new Map([
        ["/project/app/page.mdx", "---\nlayout: true\n---\nContent"],
      ]);
      const adapter = createMockAdapter(files);

      const result = await getAppRouteEntity("/project", "", adapter);
      assertEquals(result !== null, true);
      assertEquals(result?.entity.frontmatter?.layout, "default");
    });

    it("should convert false layout to 'false' string", async () => {
      const files = new Map([
        ["/project/app/page.mdx", "---\nlayout: false\n---\nContent"],
      ]);
      const adapter = createMockAdapter(files);

      const result = await getAppRouteEntity("/project", "", adapter);
      assertEquals(result !== null, true);
      assertEquals(result?.entity.frontmatter?.layout, "false");
    });

    it("should use custom appDirName", async () => {
      const files = new Map([
        ["/project/pages/page.mdx", "---\ntitle: Custom\n---\nCustom dir"],
      ]);
      const adapter = createMockAdapter(files);

      const result = await getAppRouteEntity("/project", "", adapter, "pages");
      assertEquals(result !== null, true);
    });

    it("rejects traversing or absolute app directories before consulting the filesystem", async () => {
      const files = new Map([
        ["/project/app/page.mdx", "---\ntitle: Home\n---\n# Hello"],
      ]);
      const adapter = createMockAdapter(files);
      let reads = 0;
      const boundedReader = adapter.fs.readFileBytesWithinLimit;
      assertExists(
        boundedReader,
        "the mock adapter must expose readFileBytesWithinLimit for the read counter to observe",
      );
      const readBounded = boundedReader.bind(adapter.fs);
      adapter.fs.readFileBytesWithinLimit = (path: string, byteLimit: number) => {
        reads++;
        return readBounded(path, byteLimit);
      };

      assertEquals(
        await getAppRouteEntity("/project", "", adapter, "../outside"),
        null,
        "a traversing directories.app value must not resolve an App Router root",
      );
      assertEquals(
        await getAppRouteEntity("/project", "", adapter, "a/../../b"),
        null,
        "a nested traversal in directories.app must not resolve an App Router root",
      );
      assertEquals(
        await getAppRouteEntity("/project", "", adapter, "/etc"),
        null,
        "an absolute directories.app value must be rejected",
      );
      assertEquals(
        await getAppRouteEntity("/project", "", adapter, "app\\win"),
        null,
        "a backslash directories.app value must be rejected",
      );
      assertEquals(reads, 0, "a rejected app directory must never reach the filesystem");

      assertEquals(
        (await getAppRouteEntity("/project", "", adapter, "./app"))?.entity.type,
        "page",
        "a leading ./ in directories.app must still resolve the App Router root",
      );
    });

    it("resolves a missing intermediate App Router directory to a 404", async () => {
      const adapter = createMockAdapter(new Map());
      adapter.fs.readDir = () => ({
        [Symbol.asyncIterator]() {
          return {
            next: () =>
              Promise.reject(
                Object.assign(new Error("ENOENT: no such directory"), { code: "ENOENT" }),
              ),
          };
        },
      });

      assertEquals(
        await getAppRouteEntity("/project", "blog/post", adapter),
        null,
        "a missing intermediate App Router directory must resolve to a 404, not propagate as a 500",
      );
    });

    it("fails loudly when two dynamic directories match the same route segment", async () => {
      const files = new Map([
        ["/project/app/blog/[slug]/page.mdx", "---\ntitle: Slug\n---\nSlug"],
        ["/project/app/blog/[id]/page.mdx", "---\ntitle: Id\n---\nId"],
      ]);
      const dirs = new Set([
        "/project/app",
        "/project/app/blog",
        "/project/app/blog/[slug]",
        "/project/app/blog/[id]",
      ]);
      const adapter = createMockAdapter(files, dirs);

      await assertRejects(
        () => getAppRouteEntity("/project", "blog/x", adapter),
        Error,
        "Multiple dynamic App Router directories match the same route segment",
      );
    });

    it("fails loudly when two optional catch-all directories match the same route", async () => {
      const files = new Map([
        ["/project/app/docs/[[...rest]]/page.mdx", "---\ntitle: Rest\n---\nRest"],
        ["/project/app/docs/[[...all]]/page.mdx", "---\ntitle: All\n---\nAll"],
      ]);
      const dirs = new Set([
        "/project/app",
        "/project/app/docs",
        "/project/app/docs/[[...rest]]",
        "/project/app/docs/[[...all]]",
      ]);
      const adapter = createMockAdapter(files, dirs);

      await assertRejects(
        () => getAppRouteEntity("/project", "docs", adapter),
        Error,
        "Multiple optional catch-all App Router directories match the same route",
      );
    });

    it("should handle malformed frontmatter gracefully", async () => {
      const files = new Map([
        ["/project/app/page.mdx", "---\ninvalid: yaml: : :\n---\n# Content"],
      ]);
      const adapter = createMockAdapter(files);

      const result = await getAppRouteEntity("/project", "", adapter);
      assertEquals(result !== null, true);
    });

    it("should resolve file-extension pages (e.g., about.mdx)", async () => {
      const files = new Map([
        ["/project/app/about.mdx", "---\ntitle: About\n---\nAbout page"],
      ]);
      const adapter = createMockAdapter(files);

      const result = await getAppRouteEntity("/project", "about", adapter);
      assertEquals(result !== null, true);
    });
  });
});
