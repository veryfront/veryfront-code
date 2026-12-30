import "#veryfront/schemas/_test-setup.ts";
import "../../../src/transforms/plugins/__tests__/code-parser-setup.ts";

import type { VeryfrontConfig } from "#veryfront/config";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { denoAdapter } from "#veryfront/platform/adapters/runtime/deno/index.ts";
import { stop as stopEsbuild } from "#veryfront/platform/compat/esbuild.ts";
import {
  RELEASE_MODULE_RUNTIME_VERSION_PARAM,
  RELEASE_MODULE_VERSION_PARAM,
} from "#veryfront/release-assets/constants.ts";
import {
  clearReleaseAssetManifestCache,
  registerManifestFetcherForRelease,
} from "#veryfront/release-assets/manifest-cache.ts";
import type { ReleaseAssetManifest } from "#veryfront/release-assets/manifest-schema.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import {
  appProject,
  buildRelease,
  type BuiltRelease,
  PAGES_PROJECT,
  registerBuildExtensions,
  requestModule,
} from "./page-module-imports.test-helpers.ts";
import {
  type BrowserModules,
  collectBrowserModules,
} from "#veryfront/modules/server/browser-modules.ts";
import {
  bundleBrowserModuleWithMetadata,
  validateBrowserModuleBundle,
} from "#veryfront/server/shared/browser-module-bundler.ts";
import { serveModule } from "#veryfront/modules/server/module-server.ts";
import { parseImports } from "#veryfront/transforms/esm/lexer.ts";
import { compileContent } from "#veryfront/transforms/mdx/compiler/index.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { handleScriptPage } from "#veryfront/rendering/script-page-handling.ts";
import { VERSION } from "#veryfront/utils/version.ts";
import { FakeTime } from "#std/testing/time";
import {
  getBrowserModules,
  getReleaseManifestForPage,
} from "#veryfront/modules/server/project-browser-modules.ts";
import {
  createAdapter as createHostedAdapter,
  getAdapterTestTransport,
} from "#veryfront/platform/adapters/fs/veryfront/adapter.test-helpers.ts";
import {
  getCurrentRequestContext,
  runWithRequestContext,
} from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import { wrapFSAdapter } from "#veryfront/platform/adapters/fs/wrapper.ts";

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
  "AGENTS.md",
  "AGENTS.js",
  "knowledge/faq.md",
  "knowledge/faq.js",
  "agents/helper.md",
  "agents/helper.js",
  "skills/plan/SKILL.md",
  "skills/plan/SKILL.js",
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

