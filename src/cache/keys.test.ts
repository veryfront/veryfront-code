import "#veryfront/schemas/_test-setup.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd";
import {
  assertEquals,
  assertMatch,
  assertNotEquals,
  assertThrows,
} from "#veryfront/testing/assert";
import {
  buildComponentCacheKey,
  buildConfigCacheKey,
  buildProxyManagerCacheKey,
  buildQueryAwareCacheKey,
  buildRenderCacheKey,
  buildRenderCachePrefix,
  CacheKeyPrefix,
  computeContentSourceId,
  DEFAULT_EXCLUDED_QUERY_PARAMS,
  filterQueryParams,
  isValidCacheKey,
  isValidCachePattern,
  parseRenderCacheKey,
  sanitizeCacheKey,
  sanitizeQueryParamsForCacheKey,
} from "./keys.ts";
import {
  clearReleaseAssetManifestCache,
  getReadyManifestForRender,
  getReadyManifestForRenderAsync,
  registerManifestFetcherForRelease,
} from "#veryfront/release-assets/manifest-cache.ts";
import type { ReleaseAssetManifest } from "#veryfront/release-assets/manifest-schema.ts";

const CANONICAL_PIN_KEY = "on:z7bg3qnfgtcb";
const API_CACHE_KEY_MAX_LENGTH = 512;
const API_CACHE_KEY_PATTERN = /^[a-zA-Z0-9_:.\-/]+$/;

