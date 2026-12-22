import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { HandlerContext } from "../../types.ts";
import { readServedSourceSnapshot } from "./served-source-snapshot.ts";

function context(
  options: {
    production?: boolean;
    fingerprint?: () => Promise<string | undefined>;
  } = {},
): HandlerContext {
  return {
    resolvedEnvironment: options.production ? "production" : "preview",
    adapter: {
      fs: options.fingerprint ? { getSourceSnapshotFingerprint: options.fingerprint } : {},
    },
  } as unknown as HandlerContext;
}

async function headerFor(ctx: HandlerContext): Promise<string | null> {
  return (await readServedSourceSnapshot(ctx)) ?? null;
}

describe("readServedSourceSnapshot", () => {
  it("names the source snapshot a preview page was rendered from", async () => {
    const ctx = context({ fingerprint: () => Promise.resolve("abc123") });

    assertEquals(await headerFor(ctx), "veryfront-source-snapshot-multiset-v1:abc123");
  });

  it("never names a snapshot on a production response", async () => {
    let asked = false;
    const ctx = context({
      production: true,
      fingerprint: () => {
        asked = true;
        return Promise.resolve("abc123");
      },
    });

    assertEquals(await headerFor(ctx), null);
    assertEquals(asked, false);
  });

  it("leaves the page untouched without a fingerprint or when computing one fails", async () => {
    assertEquals(await headerFor(context()), null);
    assertEquals(await headerFor(context({ fingerprint: () => Promise.resolve(undefined) })), null);
    assertEquals(
      await headerFor(context({ fingerprint: () => Promise.reject(new Error("changed")) })),
      null,
    );
    // A custom adapter's digest that is not a header-safe hex string.
    assertEquals(await headerFor(context({ fingerprint: () => Promise.resolve("a\nb") })), null);
  });
});
