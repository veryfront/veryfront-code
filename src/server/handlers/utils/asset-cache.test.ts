import { assertEquals, assertExists, assertMatch } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { ResponseBuilder } from "#veryfront/security";
import { createCtx } from "../request/internal-agent-run.test-helpers.ts";
import { applyAssetCache, markMiddlewareRequest } from "./asset-cache.ts";

describe("asset cache scope", () => {
  it("makes only the request that ran middleware private and preserves its lifetime", () => {
    const ctx = createCtx();
    const other = { ...ctx };
    markMiddlewareRequest(ctx);
    const plain = new ResponseBuilder();
    const gated = new ResponseBuilder();
    applyAssetCache(plain, other, "immutable");
    applyAssetCache(gated, ctx, "immutable");
    const policy = plain.headers.get("cache-control");
    assertExists(policy);
    assertMatch(policy, /^public,.*max-age=/);
    assertEquals(gated.headers.get("cache-control"), policy.replace(/^public,/, "private,"));
    applyAssetCache(gated, ctx, "no-store");
    assertEquals(gated.headers.get("cache-control"), "no-store");
  });
});
