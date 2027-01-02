import "#veryfront/schemas/_test-setup.ts";
import "./styles-builder/__tests__/css-processor-setup.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { afterEach, beforeEach } from "#veryfront/testing/bdd.ts";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { getHostEnv, setEnv } from "#veryfront/platform/compat/process.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { generateHTMLShellParts } from "./html-shell-generator.ts";
import type { RenderMetadata } from "#veryfront/types";
import type { HTMLGenerationOptions } from "./types.ts";
import {
  clearReleaseAssetManifestCache,
  registerManifestFetcherForRelease,
} from "#veryfront/release-assets/manifest-cache.ts";
import {
  RELEASE_ASSET_DEPENDENCY_IMPORT_MAP_ENV_FLAG,
} from "#veryfront/release-assets/constants.ts";
import type { ReleaseAssetManifest } from "#veryfront/release-assets/manifest-schema.ts";
import { VERYFRONT_VERSION } from "#veryfront/utils/constants/cdn.ts";

const PAGE_HASH = "a".repeat(64);
const CHAT_HASH = "b".repeat(64);
const COMPONENT_HASH = "d".repeat(64);
const REACT_HASH = "e".repeat(64);
const PIN_KEY_A = "on:z7bg3qnfgtcb";
const ENCODED_PIN_KEY_A = encodeURIComponent(PIN_KEY_A);

function meta(): RenderMetadata {
  return { title: "T", slug: "index", frontmatter: {} };
}

function prodOptions(overrides: Partial<HTMLGenerationOptions> = {}): HTMLGenerationOptions {
  const adapter = createMockAdapter();
  adapter.fs.files.set("/proj/pages/index.tsx", "export default () => null;");
  return {
    adapter,
    projectId: "p",
    mode: "production",
    config: { dev: { components: [] } },
    environment: "production",
    projectDir: "/proj",
    pagePath: "/proj/pages/index.tsx",
    projectSlug: "demo",
    prodHydrationModulePath: overrides.releaseId
      ? "/_veryfront/hydration-runtime.deadbeef.js"
      : undefined,
    ...overrides,
  };
}

function extractImportMap(html: string): Record<string, string> {
  const match = html.match(/<script type="importmap">\s*([\s\S]*?)\s*<\/script>/);
  assert(match?.[1], "expected an inline import map");
  return (JSON.parse(match[1]) as { imports?: Record<string, string> }).imports ?? {};
}

function extractModulePreloadHrefs(html: string): string[] {
  return Array.from(
    html.matchAll(/<link rel="modulepreload" href="([^"]+)">/g),
    (match) => match[1]!,
  );
}

function manifest(): ReleaseAssetManifest {
  return {
    schemaVersion: 2,
    projectId: "p",
    releaseId: "rel-1",
    releaseVersion: 1,
    manifestVersion: 1,
    builderVersion: "0.1.1300",
    sourceContentHash: "a".repeat(64),
    createdAt: "2026-06-12T00:00:00.000Z",
    assetBasePath: "/_vf/assets",
    modules: {
      "pages/index.tsx": { contentHash: PAGE_HASH, size: 1, contentType: "text/javascript" },
    },
    css: [],
    routes: { "/": { modules: ["pages/index.tsx"], css: [] } },
    dependencies: {},
    dependencyMode: "immutable",
  };
}

