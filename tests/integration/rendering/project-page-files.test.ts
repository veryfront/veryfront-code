import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { mkdir, withTempDir, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { symlink } from "node:fs/promises";
import { dirname, join, relative } from "#veryfront/compat/path/index.ts";
import type { VeryfrontConfig } from "#veryfront/config";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { runtime } from "#veryfront/platform/adapters/detect.ts";
import { PageResolver } from "#veryfront/rendering/page-resolution/page-resolver.ts";
import {
  findProjectPageFile,
  listProjectPageFiles,
} from "#veryfront/rendering/page-resolution/project-page-files.ts";

async function withProject(
  files: string[],
  run: (projectDir: string, adapter: RuntimeAdapter) => Promise<void>,
): Promise<void> {
  await withTempDir(async (projectDir) => {
    for (const file of files) {
      await mkdir(dirname(join(projectDir, file)), { recursive: true });
      await writeTextFile(join(projectDir, file), "export default function Page() {}\n");
    }
    await run(projectDir, await runtime.get());
  });
}

const PAGES = [
  "pages/404.tsx",
  "pages/[...path].tsx",
  "pages/about.mdx",
  "pages/blog/[slug].tsx",
  "pages/blog/index.tsx",
  "pages/index.tsx",
  "pages/shop/[[...filter]].jsx",
];
const APP_PAGES = [
  "app/(shop)/cart/page.tsx",
  "app/(shop)/items/[id]/page.tsx",
  "app/docs/[...path]/page.mdx",
  "app/page.tsx",
  "app/wiki/[[...path]]/page.md",
];

describe("rendering/page-resolution/project-page-files", () => {
  const cases = [
    {
      router: "pages",
      pages: PAGES,
      others: [
        "pages/_parts/card.tsx",
        "pages/about.test.tsx",
        "pages/api/hello.ts",
        "pages/blog/layout.tsx",
        "pages/types.d.ts",
        "pages/styles.css",
      ],
    },
    {
      router: "app",
      pages: APP_PAGES,
      others: [
        "app/@panel/page.tsx",
        "app/_parts/page.tsx",
        "app/docs/layout.tsx",
        "app/not-found.tsx",
        "app/utils.ts",
      ],
    },
  ] as const;

  for (const { router, pages, others } of cases) {
    it(`lists the pages of the ${router} folder with a slug that resolves to each`, async () => {
      await withProject([...pages, ...others], async (projectDir, adapter) => {
        const config = { router } as VeryfrontConfig;
        const resolver = new PageResolver({ projectDir, config, adapter });
        const listed = await listProjectPageFiles({ projectDir, adapter, config });
        assertEquals(listed.map(({ path }) => relative(projectDir, path)), [...pages]);
        for (const { path, slug } of listed) {
          assertEquals((await resolver.resolvePage(slug)).entity.path, path);
        }
        // Asked for one by one, each file has the same answer.
        const input = { projectDir, adapter, config };
        const found = [];
        for (const file of [...pages, ...others, "elsewhere.tsx"]) {
          found.push(...await findProjectPageFile(input, join(projectDir, file)));
        }
        assertEquals(found, listed);
      });
    });
  }

  it("lists both folders when the project does not name its router", async () => {
    await withProject([...PAGES, ...APP_PAGES], async (projectDir, adapter) => {
      const listed = await listProjectPageFiles({ projectDir, adapter, config: undefined });
      assertEquals(listed.length, PAGES.length + APP_PAGES.length);
    });
  });

  it("follows configured folders and lists nothing without them", async () => {
    await withProject(["src/site/index.tsx"], async (projectDir, adapter) => {
      const list = (pages: string) =>
        listProjectPageFiles({ projectDir, adapter, config: { directories: { pages } } });
      assertEquals((await list("src/site")).map(({ slug }) => slug), [""]);
      assertEquals(await list("elsewhere"), []);
    });
  });

  it("leaves out pages below a linked folder, and keeps linked files", async () => {
    await withProject(["pages/a/index.tsx", "lib/b/index.tsx"], async (projectDir, adapter) => {
      await symlink(join(projectDir, "lib/b"), join(projectDir, "pages/b"));
      await symlink(join(projectDir, "lib/b/index.tsx"), join(projectDir, "pages/a/c.tsx"));
      const input = { projectDir, adapter, config: undefined };
      const listed = await listProjectPageFiles(input);
      assertEquals(listed.map(({ slug }) => slug), ["a/c", "a"]);
      const found = [];
      for (const file of ["a/c.tsx", "a/index.tsx", "b/index.tsx"]) {
        found.push(...await findProjectPageFile(input, join(projectDir, "pages", file)));
      }
      assertEquals(found, listed);
    });
  });

  it("finds a page in a route folder that is a link below the other one", async () => {
    await withProject(["app/page.tsx", "lib/page.tsx"], async (projectDir, adapter) => {
      await symlink(join(projectDir, "lib"), join(projectDir, "app/linked"));
      const config = { directories: { pages: "app/linked" } };
      const input = { projectDir, adapter, config };
      const path = join(projectDir, "app/linked/page.tsx");
      const listed = await listProjectPageFiles(input);
      assertEquals(
        await findProjectPageFile(input, path),
        listed.filter((page) => page.path === path),
      );
      assertEquals(listed.length, 2);
    });
  });

  it("finds a page once for each route folder that it is in", async () => {
    await withProject(["app/page.tsx"], async (projectDir, adapter) => {
      const input = { projectDir, adapter, config: { directories: { pages: "app" } } };
      const listed = await listProjectPageFiles(input);
      assertEquals(listed.map(({ slug }) => slug), ["", "page"]);
      assertEquals(await findProjectPageFile(input, join(projectDir, "app/page.tsx")), listed);
    });
  });

  it("finds a page when real paths have backslashes", async () => {
    await withProject(["pages/a/index.tsx"], async (projectDir, adapter) => {
      const fs = Object.create(adapter.fs, {
        realPath: { value: (path: string) => Promise.resolve(path.replaceAll("/", "\\")) },
      });
      const input = {
        projectDir,
        adapter: { ...adapter, fs } as RuntimeAdapter,
        config: undefined,
      };
      const path = join(projectDir, "pages/a/index.tsx");
      assertEquals(await findProjectPageFile(input, path), [{ path, slug: "a" }]);
    });
  });

  it("lets other work go first before each folder and within a large one", async () => {
    const files = Array.from({ length: 250 }, (_, index) => `pages/blog/${index}.tsx`);
    await withProject(files, async (projectDir, adapter) => {
      const events: string[] = [];
      const first = Promise.withResolvers<void>();
      const readDir = adapter.fs.readDir.bind(adapter.fs);
      const fs = Object.create(adapter.fs, {
        readDir: {
          value: (path: string) => {
            events.push(`read ${relative(projectDir, path)}`);
            return readDir(path);
          },
        },
      });
      const listing = listProjectPageFiles({
        projectDir,
        adapter: { ...adapter, fs } as RuntimeAdapter,
        config: { router: "pages" } as VeryfrontConfig,
        giveWay: () => {
          events.push("give way");
          return first.promise;
        },
      });
      await Promise.resolve();
      assertEquals(events, ["give way"]);
      first.resolve();
      assertEquals((await listing).length, files.length);
      assertEquals(events, ["give way", "read pages", "give way", "read pages/blog", "give way"]);
    });
  });

  it("fails when a folder below the pages cannot be read", async () => {
    await withProject(PAGES, async (projectDir, adapter) => {
      const readDir = adapter.fs.readDir.bind(adapter.fs);
      const fs = Object.create(adapter.fs, {
        readDir: {
          value: (path: string) => {
            if (path.endsWith("blog")) {
              throw Object.assign(new Error("gone"), { code: "ENOENT" });
            }
            return readDir(path);
          },
        },
      });
      const broken = { ...adapter, fs } as RuntimeAdapter;
      await assertRejects(
        () => listProjectPageFiles({ projectDir, adapter: broken, config: undefined }),
        Error,
        "gone",
      );
    });
  });

  it("fails when a route folder is not inside the project", async () => {
    await withProject(["site/pages/index.tsx", "other/index.tsx"], async (folder, adapter) => {
      const projectDir = join(folder, "site");
      await symlink(join(folder, "other"), join(projectDir, "linked"));
      for (const pages of ["../other", "linked"]) {
        await assertRejects(
          () => listProjectPageFiles({ projectDir, adapter, config: { directories: { pages } } }),
          RangeError,
          "not inside the project",
        );
      }
    });
  });
});
