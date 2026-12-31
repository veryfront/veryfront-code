import { assertEquals, assertNotEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createCtx } from "../request/internal-agent-run.test-helpers.ts";
import { createProjectScanCache, resolveScanCacheIdentity } from "./styles-scan-cache.ts";

describe("stylesheet scan cache", () => {
  const ctx = {
    ...createCtx(),
    isProxyMode: true,
    releaseId: "one",
    resolvedEnvironment: "production" as const,
  };
  const identity = resolveScanCacheIdentity(ctx);

  it("partitions reassigned slugs and keeps previews mutable despite a release selector", () => {
    const other = resolveScanCacheIdentity({ ...ctx, projectId: "other" });
    assertNotEquals(identity.key, other.key);
    assertEquals(identity.scope, other.scope);
    assertEquals(identity.mutable, false);
    assertEquals(
      resolveScanCacheIdentity({ ...ctx, resolvedEnvironment: "preview" }).mutable,
      true,
    );
  });

  it("prevents a stale in-flight scan from overwriting fresh results after invalidation", async () => {
    const cache = createProjectScanCache("test-style-invalidation");
    const pending = Promise.withResolvers<string[]>();
    const old = cache.run(identity, () => pending.promise);
    const joined = cache.run(identity, () => {
      throw new Error("duplicate scan");
    });
    cache.invalidate(identity.scope);
    const fresh = await cache.run(identity, () => Promise.resolve(["new"]));
    assertEquals(fresh, ["new"]);
    fresh.push("caller mutation");
    pending.resolve(["old"]);
    assertEquals(await old, ["old"]);
    assertEquals(await joined, ["old"]);
    assertEquals(
      await cache.run(identity, () => {
        throw new Error("lost cached scan");
      }),
      ["new"],
    );
  });

  it("discards failed and explicitly incomplete walks", async () => {
    const cache = createProjectScanCache("test-style-incomplete");
    await assertRejects(
      () => cache.run(identity, () => Promise.reject(new Error("read failed"))),
      Error,
      "read failed",
    );
    await cache.run(identity, (_, skipCache) => {
      skipCache();
      return Promise.resolve(["partial"]);
    });
    assertEquals(await cache.run(identity, () => Promise.resolve(["complete"])), ["complete"]);
  });
});
