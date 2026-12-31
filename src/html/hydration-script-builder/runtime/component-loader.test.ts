import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { VERSION } from "#veryfront/utils/version-constant.ts";
import type { ModuleNamespace, RuntimeWindow } from "./env.ts";
import type { RuntimeLogging } from "./shared.ts";
import type { AllowDocumentReload, SnapshotModuleImporter } from "./snapshot-modules.ts";
import { type ComponentLoader, createComponentLoader } from "./component-loader.ts";

const MODULE_SERVER_URL = "/_vf_modules";

function silentLogging(): RuntimeLogging {
  return {
    DEBUG: false,
    log: () => {},
    logError: () => {},
    logBackgroundFetchFailure: () => {},
    perfStart: () => {},
    perfEnd: () => 0,
  };
}

interface LoaderHarness {
  loader: ComponentLoader;
  window: RuntimeWindow;
  importedUrls: string[];
  reloadRequests: string[];
}

function createLoaderHarness(
  importSnapshotBoundModule?: (
    moduleUrl: string,
    allowDocumentReload?: AllowDocumentReload,
  ) => Promise<ModuleNamespace>,
): LoaderHarness {
  const importedUrls: string[] = [];
  const reloadRequests: string[] = [];
  const window = {} as unknown as RuntimeWindow;

  const snapshotModules: SnapshotModuleImporter = {
    importSnapshotBoundModule: (moduleUrl, allowDocumentReload) => {
      importedUrls.push(moduleUrl);
      if (allowDocumentReload) reloadRequests.push(moduleUrl);
      if (importSnapshotBoundModule) {
        return importSnapshotBoundModule(moduleUrl, allowDocumentReload);
      }
      return Promise.resolve({ default: { name: "Component:" + moduleUrl } });
    },
    recoverFromSnapshotBoundModuleFailure: () => Promise.resolve(false),
  };

  const loader = createComponentLoader({
    window,
    logging: silentLogging(),
    moduleServerUrl: MODULE_SERVER_URL,
    snapshotModules,
  });

  return { loader, window, importedUrls, reloadRequests };
}