describe("cache/keys", () => {
  describe("buildComponentCacheKey", () => {
    it("isolates pin-on hydration transforms by request origin", () => {
      const base = [
        "project",
        "/app/page.tsx",
        "content-hash",
        CANONICAL_PIN_KEY,
      ] as const;
      const originA = buildComponentCacheKey(...base, "https://a.example");
      const originB = buildComponentCacheKey(...base, "https://b.example");

      assertNotEquals(originA, originB);
    });

    it("preserves the flag-off component identity when an origin is supplied", () => {
      const legacy = "component:project:/app/page.tsx:hash";
      assertEquals(
        buildComponentCacheKey("project", "/app/page.tsx", "hash", "off"),
        buildComponentCacheKey(
          "project",
          "/app/page.tsx",
          "hash",
          "off",
          "https://a.example",
        ),
      );
      assertEquals(
        buildComponentCacheKey("project", "/app/page.tsx", "hash"),
        legacy,
      );
      assertEquals(
        buildComponentCacheKey("project", "/app/page.tsx", "hash", "off"),
        legacy,
      );
    });
  });

  describe("CacheKeyPrefix", () => {
    it("should have SSR_MODULE prefix", () => {
      assertEquals(CacheKeyPrefix.SSR_MODULE, "veryfront:ssr-module:");
    });

    it("should have CONFIG prefix", () => {
      assertEquals(CacheKeyPrefix.CONFIG, "config");
    });

    it("should have FILE prefix", () => {
      assertEquals(CacheKeyPrefix.FILE, "file");
    });
  });

  describe("buildRenderCachePrefix", () => {
    it("should build prefix for production", () => {
      const prefix = buildRenderCachePrefix("proj_123", "production", "rel_456", "production");
      assertMatch(prefix, /^proj_123:production:rel_456:.+$/);
    });

    it("should build prefix for preview", () => {
      const prefix = buildRenderCachePrefix("proj_123", "preview", "main", "production");
      assertMatch(prefix, /^proj_123:preview:main:.+$/);
    });

    it("should append :m{n} suffix when manifestVersion is provided", () => {
      const base = buildRenderCachePrefix("proj_123", "production", "rel_456", "production");
      const withManifest = buildRenderCachePrefix(
        "proj_123",
        "production",
        "rel_456",
        "production",
        1,
      );
      assertMatch(withManifest, /^proj_123:production:rel_456:.+:m1$/);
      assertNotEquals(base, withManifest);
    });

    it("separates the two compile modes for one project, environment and release", () => {
      const development = buildRenderCachePrefix("proj_123", "preview", "main", "development");
      const production = buildRenderCachePrefix("proj_123", "preview", "main", "production");

      assertNotEquals(development, production);
    });

    it("keeps the compile mode readable back out of a render cache key", () => {
      const key = buildRenderCacheKey(
        buildRenderCachePrefix("proj_123", "preview", "main", "development"),
        "page:index",
      );

      assertEquals(parseRenderCacheKey(key)?.compileMode, "cdev");
      assertEquals(parseRenderCacheKey(key)?.contentKey, "page:index");
    });

    it("reports no compile mode for a key written before the segment existed", () => {
      const legacy = "proj_123:preview:main:0.1.0:page:index";

      assertEquals(parseRenderCacheKey(legacy)?.compileMode, undefined);
      assertEquals(parseRenderCacheKey(legacy)?.contentKey, "page:index");
    });

    it("should produce identical prefix when manifestVersion is undefined (flag-off byte-identical)", () => {
      const withUndefined = buildRenderCachePrefix(
        "proj_123",
        "production",
        "rel_456",
        "production",
        undefined,
      );
      const withoutArg = buildRenderCachePrefix("proj_123", "production", "rel_456", "production");
      assertEquals(withUndefined, withoutArg);
    });
  });

  describe("render cache prefix + manifest consumption", () => {
    const makeManifest = (): ReleaseAssetManifest => ({
      schemaVersion: 2,
      manifestVersion: 1,
      projectId: "proj_123",
      releaseId: "rel_456",
      releaseVersion: 1,
      builderVersion: "0.1.765",
      sourceContentHash: "a".repeat(64),
      createdAt: "2026-06-12T00:00:00Z",
      assetBasePath: "/_vf/assets",
      modules: {},
      css: [],
      routes: {},
      dependencyMode: "immutable",
      dependencies: {},
    });

    afterEach(() => {
      clearReleaseAssetManifestCache();
      try {
        Deno.env.delete("VERYFRONT_RELEASE_ASSET_MANIFEST");
      } catch (_) { /* env may be read-only in some test configs */ }
    });

    it("flag off: getReadyManifestForRender returns null even when fetcher is registered", () => {
      try {
        Deno.env.delete("VERYFRONT_RELEASE_ASSET_MANIFEST");
      } catch (_) { /* ok */ }
      registerManifestFetcherForRelease("rel_456", async () => ({
        state: "ready",
        manifest_version: 1,
        manifest: makeManifest(),
      }));
      // With flag off, must return null
      assertEquals(getReadyManifestForRender("rel_456"), null);

      // Cache prefix is byte-identical whether manifestVersion is undefined or not passed
      const prefixNoManifest = buildRenderCachePrefix(
        "proj_123",
        "production",
        "rel_456",
        "production",
      );
      const prefixWithUndefined = buildRenderCachePrefix(
        "proj_123",
        "production",
        "rel_456",
        "production",
        undefined,
      );
      assertEquals(prefixNoManifest, prefixWithUndefined);
    });

    it("flag on + ready manifest: cache prefix gains :m{manifestVersion} suffix", async () => {
      Deno.env.set("VERYFRONT_RELEASE_ASSET_MANIFEST", "1");

      let resolvePromise!: () => void;
      const fetchDone = new Promise<void>((r) => {
        resolvePromise = r;
      });
      registerManifestFetcherForRelease("rel_456", async () => {
        resolvePromise();
        return { state: "ready", manifest_version: 1, manifest: makeManifest() };
      });

      // First call: cache miss → background fetch scheduled → returns null
      assertEquals(getReadyManifestForRender("rel_456"), null);

      // Wait for the background fetch to complete
      await fetchDone;
      await getReadyManifestForRenderAsync("rel_456");

      // Second call: cache hit → returns manifest
      const cached = getReadyManifestForRender("rel_456");
      assertEquals(cached?.manifestVersion, 1);

      // Prefixes must differ
      const prefixJIT = buildRenderCachePrefix("proj_123", "production", "rel_456", "production");
      const prefixManifest = buildRenderCachePrefix(
        "proj_123",
        "production",
        "rel_456",
        "production",
        cached?.manifestVersion,
      );
      assertNotEquals(prefixJIT, prefixManifest);
      assertMatch(prefixManifest, /:m1$/);
    });

    it("flag on + no ready manifest: prefix is identical to JIT prefix", () => {
      Deno.env.set("VERYFRONT_RELEASE_ASSET_MANIFEST", "1");
      // No fetcher registered → getReadyManifestForRender returns null
      const manifest = getReadyManifestForRender("rel_456");
      assertEquals(manifest, null);

      const prefixJIT = buildRenderCachePrefix("proj_123", "production", "rel_456", "production");
      const prefixWithNull = buildRenderCachePrefix(
        "proj_123",
        "production",
        "rel_456",
        "production",
        manifest?.manifestVersion,
      );
      assertEquals(prefixJIT, prefixWithNull);
    });
  });

  describe("buildRenderCacheKey", () => {
    it("should append content key to prefix", () => {
      assertEquals(
        buildRenderCacheKey("prefix:here", "page:blog/post"),
        "prefix:here:page:blog/post",
      );
    });
  });

  describe("parseRenderCacheKey", () => {
    it("should parse valid cache key", () => {
      assertEquals(parseRenderCacheKey("proj:production:rel:1.0.0:page:content"), {
        projectId: "proj",
        environment: "production",
        releaseKey: "rel",
        version: "1.0.0",
        compileMode: undefined,
        contentKey: "page:content",
      });
    });

    it("should return null for invalid key (too few parts)", () => {
      assertEquals(parseRenderCacheKey("proj:production:rel"), null);
    });

    it("should handle content key with colons", () => {
      assertEquals(parseRenderCacheKey("proj:prod:rel:1.0:a:b:c")?.contentKey, "a:b:c");
    });
  });

  describe("buildConfigCacheKey", () => {
    it("should build key for virtual filesystem", () => {
      assertMatch(buildConfigCacheKey("example-project", true), /^vf:example-project:.+$/);
    });

    it("separates virtual config caches by exact source target", () => {
      const main = buildConfigCacheKey("example-project", true, {
        productionMode: false,
        branch: "main",
      });
      const preview = buildConfigCacheKey("example-project", true, {
        productionMode: false,
        branch: "feature/integrations",
      });
      const release = buildConfigCacheKey("example-project", true, {
        productionMode: true,
        releaseId: "release-1",
      });
      const environment = buildConfigCacheKey("example-project", true, {
        productionMode: true,
        releaseId: "release-1",
        environmentName: "Production",
      });

      assertNotEquals(main, preview);
      assertNotEquals(main, release);
      assertNotEquals(release, environment);
      assertEquals(
        main.includes("source:branch:main"),
        true,
      );
      assertEquals(
        preview.includes("source:branch:feature%2Fintegrations"),
        true,
      );
      assertEquals(
        release.includes("source:release:release-1"),
        true,
      );
      assertEquals(
        environment.includes("source:environment:Production:release-1"),
        true,
      );
    });

    it("uses injective structured encoding for environment config sources", () => {
      const left = buildConfigCacheKey("example-project", true, {
        productionMode: true,
        environmentName: "Production:release-1",
        releaseId: "release-2",
      });
      const right = buildConfigCacheKey("example-project", true, {
        productionMode: true,
        environmentName: "Production",
        releaseId: "release-1:release-2",
      });

      assertNotEquals(left, right);
    });

    it("should build key for local filesystem", () => {
      // Should use hashed path with folder name, not absolute path
      // Format: config:local-{hash}-{folderName}:{version}
      assertMatch(
        buildConfigCacheKey("/path/to/project", false),
        /^config:local-[a-f0-9]+-project:.+$/,
      );
    });
  });

  describe("buildProxyManagerCacheKey", () => {
    it("requires an immutable release for production environments", () => {
      assertThrows(
        () => buildProxyManagerCacheKey("example-project", true, null, null, "Production"),
        Error,
        "Missing releaseId in production",
      );
    });

    it("separates production environment and release identities", () => {
      const environment = buildProxyManagerCacheKey(
        "example-project",
        true,
        "release-1",
        null,
        "Production",
      );
      const release = buildProxyManagerCacheKey(
        "example-project",
        true,
        "release-1",
        null,
      );

      assertNotEquals(environment, release);
      assertEquals(environment.includes("environment:Production:release-1"), true);
      assertEquals(release.includes("release:release-1"), true);
    });

    it("separates preview environments so adapter identities cannot collide", () => {
      const unnamed = buildProxyManagerCacheKey("example-project", false, null, "main");
      const preview = buildProxyManagerCacheKey("example-project", false, null, "main", "preview");

      assertNotEquals(unnamed, preview);
    });

    it("separates distinct preview environment names on the same branch", () => {
      const preview = buildProxyManagerCacheKey("example-project", false, null, "main", "preview");
      const staging = buildProxyManagerCacheKey("example-project", false, null, "main", "staging");

      assertNotEquals(preview, staging);
    });

    it("keeps the branch key stable when no environment is named", () => {
      assertEquals(
        buildProxyManagerCacheKey("example-project", false, null, "main"),
        "proxy:example-project:preview:main",
      );
    });

    it("escapes delimiters in an environment name", () => {
      const forged = buildProxyManagerCacheKey("example-project", false, null, "main", "a:b");

      assertEquals(forged.includes("a:b"), false);
      assertNotEquals(
        forged,
        buildProxyManagerCacheKey("example-project", false, null, "main", "a"),
      );
    });

    it("separates canonical projects and credential principals", () => {
      const first = buildProxyManagerCacheKey(
        "reusable-slug",
        false,
        null,
        "main",
        null,
        { projectId: "project-one", credentialPrincipal: "principal-one" },
      );
      const reassigned = buildProxyManagerCacheKey(
        "reusable-slug",
        false,
        null,
        "main",
        null,
        { projectId: "project-two", credentialPrincipal: "principal-one" },
      );
      const rotatedCredential = buildProxyManagerCacheKey(
        "reusable-slug",
        false,
        null,
        "main",
        null,
        { projectId: "project-one", credentialPrincipal: "principal-two" },
      );

      assertNotEquals(first, reassigned);
      assertNotEquals(first, rotatedCredential);
    });
  });

  describe("computeContentSourceId", () => {
    it("should return local-{branch} for local dev", () => {
      assertEquals(computeContentSourceId(true, "preview", "feature-x", null), "local-feature-x");
    });

    it("should return local-main for local dev with null branch", () => {
      assertEquals(computeContentSourceId(true, "preview", null, null), "local-main");
    });

    it("should return local-{branch} for local dev even in production environment", () => {
      assertEquals(computeContentSourceId(true, "production", "main", "rel_123"), "local-main");
    });

    it("should return preview-{branch} for remote preview", () => {
      assertEquals(
        computeContentSourceId(false, "preview", "feature-branch", null),
        "preview-feature-branch",
      );
    });

    it("should return preview-main for remote preview with null branch", () => {
      assertEquals(computeContentSourceId(false, "preview", null, null), "preview-main");
    });

    it("should return release-{releaseId} for remote production", () => {
      assertEquals(
        computeContentSourceId(false, "production", "main", "rel_abc123"),
        "release-rel_abc123",
      );
    });

    it("should throw for remote production without releaseId", () => {
      assertThrows(
        () => computeContentSourceId(false, "production", "main", null),
        Error,
        "Missing releaseId for production contentSourceId",
      );
    });

    it("should throw for remote production with undefined releaseId", () => {
      assertThrows(
        () => computeContentSourceId(false, "production", "main", undefined),
        Error,
        "Missing releaseId for production contentSourceId",
      );
    });
  });

  describe("filterQueryParams", () => {
    it("should exclude tracking params by default (exclude-list policy)", () => {
      const params = new URLSearchParams("page=1&utm_source=google&_hsenc=test");
      const result = filterQueryParams(params);
      assertEquals(result, [["page", "1"]]);
    });

    it("should return all params for explicit include-all policy", () => {
      const params = new URLSearchParams("a=1&b=2");
      const result = filterQueryParams(params, { policy: "include-all" });
      assertEquals(result, [["a", "1"], ["b", "2"]]);
    });

    it("should return empty array for ignore-all policy", () => {
      const params = new URLSearchParams("a=1&b=2");
      const result = filterQueryParams(params, { policy: "ignore-all" });
      assertEquals(result, []);
    });

    it("should filter to only included params for include-list policy", () => {
      const params = new URLSearchParams("a=1&b=2&c=3");
      const result = filterQueryParams(params, { policy: "include-list", params: ["a", "c"] });
      assertEquals(result, [["a", "1"], ["c", "3"]]);
    });

    it("should exclude specified params plus defaults for exclude-list policy", () => {
      const params = new URLSearchParams("page=1&utm_source=google&custom=val");
      const result = filterQueryParams(params, { policy: "exclude-list", params: ["custom"] });
      assertEquals(result, [["page", "1"]]);
    });

    it("should exclude default tracking params when using exclude-list", () => {
      const params = new URLSearchParams("page=1&utm_campaign=test&gclid=abc&fbclid=xyz");
      const result = filterQueryParams(params, { policy: "exclude-list" });
      assertEquals(result, [["page", "1"]]);
    });

    it("should exclude tracking and cache-busting params case-insensitively", () => {
      const params = new URLSearchParams(
        "page=1&UTM_SOURCE=google&GAD_SOURCE=ad&CACHEBUST=123&_=456",
      );
      const result = filterQueryParams(params);
      assertEquals(result, [["page", "1"]]);
    });
  });

  describe("sanitizeQueryParamsForCacheKey", () => {
    it("should return empty string when no query params", () => {
      const url = new URL("https://example.com/page");
      assertEquals(sanitizeQueryParamsForCacheKey(url), "");
    });

    it("should sanitize special characters in params", () => {
      const url = new URL("https://example.com/page?foo=bar&baz=qux");
      const result = sanitizeQueryParamsForCacheKey(url);
      // Should use hyphens instead of equals, two underscores instead of ampersands
      assertEquals(result, "baz-qux__foo-bar");
    });

    it("should encode values with special characters without collisions", () => {
      const url = new URL("https://example.com/page?url=https://example.com");
      const result = sanitizeQueryParamsForCacheKey(url);
      assertEquals(result, "url-https_3A_2F_2Fexample.com");
    });

    it("should keep distinct query values with different special characters", () => {
      const left = sanitizeQueryParamsForCacheKey(new URL("https://example.com/page?q=a/b"));
      const right = sanitizeQueryParamsForCacheKey(new URL("https://example.com/page?q=a:b"));
      assertNotEquals(left, right);
    });

    it("should respect ignore-all policy", () => {
      const url = new URL("https://example.com/page?a=1&b=2");
      const result = sanitizeQueryParamsForCacheKey(url, { policy: "ignore-all" });
      assertEquals(result, "");
    });

    it("should respect exclude-list policy", () => {
      const url = new URL("https://example.com/page?page=1&utm_source=google");
      const result = sanitizeQueryParamsForCacheKey(url, { policy: "exclude-list" });
      assertEquals(result, "page-1");
    });

    it("should preserve repeated query param value order while sorting keys", () => {
      const url = new URL("https://example.com/page?tag=b&tag=a&page=2");
      const result = sanitizeQueryParamsForCacheKey(url);
      assertEquals(result, "page-2__tag-b__tag-a");
    });

    it("should keep names, values and entries apart", () => {
      const queries = [
        "a-b=c",
        "a=b-c",
        "a=1_b-2",
        "a=1&b=2",
        "a_b=1",
        "a_5Fb=1",
        "a=1&_b=2",
        "a=1_&b=2",
        "a=",
        "a=-",
      ];
      const keys = queries.map((query) =>
        sanitizeQueryParamsForCacheKey(new URLSearchParams(query))
      );
      assertEquals(new Set(keys).size, queries.length);
      assertEquals(keys.filter((key) => !isValidCacheKey(key)), []);
    });

    it("should keep different repeated query param orders distinct", () => {
      const left = sanitizeQueryParamsForCacheKey(
        new URL("https://example.com/page?sort=price&sort=rating"),
      );
      const right = sanitizeQueryParamsForCacheKey(
        new URL("https://example.com/page?sort=rating&sort=price"),
      );
      assertNotEquals(left, right);
    });
  });

  describe("buildQueryAwareCacheKey", () => {
    it("should return slug when no URL provided", () => {
      assertEquals(buildQueryAwareCacheKey("/blog"), "/blog");
    });

    it("should normalize the root slug to a non-empty key", () => {
      assertEquals(buildQueryAwareCacheKey(""), "index");
      assertEquals(buildQueryAwareCacheKey("", new URL("https://example.com/")), "index");
    });

    it("should keep a page named index apart from the home page", () => {
      assertEquals(buildQueryAwareCacheKey("index"), "/index");
      assertEquals(buildQueryAwareCacheKey("docs/index"), "docs/index");
    });

    it("should encode the characters that separate the parts of a key", () => {
      const names = [
        ["page:blog", "page_3Ablog"],
        ["blog:q:a-1", "blog_3Aq_3Aa-1"],
        ["blog:theme-dark", "blog_3Atheme-dark"],
        ["blog|a-1", "blog_7Ca-1"],
        ["blog_3A", "blog_5F3A"],
        ["blog*", "blog_2A"],
        ["caf\u00e9 [1]", "caf_C3_A9_20_5B1_5D"],
      ] as const;
      for (const [slug, name] of names) {
        assertEquals(buildQueryAwareCacheKey(slug), name);
        // Clearing by prefix works only on names that are stored as they are.
        assertEquals(isValidCacheKey(name), true);
      }
    });

    it("should keep long names and queries short and apart", () => {
      const url = (length: number) => new URL(`https://example.com/?q=${"a".repeat(length)}`);
      const keys = [
        buildQueryAwareCacheKey("a".repeat(600)),
        buildQueryAwareCacheKey("a".repeat(601)),
        buildQueryAwareCacheKey("a", url(600)),
        buildQueryAwareCacheKey("a", url(601)),
      ];
      assertEquals(new Set(keys).size, keys.length);
      assertEquals(keys.filter((key) => key.length > 128), []);
      assertEquals(buildQueryAwareCacheKey("a".repeat(128)), "a".repeat(128));
    });

    it("should return slug when URL has no query params", () => {
      const url = new URL("https://example.com/blog");
      assertEquals(buildQueryAwareCacheKey("/blog", url), "/blog");
    });

    it("should append sanitized query params with :q: prefix", () => {
      const url = new URL("https://example.com/blog?page=2&sort=desc");
      const result = buildQueryAwareCacheKey("/blog", url);
      assertEquals(result, "/blog:q:page-2__sort-desc");
    });

    it("should ignore tracking params by default (exclude-list is default)", () => {
      const url = new URL("https://example.com/blog?page=1&utm_campaign=test");
      const result = buildQueryAwareCacheKey("/blog", url);
      assertEquals(result, "/blog:q:page-1");
    });

    it("should return just slug when all params are tracking params", () => {
      const url = new URL("https://example.com/blog?utm_source=google&utm_campaign=test");
      const result = buildQueryAwareCacheKey("/blog", url);
      assertEquals(result, "/blog");
    });

    it("should return just slug when all params are cache-busting params", () => {
      const url = new URL("https://example.com/blog?cb=123&cacheBust=456&cache_buster=789");
      const result = buildQueryAwareCacheKey("/blog", url);
      assertEquals(result, "/blog");
    });
  });

  describe("DEFAULT_EXCLUDED_QUERY_PARAMS", () => {
    it("should include common UTM parameters", () => {
      assertEquals(DEFAULT_EXCLUDED_QUERY_PARAMS.includes("utm_source"), true);
      assertEquals(DEFAULT_EXCLUDED_QUERY_PARAMS.includes("utm_campaign"), true);
      assertEquals(DEFAULT_EXCLUDED_QUERY_PARAMS.includes("utm_medium"), true);
    });

    it("should include common tracking IDs", () => {
      assertEquals(DEFAULT_EXCLUDED_QUERY_PARAMS.includes("gclid"), true);
      assertEquals(DEFAULT_EXCLUDED_QUERY_PARAMS.includes("fbclid"), true);
      assertEquals(DEFAULT_EXCLUDED_QUERY_PARAMS.includes("msclkid"), true);
    });

    it("should include HubSpot tracking params", () => {
      assertEquals(DEFAULT_EXCLUDED_QUERY_PARAMS.includes("_hsenc"), true);
      assertEquals(DEFAULT_EXCLUDED_QUERY_PARAMS.includes("_hsmi"), true);
    });
  });

  describe("sanitizeCacheKey / isValidCacheKey", () => {
    it("recognises a well-formed structural key as valid", () => {
      const key = "veryfront:ssr-module:proj_123:production:rel-abc:components/Button.tsx";
      assertEquals(isValidCacheKey(key), true);
    });

    it("treats the empty string as invalid", () => {
      assertEquals(isValidCacheKey(""), false);
    });

    it("rejects keys and patterns longer than the API limit", () => {
      assertEquals(isValidCacheKey("a".repeat(API_CACHE_KEY_MAX_LENGTH + 1)), false);
      assertEquals(isValidCachePattern(`prefix:${"*".repeat(API_CACHE_KEY_MAX_LENGTH)}`), false);
    });

    it("flags keys containing characters outside the allowed set", () => {
      assertEquals(isValidCacheKey("render:proj:/blog?ref=x&y=1"), false);
      assertEquals(isValidCacheKey("render:proj: has space"), false);
      assertEquals(isValidCacheKey("render:café"), false);
    });

    it("returns well-formed keys unchanged (no cache churn)", async () => {
      const key = "veryfront:ssr-module:proj_123:production:rel-abc:components/Button.tsx";
      assertEquals(await sanitizeCacheKey(key), key);
    });

    it("hashes complete dot segments while preserving prefix-bearing keys", async () => {
      const dot = await sanitizeCacheKey(".");
      const parent = await sanitizeCacheKey("..");
      assertEquals(dot.startsWith("vf-sanitized:"), true);
      assertEquals(parent.startsWith("vf-sanitized:"), true);
      assertNotEquals(dot, parent);
      assertEquals(await sanitizeCacheKey("prefix:."), "prefix:.");
      assertEquals(await sanitizeCacheKey("prefix:.."), "prefix:..");
    });

    it("truncates an overlong trusted backend prefix so the fallback stays API-valid", async () => {
      const sanitized = await sanitizeCacheKey("a b", "x".repeat(600));
      assertEquals(
        sanitized.length <= API_CACHE_KEY_MAX_LENGTH,
        true,
        "a trusted prefix must be truncated so the sanitized key stays API-valid",
      );
      assertEquals(
        isValidCacheKey(sanitized),
        true,
        "a truncated trusted prefix must still yield a valid concrete key",
      );
    });

    it("retains a valid trusted backend prefix on the fallback key", async () => {
      const sanitized = await sanitizeCacheKey("a b", "render:proj");
      assertEquals(
        sanitized.startsWith("render:proj:vf-sanitized:"),
        true,
        "a valid trusted prefix must be retained so prefix invalidation still reaches the fallback key",
      );
      assertEquals(
        isValidCacheKey(sanitized),
        true,
        "a prefixed fallback key must still be valid for the API backend",
      );
    });

    it("drops a trusted prefix that carries the reserved sanitized marker", async () => {
      assertEquals(
        await sanitizeCacheKey("a b", "vf-sanitized:evil"),
        await sanitizeCacheKey("a b"),
        "a marker-bearing prefix must be dropped entirely rather than aliased into the reserved namespace",
      );
    });

    it("treats `*` as a wildcard for patterns but not as a valid key character", () => {
      const pattern = "render:proj_123:production:rel-abc:*";
      // `*` is only valid in a del-pattern, never in a concrete key.
      assertEquals(isValidCachePattern(pattern), true);
      assertEquals(isValidCacheKey(pattern), false);
    });

    it("leaves a clean del-pattern (prefix + wildcard) unchanged", () => {
      const pattern = "render:proj_123:production:rel-abc:*";
      assertEquals(isValidCachePattern(pattern), true);
    });

    it("flags a del-pattern whose literal segment has invalid characters", () => {
      // Escaping a space in the literal prefix would inject `*` wildcards into
      // the glob, so the backend must refuse it rather than sanitize.
      assertEquals(isValidCachePattern("render:proj bad:*"), false);
    });

    it("maps a literal `*` to a valid concrete API key", async () => {
      const sanitized = await sanitizeCacheKey("render:proj:a*b");
      assertEquals(isValidCacheKey(sanitized), true);
      assertMatch(sanitized, API_CACHE_KEY_PATTERN);
      assertEquals(sanitized.includes("render:proj:a"), false);
    });

    it("does not collide a malformed key with a marker-looking valid key", async () => {
      assertNotEquals(await sanitizeCacheKey("a b"), await sanitizeCacheKey("a*20b"));
    });

    it("maps leaked query-string characters to a valid concrete API key", async () => {
      const sanitized = await sanitizeCacheKey("render:proj:/blog?ref=x&y=1");
      assertEquals(isValidCacheKey(sanitized), true);
      assertMatch(sanitized, API_CACHE_KEY_PATTERN);
      assertEquals(sanitized.includes("render:proj:/blog"), false);
    });

    it("does not retain secret-bearing path prefixes from malformed URLs", async () => {
      const sanitized = await sanitizeCacheKey(
        "https://example.com/reset/token/secret123?next=/account",
      );
      assertEquals(sanitized.includes("secret123"), false);
      assertEquals(isValidCacheKey(sanitized), true);
    });

    it("maps whitespace and non-ASCII characters to a valid concrete API key", async () => {
      const sanitized = await sanitizeCacheKey("render:café page");
      assertEquals(isValidCacheKey(sanitized), true);
      assertMatch(sanitized, API_CACHE_KEY_PATTERN);
      assertEquals(sanitized.includes("render:caf"), false);
    });

    it("always returns a valid, length-bounded concrete key", async () => {
      for (
        const input of [
          "",
          "a?b=c",
          "spaces here",
          "emoji-🚀-key",
          "tab\tchar",
          "percent%20already",
          "back\\slash",
          'quote"key',
          "a".repeat(API_CACHE_KEY_MAX_LENGTH + 1),
        ]
      ) {
        const sanitized = await sanitizeCacheKey(input);
        assertEquals(isValidCacheKey(sanitized), true);
        assertMatch(sanitized, API_CACHE_KEY_PATTERN);
        assertEquals(sanitized.length <= API_CACHE_KEY_MAX_LENGTH, true);
      }
    });

    it("keeps the reserved fallback namespace distinct from raw valid keys", async () => {
      const sanitized = await sanitizeCacheKey("a b");
      assertNotEquals(await sanitizeCacheKey(sanitized), sanitized);
    });

    it("is deterministic so a get derives the same key as its set", async () => {
      const raw = "render:proj:/blog?ref=x";
      assertEquals(await sanitizeCacheKey(raw), await sanitizeCacheKey(raw));
    });
  });
});
