import { VeryfrontError } from "#veryfront/errors/types.ts";
import { assert, assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { mergeFilesystemConfig } from "./loader-filesystem.ts";

describe("filesystem configuration", () => {
  it("merges nested options only for the selected backend", () => {
    const defaults = {
      type: "veryfront-api" as const,
      veryfront: {
        apiBaseUrl: "https://api.example.com",
        cache: { enabled: true, ttl: 500 },
        retry: { initialDelay: 100, maxRetries: 2 },
      },
    };
    const merged = mergeFilesystemConfig(defaults, {
      veryfront: { cache: { enabled: false }, retry: { maxRetries: 1 } },
    });
    assertEquals(merged.veryfront?.cache, { enabled: false, ttl: 500 });
    assertEquals(merged.veryfront?.retry, { initialDelay: 100, maxRetries: 1 });
    assertEquals(mergeFilesystemConfig(defaults, { type: "memory" }), { type: "memory" });
    assertThrows(
      () => mergeFilesystemConfig(defaults, { type: "memory", local: {} }),
      VeryfrontError,
      "do not match selected backend",
    );
  });

  it("copies platform-managed options and rejects project overrides", () => {
    const veryfront = {
      apiBaseUrl: "https://api.example.com",
      proxyMode: true,
      cache: { ttl: 500 },
      retry: { maxRetries: 2 },
    };
    const defaults = { type: "veryfront-api" as const, veryfront };
    const merged = mergeFilesystemConfig(defaults, undefined);
    assertEquals(merged, defaults);
    assert(merged.veryfront?.cache !== veryfront.cache);
    assert(merged.veryfront?.retry !== veryfront.retry);
    assertThrows(
      () => mergeFilesystemConfig(defaults, { type: "local" }),
      VeryfrontError,
      "platform-managed in proxy mode",
    );
  });
});