describe("html shell release asset manifest consumption", () => {
  const originalDependencyFlag = getHostEnv(RELEASE_ASSET_DEPENDENCY_IMPORT_MAP_ENV_FLAG);

  beforeEach(() => clearReleaseAssetManifestCache());
  afterEach(() => {
    setEnv(RELEASE_ASSET_DEPENDENCY_IMPORT_MAP_ENV_FLAG, originalDependencyFlag ?? "");
    clearReleaseAssetManifestCache();
  });

  it("keeps plain module URLs for a self-hosted server without a release or manifest", async () => {
    const result = await generateHTMLShellParts(meta(), prodOptions());
    const hrefs = extractModulePreloadHrefs(result.start);

    assertEquals(hrefs.includes("/_vf_modules/pages/index.js"), true);
    assert(!result.start.includes("/_vf/assets/"));
    assert(!result.start.includes("vf_release="));
  });

  it("emits a hashed asset URL for a covered page", async () => {
    registerManifestFetcherForRelease(
      "rel-1",
      () => Promise.resolve({ state: "ready", manifest_version: 1, manifest: manifest() }),
    );

    const result = await generateHTMLShellParts(meta(), prodOptions({ releaseId: "rel-1" }));
    assertStringIncludes(result.start, `/_vf/assets/${PAGE_HASH}.js`);
  });

  it("version-stamps fallback module URLs when a release has no manifest", async () => {
    const result = await generateHTMLShellParts(meta(), prodOptions({ releaseId: "rel-1" }));

    assertStringIncludes(result.start, "/_vf_modules/pages/index.js?vf_release=rel-1");
    assert(!result.start.includes("/_vf/assets/"));
  });

  it("preserves release params when pinning fallback page and import-map modules", async () => {
    const result = await generateHTMLShellParts(
      meta(),
      prodOptions({
        releaseId: "rel-1",
        dependencyPinningCacheKey: PIN_KEY_A,
        dependencyPinningDependencies: {
          react: "18.3.1",
          veryfront: "0.1.10",
        },
      }),
    );
    const imports = extractImportMap(result.start);

    assertStringIncludes(
      result.start,
      `/_vf_modules/_pins/${ENCODED_PIN_KEY_A}/pages/index.js?vf_release=rel-1&amp;vf_runtime=${VERYFRONT_VERSION}`,
    );
    assertEquals(
      imports["veryfront/router"],
      `/_vf_modules/_pins/${ENCODED_PIN_KEY_A}/_veryfront/react/runtime/core.js`,
    );
    assertEquals(imports["@/"], `/_vf_modules/_pins/${ENCODED_PIN_KEY_A}/`);
  });

  it("uses manifest route closure preloads for index routes", async () => {
    registerManifestFetcherForRelease("rel-1", () =>
      Promise.resolve({
        state: "ready",
        manifest_version: 1,
        manifest: {
          ...manifest(),
          modules: {
            "pages/index.tsx": {
              contentHash: PAGE_HASH,
              size: 1,
              contentType: "text/javascript",
            },
            "components/Hero.tsx": {
              contentHash: COMPONENT_HASH,
              size: 1,
              contentType: "text/javascript",
            },
          },
          routes: { "/": { modules: ["pages/index.tsx", "components/Hero.tsx"], css: [] } },
        },
      }));
    const result = await generateHTMLShellParts(meta(), prodOptions({ releaseId: "rel-1" }));
    assertStringIncludes(result.start, `/_vf/assets/${COMPONENT_HASH}.js`);
  });

  it("discovers the starter chat dependency graph in one HTML pass", async () => {
    setEnv(RELEASE_ASSET_DEPENDENCY_IMPORT_MAP_ENV_FLAG, "1");
    const release = manifest();
    const page = "app/page.tsx";
    release.modules = { [page]: release.modules["pages/index.tsx"]! };
    release.routes = { "/": { modules: [page], css: [] } };
    const hashes = Array.from({ length: 435 }, (_, i) => i.toString(16).padStart(64, "0"));
    for (const [i, contentHash] of hashes.entries()) {
      const key = i === 0 ? "veryfront/chat" : `__dependencies__/chunk-${i}.js`;
      release.dependencies[key] = { contentHash, size: 1024, contentType: "text/javascript" };
    }
    release.dependencies["react/jsx-runtime"] = release
      .dependencies["__dependencies__/chunk-1.js"]!;
    registerManifestFetcherForRelease(
      "rel-1",
      () => Promise.resolve({ state: "ready", manifest_version: 1, manifest: release }),
    );

    const { start } = await generateHTMLShellParts(
      meta(),
      prodOptions({ releaseId: "rel-1", pagePath: `/proj/${page}` }),
    );
    const hrefs = extractModulePreloadHrefs(start);
    const hints = new Set(hrefs);
    assertEquals(hashes.filter((hash) => !hints.has(`/_vf/assets/${hash}.js`)).length, 0);
    assertEquals(hrefs.length, hints.size);
  });

  it("emits the manifest CSS asset link when the manifest carries CSS", async () => {
    const CSS_HASH = "c".repeat(64);
    registerManifestFetcherForRelease("rel-1", () =>
      Promise.resolve({
        state: "ready",
        manifest_version: 1,
        manifest: {
          ...manifest(),
          css: [{
            contentHash: CSS_HASH,
            size: 10,
            contentType: "text/css",
            styleProfileHash: "d".repeat(64),
            cssPipelineIdentity: "tailwind-v4",
          }],
          routes: { "/": { modules: ["pages/index.tsx"], css: [CSS_HASH] } },
        },
      }));
    const result = await generateHTMLShellParts(meta(), prodOptions({ releaseId: "rel-1" }));
    assertStringIncludes(result.start, `/_vf/assets/${CSS_HASH}.css`);
    // The JIT project-CSS link is replaced, not duplicated.
    assert(!result.start.includes("/_vf/css/"));
  });

  it("keeps covered HTTP import-map dependencies on CDN URLs by default", async () => {
    registerManifestFetcherForRelease("rel-1", () =>
      Promise.resolve({
        state: "ready",
        manifest_version: 1,
        manifest: {
          ...manifest(),
          dependencies: {
            "https://esm.sh/react@19.2.4?deps=csstype%403.2.3&target=es2022": {
              contentHash: REACT_HASH,
              size: 10,
              contentType: "text/javascript",
            },
          },
        },
      }));
    const result = await generateHTMLShellParts(meta(), prodOptions({ releaseId: "rel-1" }));
    assertStringIncludes(result.start, `"react":"https://esm.sh/react@19.2.4`);
    assert(!result.start.includes(`"react":"/_vf/assets/${REACT_HASH}.js"`));
    assertStringIncludes(result.start, `"react-dom/client":"https://esm.sh/react-dom@19.2.4`);
  });

  it("rewrites covered HTTP import-map dependencies when explicitly enabled", async () => {
    setEnv(RELEASE_ASSET_DEPENDENCY_IMPORT_MAP_ENV_FLAG, "1");
    registerManifestFetcherForRelease("rel-1", () =>
      Promise.resolve({
        state: "ready",
        manifest_version: 1,
        manifest: {
          ...manifest(),
          dependencies: {
            "https://esm.sh/react@19.2.4?deps=csstype%403.2.3&target=es2022": {
              contentHash: REACT_HASH,
              size: 10,
              contentType: "text/javascript",
            },
          },
        },
      }));
    const result = await generateHTMLShellParts(meta(), prodOptions({ releaseId: "rel-1" }));
    assertStringIncludes(result.start, `"react":"/_vf/assets/${REACT_HASH}.js"`);
    assertStringIncludes(result.start, `"react-dom/client":"https://esm.sh/react-dom@19.2.4`);
  });

  it("uses one ready manifest snapshot on a cold first render", async () => {
    registerManifestFetcherForRelease("rel-1", () =>
      Promise.resolve({
        state: "ready",
        manifest_version: 1,
        manifest: {
          ...manifest(),
          css: [{
            contentHash: "f".repeat(64),
            size: 10,
            contentType: "text/css",
            styleProfileHash: "d".repeat(64),
            cssPipelineIdentity: "tailwind-v4",
          }],
          dependencies: {
            "https://esm.sh/react@19.2.4?deps=csstype%403.2.3&target=es2022": {
              contentHash: REACT_HASH,
              size: 10,
              contentType: "text/javascript",
            },
          },
        },
      }));

    const result = await generateHTMLShellParts(meta(), prodOptions({ releaseId: "rel-1" }));
    assertStringIncludes(result.start, `/_vf/assets/${PAGE_HASH}.js`);
    assertStringIncludes(result.start, `/_vf/assets/${"f".repeat(64)}.css`);
    assertStringIncludes(result.start, `"react":"https://esm.sh/react@19.2.4`);
  });

  it("treats an undefined manifest option as absent and fetches the ready manifest", async () => {
    registerManifestFetcherForRelease(
      "rel-1",
      () => Promise.resolve({ state: "ready", manifest_version: 1, manifest: manifest() }),
    );

    const result = await generateHTMLShellParts(
      meta(),
      prodOptions(
        {
          releaseId: "rel-1",
          releaseAssetManifest: undefined,
        } as Partial<HTMLGenerationOptions> & { releaseAssetManifest?: ReleaseAssetManifest },
      ),
    );

    assertStringIncludes(result.start, `/_vf/assets/${PAGE_HASH}.js`);
  });

  it("keeps covered framework import-map entries on the module-server path", async () => {
    registerManifestFetcherForRelease("rel-1", () =>
      Promise.resolve({
        state: "ready",
        manifest_version: 1,
        manifest: {
          ...manifest(),
          dependencies: {
            "veryfront/chat": {
              contentHash: CHAT_HASH,
              size: 10,
              contentType: "text/javascript",
            },
          },
        },
      }));
    const result = await generateHTMLShellParts(meta(), prodOptions({ releaseId: "rel-1" }));
    assert(!result.start.includes(`/_vf/assets/${CHAT_HASH}.js`));
    const imports = extractImportMap(result.start);
    assertEquals(
      imports["veryfront/chat"],
      `/_vf_modules/_veryfront/chat/index.js?vf_release=rel-1&vf_runtime=${VERYFRONT_VERSION}`,
    );
    assertEquals(imports["@/"], "/_vf_modules/");
  });

  it("never consumes the release manifest for a studio embed", async () => {
    registerManifestFetcherForRelease(
      "rel-1",
      () => Promise.resolve({ state: "ready", manifest_version: 1, manifest: manifest() }),
    );

    const result = await generateHTMLShellParts(
      meta(),
      prodOptions({ releaseId: "rel-1", studioEmbed: true }),
    );

    assertEquals(
      result.start.includes("/_vf/assets/"),
      false,
      "studio embeds must never emit content-addressed release asset URLs",
    );
    const pageModulePreloads = extractModulePreloadHrefs(result.start).filter((href) =>
      href.startsWith("/_vf_modules/") || href.startsWith("/_vf/assets/")
    );
    assertEquals(
      pageModulePreloads,
      ["/_vf_modules/pages/index.js?studio_embed=true"],
      "studio embeds must preload through the module server so live edits reach the iframe",
    );
  });

  it("falls back to the existing URL for a page the manifest does not cover", async () => {
    registerManifestFetcherForRelease(
      "rel-1",
      () => Promise.resolve({ state: "ready", manifest_version: 1, manifest: manifest() }),
    );

    const result = await generateHTMLShellParts(
      meta(),
      prodOptions({ releaseId: "rel-1", pagePath: "/proj/pages/uncovered.tsx" }),
    );
    assertStringIncludes(result.start, "/_vf_modules/pages/uncovered.js");
    assertEquals(
      extractModulePreloadHrefs(result.start).includes(`/_vf/assets/${PAGE_HASH}.js`),
      false,
    );
  });
});
