import "#veryfront/schemas/_test-setup.ts";
import "../../transforms/plugins/__tests__/code-parser-setup.ts";

import type { VeryfrontConfig } from "#veryfront/config";
import { denoAdapter } from "#veryfront/platform/adapters/runtime/deno/index.ts";
import { getHostEnv, setEnv } from "#veryfront/platform/compat/process.ts";
import { RELEASE_ASSET_MANIFEST_ENV_FLAG } from "#veryfront/release-assets/constants.ts";
import {
  clearReleaseAssetManifestCache,
  registerManifestFetcherForRelease,
} from "#veryfront/release-assets/manifest-cache.ts";
import type { ReleaseAssetManifest } from "#veryfront/release-assets/manifest-schema.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import {
  appProject,
  buildRelease,
  type BuiltRelease,
  PAGES_PROJECT,
  registerBuildExtensions,
  requestModule,
} from "./page-module-imports.test-helpers.ts";
import { type BrowserModules, collectBrowserModules } from "./browser-modules.ts";
import { getBrowserModules, getReleaseManifestForPage } from "./project-browser-modules.ts";

const PAGE_FILES = [
  "components/Button.tsx",
  "components/Header.tsx",
  "components/Lazy.tsx",
  "components/app.tsx",
  "layouts/MainLayout.tsx",
  "lib/format.ts",
  "lib/theme.ts",
  "pages/index.tsx",
];
const OTHER_FILES = [
  "components/AdminReport.tsx",
  "lib/db.ts",
  "lib/row-types.ts",
  "lib/secrets.json",
  "server/dsn.ts",
];

function collect(
  files: Record<string, string>,
  config: VeryfrontConfig = {} as VeryfrontConfig,
  rscEnabled = false,
): Promise<BrowserModules> {
  return collectBrowserModules({
    sources: {
      paths: new Set(Object.keys(files)),
      read: (path) =>
        files[path] === undefined
          ? Promise.reject(new Error("missing"))
          : Promise.resolve(files[path]),
    },
    config,
    rscEnabled,
  });
}

async function collectPaths(...args: Parameters<typeof collect>): Promise<string[]> {
  return [...(await collect(...args)).paths].sort();
}

