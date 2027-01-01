import { ESBUILD_WASM_URL } from "#veryfront/platform/compat/esbuild-shared.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { serverLogger } from "#veryfront/utils/logger/logger.ts";
import { mergeConfigWithDefaults } from "./loader-config-merge.ts";
import type { VeryfrontConfig } from "./schemas/index.ts";

const logger = serverLogger.component("config");

function mergeConfigs(userConfig: Partial<VeryfrontConfig>): VeryfrontConfig {
  return mergeConfigWithDefaults(userConfig, logger);
}

describe("config default merging", () => {
  it("keeps only the selected filesystem backend outside proxy mode", () => {
    const merged = mergeConfigs({
      fs: {
        type: "github",
        github: { token: "token", owner: "owner", repo: "repo" },
      },
    });

    assertEquals(merged.fs, {
      type: "github",
      github: { token: "token", owner: "owner", repo: "repo" },
    });
  });

  it("copies GitHub cache and retry options without sharing mutable user configuration", () => {
    const github = {
      token: "<TOKEN>",
      owner: "owner",
      repo: "repo",
      cache: { enabled: false, ttl: 1234 },
      retry: { maxRetries: 1, initialDelay: 12, maxDelay: 200 },
    };
    const merged = mergeConfigs({ fs: { type: "github", github } });
    assertEquals(merged.fs, { type: "github", github });
    const selected = merged.fs?.github;
    assert(selected?.cache && selected.retry);
    assert(selected !== github);
    assert(selected.cache !== github.cache);
    assert(selected.retry !== github.retry);
    selected.cache.ttl = 9999;
    selected.retry.maxRetries = 9;
    assertEquals(github.cache.ttl, 1234);
    assertEquals(github.retry.maxRetries, 1);
  });

  it("copies explicit Veryfront cache and retry options outside proxy mode", () => {
    const veryfront = {
      apiBaseUrl: "https://api.example.com",
      proxyMode: false,
      cache: { enabled: false, ttl: 1234 },
      retry: { maxRetries: 1, initialDelay: 12, maxDelay: 200 },
    };
    const merged = mergeConfigs({ fs: { type: "veryfront-api", veryfront } });
    assertEquals(merged.fs, { type: "veryfront-api", veryfront });
    const selected = merged.fs?.veryfront;
    assert(selected?.cache && selected.retry);
    assert(selected !== veryfront);
    assert(selected.cache !== veryfront.cache);
    assert(selected.retry !== veryfront.retry);
    selected.cache.ttl = 9999;
    selected.retry.maxRetries = 9;
    assertEquals(veryfront.cache.ttl, 1234);
    assertEquals(veryfront.retry.maxRetries, 1);
  });

  it("keeps default cache.render when user overrides only cache.dir", () => {
    const merged = mergeConfigs({ cache: { dir: "/custom" } });
    assertEquals(merged.cache?.dir, "/custom");
    assertEquals(merged.cache?.render?.type, "memory");
    assertEquals(merged.cache?.render?.maxEntries, 500);
  });

  it("keeps default build.esbuild fields when user overrides only build.outDir", () => {
    const merged = mergeConfigs({ build: { outDir: "out" } });
    assertEquals(merged.build?.outDir, "out");
    assertEquals(merged.build?.esbuild?.worker, false);
    assertEquals(merged.build?.esbuild?.wasmURL, ESBUILD_WASM_URL);
  });

  it("keeps default theme colors when user sets an unrelated color", () => {
    const merged = mergeConfigs({ theme: { colors: { secondary: "#000000" } } });
    assertEquals(merged.theme?.colors?.primary, "#3B82F6");
    assertEquals(merged.theme?.colors?.secondary, "#000000");
  });
});
