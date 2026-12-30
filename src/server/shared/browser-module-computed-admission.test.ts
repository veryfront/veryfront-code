import "#veryfront/schemas/_test-setup.ts";
import "#veryfront/transforms/plugins/__tests__/code-parser-setup.ts";
import { collectBrowserModules } from "../../modules/server/browser-modules.ts";
import { stop } from "#veryfront/platform/compat/esbuild.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterAll, describe, it } from "#veryfront/testing/bdd.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import {
  BrowserModuleBundleError,
  bundleBrowserModuleWithMetadata,
  validateBrowserModuleBundle,
} from "./browser-module-bundler.ts";
import type { VeryfrontConfig } from "#veryfront/config";

async function collect(
  files: Record<string, string>,
  config: VeryfrontConfig,
  rscEnabled: boolean,
) {
  return await collectBrowserModules({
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

describe("computed import release admission", () => {
  afterAll(stop);
  for (
    const expression of ["import(`./themes/${name}.css`)", 'require("./themes/" + name + ".css")']
  ) {
    it(`preserves empty CSS modules for ${expression}`, async () => {
      const adapter = createMockAdapter();
      const projectDir = "/computed-css";
      const entry = `${projectDir}/entry.ts`;
      adapter.fs.files.set(entry, `"use client"; export const load = name => ${expression};`);
      adapter.fs.files.set(`${projectDir}/themes/plain.css`, "body { color: red; }");
      const bundle = await bundleBrowserModuleWithMetadata(entry, { adapter, projectDir });
      const module = await import("data:text/javascript;base64," + btoa(bundle.source));
      const stylesheet = await module.load("plain");
      assertEquals(Object.keys(stylesheet.default ?? stylesheet), []);
    });
  }
  it("ignores binary extensionless candidates beside open-ended script imports", async () => {
    const adapter = createMockAdapter();
    const projectDir = "/computed-binary";
    const entry = `${projectDir}/entry.ts`;
    adapter.fs.files.set(
      entry,
      '"use client"; export const load = name => import(`./widgets/${name}`);',
    );
    adapter.fs.files.set(`${projectDir}/widgets/Map.ts`, 'export const marker = "MAP";');
    adapter.fs.byteFiles.set(`${projectDir}/widgets/Binary`, new Uint8Array([0xff]));
    const bundle = await bundleBrowserModuleWithMetadata(entry, { adapter, projectDir });
    const module = await import("data:text/javascript;base64," + btoa(bundle.source));
    assertEquals((await module.load("Map.ts")).marker, "MAP");
    assertEquals(bundle.dependencies.some(({ path }) => path.endsWith("/Binary")), false);
  });
  it("charges ignored binary candidates against the aggregate input limit", async () => {
    const adapter = createMockAdapter();
    const projectDir = "/computed-budget";
    const entry = `${projectDir}/entry.ts`;
    adapter.fs.files.set(
      entry,
      '"use client"; export const load = name => import(`./widgets/${name}`);',
    );
    for (const name of ["BinaryA", "BinaryB", "BinaryC"]) {
      adapter.fs.byteFiles.set(`${projectDir}/widgets/${name}`, new Uint8Array(512).fill(0xff));
    }
    const error = await assertRejects(
      () =>
        bundleBrowserModuleWithMetadata(entry, {
          adapter,
          projectDir,
          importMapJson: "{}",
          limits: { maxAggregateInputBytes: 1024 },
        }),
      BrowserModuleBundleError,
    );
    assertEquals((error as BrowserModuleBundleError).kind, "limit");
  });
  it("rebuilds exact computed targets after a deferred module becomes browser-safe", async () => {
    const adapter = createMockAdapter();
    const projectDir = "/computed-release";
    const entry = `${projectDir}/app/page.ts`;
    const target = `${projectDir}/widgets/Map.ts`;
    adapter.fs.files.set(
      entry,
      '"use client"; export const load = name => require("../widgets/" + name + ".ts");',
    );
    adapter.fs.files.set(target, '"use server"; export const marker = "PRIVATE";');
    const bundle = await bundleBrowserModuleWithMetadata(entry, { adapter, projectDir });
    assertEquals(bundle.dependencies.some(({ path }) => path === target), false);
    adapter.fs.files.set(target, 'export const marker = "PUBLIC";');
    assertEquals(await validateBrowserModuleBundle(bundle, { adapter, projectDir }), false);
    const rebuilt = await bundleBrowserModuleWithMetadata(entry, { adapter, projectDir });
    const module = await import("data:text/javascript;base64," + btoa(rebuilt.source));
    assertEquals(module.load("Map").marker, "PUBLIC");
  });
  it("admits fixed-prefix App Router computed targets in frozen releases", async () => {
    for (const rscEnabled of [false, true]) {
      const modules = await collect(
        {
          "app/page.tsx": '"use client"; export { load } from "../lib/loader.ts";',
          "lib/loader.ts": "export const load = name => import(`../widgets/${name}.js`);",
          "widgets/Map.tsx": 'export const marker = "MAP";',
          "widgets/Private.server.ts": '"use server"; export const secret = "PRIVATE";',
          "unrelated/Other.ts": "export {};",
        },
        {},
        rscEnabled,
      );
      assertEquals(modules.paths.has("widgets/Map.tsx"), true);
      assertEquals(modules.paths.has("widgets/Private.server.ts"), false);
      assertEquals(modules.paths.has("widgets/Missing.tsx"), false);
      assertEquals(modules.paths.has("unrelated/Other.ts"), false);
    }
  });
  for (const rscEnabled of [false, true]) {
    for (const nested of [false, true]) {
      it(`keeps rejected discovery candidates out of release dependencies: RSC ${rscEnabled}, nested ${nested}`, async () => {
        const projectDir = "/computed-release";
        const loader = "export const load = name => import(`../widgets/${name}.js`);";
        const files = {
          "app/page.tsx": '"use client"; ' +
            (nested ? 'export { load } from "../lib/loader.ts";' : loader),
          "lib/loader.ts": loader,
          "widgets/Map.tsx": 'export const marker = "MAP";',
          "widgets/Server.ts": '"use server"; export const secret = "PRIVATE_DIRECTIVE";',
          "widgets/Secrets.ts": 'import "server-only"; export const secret = "PRIVATE_MARKER";',
          "widgets/Action.ts": 'export async function action() { "use server"; }',
        };
        const config = { experimental: { rsc: rscEnabled } };
        const manifest = await collect(files, config, rscEnabled);
        const adapter = createMockAdapter();
        for (const [path, source] of Object.entries(files)) {
          adapter.fs.files.set(`${projectDir}/${path}`, source);
        }
        const bundle = await bundleBrowserModuleWithMetadata(`${projectDir}/app/page.tsx`, {
          adapter,
          projectDir,
          config,
        });
        const dependencies = bundle.dependencies.map(({ path }) =>
          path.slice(projectDir.length + 1)
        );
        assertEquals(dependencies.includes("widgets/Map.tsx"), true);
        assertEquals(dependencies.filter((path) => !manifest.paths.has(path)), []);
        const module = await import("data:text/javascript;base64," + btoa(bundle.source));
        assertEquals((await module.load("Map")).marker, "MAP");
        assertEquals(bundle.source.includes("PRIVATE_DIRECTIVE"), false);
        assertEquals(bundle.source.includes("PRIVATE_MARKER"), false);
      });
    }
  }
});