describe("modules that pages import", () => {
  let release: BuiltRelease;

  beforeAll(async () => {
    await registerBuildExtensions();
    release = await buildRelease({
      ...PAGES_PROJECT,
      files: Object.fromEntries(
        // This page also has a computed import, which release builds do not support.
        Object.entries(PAGES_PROJECT.files).filter(([path]) => path !== "pages/labels.tsx"),
      ),
    });
  });
  afterAll(async () => {
    clearReleaseAssetManifestCache();
    await release?.dispose();
    await stopEsbuild();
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

  for (
    const [entry, prefix] of [
      ["pages/index.tsx", "../lib/"],
      ["app/page.tsx", "../lib/"],
      ["pages/index.tsx", "@/lib/"],
      ["app/page.tsx", "@/lib/"],
    ]
  ) {
    it(`publishes direct and transitive JSON imports for ${entry} via ${prefix}`, async () => {
      const built = await buildRelease({
        config: { experimental: { rsc: true } } as VeryfrontConfig,
        files: {
          [entry]: [
            entry.startsWith("app/") ? '"use client";' : "",
            `import labels from "${prefix}labels.json" with { type: "json" };`,
            `import { clicked } from "${prefix}texts.ts";`,
            "export default function Page() {",
            "  return <button onClick={e => e.currentTarget.textContent = clicked}>{labels.ok}</button>;",
            "}",
          ].join("\n"),
          "lib/labels.json": '{"ok":"Ready"}',
          "lib/texts.ts":
            `import table from "${
              prefix === "@/lib/" ? prefix : "./"
            }table.json" with { type: "json" }; ` +
            "export const clicked = table.clicked;",
          "lib/table.json": '{"clicked":"Clicked"}',
          "app/private/page.tsx":
            'import data from "../../lib/private.json" with { type: "json" }; ' +
            "export default () => <div>{data.label}</div>;",
          "lib/private.json": '{"label":"server only"}',
          "pages/ok.tsx": "export default () => null;",
        },
      });
      try {
        const paths = [entry, "lib/labels.json", "lib/texts.ts", "lib/table.json"];
        for (const path of paths) {
          assertEquals((await requestModule(built, path, "production")).status, 200, path);
        }
        assertEquals(built.manifest.routes["/"]?.modules.toSorted(), paths.toSorted());
        assertEquals((await requestModule(built, "lib/private.json", "production")).status, 404);
        assertEquals(built.uploads.some((text) => text.includes("server only")), false);
      } finally {
        await built.dispose();
      }
    });
  }

  for (const rsc of [true, false]) {
    it(`serves the files of App Router pages with other names (server components ${rsc ? "on" : "off"})`, async () => {
      const project = appProject(rsc);
      const { "app/page.tsx": page, ...files } = project.files;
      for (const path of ["app/about.tsx", "app/index.tsx", "app/about/index.tsx"]) {
        const depth = path.split("/").length - 1;
        const source = page!.replaceAll('"../', `"${"../".repeat(depth)}`);
        const named = await buildRelease({ ...project, files: { ...files, [path]: source } });
        try {
          for (const mode of ["production", "preview"] as const) {
            for (const file of ["components/Counter.tsx", "lib/step.ts"]) {
              const { status } = await requestModule(named, file, mode);
              assertEquals([path, mode, file, status], [path, mode, file, 200]);
            }
            const { status } = await requestModule(named, "lib/unused.ts", mode);
            assertEquals([path, mode, status], [path, mode, 404]);
          }
        } finally {
          await named.dispose();
        }
      }
    });
  }

  it("answers framework addresses only with framework files", async () => {
    for (const path of ["_veryfront/lib/report.js", "src/lib/report.js"]) {
      assertEquals([path, (await requestModule(release, path, "preview")).status], [path, 404]);
    }
  });

  it("follows an edit before the hosted file list is fetched again", async () => {
    const files: Record<string, string> = {
      "pages/index.tsx": `import { s } from "../lib/s"; export default () => s;`,
      "lib/s.ts": `export const s = 1;`,
    };
    const adapter = createHostedAdapter({
      projectDir: "/project",
      veryfront: {
        apiBaseUrl: "https://api.example.com",
        apiToken: "test-token",
        projectSlug: "test-project",
        cache: { enabled: true },
      },
    });
    let reads = 0;
    const read = (path: string) => {
      reads++;
      return files[path] === undefined
        ? Promise.reject(new Error(`404 Not Found: ${path}`))
        : Promise.resolve(files[path]);
    };
    Object.assign((adapter as unknown as { client: object }).client, {
      initialize: () => Promise.resolve(),
      getProjectSlug: () => "test-project",
      getProjectId: () => "project",
      getCachedProject: () => ({ provider: "veryfront", layout: "default" }),
      listAllFiles: () =>
        Promise.resolve(
          Object.entries(files).map(([path, content]) => ({
            id: path,
            path,
            content,
            size: content.length,
            type: "file",
            updated_at: "2026-01-01T00:00:00.000Z",
          })),
        ),
      getFileContent: read,
      getFileContentBytesWithinLimit: async (path: string) =>
        new TextEncoder().encode(await read(path)),
    });
    // Until the old list is deleted, it is still the one that is returned.
    const deleted = Promise.withResolvers<void>();
    const { cache } = adapter as unknown as {
      cache: { deleteByPrefixAsync(prefix: string): Promise<unknown> };
    };
    const deleteByPrefix = cache.deleteByPrefixAsync.bind(cache);
    cache.deleteByPrefixAsync = async (prefix) => {
      await deleted.promise;
      return await deleteByPrefix(prefix);
    };
    const context = {
      projectSlug: "test-project",
      projectId: "project",
      token: "test-token",
      branch: "main",
    };
    const scope = {
      adapter: { ...denoAdapter, fs: wrapFSAdapter(adapter) } as RuntimeAdapter,
      projectDir: "/project",
      projectId: "hosted-edit",
      branch: "main",
    };
    const has = () =>
      runWithRequestContext(
        { ...context },
        async () => (await getBrowserModules(scope, "lib/s.ts"))!.paths.has("lib/s.ts"),
      );
    try {
      adapter.setContentContext({
        sourceType: "branch",
        projectSlug: "test-project",
        branch: "main",
      });
      await runWithRequestContext({ ...context }, () => adapter.initialize());
      assertEquals([await has(), reads], [true, 0]);
      files["pages/index.tsx"] = `export default () => null;`;
      getAdapterTestTransport(adapter).poke({
        branchName: "main",
        changedPaths: ["pages/index.tsx"],
      });
      assertEquals(await has(), false);
    } finally {
      deleted.resolve();
      adapter.dispose();
    }
  });

  it("serves the file that an .mjs import is answered with", async () => {
    const files: Record<string, string> = {
      "pages/index.tsx": `import { a } from "../lib/a.mjs"; export default () => a;`,
      "lib/a/index.ts": `export const a = "MARK_TS";`,
      "lib/a/index.mjs": `export const a = "MARK_MJS";`,
    };
    const dir = await Deno.realPath(await makeTempDir({ prefix: "vf-page-imports-" }));
    try {
      for (const [path, content] of Object.entries(files)) {
        await Deno.mkdir(`${dir}/${path}`.replace(/\/[^/]+$/, ""), { recursive: true });
        await Deno.writeTextFile(`${dir}/${path}`, content);
      }
      const request = async (address: string) => {
        const response = await serveModule(new Request(`http://localhost${address}`), {
          projectId: "mjs-import",
          projectDir: dir,
          adapter: denoAdapter,
          dev: false,
          mode: "preview",
          isLocalProject: false,
          isProxyMode: true,
          config: {} as VeryfrontConfig,
        });
        return { status: response.status, code: await response.text() };
      };
      const page = await request("/_vf_modules/pages/index.js");
      const address = /["']([^"']*lib\/a[^"']*)["']/.exec(page.code)![1]!;
      const { status, code } = await request(
        new URL(address, "http://localhost/_vf_modules/pages/index.js").pathname,
      );
      assertEquals([address.replace(/\?.*$/, "").endsWith(".mjs"), status], [true, 200]);
      assertStringIncludes(code, "MARK_MJS");
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });

  it("answers a repeated alias with 404", async () => {
    const button = `import { a } from "../lib/a"; export default ({ path }) =>`;
    const files = {
      "pages/index.tsx": `${button} <i>{a}</i>;`,
      "lib/a.ts": `export const a = 1;`,
      "agents/a.ts": `export const a = 1;`,
      "pages/api/a.ts": `export const a = 1;`,
    };
    const computed = `${button} <i onClick={() => import(path)}>{a}</i>;`;
    const plain = await buildRelease({ ...PAGES_PROJECT, config: {} as VeryfrontConfig, files });
    const preview = { ...plain, projectId: "repeated-alias" };
    // Hosted projects read `@/lib/a.ts` as `lib/a.ts`. These copies stand in for that.
    for (const [path, content] of Object.entries(files)) {
      for (const folder of ["@", "@/@"]) {
        const file = `${plain.dir}/${folder}/${path}`;
        await Deno.mkdir(file.replace(/\/[^/]+$/, ""), { recursive: true });
        await Deno.writeTextFile(file, content);
      }
    }
    try {
      for (
        const [release, mode, page] of [
          [plain, "production", files["pages/index.tsx"]],
          [plain, "preview", files["pages/index.tsx"]],
          [preview, "preview", computed],
        ] as const
      ) {
        await Deno.writeTextFile(`${plain.dir}/pages/index.tsx`, page);
        for (const path of ["lib/a.js", "@/lib/a.js"]) {
          assertEquals([path, (await requestModule(release, path, mode)).status], [path, 200]);
        }
        for (const file of ["agents/a.js", "pages/api/a.js"]) {
          for (
            const start of [
              "",
              "@/",
              "@/@/",
              "@/@/@/",
              "@//@/",
              "@/./@/",
              "@/x/../@/",
              "@/x/%2e%2e/@/",
              "@/%2e/@/",
              "@/@%2f",
              "@/@\\",
              "%40/",
              "@/%40/",
              "%40/@/",
              "components/@/",
              "lib/@/",
              "_vf_modules/@/@/",
            ]
          ) {
            const { status, body } = await requestModule(release, start + file, mode);
            assertEquals([mode, start + file, status], [mode, start + file, 404]);
            assertEquals(body.includes("const a"), false);
          }
        }
      }
    } finally {
      await Deno.remove(plain.dir, { recursive: true });
    }
  });

  it("serves files that a page imports from a nested dist folder", async () => {
    const dir = await Deno.realPath(await makeTempDir({ prefix: "vf-page-imports-" }));
    try {
      await Deno.mkdir(`${dir}/pages`);
      await Deno.mkdir(`${dir}/lib/dist`, { recursive: true });
      await Deno.writeTextFile(
        `${dir}/pages/index.tsx`,
        `import { a } from "../lib/dist/client"; export default () => a;`,
      );
      await Deno.writeTextFile(`${dir}/lib/dist/client.ts`, `export const a = 1;`);
      const response = await serveModule(
        new Request("http://localhost/_vf_modules/lib/dist/client.js"),
        {
          projectId: "nested-dist",
          projectDir: dir,
          adapter: denoAdapter,
          dev: false,
          mode: "preview",
          isLocalProject: false,
          isProxyMode: true,
          config: {} as VeryfrontConfig,
        },
      );
      await response.body?.cancel();
      assertEquals(response.status, 200);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });

  it("limits previews and standalone servers to files that pages can load", async () => {
    const address = '<script type="module" src={`/_vf_modules/${path}/${name}.js`} />';
    for (
      const [page, inPreview, onStandalone] of [
        ["<i onClick={() => import(path)} />", 200, 200],
        [address, 404, 200],
        ["null", 404, 404],
      ] as const
    ) {
      const files: Record<string, string> = {
        "pages/index.tsx": `export default ({ path, name }) => ${page};`,
        "widgets/Chart.tsx": `export default () => null;`,
        "widgets/Chart.test.tsx": `export default () => null;`,
        "widgets/notes.md": `# Notes`,
        "vite.config.ts": `export default {};`,
        "lib/find.ts": `export const find = 1;`,
        "tools/find.ts": `import { find } from "../lib/find"; export default find;`,
      };
      const dir = await Deno.realPath(await makeTempDir({ prefix: "vf-page-imports-" }));
      const write = async (path: string, content: string) => {
        await Deno.mkdir(`${dir}/${path}`.replace(/\/[^/]+$/, ""), { recursive: true });
        await Deno.writeTextFile(`${dir}/${path}`, content);
      };
      try {
        for (const [path, content] of Object.entries(files)) await write(path, content);
        using time = new FakeTime(undefined, { advanceRate: 1 });
        for (const isProxyMode of [true, false]) {
          const projectId = crypto.randomUUID();
          const readStatus = async (path: string) => {
            const response = await serveModule(
              new Request(`http://localhost/_vf_modules/${path.replace(/\.tsx?$/, ".js")}`),
              {
                projectId,
                projectDir: dir,
                adapter: denoAdapter,
                dev: false,
                mode: isProxyMode ? "preview" : "production",
                isLocalProject: false,
                isProxyMode,
                config: {} as VeryfrontConfig,
              },
            );
            await response.body?.cancel();
            return response.status;
          };
          const chart = isProxyMode ? inPreview : onStandalone;
          const statuses: Record<string, number> = {};
          for (const path of Object.keys(files)) statuses[path] = await readStatus(path);
          assertEquals([page, isProxyMode, statuses], [page, isProxyMode, {
            "pages/index.tsx": 200,
            "widgets/Chart.tsx": chart,
            "widgets/Chart.test.tsx": 404,
            "widgets/notes.md": 404,
            "vite.config.ts": 404,
            "lib/find.ts": 404,
            "tools/find.ts": 404,
          }]);

          // A server file that does not compile changes nothing for the browser.
          await write("tools/find.ts", `${files["tools/find.ts"]} export default (`);
          time.tick(31_000);
          assertEquals(
            [await readStatus("widgets/Chart.tsx"), await readStatus("lib/find.ts")],
            [chart, 404],
          );
          await write("tools/find.ts", files["tools/find.ts"]!);
        }
      } finally {
        await Deno.remove(dir, { recursive: true });
      }
    }
  });

  it("loads the files of a computed import through the project reader", async () => {
    const projectDir = await Deno.realPath(await makeTempDir({ prefix: "vf-page-imports-" }));
    const files: Record<string, string> = {
      "data/intro.json": `{"a":"PROJECT_TEXT"}`,
      "images/logo.svg": `<svg id="PROJECT_TEXT" />`,
      "texts/intro.txt": "PROJECT_TEXT",
      "texts/plain": `export default "PROJECT_TEXT";`,
    };
    const asText = "{ with: { type: 'text' } }";
    try {
      for (const [path, content] of Object.entries(files)) {
        await Deno.mkdir(`${projectDir}/${path}`.replace(/\/[^/]+$/, ""), { recursive: true });
        await Deno.writeTextFile(`${projectDir}/${path}`, content);
      }
      const entryPath = `${projectDir}/Entry.tsx`;
      for (
        const [code, path] of [
          ["import(`./texts/${name}.txt`)", "texts/intro.txt"],
          ["require(`./texts/${name}.txt`)", "texts/intro.txt"],
          ["import(`./texts/pl${name}`)", "texts/plain"],
          ["import(`./data/${name}.json`)", "data/intro.json"],
          ["import(`./images/${name}.svg`, " + asText + ")", "images/logo.svg"],
          ["import(`./images/${name}.svg`)", null],
        ] as const
      ) {
        await Deno.writeTextFile(
          entryPath,
          `"use client"; export const load = (name) => ${code};`,
        );
        const bundling = bundleBrowserModuleWithMetadata(entryPath, {
          adapter: denoAdapter,
          projectDir,
        });
        if (path === null) {
          await assertRejects(() => bundling, Error, "unsupported file type");
          continue;
        }
        const { source, dependencies } = await bundling;
        assertStringIncludes(source, "PROJECT_TEXT");
        assertEquals(
          [code, dependencies.some((file) => file.path === `${projectDir}/${path}`)],
          [code, true],
        );
      }
    } finally {
      await Deno.remove(projectDir, { recursive: true });
    }
  });

  it("invalidates bundles when computed asset imports gain a matching file", async () => {
    const projectDir = await Deno.realPath(await makeTempDir({ prefix: "vf-page-imports-" }));
    const options = { adapter: denoAdapter, projectDir };
    try {
      await Deno.mkdir(`${projectDir}/texts`);
      await Deno.writeTextFile(`${projectDir}/texts/intro.txt`, "INTRO_TEXT");
      const entryPath = `${projectDir}/Entry.tsx`;
      for (
        const expression of [
          "import(`./texts/${name}.txt`)",
          "require(`./texts/${name}.txt`)",
          "import('./texts/' + name + '.txt')",
          "import(`./texts/${name}.txt`, { with: { type: 'text' } })",
        ]
      ) {
        await Deno.writeTextFile(
          entryPath,
          `"use client"; export const load = (name) => ${expression};`,
        );
        const bundle = await bundleBrowserModuleWithMetadata(entryPath, options);
        assertStringIncludes(bundle.source, "INTRO_TEXT");
        await Deno.writeTextFile(`${projectDir}/texts/new.txt`, "NEW_TEXT");
        assertEquals(await validateBrowserModuleBundle(bundle, options), false, expression);
        const rebuilt = await bundleBrowserModuleWithMetadata(entryPath, options);
        assertStringIncludes(rebuilt.source, "NEW_TEXT");
        await Deno.remove(`${projectDir}/texts/new.txt`);
      }
    } finally {
      await Deno.remove(projectDir, { recursive: true });
    }
  });

  it("reuses bundles whose computed imports use only the runtime loader", async () => {
    const projectDir = await Deno.realPath(await makeTempDir({ prefix: "vf-page-imports-" }));
    const options = { adapter: denoAdapter, projectDir };
    try {
      await Deno.mkdir(`${projectDir}/texts`);
      const entryPath = `${projectDir}/Entry.tsx`;
      await Deno.writeTextFile(
        entryPath,
        `"use client"; export const load = (name) => import('./texts/' + name);`,
      );
      const bundle = await bundleBrowserModuleWithMetadata(entryPath, options);
      assertEquals(await validateBrowserModuleBundle(bundle, options), true);
      await Deno.writeTextFile(`${projectDir}/texts/new.txt`, "NEW_TEXT");
      assertEquals(await validateBrowserModuleBundle(bundle, options), true);
      const rebuilt = await bundleBrowserModuleWithMetadata(entryPath, options);
      assertEquals(rebuilt.source, bundle.source);
    } finally {
      await Deno.remove(projectDir, { recursive: true });
    }
  });

  it("removes data functions from every computed script match", async () => {
    const projectDir = await Deno.realPath(await makeTempDir({ prefix: "vf-page-imports-" }));
    try {
      for (const folder of ["pages", "ui"]) {
        await Deno.mkdir(`${projectDir}/${folder}`);
        await Deno.writeTextFile(
          `${projectDir}/${folder}/Card.tsx`,
          `
          const data = "SERVER_DATA_MARKER";
          export function getServerData() { return data; }
          export function getStaticData() { return "STATIC_DATA_MARKER"; }
          export function getStaticPaths() { return ["STATIC_PATH_MARKER"]; }
          export default () => "BROWSER_VIEW_MARKER";
        `,
        );
      }
      const entryPath = `${projectDir}/Entry.tsx`;
      for (const folder of ["pages", "ui"]) {
        for (const call of ["import", "require"]) {
          await Deno.writeTextFile(
            entryPath,
            `"use client"; export const load = (name) => ${call}(\`./${folder}/\${name}.tsx\`);`,
          );
          const { source } = await bundleBrowserModuleWithMetadata(entryPath, {
            adapter: denoAdapter,
            projectDir,
          });
          assertStringIncludes(source, "BROWSER_VIEW_MARKER");
          for (const marker of ["SERVER_DATA_MARKER", "STATIC_DATA_MARKER", "STATIC_PATH_MARKER"]) {
            assertEquals(source.includes(marker), false, `${folder} ${call} ${marker}`);
          }
        }
      }
    } finally {
      await Deno.remove(projectDir, { recursive: true });
    }
  });

  it("defers server-only computed matches until they are loaded", async () => {
    const projectDir = await Deno.realPath(await makeTempDir({ prefix: "vf-page-imports-" }));
    try {
      await Deno.mkdir(`${projectDir}/ui`);
      const files = {
        "Card.ts": `export default "BROWSER_VIEW_MARKER";`,
        "Action.ts": `"use server"; export default "SERVER_ACTION_MARKER";`,
        "Function.ts":
          `export default function action() { "use server"; return "SERVER_FUNCTION_MARKER"; }`,
        "Data.ts": `import "server-only"; export default "SERVER_MODULE_MARKER";`,
        "Required.ts": `require("server-only"); export default "SERVER_REQUIRED_MARKER";`,
        "Dynamic.ts":
          `export const load = () => import("server-only"); export default "SERVER_DYNAMIC_MARKER";`,
        "Template.ts":
          'export const load = () => import(`server-only`); export default "SERVER_TEMPLATE_MARKER";',
        "Joined.ts":
          `export const load = () => import("server-" + "only"); export default "SERVER_JOINED_MARKER";`,
        "Typed.ts":
          `export const load = () => import("server-only" as string); export default "SERVER_TYPED_MARKER";`,
        "Plain": `"use server"; export default "SERVER_PLAIN_MARKER";`,
        "View":
          `export const getServerData = () => "SERVER_PLAIN_DATA_MARKER"; export default "BROWSER_VIEW_MARKER";`,
        "Example.ts": `// import "server-only"
export default "import server-only";`,
      };
      for (const [name, source] of Object.entries(files)) {
        await Deno.writeTextFile(`${projectDir}/ui/${name}`, source);
      }
      const entryPath = `${projectDir}/Entry.tsx`;
      for (const call of ["import", "require"]) {
        await Deno.writeTextFile(
          entryPath,
          `"use client"; export const load = (name) => ${call}(\`./ui/\${name}\`);`,
        );
        const { source } = await bundleBrowserModuleWithMetadata(entryPath, {
          adapter: denoAdapter,
          projectDir,
        });
        for (
          const marker of [
            "SERVER_ACTION_MARKER",
            "SERVER_FUNCTION_MARKER",
            "SERVER_MODULE_MARKER",
            "SERVER_REQUIRED_MARKER",
            "SERVER_JOINED_MARKER",
            "SERVER_TYPED_MARKER",
            "SERVER_TEMPLATE_MARKER",
            "SERVER_DYNAMIC_MARKER",
            "SERVER_PLAIN_MARKER",
            "SERVER_PLAIN_DATA_MARKER",
          ]
        ) {
          assertEquals(source.includes(marker), false, `${call} ${marker}`);
        }
        const module = await import(`data:text/javascript,${encodeURIComponent(source)}`);
        assertEquals((await module.load("Card.ts")).default, "BROWSER_VIEW_MARKER");
        assertEquals((await module.load("Example.ts")).default, "import server-only");
        assertEquals((await module.load("View")).default, "BROWSER_VIEW_MARKER");
        for (
          const name of [
            "Action.ts",
            "Function.ts",
            "Data.ts",
            "Required.ts",
            "Dynamic.ts",
            "Template.ts",
            "Joined.ts",
            "Typed.ts",
            "Plain",
          ]
        ) {
          await assertRejects(
            async () => await module.load(name),
            Error,
            call === "require" ? "server" : undefined,
          );
        }
      }
    } finally {
      await Deno.remove(projectDir, { recursive: true });
    }
  });

  it("distinguishes runtime markers from type-only declarations in script patterns", async () => {
    const projectDir = await Deno.realPath(await makeTempDir({ prefix: "vf-page-imports-" }));
    try {
      await Deno.mkdir(`${projectDir}/ui`);
      await Deno.writeTextFile(
        `${projectDir}/ui/Types.ts`,
        'import type {} from "server-only"; export type { T } from "server-only"; export default "VIEW";',
      );
      await Deno.writeTextFile(
        `${projectDir}/ui/InlineImport.ts`,
        'import { type T } from "server-only"; export default "INLINE_IMPORT";',
      );
      await Deno.writeTextFile(
        `${projectDir}/ui/InlineExport.ts`,
        'export { type T } from "server-only"; export default "INLINE_EXPORT";',
      );
      await Deno.writeTextFile(
        `${projectDir}/ui/CommonJs`,
        'if (module.parent) return; module.exports = "COMMONJS";',
      );
      await Deno.writeTextFile(
        `${projectDir}/ui/ServerCommonJs`,
        'if (module.parent) return; require("server-only"); module.exports = "SERVER_COMMONJS_MARKER";',
      );
      await Deno.writeTextFile(
        `${projectDir}/ui/Data.ts`,
        'require("server-only"); export default "SERVER_REQUIRED_MARKER";',
      );
      const entryPath = `${projectDir}/Entry.tsx`;
      for (const call of ["import", "require"]) {
        await Deno.writeTextFile(
          entryPath,
          `"use client"; export const load = (name) => ${call}(\`./ui/\${name}\`);`,
        );
        const { source } = await bundleBrowserModuleWithMetadata(entryPath, {
          adapter: denoAdapter,
          projectDir,
        });
        assertEquals(source.includes("SERVER_REQUIRED_MARKER"), false, call);
        const module = await import(`data:text/javascript,${encodeURIComponent(source)}`);
        assertEquals((await module.load("Types.ts")).default, "VIEW");
        assertEquals((await module.load("InlineImport.ts")).default, "INLINE_IMPORT");
        assertEquals((await module.load("InlineExport.ts")).default, "INLINE_EXPORT");
        const commonJs = await module.load("CommonJs");
        assertEquals(call === "require" ? commonJs : commonJs.default, "COMMONJS");
        assertEquals(source.includes("SERVER_COMMONJS_MARKER"), false, call);
        await assertRejects(async () => await module.load("ServerCommonJs"), Error);
        await assertRejects(async () => await module.load("Data.ts"), Error);
      }
    } finally {
      await Deno.remove(projectDir, { recursive: true });
    }
  });

  it("gives a stored project the same answer for any files on this computer", async () => {
    const root = await Deno.realPath(await makeTempDir({ prefix: "vf-page-imports-" }));
    try {
      for (const folder of ["texts", "other"]) {
        await Deno.mkdir(`${root}/full/${folder}`, { recursive: true });
        await Deno.writeTextFile(`${root}/full/${folder}/intro.txt`, "LOCAL_TEXT");
      }
      for (
        const [code, included] of [
          ["import(`./texts/${name}.txt`)", true],
          ["require(`./texts/${name}.txt`)", true],
          ["import(`./texts/in${name}`)", true],
          ["require(`../full/other/${name}.txt`)", false],
          ["import(`./${name}.txt`)", true],
        ] as const
      ) {
        const inEntry: string[] = [];
        const inModule: string[] = [];
        for (const projectDir of [`${root}/full`, `${root}/none`]) {
          const adapter = createMockAdapter();
          Object.assign(adapter.fs, {
            isVeryfrontAdapter: () => true,
            isMultiProjectMode: () => true,
            getUnderlyingAdapter: () => adapter.fs,
            getAdapterType: () => "MultiProjectFSAdapter",
          });
          const source = `"use client"; export const load = (name: string) => ${code};`;
          adapter.fs.files.set(`${projectDir}/Entry.tsx`, source);
          adapter.fs.files.set(`${projectDir}/Page.tsx`, `export { load } from "./Entry.tsx";`);
          adapter.fs.files.set(`${projectDir}/texts/intro.txt`, "PROJECT_TEXT");
          for (const [path, answers] of [["Entry", inEntry], ["Page", inModule]] as const) {
            const answer = await bundleBrowserModuleWithMetadata(`${projectDir}/${path}.tsx`, {
              adapter,
              projectDir,
            }).then(({ source }) => source, (error) => String(error));
            assert(!answer.includes("LOCAL_TEXT"), answer);
            assertEquals(answer.includes("PROJECT_TEXT"), included, `${code}: ${answer}`);
            answers.push(
              answer.replaceAll(projectDir, "").replaceAll(/\S*(?=(?:Entry|Page)\.tsx)/g, ""),
            );
          }
        }
        assertEquals(inEntry[0], inEntry[1], code);
        assertEquals(inModule[0], inModule[1], code);
      }
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });

  it("finds no files for a stored project in the folder that the process runs in", async () => {
    const projectDir = "/project";
    for (const form of ["(require as any)", "require!"]) {
      const adapter = createMockAdapter();
      Object.assign(adapter.fs, {
        isVeryfrontAdapter: () => true,
        isMultiProjectMode: () => true,
        getUnderlyingAdapter: () => adapter.fs,
        getAdapterType: () => "MultiProjectFSAdapter",
      });
      const path = "./tests/integration/modules/page-${name}.test.ts";
      adapter.fs.files.set(
        `${projectDir}/Entry.tsx`,
        `"use client"; export const load = (name: string) => ${form}(\`${path}\`);`,
      );
      adapter.fs.files.set(`${projectDir}/Page.tsx`, `export { load } from "./Entry.tsx";`);
      for (const page of ["Entry", "Page"]) {
        const answer = await bundleBrowserModuleWithMetadata(`${projectDir}/${page}.tsx`, {
          adapter,
          projectDir,
        }).then(({ source }) => source, (error) => String(error));
        assertStringIncludes(answer, "Could not resolve require(", `${form} ${page}`);
        assert(!answer.includes("page-module-imports"), answer);
      }
    }
  });

  it("keeps the bytes of a file that isn't text", async () => {
    const projectDir = await Deno.realPath(await makeTempDir({ prefix: "vf-page-imports-" }));
    const options = { adapter: denoAdapter, projectDir };
    try {
      await Deno.mkdir(`${projectDir}/fonts`);
      const font = `${projectDir}/fonts/plain.bin`;
      const content = new Uint8Array(100_000);
      content.set([0, 128, 255]);
      await Deno.writeFile(font, content);
      await Deno.writeFile(`${projectDir}/fonts/other.bin`, content);
      const entryPath = `${projectDir}/Entry.tsx`;
      await Deno.writeTextFile(
        entryPath,
        `"use client"; export const load = (name) =>
          import(\`./fonts/\${name}.bin\`, { with: { type: "bytes" } });`,
      );
      const bundle = await bundleBrowserModuleWithMetadata(entryPath, options);
      assertStringIncludes(bundle.source, `"AID/`);
      assertEquals(
        bundle.dependencies.map(({ path, byteLength, bytes }) => ({ path, byteLength, bytes }))
          .filter(({ path }) => path === font),
        [{ path: font, byteLength: 100_000, bytes: true }],
      );
      assertEquals(await validateBrowserModuleBundle(bundle, options), true);
      await Deno.writeFile(`${projectDir}/fonts/new.bin`, content);
      assertEquals(await validateBrowserModuleBundle(bundle, options), false);
      await Deno.remove(`${projectDir}/fonts/new.bin`);
      assertEquals(await validateBrowserModuleBundle(bundle, options), true);
      // Exercise byte-content validation separately from pattern invalidation.
      const byteSnapshot = { ...bundle, computedPatterns: false };
      assertEquals(await validateBrowserModuleBundle(byteSnapshot, options), true);
      // Each of the two files fits into the smaller limit, but not both.
      const withLimit = (maxAggregateInputBytes: number) =>
        bundleBrowserModuleWithMetadata(entryPath, {
          ...options,
          limits: { maxAggregateInputBytes },
        });
      await withLimit(250_000);
      await assertRejects(
        () => withLimit(150_000),
        Error,
        "aggregate byte limit",
      );
      await assertRejects(
        () =>
          bundleBrowserModuleWithMetadata(entryPath, {
            ...options,
            limits: { maxDependencies: 2 },
          }),
        Error,
        "dependency limit",
      );
      content[2] = 254;
      await Deno.writeFile(font, content);
      assertEquals(await validateBrowserModuleBundle(bundle, options), false);
      assertEquals(await validateBrowserModuleBundle(byteSnapshot, options), false);
    } finally {
      await Deno.remove(projectDir, { recursive: true });
    }
  });

  it("keeps unlisted files out of the bundles of unused client components", async () => {
    const files: Record<string, string> = {
      "app/page.tsx": `import Go from "../ui/Go"; export default () => <Go path="./a.js" />;`,
      "ui/Go.tsx": `"use client"; export default ({ path }) => <i onClick={() => import(path)} />;`,
      "lib/keys.ts": `export const key = "MARK_KEY";`,
      "lib/size.ts": `export const size = "MARK_SIZE";`,
      "lib/labels.json": `{"a":"MARK_LABEL"}`,
      "lib/labels.mts": `import labels from "./labels.json"; export { labels };`,
      "lib/keys.txt": "MARK_KEY",
      "lib/plain": `export const key = "MARK_KEY";`,
      "lib/more.mts": `export { key } from "./keys";`,
      "lib/dir/index.mts": `export { key } from "../keys";`,
      "tools/find.ts": `import { key } from "../lib/keys"; export default key;`,
      "tools/read.ts": `import { readFileSync } from "node:fs";
        export default ["lib/keys.txt", "lib/plain"].map(readFileSync);`,
    };
    const imports: Record<string, string> = {
      Size: `import { size } from "../../lib/size"; export const a = size;`,
      Labels: `export const a = require("../../lib/labels.json").a;`,
      Module: `import { labels } from "../../lib/labels.mts"; export const a = labels;`,
      Direct: `import { key } from "../../lib/keys"; export const a = key;`,
      Helper: `import { key } from "../../lib/more.mts"; export const a = key;`,
      Folder: `import { key } from "../../lib/dir"; export const a = key;`,
      Required: `export const a = require("../../lib/keys").key;`,
      Slashes: `import { key } from "//lib/keys"; export const a = key;`,
      Template: "export const a = (name) => import(`../../lib/${name}.ts`);",
      Joined: `export const a = (name) => import("../../lib/" + name + ".ts");`,
      Plain: "export const a = (name) => import(`../../lib/pl${name}`);",
      Text: "export const a = (name) => import(`../../lib/${name}.txt`);",
      Typed:
        "export const a = (name) => import(`../../lib/${name}.ts`, { with: { type: 'text' } });",
    };
    for (const [name, code] of Object.entries(imports)) {
      files[`app/(old)/${name}.tsx`] = `"use client"; ${code} export default () => null;`;
    }
    const dir = await Deno.realPath(await makeTempDir({ prefix: "vf-page-imports-" }));
    try {
      for (const [path, content] of Object.entries(files)) {
        await Deno.mkdir(`${dir}/${path}`.replace(/\/[^/]+$/, ""), { recursive: true });
        await Deno.writeTextFile(`${dir}/${path}`, content);
      }
      for (const isProxyMode of [true, false]) {
        const projectId = crypto.randomUUID();
        for (const path of ["ui/Go", ...Object.keys(imports).map((name) => `app/(old)/${name}`)]) {
          const response = await serveModule(
            new Request(`http://localhost/_vf_modules/${path}.js`),
            {
              projectId,
              projectDir: dir,
              adapter: denoAdapter,
              dev: false,
              mode: isProxyMode ? "preview" : "production",
              isLocalProject: false,
              isProxyMode,
              config: { experimental: { rsc: true } } as VeryfrontConfig,
            },
          );
          const code = await response.text();
          const isListed = /\/(?:Go|Size|Labels|Module)$/.test(path);
          assertEquals([path, response.status], [path, isListed ? 200 : 404]);
          assertEquals([path, code.includes("MARK_KEY")], [path, false]);
        }
      }
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });

  it("checks a stored response of a standalone server again", async () => {
    const files: Record<string, string> = {
      "pages/index.tsx": `import { a } from "../lib/a"; export default () => a;`,
      "lib/a.ts": `export const a = "MARK_A";`,
    };
    const dir = await Deno.realPath(await makeTempDir({ prefix: "vf-page-imports-" }));
    try {
      for (const [path, content] of Object.entries(files)) {
        await Deno.mkdir(`${dir}/${path}`.replace(/\/[^/]+$/, ""), { recursive: true });
        await Deno.writeTextFile(`${dir}/${path}`, content);
      }
      const releaseId = crypto.randomUUID();
      const query = new URLSearchParams({
        [RELEASE_MODULE_VERSION_PARAM]: releaseId,
        [RELEASE_MODULE_RUNTIME_VERSION_PARAM]: VERSION,
      });
      const request = async () => {
        const response = await serveModule(
          new Request(`http://localhost/_vf_modules/lib/a.js?${query}`),
          {
            projectId: releaseId,
            projectDir: dir,
            adapter: denoAdapter,
            dev: false,
            mode: "production",
            releaseId,
            isLocalProject: false,
            isProxyMode: false,
            config: {} as VeryfrontConfig,
          },
        );
        await response.body?.cancel();
        return response.status;
      };
      using time = new FakeTime(undefined, { advanceRate: 1 });
      assertEquals([await request(), await request()], [200, 200]);
      await Deno.writeTextFile(`${dir}/pages/index.tsx`, `export default () => null;`);
      time.tick(31_000);
      assertEquals(await request(), 404);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });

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
    const withoutSources = await getReleaseManifestForPage(earlier.releaseId, {
      adapter: denoAdapter,
      projectDir: earlier.dir,
      projectId: undefined,
    });
    assertEquals(withoutSources!.modules, {});
    assertEquals(withoutSources!.css, manifest.css);
  });

  it("renders a published script page with relative imports from its release", async () => {
    const published = await buildRelease({
      config: {} as VeryfrontConfig,
      files: {
        "pages/script.ts":
          `import { x } from "../lib/plain.ts"; export default () => "<p>" + x + "</p>";`,
        "lib/plain.ts": `export { x } from "./nested/value.ts";`,
        "lib/nested/value.ts": `export const x: string = "from the release";`,
      },
    });
    try {
      const { projectId, releaseId, project } = published;
      const projectDir = `/projects/${projectId}`;
      const adapter = createMockAdapter();
      for (const [path, content] of Object.entries(project.files)) {
        adapter.fs.files.set(`${projectDir}/${path}`, content);
      }
      adapter.fs.directories.add(`${projectDir}/dist/_veryfront`);
      const readFile = adapter.fs.readFile;
      adapter.fs.readFile = (path) => {
        assertEquals(getCurrentRequestContext()?.releaseId, releaseId);
        return readFile(path);
      };
      const { html } = await runWithRequestContext(
        { projectSlug: "script", projectId, releaseId, productionMode: true, token: "test-token" },
        () =>
          handleScriptPage(
            { entity: { path: "pages/script.ts", frontmatter: {} } } as never,
            "script",
            {
              mode: "production",
              config: project.config,
              projectDir,
              projectId,
              releaseId,
              adapter,
            },
          ),
      );
      assertStringIncludes(html, "<p>from the release</p>");
    } finally {
      await published.dispose();
    }
  });

  it("names the release's files in a script page", async () => {
    const pagePath = `${release.dir}/pages/script.ts`;
    await Deno.writeTextFile(pagePath, `export default () => "<p>Script</p>";`);
    await Deno.mkdir(`${release.dir}/dist/_veryfront`, { recursive: true });
    try {
      const { html } = await handleScriptPage(
        { entity: { path: pagePath, frontmatter: {} } } as unknown as Parameters<
          typeof handleScriptPage
        >[0],
        "script",
        {
          mode: "production",
          config: release.project.config,
          projectDir: release.dir,
          projectId: release.projectId,
          adapter: denoAdapter,
          releaseId: release.releaseId,
        },
      );
      const { contentHash } = release.manifest.modules["components/Button.tsx"]!;
      assertStringIncludes(html, contentHash);
    } finally {
      await Deno.remove(pagePath);
      await Deno.remove(`${release.dir}/dist`, { recursive: true });
    }
  });

  for (const builderVersion of ["0.1.1099", "0.1.1252", "0.1.1253-rc.1"]) {
    it(`names no files of a release built by ${builderVersion}`, async () => {
      const releaseId = `${release.releaseId}-${builderVersion}`;
      const entry = release.manifest.modules["lib/format.ts"]!;
      const [route, assets] = Object.entries(release.manifest.routes)[0]!;
      const manifest = {
        ...release.manifest,
        releaseId,
        builderVersion,
        modules: { ...release.manifest.modules, "lib/db.ts": entry },
        routes: { [route]: { ...assets, modules: [...assets.modules, "lib/db.ts"] } },
      };
      registerManifestFetcherForRelease(
        releaseId,
        () => Promise.resolve({ state: "ready", manifest_version: 1, manifest }),
      );
      assertEquals(
        (await requestModule({ ...release, releaseId }, "lib/db.ts", "production")).status,
        404,
      );
      const forPage = await getReleaseManifestForPage(releaseId, {
        adapter: denoAdapter,
        projectDir: release.dir,
        projectId: release.projectId,
        config: release.project.config,
      });
      assertEquals(forPage!.modules, {});
    });
  }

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

  it("follows module addresses that MDX pages complete", async () => {
    const element = '<script src={"/_vf_modules/ui/" + props.name} />';
    for (
      const [source, listed] of [
        [element, ["pages/a.mdx", "ui/B.tsx"]],
        ["```tsx\n" + element + "\n```", ["pages/a.mdx"]],
        ["```npm i```\n\n" + element, ["pages/a.mdx", "ui/B.tsx"]],
      ] as const
    ) {
      assertEquals(
        await collectPaths({
          "pages/a.mdx": `# A\n\n${source}\n`,
          "ui/B.tsx": `export default () => null;`,
        }),
        [...listed],
      );
    }
  });

  it("reads module addresses that MDX joins from fixed parts", async () => {
    const page = [
      `<script type="module" src={"/_vf_modules/ui/" + "b.js"} />`,
      ``,
      "```js",
      `import "@/ui/c.js";`,
      "```",
    ].join("\n");
    assertEquals(
      await collectPaths({
        "pages/a.mdx": page,
        "ui/b.ts": `export {};`,
        "ui/c.ts": `export {};`,
      }),
      ["pages/a.mdx", "ui/b.ts"],
    );
  });

  it("skips MDX files that are too large to compile", async () => {
    const load = `<button onClick={() => import("../ui/B.js")}>Load</button>\n\n`;
    for (const text of ["word ".repeat(60_000), "*a* ".repeat(20_000)]) {
      const { paths, complete } = await collect({
        "pages/index.tsx": `import "../ui/A"; export default () => null;`,
        "pages/large.mdx": load + text,
        "ui/A.tsx": `export default () => null;`,
        "ui/B.tsx": `export default () => null;`,
      });
      assertEquals([...paths].sort(), ["pages/index.tsx", "pages/large.mdx", "ui/A.tsx"]);
      assertEquals(complete, true);
    }
  });

  it("follows imports in MDX expressions", async () => {
    assertEquals(
      await collectPaths({
        "pages/a.mdx": `# A\n\n<button onClick={() => import ("../ui/B.js")}>Load</button>`,
        "ui/B.tsx": `export default () => null;`,
      }),
      ["pages/a.mdx", "ui/B.tsx"],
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

  it("reads MDX imports as the compiler does", async () => {
    const files = {
      "ui/B.tsx": `export default () => null;`,
      "lib/db.ts": `export const query = 1;`,
    };
    const load = `import { query } from "@/lib/db"`;
    for (
      const content of [
        `# A\n\n{/*\n\n${load}\n\n*/}`,
        `Some text\n${load}`,
        `- \`\`\`ts\n  ${load}\n  \`\`\`\n\nText`,
      ]
    ) {
      assertEquals(await collectPaths({ ...files, "pages/a.mdx": content }), ["pages/a.mdx"]);
    }
    assertEquals(
      await collectPaths({
        ...files,
        "pages/a.mdx":
          `---\ntitle: A\n---\n\n- \`\`\`ts\n  const a = 1;\n  \`\`\`\n\nimport B from "@/ui/B"\n\n<B />`,
      }),
      ["pages/a.mdx", "ui/B.tsx"],
    );
  });

  it("follows no imports in plain Markdown, which compiles to none", async () => {
    const source =
      `import Button from "./Button";\n\n# Title\n\n<Button />\n\n<script type="module" src="/_vf_modules/components/Button.js"></script>`;
    const { compiledCode } = await compileContent(
      "production",
      "/project",
      source,
      undefined,
      "/project/components/app.md",
      "browser",
    );
    const imports = (await parseImports(compiledCode)).map(({ n }) => n);
    assertEquals(imports.filter((name) => !name?.startsWith("react")), []);
    assertEquals(/<script|jsx\("script"/.test(compiledCode), false);
    assertEquals(
      await collectPaths({
        "components/app.md": source,
        "components/Button.tsx": `export default () => null;`,
        "pages/index.md": source,
      }),
      ["components/app.md", "pages/index.md"],
    );
  });

  it("reads module addresses from the content of MDX pages", async () => {
    assertEquals(
      await collectPaths({
        "pages/a.mdx": [
          `---`,
          `about: /_vf_modules/lib/a.js`,
          `---`,
          `{/* /_vf_modules/lib/b.js */}`,
          ``,
          `export async function getServerData() { return "/_vf_modules/lib/c.js"; }`,
          ``,
          `<script type="module" src="/_vf_modules/lib/d.js" />`,
        ].join("\n"),
        ...Object.fromEntries(["a", "b", "c", "d"].map((name) => [`lib/${name}.ts`, `export {};`])),
      }),
      ["lib/c.ts", "lib/d.ts", "pages/a.mdx"],
    );
  });

  it("follows imports in the script elements of MDX pages", async () => {
    assertEquals(
      await collectPaths({
        "pages/a.mdx": [
          `# Title`,
          ``,
          `<script type="module">{'import "@/lib/a.js";'}</script>`,
          ``,
          "```html",
          `<script type="module">import "@/lib/b.js";</script>`,
          "```",
          ``,
          "```ts",
          `import "@/lib/c.js";`,
          "```",
        ].join("\n"),
        ...Object.fromEntries(["a", "b", "c"].map((name) => [`lib/${name}.ts`, `export {};`])),
      }),
      ["lib/a.ts", "pages/a.mdx"],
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
});