describe("modules that pages import", { sanitizeResources: false, sanitizeOps: false }, () => {
  let release: BuiltRelease;

  beforeAll(async () => {
    await registerBuildExtensions();
    release = await buildRelease({
      ...PAGES_PROJECT,
      files: Object.fromEntries(
        // Release builds do not support these two pages' JSON and computed imports.
        Object.entries(PAGES_PROJECT.files).filter(([path]) => path !== "pages/labels.tsx"),
      ),
    });
  });
  afterAll(async () => {
    clearReleaseAssetManifestCache();
    await release?.dispose();
  });

  it("builds only the files that pages load", () => {
    assertEquals(
      Object.keys(release.manifest.modules).sort(),
      [...PAGE_FILES, "components/Badge.tsx", "pages/notes.mdx"].sort(),
    );
    const uploads = release.uploads.join("\n");
    for (const kept of ["MARK_PAGE_VIEW", "MARK_MDX_VIEW", "MARK_LAYOUT", "MARK_LAZY"]) {
      assertStringIncludes(uploads, kept);
    }
    for (
      const removed of [
        "MARK_DB",
        "MARK_DSN",
        "MARK_PAGE_LOADER",
        "MARK_PAGE_CONSTANT",
        "MARK_MDX_LOADER",
        "MARK_MDX_CONSTANT",
        "MARK_TYPES_ONLY",
        "MARK_UNUSED_COMPONENT",
      ]
    ) assertEquals(uploads.includes(removed), false, removed);
  });

  for (const mode of ["production", "preview"] as const) {
    it(`serves the files that pages load (${mode})`, async () => {
      for (const path of PAGE_FILES) {
        assertEquals((await requestModule(release, path, mode)).status, 200, path);
      }
    });

    it(`does not serve other files (${mode})`, async () => {
      for (const path of OTHER_FILES) {
        const response = await requestModule(release, path, mode);
        assertEquals([path, response.status, response.body.includes("MARK_")], [path, 404, false]);
      }
    });

    it(`leaves the data function out of page code (${mode})`, async () => {
      for (const path of ["pages/index.tsx", "pages/notes.mdx"]) {
        const { status, body } = await requestModule(release, path, mode);
        assertEquals(status, 200, path);
        assertEquals(/MARK_\w+_(?:LOADER|CONSTANT)/.test(body), false, path);
      }
    });
  }

  it("limits a release that was built with more files", async () => {
    const earlier = {
      ...release,
      releaseId: `${release.releaseId}-earlier`,
    };
    const entry = release.manifest.modules["lib/format.ts"]!;
    const manifest: ReleaseAssetManifest = {
      ...release.manifest,
      releaseId: earlier.releaseId,
      builderVersion: "0.1.1290",
      modules: {
        ...release.manifest.modules,
        "lib/db.ts": entry,
        "server/dsn.ts": entry,
      },
    };
    registerManifestFetcherForRelease(
      earlier.releaseId,
      () => Promise.resolve({ state: "ready", manifest_version: 1, manifest }),
    );

    assertEquals((await requestModule(earlier, "lib/db.ts", "production")).status, 404);
    assertEquals(
      (await requestModule(earlier, "layouts/MainLayout.tsx", "production")).status,
      200,
    );

    const previous = getHostEnv(RELEASE_ASSET_MANIFEST_ENV_FLAG);
    setEnv(RELEASE_ASSET_MANIFEST_ENV_FLAG, "1");
    try {
      const forPage = await getReleaseManifestForPage(earlier.releaseId, {
        adapter: denoAdapter,
        projectDir: earlier.dir,
        projectId: earlier.projectId,
        config: earlier.project.config,
      });
      assertEquals(
        Object.keys(forPage!.modules).sort(),
        Object.keys(release.manifest.modules).sort(),
      );
      const withoutSources = await getReleaseManifestForPage(earlier.releaseId, {});
      assertEquals(withoutSources!.modules, {});
      assertEquals(withoutSources!.css, manifest.css);
    } finally {
      setEnv(RELEASE_ASSET_MANIFEST_ENV_FLAG, previous ?? "");
    }
  });

  it("names no files of a release whose builder kept data functions", async () => {
    const releaseId = `${release.releaseId}-old-builder`;
    const manifest = { ...release.manifest, releaseId, builderVersion: "0.1.1099" };
    registerManifestFetcherForRelease(
      releaseId,
      () => Promise.resolve({ state: "ready", manifest_version: 1, manifest }),
    );
    const previous = getHostEnv(RELEASE_ASSET_MANIFEST_ENV_FLAG);
    setEnv(RELEASE_ASSET_MANIFEST_ENV_FLAG, "1");
    try {
      const forPage = await getReleaseManifestForPage(releaseId, {
        adapter: denoAdapter,
        projectDir: release.dir,
        projectId: release.projectId,
        config: release.project.config,
      });
      assertEquals(forPage!.modules, {});
    } finally {
      setEnv(RELEASE_ASSET_MANIFEST_ENV_FLAG, previous ?? "");
    }
  });

  it("follows JSON and computed imports", async () => {
    assertEquals(
      await collectPaths(PAGES_PROJECT.files, PAGES_PROJECT.config),
      [
        ...PAGE_FILES,
        "components/Badge.tsx",
        "components/app.css",
        "lib/labels.json",
        "pages/labels.tsx",
        "pages/notes.mdx",
        "widgets/chart.tsx",
      ].sort(),
    );
  });

  it("follows computed imports of files that the same code names", async () => {
    assertEquals(
      await collectPaths({
        "pages/index.tsx": [
          `const tabs = { a: "../tabs/A.js", b: "@/tabs/B" };`,
          `export default ({ tab }) => <i onClick={() => import(tabs[tab])} />;`,
        ].join("\n"),
        "pages/plain.tsx": `export default () => <a title="../lib/db">MARK</a>;`,
        "pages/worker.tsx":
          `export default () => new Worker(new URL("../lib/worker.ts", import.meta.url));`,
        "tabs/A.tsx": `export default () => null;`,
        "tabs/B.tsx": `export default () => null;`,
        "tabs/C.tsx": `export default () => null;`,
        "lib/db.ts": `export const db = 1;`,
        "lib/worker.ts": `self.onmessage = () => {};`,
      }),
      [
        "lib/worker.ts",
        "pages/index.tsx",
        "pages/plain.tsx",
        "pages/worker.tsx",
        "tabs/A.tsx",
        "tabs/B.tsx",
      ],
    );
  });

  it("follows import aliases", async () => {
    assertEquals(
      await collectPaths({
        "deno.json": `{"imports":{"#ui/":"@/ui/"}}`,
        "pages/index.tsx":
          `import A from "#ui/A"; import b from "$b"; export default () => <A b={b} />;`,
        "ui/A.tsx": `export default () => null;`,
        "ui/B.ts": `export default 1;`,
        "ui/C.ts": `export default 1;`,
      }, { resolve: { importMap: { imports: { "$b": "@/ui/B.ts" } } } } as VeryfrontConfig),
      ["pages/index.tsx", "ui/A.tsx", "ui/B.ts"],
    );
  });

  it("includes layouts that pages name", async () => {
    const layout = `export default ({ children }) => children;`;
    assertEquals(
      await collectPaths({
        "pages/a.mdx": `---\nlayout: Docs\n---\n# A`,
        "pages/b.tsx": `export const layout = "Wide"; export default () => null;`,
        "pages/blog/layout.tsx": layout,
        "layouts/Docs.tsx": layout,
        "layouts/Other.tsx": layout,
        "components/WideLayout.tsx": layout,
      }),
      [
        "components/WideLayout.tsx",
        "layouts/Docs.tsx",
        "pages/a.mdx",
        "pages/b.tsx",
        "pages/blog/layout.tsx",
      ],
    );
  });

  it("ignores imports in MDX code blocks", async () => {
    assertEquals(
      await collectPaths({
        "pages/a.mdx":
          "import B from '@/ui/B'\n\n# A\n\n```ts\nimport { query } from '@/lib/db'\n```\n\n<B />",
        "ui/B.tsx": `export default () => null;`,
        "lib/db.ts": `export const query = 1;`,
      }),
      ["pages/a.mdx", "ui/B.tsx"],
    );
  });

  it("starts at client components when server components are on", async () => {
    assertEquals(
      await collectPaths(appProject(true).files, appProject(true).config, true),
      ["components/Counter.tsx", "lib/step.ts"],
    );
  });

  it("includes the whole page when server components are off", async () => {
    assertEquals(
      await collectPaths(appProject(false).files, appProject(false).config, false),
      ["app/layout.tsx", "app/page.tsx", "components/Counter.tsx", "lib/db.ts", "lib/step.ts"],
    );
  });

  it("reports files that could not be read", async () => {
    const files = { "pages/index.tsx": `import "../lib/a"; export default () => null;` };
    const result = await collectBrowserModules({
      sources: {
        paths: new Set(["pages/index.tsx", "lib/a.ts"]),
        read: (path) =>
          path === "pages/index.tsx"
            ? Promise.resolve(files[path])
            : Promise.reject(new Error("unavailable")),
      },
      rscEnabled: false,
    });
    assertEquals(result.complete, false);
  });

  it("returns no list when the project files can't be listed", async () => {
    const adapter = {
      ...denoAdapter,
      fs: { getUnderlyingAdapter: () => ({ getAllSourceFiles: () => Promise.resolve([]) }) },
    } as unknown as typeof denoAdapter;
    assertEquals(
      await getBrowserModules({ adapter, projectDir: "/project", projectId: "unlisted" }),
      null,
    );
  });

  it("lists the files again when the request that started the list fails", async () => {
    let lists = 0;
    const adapter = {
      ...denoAdapter,
      fs: {
        readFile: () => Promise.resolve(`export default () => null;`),
        getUnderlyingAdapter: () => ({
          getAllSourceFiles: () =>
            lists++ === 0
              ? Promise.reject(new Error("cancelled"))
              : Promise.resolve([{ path: "pages/index.tsx" }]),
        }),
      },
    } as unknown as typeof denoAdapter;
    const scope = { adapter, projectDir: "/project", projectId: "cancelled" };
    const [first, second] = await Promise.all([getBrowserModules(scope), getBrowserModules(scope)]);
    assertEquals([first, [...second!.paths]], [null, ["pages/index.tsx"]]);
  });

  it("follows an edit in a preview", async () => {
    const files: Record<string, string> = {
      "pages/index.tsx": `export default () => null;`,
      "lib/a.ts": `export const a = 1;`,
    };
    let version = 1;
    let lists = 0;
    const adapter = {
      ...denoAdapter,
      fs: {
        getSourceSnapshotVersion: () => version,
        readFile: (path: string) => Promise.resolve(files[path.replace("/project/", "")]),
        getUnderlyingAdapter: () => ({
          getAllSourceFiles: () => {
            lists++;
            return Promise.resolve(Object.keys(files).map((path) => ({ path })));
          },
        }),
      },
    } as unknown as typeof denoAdapter;
    const scope = { adapter, projectDir: "/project", projectId: "edited" };
    const has = async () => (await getBrowserModules(scope, "lib/a.ts"))!.paths.has("lib/a.ts");

    assertEquals([await has(), await has(), lists], [false, false, 1]);
    files["pages/index.tsx"] = `import { a } from "../lib/a"; export default () => a;`;
    version++;
    assertEquals([await has(), lists], [true, 2]);
  });
});