describe("hydration-script-builder/runtime/component-loader", () => {
  describe("pathToModuleUrl", () => {
    it("preserves configured roots that contain a conventional directory", () => {
      const { loader } = createLoaderHarness();
      for (
        const path of ["src/pages/index.js", "custom/app/layout.mjs", "project/app/layout.tsx"]
      ) {
        assertEquals(loader.pathToModuleUrl(path), `/_vf_modules/${path}.js`);
      }
    });

    it("keeps the first project directory when source directories are nested", () => {
      const { loader } = createLoaderHarness();
      for (const extension of ["js", "mjs", "ts", "tsx", "jsx"]) {
        const path = `pages/components/index.${extension}`;
        assertEquals(loader.pathToModuleUrl(path), `/_vf_modules/${path}.js`);
      }
    });

    it("decodes a module endpoint once and keeps literal double endings separate", () => {
      const { loader } = createLoaderHarness();
      const endpoint = "/_vf_modules/pages/components/index.ts.js";
      assertEquals(loader.pathToModuleUrl(endpoint), endpoint);
      loader.setReleaseAssetModules({
        "pages/components/index.ts": "/assets/typed.js",
        "pages/components/index.ts.js": "/assets/script.js",
      });
      assertEquals(loader.pathToModuleUrl(endpoint), "/assets/typed.js");
      assertEquals(loader.pathToModuleUrl("pages/components/index.ts.js"), "/assets/script.js");
    });

    it("retains exact source identity for hydration roots", () => {
      const { loader } = createLoaderHarness();
      for (const ext of ["ts", "tsx", "js", "jsx", "mjs", "mdx"]) {
        assertEquals(
          loader.pathToModuleUrl(`app/layout.${ext}`),
          `/_vf_modules/app/layout.${ext}.js`,
        );
      }
      loader.setReleaseAssetModules({ "app/layout.tsx": "/_vf/assets/sibling.js" });
      assertEquals(loader.pathToModuleUrl("app/layout.ts"), "/_vf_modules/app/layout.ts.js");
    });

    it("uses legacy asset lookup only for one unambiguous source", () => {
      const { loader } = createLoaderHarness();
      loader.setReleaseAssetModules({ "app/layout.tsx": "/_vf/assets/layout.js" });
      assertEquals(loader.pathToModuleUrl("app/layout"), "/_vf/assets/layout.js");
      loader.setReleaseAssetModules({
        "app/layout.tsx": "/_vf/assets/layout.js",
        "app/layout.ts": "/_vf/assets/other.js",
      });
      assertEquals(loader.pathToModuleUrl("app/layout"), "/_vf_modules/app/layout.js");
      assertEquals(loader.pathToModuleUrl("app/layout.tsx"), "/_vf/assets/layout.js");
    });

    it("maps a recognised source directory to a module-server URL", () => {
      const { loader } = createLoaderHarness();
      assertEquals(loader.pathToModuleUrl("pages/blog.mdx"), "/_vf_modules/pages/blog.mdx.js");
      assertEquals(
        loader.pathToModuleUrl("/project/app/layout.tsx"),
        "/_vf_modules/app/layout.tsx.js",
      );
    });

    it("keeps local document module paths relative to the project root", async () => {
      const { loader, importedUrls } = createLoaderHarness();
      const data = { clientModuleStrategy: "fs", isolatedClientPage: true } as const;
      assertEquals(
        loader.pathToModuleUrl("knowledge/app/page.tsx", false, data),
        "/_vf_modules/knowledge/app/page.tsx.js",
      );
      loader.setHMRRefreshTimestamp("123");
      await loader.loadComponent("knowledge/app/(team)/layout.tsx", data);
      assertEquals(importedUrls, ["/_vf_modules/knowledge/app/(team)/layout.tsx.js?t=123"]);
    });

    it("falls back to the raw path for unrecognised directories", () => {
      const { loader } = createLoaderHarness();
      assertEquals(loader.pathToModuleUrl("custom/thing.tsx"), "/_vf_modules/custom/thing.tsx.js");
      assertEquals(loader.pathToModuleUrl("extensionless"), "/_vf_modules/extensionless.js");
    });

    it("version-stamps fallback module URLs when release id is configured", () => {
      const { loader } = createLoaderHarness();
      loader.setReleaseId("rel-1");

      assertEquals(
        loader.pathToModuleUrl("pages/blog.mdx"),
        `/_vf_modules/pages/blog.mdx.js?vf_release=rel-1&vf_runtime=${VERSION}`,
      );
    });

    it("does not version-stamp studio embed fallback module URLs", () => {
      const { loader } = createLoaderHarness();
      loader.setReleaseId("rel-1");

      assertEquals(
        loader.pathToModuleUrl("pages/blog.mdx", true),
        "/_vf_modules/pages/blog.mdx.js?studio_embed=true",
      );
    });

    it("does not version-stamp HMR fallback module URLs", () => {
      const { loader } = createLoaderHarness();
      loader.setReleaseId("rel-1");
      loader.setHMRRefreshTimestamp("123");

      assertEquals(
        loader.pathToModuleUrl("pages/blog.mdx"),
        "/_vf_modules/pages/blog.mdx.js?t=123",
      );
    });

    it("pins mutable Pages Router module URLs to the rendered dependency snapshot", () => {
      const { loader } = createLoaderHarness();

      assertEquals(
        loader.pathToModuleUrl("pages/blog.mdx", false, {
          dependencyPinningCacheKey: "on:sha-a",
        }),
        "/_vf_modules/_pins/on%3Asha-a/pages/blog.mdx.js",
      );
    });

    it("keeps page and layout child resolution inside the path snapshot", () => {
      const { loader } = createLoaderHarness();

      for (const path of ["pages/blog.mdx", "app/layout.tsx"]) {
        const entry = loader.pathToModuleUrl(path, false, {
          dependencyPinningCacheKey: "on:sha-a",
        });
        const child = new URL("./child.js", `https://app.example${entry}`);
        assertEquals(child.pathname.includes("/_vf_modules/_pins/on%3Asha-a/"), true);
        assertEquals(child.searchParams.has("pins"), false);
      }
    });

    it("preserves flag-off Pages Router module URLs", () => {
      const { loader } = createLoaderHarness();

      assertEquals(
        loader.pathToModuleUrl("pages/blog.mdx", false, { dependencyPinningCacheKey: "off" }),
        "/_vf_modules/pages/blog.mdx.js",
      );
    });

    it("does not add dependency pins to content-addressed release assets", () => {
      const assetUrl = "/_vf/assets/" + "b".repeat(64) + ".js";
      const { loader } = createLoaderHarness();
      loader.setReleaseAssetModules({ "pages/blog.mdx": assetUrl });

      assertEquals(
        loader.pathToModuleUrl("pages/blog.mdx", false, {
          dependencyPinningCacheKey: "on:sha-a",
        }),
        assetUrl,
      );
    });

    it("keeps release asset module URLs ahead of fallback release stamping", () => {
      const assetUrl = "/_vf/assets/" + "a".repeat(64) + ".js";
      const { loader } = createLoaderHarness();
      loader.setReleaseId("rel-1");
      loader.setReleaseAssetModules({ "pages/blog.mdx": assetUrl });

      assertEquals(loader.pathToModuleUrl("pages/blog.mdx"), assetUrl);
    });

    it("rejects a release asset recorded under a different source extension", () => {
      const assetUrl = "/_vf/assets/" + "c".repeat(64) + ".js";
      const { loader } = createLoaderHarness();
      loader.setReleaseAssetModules({ "pages/blog.tsx": assetUrl });

      assertEquals(loader.pathToModuleUrl("pages/blog.mdx"), "/_vf_modules/pages/blog.mdx.js");
    });

    it("ignores release assets while HMR is serving fresh modules", () => {
      const assetUrl = "/_vf/assets/" + "d".repeat(64) + ".js";
      const { loader } = createLoaderHarness();
      loader.setReleaseAssetModules({ "pages/blog.mdx": assetUrl });
      loader.setHMRRefreshTimestamp("77");

      assertEquals(loader.pathToModuleUrl("pages/blog.mdx"), "/_vf_modules/pages/blog.mdx.js?t=77");
    });

    it("ignores release assets while Studio embed is serving fresh modules", () => {
      const assetUrl = "/_vf/assets/" + "e".repeat(64) + ".js";
      const { loader } = createLoaderHarness();
      loader.setReleaseAssetModules({ "pages/blog.mdx": assetUrl });
      loader.setStudioEmbed(true);

      assertEquals(
        loader.pathToModuleUrl("pages/blog.mdx"),
        "/_vf_modules/pages/blog.mdx.js",
        "studio embed must bypass immutable release assets so Studio edits appear",
      );
      assertEquals(
        loader.pathToModuleUrl("pages/blog.mdx", true),
        "/_vf_modules/pages/blog.mdx.js?studio_embed=true",
        "an explicit studio-embed request must also bypass release assets",
      );
    });
  });

  describe("module lists of a release", () => {
    const FULL = {
      "pages/a.tsx": "/assets/a1.js",
      "pages/b.tsx": "/assets/b1.js",
      "layouts/a.tsx": "/assets/layout1.js",
    };
    const address = (path: string, release?: string) => {
      const versions = release ? `?vf_release=${release}&vf_runtime=${VERSION}` : "";
      return `/_vf_modules/${path}.js${versions}`;
    };

    it("keeps every address when each page brings the full list", () => {
      const { loader } = createLoaderHarness();
      for (let visit = 0; visit < 2; visit++) {
        loader.setReleaseId("one");
        loader.setReleaseAssetModules({ ...FULL });
        for (const [path, asset] of Object.entries(FULL)) {
          assertEquals(loader.pathToModuleUrl(path, false, { releaseId: "one" }), asset);
          assertEquals(loader.pathToModuleUrl(path), asset);
        }
        assertEquals(loader.pathToModuleUrl("pages/other.tsx"), address("pages/other.tsx", "one"));
      }
    });

    it("keeps a page's own modules while another page of the release is prefetched", async () => {
      const { loader, importedUrls, window } = createLoaderHarness();
      const page = { releaseId: "one" };
      loader.setReleaseId("one");
      loader.setReleaseAssetModules({
        "pages/a.tsx": "/assets/a1.js",
        "layouts/a.tsx": "/assets/layout1.js",
      });
      await loader.loadComponent("pages/a.tsx", page);
      loader.setReleaseId("one");
      loader.setReleaseAssetModules({ "pages/b.tsx": "/assets/b1.js" });
      await loader.loadComponent("pages/b.tsx", page);
      await loader.loadComponent("layouts/a.tsx", page);
      assertEquals(importedUrls, ["/assets/a1.js", "/assets/b1.js", "/assets/layout1.js"]);
      assertEquals(window.__veryfrontReleaseAssetModules, FULL);
      // Page data without a list says nothing about the release's modules.
      loader.setReleaseAssetModules(null);
      assertEquals(loader.pathToModuleUrl("pages/a.tsx", false, page), "/assets/a1.js");
    });

    it("finishes a page with its own release when a newer one arrives", () => {
      const { loader, window } = createLoaderHarness();
      loader.setReleaseId("one");
      loader.setReleaseAssetModules(FULL);
      loader.setReleaseId("two");
      // Between the two calls no module of the old release counts as the new one's.
      assertEquals(window.__veryfrontReleaseAssetModules, null);
      assertEquals(
        loader.pathToModuleUrl("pages/a.tsx", false, { releaseId: "two" }),
        address("pages/a.tsx", "two"),
      );
      loader.setReleaseAssetModules({ "pages/b.tsx": "/assets/b2.js" });

      const old = { releaseId: "one" };
      assertEquals(loader.pathToModuleUrl("layouts/a.tsx", false, old), "/assets/layout1.js");
      assertEquals(loader.pathToModuleUrl("pages/b.tsx", false, old), "/assets/b1.js");
      const current = { releaseId: "two" };
      assertEquals(loader.pathToModuleUrl("pages/b.tsx", false, current), "/assets/b2.js");
      assertEquals(
        loader.pathToModuleUrl("pages/a.tsx", false, current),
        address("pages/a.tsx", "two"),
      );
      // Back to a page whose data is cached from the old release.
      loader.setReleaseId("one");
      assertEquals(loader.pathToModuleUrl("pages/b.tsx", false, old), "/assets/b1.js");
    });

    it("loads a component that two releases share once for each", async () => {
      const { loader, importedUrls } = createLoaderHarness();
      const [one, two] = [{ releaseId: "one" }, { releaseId: "two" }];
      loader.setReleaseId("one");
      loader.setReleaseAssetModules({ "layouts/a.tsx": "/assets/layout1.js" });
      loader.setReleaseId("two");
      loader.setReleaseAssetModules({ "layouts/a.tsx": "/assets/layout2.js" });
      const newer = await loader.loadComponent("layouts/a.tsx", two);
      const older = await loader.loadComponent("layouts/a.tsx", one);
      assertEquals(importedUrls, ["/assets/layout2.js", "/assets/layout1.js"]);
      assertEquals(await loader.loadComponent("layouts/a.tsx", two) === newer, true);
      assertEquals(await loader.loadComponent("layouts/a.tsx", one) === older, true);
      assertEquals(importedUrls.length, 2);
      loader.clearComponentCache("layouts/a.tsx");
      await loader.loadComponent("layouts/a.tsx", one);
      assertEquals(importedUrls.length, 3);
      // A module the older page didn't list is asked for in its own release.
      assertEquals(loader.pathToModuleUrl("lib/x.ts", false, one), address("lib/x.ts", "one"));
    });

    it("finishes a page without a release id with the list it came with", () => {
      const { loader } = createLoaderHarness();
      const page = { releaseAssetModules: { "layouts/a.tsx": "/assets/layout1.js" } };
      loader.setReleaseAssetModules(page.releaseAssetModules);
      loader.setReleaseId("new");
      assertEquals(loader.pathToModuleUrl("layouts/a.tsx", false, page), "/assets/layout1.js");
      loader.setReleaseAssetModules({ "layouts/a.tsx": "/assets/layout2.js" });
      assertEquals(loader.pathToModuleUrl("layouts/a.tsx", false, page), "/assets/layout1.js");
    });

    it("keeps the lists and components of the latest releases only", async () => {
      const { loader, importedUrls } = createLoaderHarness();
      const releases = ["1", "2", "3", "4"];
      for (const release of releases) {
        loader.setReleaseId(release);
        loader.setReleaseAssetModules({ "pages/a.tsx": `/assets/a${release}.js` });
        await loader.loadComponent("pages/a.tsx", { releaseId: release });
      }
      const urls = releases.map((releaseId) =>
        loader.pathToModuleUrl("pages/a.tsx", false, { releaseId })
      );
      assertEquals(urls, [
        address("pages/a.tsx", "1"),
        "/assets/a2.js",
        "/assets/a3.js",
        "/assets/a4.js",
      ]);
      for (const releaseId of releases) await loader.loadComponent("pages/a.tsx", { releaseId });
      assertEquals(importedUrls.slice(4), [address("pages/a.tsx", "1")]);
    });

    it("drops the components of older releases that never brought a list", async () => {
      const { loader, importedUrls } = createLoaderHarness();
      const load = (releaseId: string) => loader.loadComponent("pages/a.tsx", { releaseId });
      for (const release of ["1", "2", "3", "4"]) {
        loader.setReleaseId(release);
        await load(release);
      }
      for (const release of ["4", "3", "2"]) await load(release);
      assertEquals(importedUrls.length, 4);
      loader.setReleaseId("1");
      await load("1");
      assertEquals(importedUrls.length, 5);
    });

    it("keeps a list while newer releases bring none", () => {
      const { loader } = createLoaderHarness();
      loader.setReleaseId("1");
      loader.setReleaseAssetModules({ "layouts/a.tsx": "/assets/layout1.js" });
      for (const release of ["2", "3", "4", "1"]) loader.setReleaseId(release);
      const url = loader.pathToModuleUrl("layouts/a.tsx", false, { releaseId: "1" });
      assertEquals(url, "/assets/layout1.js");
    });

    it("finishes a page with its own list next to a new one of its release", () => {
      const { loader } = createLoaderHarness();
      const page = {
        releaseId: "1",
        releaseAssetModules: { "layouts/a.tsx": "/assets/layout1.js" },
      };
      for (const release of ["1", "2", "3", "4"]) {
        loader.setReleaseId(release);
        loader.setReleaseAssetModules({ "layouts/a.tsx": `/assets/layout${release}.js` });
      }
      loader.setReleaseId("1");
      loader.setReleaseAssetModules({ "pages/b.tsx": "/assets/b1.js" });
      const urls = ["layouts/a.tsx", "pages/b.tsx"].map((path) =>
        loader.pathToModuleUrl(path, false, page)
      );
      assertEquals(urls, ["/assets/layout1.js", "/assets/b1.js"]);
    });

    it("doesn't keep a component whose release was dropped while it loaded", async () => {
      const { loader, importedUrls } = createLoaderHarness();
      loader.setReleaseId("1");
      const loading = loader.loadComponent("pages/a.tsx", { releaseId: "1" });
      for (const release of ["2", "3", "4"]) loader.setReleaseId(release);
      assertEquals(await loading !== null, true);
      loader.setReleaseId("1");
      await loader.loadComponent("pages/a.tsx", { releaseId: "1" });
      assertEquals(importedUrls.length, 2);
    });

    it("never adds up lists without a release id of their own", () => {
      for (const release of [undefined, "standalone-dev"]) {
        const { loader } = createLoaderHarness();
        const page = { releaseId: release };
        loader.setReleaseId(release ?? null);
        loader.setReleaseAssetModules(FULL);
        loader.setReleaseId(release ?? null);
        loader.setReleaseAssetModules({ "pages/b.tsx": "/assets/b2.js" });
        const urlOf = (path: string) => loader.pathToModuleUrl(path, false, page);
        assertEquals(urlOf("pages/b.tsx"), "/assets/b2.js");
        assertEquals(urlOf("pages/a.tsx"), address("pages/a.tsx", release));
        loader.setReleaseAssetModules(null);
        assertEquals(urlOf("pages/b.tsx"), address("pages/b.tsx", release));
      }
    });
  });

  describe("release and embed switches", () => {
    it("mirrors its state onto window for the dev tooling that reads it", () => {
      const { loader, window } = createLoaderHarness();

      loader.setReleaseId("rel-9");
      loader.setStudioEmbed(true);
      loader.setHMRRefreshTimestamp("42");
      loader.setReleaseAssetModules({ "a.tsx": "/_vf/assets/a.js" });

      assertEquals(window.__veryfrontReleaseId, "rel-9");
      assertEquals(window.__veryfrontStudioEmbed, true);
      assertEquals(window.__veryfrontHMRRefreshTimestamp, "42");
      assertEquals(window.__veryfrontReleaseAssetModules, { "a.tsx": "/_vf/assets/a.js" });
    });

    it("treats an empty release id and a non-object asset map as absent", () => {
      const { loader, window } = createLoaderHarness();

      loader.setReleaseId("");
      loader.setReleaseAssetModules([] as unknown as Record<string, string>);

      assertEquals(window.__veryfrontReleaseId, null);
      assertEquals(window.__veryfrontReleaseAssetModules, null);
    });
  });

  describe("loadComponent", () => {
    it("returns null for an empty path", async () => {
      const { loader, importedUrls } = createLoaderHarness();
      assertEquals(await loader.loadComponent(undefined), null);
      assertEquals(importedUrls, []);
    });

    it("loads pinned components through snapshot recovery", async () => {
      const component = { name: "PinnedLayout" };
      const { loader, importedUrls } = createLoaderHarness(() =>
        Promise.resolve({ default: component })
      );

      const loaded = await loader.loadComponent("app/layout.tsx", {
        dependencyPinningCacheKey: "on:sha-a",
      });

      assertEquals(loaded, component);
      assertEquals(importedUrls, ["/_vf_modules/_pins/on%3Asha-a/app/layout.tsx.js"]);
    });

    it("prefers MDXLayout, then MainLayout, then the default export", async () => {
      const mdx = { name: "mdx" };
      const main = { name: "main" };
      const fallback = { name: "default" };

      const withAll = createLoaderHarness(() =>
        Promise.resolve({ MDXLayout: mdx, MainLayout: main, default: fallback })
      );
      assertEquals(await withAll.loader.loadComponent("pages/a.mdx"), mdx);

      const withMain = createLoaderHarness(() =>
        Promise.resolve({ MainLayout: main, default: fallback })
      );
      assertEquals(await withMain.loader.loadComponent("pages/a.mdx"), main);

      const withDefault = createLoaderHarness(() => Promise.resolve({ default: fallback }));
      assertEquals(await withDefault.loader.loadComponent("pages/a.mdx"), fallback);
    });

    it("serves a second load of the same path from the cache", async () => {
      const { loader, importedUrls } = createLoaderHarness();

      const first = await loader.loadComponent("pages/a.tsx");
      const second = await loader.loadComponent("pages/a.tsx");

      assertEquals(first, second);
      assertEquals(importedUrls.length, 1);
    });

    it("caches per dependency snapshot so two snapshots cannot share a component", async () => {
      const { loader, importedUrls } = createLoaderHarness();

      await loader.loadComponent("pages/a.tsx", { dependencyPinningCacheKey: "on:sha-a" });
      await loader.loadComponent("pages/a.tsx", { dependencyPinningCacheKey: "on:sha-b" });
      await loader.loadComponent("pages/a.tsx", { dependencyPinningCacheKey: "on:sha-a" });

      assertEquals(importedUrls, [
        "/_vf_modules/_pins/on%3Asha-a/pages/a.tsx.js",
        "/_vf_modules/_pins/on%3Asha-b/pages/a.tsx.js",
      ]);
    });

    it("shares one in-flight import between concurrent loads", async () => {
      let resolveImport: ((module: ModuleNamespace) => void) | undefined;
      const { loader, importedUrls } = createLoaderHarness(() =>
        new Promise<ModuleNamespace>((resolve) => {
          resolveImport = resolve;
        })
      );

      const first = loader.loadComponent("pages/a.tsx");
      const second = loader.loadComponent("pages/a.tsx");
      resolveImport?.({ default: { name: "Shared" } });

      assertEquals(await first, await second);
      assertEquals(importedUrls.length, 1);
    });

    it("returns null and keeps going when a module fails to load", async () => {
      const { loader } = createLoaderHarness(() => Promise.reject(new Error("boom")));

      assertEquals(await loader.loadComponent("pages/a.tsx"), null);
    });

    it("rethrows a dependency snapshot conflict so the caller can drop its cache", async () => {
      const conflict = Object.assign(new Error("snapshot gone"), {
        dependencySnapshotConflict: true,
      });
      const { loader } = createLoaderHarness(() => Promise.reject(conflict));

      let thrown: unknown;
      try {
        await loader.loadComponent("pages/a.tsx");
      } catch (error) {
        thrown = error;
      }

      assertEquals(thrown, conflict);
    });

    it("forwards allowDocumentReload:false so a speculative load cannot reload the page", async () => {
      const { loader, reloadRequests, importedUrls } = createLoaderHarness();

      await loader.loadComponent("pages/default.tsx");
      assertEquals(
        reloadRequests,
        ["/_vf_modules/pages/default.tsx.js"],
        "a foreground load must permit document-reload recovery",
      );

      await loader.loadComponent("pages/a.tsx", undefined, { allowDocumentReload: false });

      assertEquals(importedUrls.length, 2);
      assertEquals(
        reloadRequests,
        ["/_vf_modules/pages/default.tsx.js"],
        "allowDocumentReload:false must not request a document reload",
      );
    });

    it("clears one path or the whole cache", async () => {
      const { loader, importedUrls } = createLoaderHarness();

      await loader.loadComponent("pages/a.tsx", { dependencyPinningCacheKey: "on:sha-a" });
      await loader.loadComponent("pages/b.tsx");
      loader.clearComponentCache("pages/a.tsx");

      await loader.loadComponent("pages/a.tsx", { dependencyPinningCacheKey: "on:sha-a" });
      await loader.loadComponent("pages/b.tsx");
      assertEquals(importedUrls.length, 3);

      loader.clearComponentCache();
      await loader.loadComponent("pages/b.tsx");
      assertEquals(importedUrls.length, 4);
    });
  });
});
