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
import { listProjectPageFiles } from "#veryfront/rendering/page-resolution/project-page-files.ts";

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
